import type {
  DocxBlock,
  DocxDocumentModel,
  DocxImageRef,
  DocxParagraphBlock,
  DocxRun,
  DocxTableBlock,
  DocxTableCell,
  OfficeComment,
} from './types.ts'
import {
  DRAWINGML_NS,
  RELATIONSHIP_NS,
  RELS_CONTENT_TYPE,
  WORDPROCESSING_NS,
  bytesToDataUrl,
  childrenByLocalName,
  cloneArchive,
  elementChildren,
  encodeXmlText,
  ensureNamespacesInStartTag,
  escapeXmlAttr,
  escapeXmlText,
  extractRootStartTag,
  firstChildByLocalName,
  getArchiveEntry,
  getArchiveXml,
  getAttr,
  getAttrByLocal,
  getPrefixedAttrByLocal,
  localName,
  normalizeHexColor,
  parseBooleanAttribute,
  parseNumber,
  parseRelationships,
  parseXmlRoot,
  resolvePartPath,
  roundNumber,
  serializeXmlNode,
  stripHashColor,
  textContent,
  truncateQuote,
  unzipArchive,
  updateContentTypesXml,
  upsertRelationshipXml,
  zipArchive,
  type Relationship,
  type XmlElementNode,
} from './xml-utils.ts'

const DOCUMENT_PART = 'word/document.xml'
const DOCUMENT_RELS_PART = 'word/_rels/document.xml.rels'
const COMMENTS_PART = 'word/comments.xml'
const COMMENTS_EXTENDED_PART = 'word/commentsExtended.xml'
const COMMENTS_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml'
const COMMENTS_REL_TYPE = `${RELATIONSHIP_NS}/comments`
const NUMBERING_PART = 'word/numbering.xml'
const NUMBERING_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml'
const NUMBERING_REL_TYPE = `${RELATIONSHIP_NS}/numbering`
const W15_NS = 'http://schemas.microsoft.com/office/word/2012/wordml'
const WP_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const PIC_NS = 'http://schemas.openxmlformats.org/drawingml/2006/picture'
const EMU_PER_PIXEL = 9525

interface CommentDraft {
  readonly id: string
  readonly author: string
  readonly date: string
  readonly text: string
  readonly resolved?: boolean
  anchorLabel: string
  anchorRef: string
  quote?: string
}

interface DocxParseContext {
  readonly archive: Readonly<Record<string, Uint8Array>>
  readonly rels: ReadonlyMap<string, Relationship>
  readonly comments: ReadonlyMap<string, CommentDraft>
}

interface ParagraphContent {
  readonly runs: DocxRun[]
  readonly images: DocxImageRef[]
  readonly commentIds: string[]
  readonly text: string
}

/** Parse a `.docx` binary buffer into an editable model while retaining every original ZIP entry. */
export function parseDocx(bytes: Uint8Array): DocxDocumentModel {
  const archive = unzipArchive(bytes)
  const documentXml = getArchiveXml(archive, DOCUMENT_PART)
  if (documentXml === undefined) throw new Error('Invalid DOCX: missing word/document.xml')
  const documentRoot = parseXmlRoot(documentXml)
  if (documentRoot === undefined) throw new Error('Invalid DOCX: word/document.xml has no root element')

  const relsXml = getArchiveXml(archive, DOCUMENT_RELS_PART)
  const relMap = new Map<string, Relationship>()
  for (const rel of parseRelationships(relsXml)) relMap.set(rel.id, rel)

  const commentsPath = resolveCommentsPartPath(relMap)
  const commentsXml = getArchiveXml(archive, COMMENTS_PART) ?? getArchiveXml(archive, commentsPath)
  const commentsExtendedXml = getArchiveXml(archive, COMMENTS_EXTENDED_PART)
  const commentDrafts = parseCommentsParts(commentsXml, commentsExtendedXml)

  const context: DocxParseContext = { archive, rels: relMap, comments: commentDrafts }
  const blocks: DocxBlock[] = []
  const body = firstChildByLocalName(documentRoot, 'body')
  if (body !== undefined) {
    let blockIndex = 0
    let paragraphNumber = 0
    const visitContainer = (container: XmlElementNode): void => {
      for (const child of elementChildren(container)) {
        const name = localName(child.name)
        if (name === 'p') {
          paragraphNumber += 1
          blocks.push(parseParagraphElement(child, context, blockIndex, paragraphNumber))
          blockIndex += 1
        } else if (name === 'tbl') {
          blocks.push(parseTableElement(child, context, blockIndex))
          blockIndex += 1
        } else if (name === 'sdt') {
          const content = firstChildByLocalName(child, 'sdtContent')
          if (content !== undefined) visitContainer(content)
        }
      }
    }
    visitContainer(body)
  }

  const comments: OfficeComment[] = []
  for (const draft of commentDrafts.values()) {
    comments.push({
      id: draft.id,
      author: draft.author,
      date: draft.date,
      text: draft.text,
      anchorLabel: draft.anchorLabel,
      anchorRef: draft.anchorRef,
      ...(draft.quote !== undefined ? { quote: draft.quote } : {}),
      ...(draft.resolved !== undefined ? { resolved: draft.resolved } : {}),
    })
  }

  return { format: 'docx', blocks, comments, archive }
}

function resolveCommentsPartPath(rels: ReadonlyMap<string, Relationship>): string {
  for (const rel of rels.values()) {
    if (rel.type === COMMENTS_REL_TYPE || rel.type.endsWith('/comments')) {
      if (rel.targetMode === 'External') continue
      return resolvePartPath(DOCUMENT_PART, rel.target)
    }
  }
  return COMMENTS_PART
}

function parseCommentsParts(commentsXml: string | undefined, commentsExtendedXml: string | undefined): Map<string, CommentDraft> {
  const drafts = new Map<string, CommentDraft>()
  const root = parseXmlRoot(commentsXml)
  if (root === undefined) return drafts

  const resolvedByParaId = new Map<string, boolean>()
  const extendedRoot = parseXmlRoot(commentsExtendedXml)
  if (extendedRoot !== undefined) {
    for (const node of elementChildren(extendedRoot)) {
      if (localName(node.name) !== 'commentEx') continue
      const paraId = getAttr(node, 'w15:paraId') ?? getPrefixedAttrByLocal(node, 'paraId')
      const done = getAttr(node, 'w15:done') ?? getPrefixedAttrByLocal(node, 'done')
      if (paraId === undefined || done === undefined) continue
      resolvedByParaId.set(paraId, parseBooleanAttribute(done))
    }
  }

  for (const node of elementChildren(root)) {
    if (localName(node.name) !== 'comment') continue
    const id = getAttr(node, 'w:id') ?? getAttrByLocal(node, 'id')
    if (id === undefined) continue
    const author = getAttr(node, 'w:author') ?? getAttrByLocal(node, 'author') ?? ''
    const date = getAttr(node, 'w:date') ?? getAttrByLocal(node, 'date') ?? ''
    const doneAttr = getAttr(node, 'w15:done') ?? getPrefixedAttrByLocal(node, 'done')
    let resolved: boolean | undefined = doneAttr === undefined ? undefined : parseBooleanAttribute(doneAttr)
    if (resolved === undefined) {
      const firstParagraph = firstChildByLocalName(node, 'p')
      const paraId = firstParagraph === undefined
        ? undefined
        : getAttr(firstParagraph, 'w14:paraId') ?? getPrefixedAttrByLocal(firstParagraph, 'paraId')
      if (paraId !== undefined) resolved = resolvedByParaId.get(paraId)
    }
    const paragraphs = childrenByLocalName(node, 'p')
    const text = paragraphs.length > 0
      ? paragraphs.map(paragraph => collectWordPlainText(paragraph)).join('\n')
      : collectWordPlainText(node)
    drafts.set(id, {
      id,
      author,
      date,
      text,
      anchorLabel: '',
      anchorRef: '',
      ...(resolved !== undefined ? { resolved } : {}),
    })
  }
  return drafts
}

function parseParagraphElement(
  node: XmlElementNode,
  context: DocxParseContext,
  index: number,
  paragraphNumber: number,
): DocxParagraphBlock {
  const id = `p-${index}`
  const pPr = firstChildByLocalName(node, 'pPr')
  const style = detectParagraphStyle(pPr)
  const align = detectParagraphAlignment(pPr)
  const content = parseParagraphContent(node, context)
  const block: DocxParagraphBlock = {
    kind: 'paragraph',
    id,
    index,
    style,
    ...(align !== undefined ? { align } : {}),
    text: content.text,
    runs: content.runs,
    ...(content.images.length > 0 ? { images: content.images } : {}),
    commentIds: content.commentIds,
  }
  for (const commentId of content.commentIds) {
    const draft = context.comments.get(commentId)
    if (draft === undefined || draft.anchorRef !== '') continue
    draft.anchorRef = `p:${block.id}`
    draft.anchorLabel = `? ${paragraphNumber} ?`
    draft.quote = truncateQuote(block.text)
  }
  return block
}

function detectParagraphStyle(pPr: XmlElementNode | undefined): NonNullable<DocxParagraphBlock['style']> {
  if (pPr === undefined) return 'normal'
  if (firstChildByLocalName(pPr, 'numPr') !== undefined) return 'list'
  const pStyle = firstChildByLocalName(pPr, 'pStyle')
  if (pStyle !== undefined) {
    const raw = getAttr(pStyle, 'w:val') ?? getAttrByLocal(pStyle, 'val') ?? ''
    const normalized = raw.toLowerCase().replace(/[\s_-]+/gu, '')
    switch (normalized) {
      case 'heading1':
      case '1':
      case 'h1':
        return 'h1'
      case 'heading2':
      case '2':
      case 'h2':
        return 'h2'
      case 'heading3':
      case '3':
      case 'h3':
        return 'h3'
      case 'heading4':
      case '4':
      case 'h4':
        return 'h4'
      case 'quote':
      case 'intensequote':
      case 'blockquote':
        return 'quote'
      default:
        break
    }
  }
  return 'normal'
}

function detectParagraphAlignment(pPr: XmlElementNode | undefined): DocxParagraphBlock['align'] {
  if (pPr === undefined) return undefined
  const jc = firstChildByLocalName(pPr, 'jc')
  if (jc === undefined) return undefined
  const raw = (getAttr(jc, 'w:val') ?? getAttrByLocal(jc, 'val') ?? '').toLowerCase()
  switch (raw) {
    case 'left':
    case 'start':
      return 'left'
    case 'center':
      return 'center'
    case 'right':
    case 'end':
      return 'right'
    case 'both':
    case 'justify':
    case 'distribute':
      return 'justify'
    default:
      return undefined
  }
}

function parseParagraphContent(node: XmlElementNode, context: DocxParseContext): ParagraphContent {
  const runs: DocxRun[] = []
  const images: DocxImageRef[] = []
  const commentIds: string[] = []
  const seenComments = new Set<string>()

  const addComment = (id: string | undefined): void => {
    if (id === undefined || seenComments.has(id)) return
    seenComments.add(id)
    commentIds.push(id)
  }

  const walk = (container: XmlElementNode): void => {
    for (const child of elementChildren(container)) {
      const name = localName(child.name)
      if (name === 'pPr') continue
      if (name === 'commentRangeStart' || name === 'commentRangeEnd' || name === 'commentReference') {
        addComment(getAttr(child, 'w:id') ?? getAttrByLocal(child, 'id'))
        continue
      }
      if (name === 'r') {
        parseRunElement(child, context, runs, images, addComment)
        continue
      }
      if (name === 'del' || name === 'moveFrom') continue
      if (
        name === 'hyperlink'
        || name === 'ins'
        || name === 'smartTag'
        || name === 'sdt'
        || name === 'sdtContent'
        || name === 'fldSimple'
        || name === 'customXml'
        || name === 'moveTo'
      ) {
        walk(child)
      }
    }
  }
  walk(node)

  const text = runs.map(run => run.text).join('')
  return { runs, images, commentIds, text }
}

function parseRunElement(
  run: XmlElementNode,
  context: DocxParseContext,
  runs: DocxRun[],
  images: DocxImageRef[],
  addComment: (id: string | undefined) => void,
): void {
  const rPr = firstChildByLocalName(run, 'rPr')
  let bold: boolean | undefined
  let italic: boolean | undefined
  let underline: boolean | undefined
  let strike: boolean | undefined
  let color: string | undefined
  let fontSizePt: number | undefined

  if (rPr !== undefined) {
    const b = firstChildByLocalName(rPr, 'b')
    if (b !== undefined) bold = parseBooleanAttribute(getAttr(b, 'w:val') ?? getAttrByLocal(b, 'val'))
    const i = firstChildByLocalName(rPr, 'i')
    if (i !== undefined) italic = parseBooleanAttribute(getAttr(i, 'w:val') ?? getAttrByLocal(i, 'val'))
    const u = firstChildByLocalName(rPr, 'u')
    if (u !== undefined) {
      const val = getAttr(u, 'w:val') ?? getAttrByLocal(u, 'val')
      underline = val === undefined ? true : parseBooleanAttribute(val)
    }
    const s = firstChildByLocalName(rPr, 'strike')
    if (s !== undefined) strike = parseBooleanAttribute(getAttr(s, 'w:val') ?? getAttrByLocal(s, 'val'))
    const colorNode = firstChildByLocalName(rPr, 'color')
    if (colorNode !== undefined) {
      const raw = getAttr(colorNode, 'w:val') ?? getAttrByLocal(colorNode, 'val')
      if (raw !== undefined && raw.toLowerCase() !== 'auto') color = normalizeHexColor(raw)
    }
    const szNode = firstChildByLocalName(rPr, 'sz')
    if (szNode !== undefined) {
      const halfPoints = parseNumber(getAttr(szNode, 'w:val') ?? getAttrByLocal(szNode, 'val'))
      if (halfPoints !== undefined) fontSizePt = halfPoints / 2
    }
  }

  let text = ''
  const localImages: DocxImageRef[] = []
  for (const child of elementChildren(run)) {
    const name = localName(child.name)
    if (name === 'rPr') continue
    if (name === 't') {
      text += textContent(child)
    } else if (name === 'tab') {
      text += '\t'
    } else if (name === 'br' || name === 'cr') {
      text += '\n'
    } else if (name === 'noBreakHyphen') {
      text += '-'
    } else if (name === 'commentReference') {
      addComment(getAttr(child, 'w:id') ?? getAttrByLocal(child, 'id'))
    } else if (name === 'drawing' || name === 'pict' || name === 'object') {
      localImages.push(...resolveRunImages(child, context))
    } else if (name === 'commentRangeStart' || name === 'commentRangeEnd') {
      addComment(getAttr(child, 'w:id') ?? getAttrByLocal(child, 'id'))
    }
  }

  if (localImages.length > 0) images.push(...localImages)

  if (text.length > 0) {
    runs.push({
      text,
      ...(bold === true ? { bold: true } : {}),
      ...(italic === true ? { italic: true } : {}),
      ...(underline === true ? { underline: true } : {}),
      ...(strike === true ? { strike: true } : {}),
      ...(color !== undefined ? { color } : {}),
      ...(fontSizePt !== undefined ? { fontSizePt } : {}),
    })
  }
}

function resolveRunImages(container: XmlElementNode, context: DocxParseContext): DocxImageRef[] {
  const result: DocxImageRef[] = []
  const blips = collectDescendantsByLocal(container, 'blip')
  const docPr = findFirstDescendantByLocal(container, 'docPr')
  const extent = findFirstDescendantByLocal(container, 'extent') ?? findFirstDescendantByLocal(container, 'ext')
  const alt = docPr === undefined
    ? undefined
    : (() => {
        const descr = getAttr(docPr, 'descr') ?? getAttr(docPr, 'title') ?? getAttr(docPr, 'name')
        return descr !== undefined && descr !== '' ? descr : undefined
      })()
  let widthPx: number | undefined
  let heightPx: number | undefined
  if (extent !== undefined) {
    const cx = parseNumber(getAttr(extent, 'cx') ?? getAttrByLocal(extent, 'cx'))
    const cy = parseNumber(getAttr(extent, 'cy') ?? getAttrByLocal(extent, 'cy'))
    if (cx !== undefined && cx > 0) widthPx = roundNumber(cx / EMU_PER_PIXEL, 2)
    if (cy !== undefined && cy > 0) heightPx = roundNumber(cy / EMU_PER_PIXEL, 2)
  }

  if (blips.length > 0) {
    for (const blip of blips) {
      const rId = getAttr(blip, 'r:embed') ?? getPrefixedAttrByLocal(blip, 'embed')
      if (rId === undefined) continue
      const media = resolveMedia(context, rId)
      if (media === undefined) continue
      result.push({
        rId,
        dataUrl: bytesToDataUrl(media.bytes, media.path),
        ...(alt !== undefined ? { alt } : {}),
        ...(widthPx !== undefined ? { widthPx } : {}),
        ...(heightPx !== undefined ? { heightPx } : {}),
      })
    }
    return result
  }

  // Legacy VML picture fallback (`v:imagedata r:id="..."`).
  for (const imagedata of collectDescendantsByLocal(container, 'imagedata')) {
    const rId = getAttr(imagedata, 'r:id') ?? getPrefixedAttrByLocal(imagedata, 'id') ?? getPrefixedAttrByLocal(imagedata, 'relid')
    if (rId === undefined) continue
    const media = resolveMedia(context, rId)
    if (media === undefined) continue
    result.push({
      rId,
      dataUrl: bytesToDataUrl(media.bytes, media.path),
      ...(alt !== undefined ? { alt } : {}),
    })
  }
  return result
}

function resolveMedia(
  context: DocxParseContext,
  rId: string,
): { readonly path: string; readonly bytes: Uint8Array } | undefined {
  const rel = context.rels.get(rId)
  if (rel === undefined || rel.targetMode === 'External') return undefined
  const path = resolvePartPath(DOCUMENT_PART, rel.target)
  const bytes = getArchiveEntry(context.archive, path)
  if (bytes === undefined) return undefined
  return { path, bytes }
}

function collectDescendantsByLocal(node: XmlElementNode, local: string): XmlElementNode[] {
  const result: XmlElementNode[] = []
  const visit = (current: XmlElementNode): void => {
    for (const child of elementChildren(current)) {
      if (localName(child.name) === local) result.push(child)
      visit(child)
    }
  }
  visit(node)
  return result
}

function findFirstDescendantByLocal(node: XmlElementNode, local: string): XmlElementNode | undefined {
  for (const child of elementChildren(node)) {
    if (localName(child.name) === local) return child
    const nested = findFirstDescendantByLocal(child, local)
    if (nested !== undefined) return nested
  }
  return undefined
}

function parseTableElement(node: XmlElementNode, context: DocxParseContext, index: number): DocxTableBlock {
  const tableId = `tbl-${index}`
  const rows: DocxTableCell[][] = []
  const rowElements = childrenByLocalName(node, 'tr')
  for (let r = 0; r < rowElements.length; r += 1) {
    const rowElement = rowElements[r]!
    const cells: DocxTableCell[] = []
    const cellElements = childrenByLocalName(rowElement, 'tc')
    for (let c = 0; c < cellElements.length; c += 1) {
      const cellElement = cellElements[c]!
      const paragraphs = childrenByLocalName(cellElement, 'p')
      const paragraphTexts: string[] = []
      const cellRuns: DocxRun[] = []
      for (const paragraph of paragraphs) {
        const content = parseParagraphContent(paragraph, context)
        paragraphTexts.push(content.text)
        for (const run of content.runs) {
          if (run.text.length > 0) cellRuns.push(run)
        }
      }
      const text = paragraphTexts.length > 0
        ? paragraphTexts.join('\n')
        : collectWordPlainText(cellElement)
      const bold = cellRuns.length > 0 && cellRuns.every(run => run.bold === true)
      cells.push({
        id: `${tableId}-r${r}c${c}`,
        text,
        ...(bold ? { bold: true } : {}),
      })
    }
    rows.push(cells)
  }
  return { kind: 'table', id: tableId, index, rows }
}

function collectWordPlainText(node: XmlElementNode): string {
  let out = ''
  const visit = (current: XmlElementNode): void => {
    for (const child of elementChildren(current)) {
      const name = localName(child.name)
      if (name === 'pPr' || name === 'rPr' || name === 'drawing' || name === 'pict' || name === 'object') continue
      if (name === 'delText' || name === 'instrText') continue
      if (name === 't') {
        out += textContent(child)
      } else if (name === 'tab') {
        out += '\t'
      } else if (name === 'br' || name === 'cr') {
        out += '\n'
      } else if (name === 'noBreakHyphen') {
        out += '-'
      } else {
        visit(child)
      }
    }
  }
  visit(node)
  return out
}

/** Rebuild a `.docx` archive from the model, preserving untouched ZIP entries byte-for-byte. */
export function saveDocx(model: DocxDocumentModel): Uint8Array {
  const entries = cloneArchive(model.archive)
  const commentIds = buildNumericCommentIds(model.comments)
  const originalXml = getArchiveXml(entries, DOCUMENT_PART)
  const originalRoot = parseXmlRoot(originalXml)

  let sectPrXml = ''
  if (originalRoot !== undefined) {
    const body = firstChildByLocalName(originalRoot, 'body')
    if (body !== undefined) {
      const sectPrs = childrenByLocalName(body, 'sectPr')
      const lastSectPr = sectPrs[sectPrs.length - 1]
      if (lastSectPr !== undefined) sectPrXml = serializeXmlNode(lastSectPr)
    }
  } else {
    sectPrXml = '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
  }

  let docPrId = 1
  const bodyXml = model.blocks.map(block => {
    if (block.kind === 'table') return buildTableXml(block)
    const anchorCommentIds: string[] = []
    const seen = new Set<string>()
    for (const commentId of block.commentIds) {
      if (!seen.has(commentId) && commentIds.has(commentId)) {
        seen.add(commentId)
        anchorCommentIds.push(commentId)
      }
    }
    for (const comment of model.comments) {
      if (comment.anchorRef === `p:${block.id}` && !seen.has(comment.id) && commentIds.has(comment.id)) {
        seen.add(comment.id)
        anchorCommentIds.push(comment.id)
      }
    }
    const numericIds = anchorCommentIds
      .map(id => commentIds.get(id))
      .filter((id): id is number => id !== undefined)
    return buildParagraphXml(block, numericIds, () => {
      const id = docPrId
      docPrId += 1
      return id
    })
  }).join('')

  const originalStartTag = originalXml === undefined ? undefined : extractRootStartTag(originalXml)
  const baseStartTag = originalStartTag ?? `<w:document xmlns:w="${WORDPROCESSING_NS}" xmlns:r="${RELATIONSHIP_NS}">`
  const startTag = ensureNamespacesInStartTag(baseStartTag, [
    { prefix: 'w', uri: WORDPROCESSING_NS },
    { prefix: 'r', uri: RELATIONSHIP_NS },
    { prefix: 'wp', uri: WP_NS },
    { prefix: 'a', uri: DRAWINGML_NS },
    { prefix: 'pic', uri: PIC_NS },
  ])
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${startTag}<w:body>${bodyXml}${sectPrXml}</w:body></w:document>`
  entries[DOCUMENT_PART] = encodeXmlText(documentXml)

  const hasComments = model.comments.length > 0
  const existingComments = getArchiveEntry(entries, COMMENTS_PART)
  if (hasComments) {
    entries[COMMENTS_PART] = encodeXmlText(buildCommentsXml(model.comments, commentIds))
    const contentTypesXml = getArchiveXml(entries, '[Content_Types].xml')
    const updatedContentTypes = updateContentTypesXml(
      contentTypesXml,
      [{ partName: `/${COMMENTS_PART}`, contentType: COMMENTS_CONTENT_TYPE }],
      [
        { extension: 'rels', contentType: RELS_CONTENT_TYPE },
        { extension: 'xml', contentType: 'application/xml' },
      ],
    )
    entries['[Content_Types].xml'] = encodeXmlText(updatedContentTypes)
    const relsXml = getArchiveXml(entries, DOCUMENT_RELS_PART)
    const updatedRels = upsertRelationshipXml(relsXml, {
      id: 'rIdComments',
      type: COMMENTS_REL_TYPE,
      target: 'comments.xml',
    })
    entries[DOCUMENT_RELS_PART] = encodeXmlText(updatedRels.xml)
  } else if (existingComments !== undefined) {
    entries[COMMENTS_PART] = encodeXmlText(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments xmlns:w="${WORDPROCESSING_NS}"/>`,
    )
  }

  const usesList = model.blocks.some(block => block.kind === 'paragraph' && block.style === 'list')
  if (usesList && getArchiveEntry(entries, NUMBERING_PART) === undefined) {
    entries[NUMBERING_PART] = encodeXmlText(buildMinimalNumberingXml())
    const contentTypesXml = getArchiveXml(entries, '[Content_Types].xml')
    entries['[Content_Types].xml'] = encodeXmlText(updateContentTypesXml(
      contentTypesXml,
      [{ partName: `/${NUMBERING_PART}`, contentType: NUMBERING_CONTENT_TYPE }],
      [
        { extension: 'rels', contentType: RELS_CONTENT_TYPE },
        { extension: 'xml', contentType: 'application/xml' },
      ],
    ))
    const relsXml = getArchiveXml(entries, DOCUMENT_RELS_PART)
    entries[DOCUMENT_RELS_PART] = encodeXmlText(upsertRelationshipXml(relsXml, {
      id: 'rIdNumbering',
      type: NUMBERING_REL_TYPE,
      target: 'numbering.xml',
    }).xml)
  }

  return zipArchive(entries)
}

function buildMinimalNumberingXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
    + `<w:numbering xmlns:w="${WORDPROCESSING_NS}">`
    + '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0">'
    + '<w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/>'
    + '<w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr>'
    + '<w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol" w:hint="default"/></w:rPr>'
    + '</w:lvl></w:abstractNum>'
    + '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
    + '</w:numbering>'
}

function buildNumericCommentIds(comments: readonly OfficeComment[]): Map<string, number> {
  const ids = new Map<string, number>()
  const used = new Set<number>()
  for (const comment of comments) {
    if (!/^\d+$/u.test(comment.id)) continue
    const parsed = Number.parseInt(comment.id, 10)
    if (!Number.isSafeInteger(parsed) || used.has(parsed)) continue
    ids.set(comment.id, parsed)
    used.add(parsed)
  }
  let next = 0
  for (const comment of comments) {
    if (ids.has(comment.id)) continue
    while (used.has(next)) next += 1
    ids.set(comment.id, next)
    used.add(next)
  }
  return ids
}

function buildCommentsXml(comments: readonly OfficeComment[], commentIds: ReadonlyMap<string, number>): string {
  const commentsXml = comments.map(comment => {
    const id = commentIds.get(comment.id) ?? 0
    const author = comment.author
    const initials = deriveInitials(author)
    const attrs = [
      `w:id="${id}"`,
      `w:author="${escapeXmlAttr(author)}"`,
      `w:date="${escapeXmlAttr(comment.date)}"`,
      `w:initials="${escapeXmlAttr(initials)}"`,
      ...(comment.resolved === true ? ['w15:done="1"'] : []),
      ...(comment.resolved === false ? ['w15:done="0"'] : []),
    ].join(' ')
    const lines = comment.text.replace(/\r\n?/gu, '\n').split('\n')
    const paragraphs = lines.map(line => (
      line.length === 0
        ? '<w:p/>'
        : `<w:p><w:r><w:t xml:space="preserve">${escapeXmlText(line)}</w:t></w:r></w:p>`
    )).join('')
    return `<w:comment ${attrs}>${paragraphs}</w:comment>`
  }).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments xmlns:w="${WORDPROCESSING_NS}" xmlns:w15="${W15_NS}">${commentsXml}</w:comments>`
}

function deriveInitials(author: string): string {
  const trimmed = author.trim()
  if (trimmed.length === 0) return ''
  const words = trimmed.split(/\s+/u).filter(word => word.length > 0)
  if (words.length > 1) return words.slice(0, 2).map(word => word[0] ?? '').join('').toUpperCase()
  return trimmed.slice(0, 2).toUpperCase()
}

function buildParagraphXml(
  block: DocxParagraphBlock,
  commentNumericIds: readonly number[],
  nextDocPrId: () => number,
): string {
  const pPrParts: string[] = []
  switch (block.style) {
    case 'h1':
      pPrParts.push('<w:pStyle w:val="Heading1"/>')
      break
    case 'h2':
      pPrParts.push('<w:pStyle w:val="Heading2"/>')
      break
    case 'h3':
      pPrParts.push('<w:pStyle w:val="Heading3"/>')
      break
    case 'h4':
      pPrParts.push('<w:pStyle w:val="Heading4"/>')
      break
    case 'quote':
      pPrParts.push('<w:pStyle w:val="Quote"/>')
      break
    case 'list':
      pPrParts.push('<w:pStyle w:val="ListParagraph"/>')
      pPrParts.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>')
      break
    default:
      break
  }
  if (block.align !== undefined) {
    const jc = block.align === 'justify' ? 'both' : block.align
    pPrParts.push(`<w:jc w:val="${jc}"/>`)
  }
  const pPr = pPrParts.length > 0 ? `<w:pPr>${pPrParts.join('')}</w:pPr>` : ''

  const startMarkers = commentNumericIds.map(id => `<w:commentRangeStart w:id="${id}"/>`).join('')
  const endMarkers = commentNumericIds
    .map(id => `<w:commentRangeEnd w:id="${id}"/><w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="${id}"/></w:r>`)
    .join('')

  const runs = resolveDocxRuns(block)
  let runsXml = runs.map(run => buildRunXml(run)).join('')
  if (block.images !== undefined) {
    for (const image of block.images) runsXml += buildImageXml(image, nextDocPrId())
  }
  return `<w:p>${pPr}${startMarkers}${runsXml}${endMarkers}</w:p>`
}

function resolveDocxRuns(block: DocxParagraphBlock): readonly DocxRun[] {
  const joined = block.runs.map(run => run.text).join('')
  if (block.runs.length > 0 && joined === block.text) return block.runs
  if (block.text.length === 0) return []
  const first = block.runs[0]
  if (first === undefined) return [{ text: block.text }]
  return [{
    text: block.text,
    ...(first.bold !== undefined ? { bold: first.bold } : {}),
    ...(first.italic !== undefined ? { italic: first.italic } : {}),
    ...(first.underline !== undefined ? { underline: first.underline } : {}),
    ...(first.strike !== undefined ? { strike: first.strike } : {}),
    ...(first.color !== undefined ? { color: first.color } : {}),
    ...(first.fontSizePt !== undefined ? { fontSizePt: first.fontSizePt } : {}),
  }]
}

function buildRunXml(run: DocxRun): string {
  if (run.text.length === 0) return ''
  const rPrParts: string[] = []
  if (run.bold === true) rPrParts.push('<w:b/>')
  else if (run.bold === false) rPrParts.push('<w:b w:val="0"/>')
  if (run.italic === true) rPrParts.push('<w:i/>')
  else if (run.italic === false) rPrParts.push('<w:i w:val="0"/>')
  if (run.strike === true) rPrParts.push('<w:strike/>')
  else if (run.strike === false) rPrParts.push('<w:strike w:val="0"/>')
  if (run.color !== undefined) rPrParts.push(`<w:color w:val="${escapeXmlAttr(stripHashColor(run.color))}"/>`)
  if (run.fontSizePt !== undefined && Number.isFinite(run.fontSizePt)) {
    const halfPoints = Math.max(2, Math.round(run.fontSizePt * 2))
    rPrParts.push(`<w:sz w:val="${halfPoints}"/>`)
  }
  if (run.underline === true) rPrParts.push('<w:u w:val="single"/>')
  else if (run.underline === false) rPrParts.push('<w:u w:val="none"/>')
  const rPr = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : ''
  return `<w:r>${rPr}${buildWordTextXml(run.text)}</w:r>`
}

function buildWordTextXml(text: string): string {
  const normalized = text.replace(/\r\n?/gu, '\n')
  let out = ''
  let buffer = ''
  const flush = (): void => {
    if (buffer.length > 0) {
      out += `<w:t xml:space="preserve">${escapeXmlText(buffer)}</w:t>`
      buffer = ''
    }
  }
  for (const char of normalized) {
    if (char === '\n') {
      flush()
      out += '<w:br/>'
    } else if (char === '\t') {
      flush()
      out += '<w:tab/>'
    } else {
      buffer += char
    }
  }
  flush()
  return out
}

function buildImageXml(image: DocxImageRef, id: number): string {
  const widthEmu = Math.max(1, Math.round((image.widthPx ?? 96) * EMU_PER_PIXEL))
  const heightEmu = Math.max(1, Math.round((image.heightPx ?? 96) * EMU_PER_PIXEL))
  const descr = image.alt !== undefined ? ` descr="${escapeXmlAttr(image.alt)}"` : ''
  const rId = escapeXmlAttr(image.rId)
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">`
    + `<wp:extent cx="${widthEmu}" cy="${heightEmu}"/>`
    + `<wp:docPr id="${id}" name="Picture ${id}"${descr}/>`
    + `<a:graphic><a:graphicData uri="${PIC_NS}"><pic:pic>`
    + `<pic:nvPicPr><pic:cNvPr id="${id}" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr>`
    + `<pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/></a:xfrm>`
    + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
    + '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
}

function buildTableXml(block: DocxTableBlock): string {
  const rowsXml = block.rows.map(row => (
    `<w:tr>${row.map(cell => buildTableCellXml(cell)).join('')}</w:tr>`
  )).join('')
  return '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/>'
    + '<w:tblBorders>'
    + '<w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
    + '<w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
    + '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
    + '<w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
    + '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
    + '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
    + '</w:tblBorders></w:tblPr>'
    + `${rowsXml}</w:tbl>`
}

function buildTableCellXml(cell: DocxTableCell): string {
  const lines = cell.text.replace(/\r\n?/gu, '\n').split('\n')
  const runTemplate: DocxRun = {
    text: '',
    ...(cell.bold === true ? { bold: true } : {}),
  }
  const paragraphs = lines.map(line => {
    if (line.length === 0) return '<w:p/>'
    const run: DocxRun = { ...runTemplate, text: line }
    return `<w:p>${buildRunXml(run)}</w:p>`
  }).join('')
  return `<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/></w:tcPr>${paragraphs.length > 0 ? paragraphs : '<w:p/>'}</w:tc>`
}
