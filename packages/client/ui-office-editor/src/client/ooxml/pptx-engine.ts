import type {
  OfficeComment,
  PptxElement,
  PptxImageElement,
  PptxPresentationModel,
  PptxShapeElement,
  PptxSlide,
  PptxTableElement,
  PptxTextRun,
} from './types.ts'
import {
  DRAWINGML_NS,
  PRESENTATIONML_NS,
  RELATIONSHIP_NS,
  RELS_CONTENT_TYPE,
  bytesToDataUrl,
  childrenByLocalName,
  cloneArchive,
  cloneXmlNode,
  decodeXmlBytes,
  descendantsByLocalName,
  el,
  elementChildren,
  encodeXmlText,
  escapeXmlAttr,
  escapeXmlText,
  firstChildByLocalName,
  firstDescendantByLocalName,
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
  relativePartTarget,
  relsPathForPart,
  resolvePartPath,
  roundNumber,
  serializeXmlDocument,
  stripHashColor,
  textContent,
  unzipArchive,
  updateContentTypesXml,
  upsertRelationshipXml,
  zipArchive,
  type Relationship,
  type XmlElementNode,
  type XmlNode,
} from './xml-utils.ts'

const PRESENTATION_PART = 'ppt/presentation.xml'
const PRESENTATION_RELS_PART = 'ppt/_rels/presentation.xml.rels'
const COMMENT_AUTHORS_PART = 'ppt/commentAuthors.xml'
const DEFAULT_SLIDE_WIDTH_EMU = 9144000
const DEFAULT_SLIDE_HEIGHT_EMU = 6858000
const COMMENTS_REL_TYPE = `${RELATIONSHIP_NS}/comments`
const COMMENT_AUTHORS_REL_TYPE = `${RELATIONSHIP_NS}/commentAuthors`
const COMMENTS_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.comments+xml'
const COMMENT_AUTHORS_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml'

interface AuthorEntry {
  readonly id: number
  readonly name: string
  readonly initials: string
}

interface SlideParseContext {
  readonly slidePath: string
  readonly slideRels: ReadonlyMap<string, Relationship>
  readonly archive: Readonly<Record<string, Uint8Array>>
  readonly slideWidthEmu: number
  readonly slideHeightEmu: number
  readonly fallbackIds: { shape: number; image: number; table: number }
}

interface CommentWriteEntry {
  readonly comment: OfficeComment
  readonly authorId: number
  readonly idx: number
}

/** Parse a `.pptx` binary buffer into an editable model while retaining every original ZIP entry. */
export function parsePptx(bytes: Uint8Array): PptxPresentationModel {
  const archive = unzipArchive(bytes)
  const presentationXml = getArchiveXml(archive, PRESENTATION_PART)
  if (presentationXml === undefined) throw new Error('Invalid PPTX: missing ppt/presentation.xml')
  const presentationRoot = parseXmlRoot(presentationXml)
  if (presentationRoot === undefined) throw new Error('Invalid PPTX: ppt/presentation.xml has no root element')

  const { slideWidthEmu, slideHeightEmu } = parseSlideSize(presentationRoot)
  const presentationRels = parseRelationships(getArchiveXml(archive, PRESENTATION_RELS_PART))
  const presentationRelMap = new Map<string, Relationship>()
  for (const rel of presentationRels) presentationRelMap.set(rel.id, rel)

  const slidePaths = resolveSlidePaths(archive, presentationRoot, presentationRelMap)
  const authorsPath = resolveAuthorsPath(presentationRels)
  const authorEntries = parseAuthorEntries(
    getArchiveXml(archive, authorsPath) ?? getArchiveXml(archive, COMMENT_AUTHORS_PART),
  )
  const authorNameById = new Map<string, string>()
  for (const entry of authorEntries) authorNameById.set(String(entry.id), entry.name)

  const slides: PptxSlide[] = []
  const comments: OfficeComment[] = []

  for (let i = 0; i < slidePaths.length; i += 1) {
    const slidePath = slidePaths[i]!
    const slideNumber = i + 1
    const slideId = `slide-${slideNumber}`
    const slideXml = getArchiveXml(archive, slidePath)
    if (slideXml === undefined) continue
    const slideRoot = parseXmlRoot(slideXml)
    if (slideRoot === undefined) continue

    const slideRelsPath = relsPathForPart(slidePath)
    const slideRels = parseRelationships(getArchiveXml(archive, slideRelsPath))
    const slideRelMap = new Map<string, Relationship>()
    for (const rel of slideRels) slideRelMap.set(rel.id, rel)

    const context: SlideParseContext = {
      slidePath,
      slideRels: slideRelMap,
      archive,
      slideWidthEmu,
      slideHeightEmu,
      fallbackIds: { shape: 0, image: 0, table: 0 },
    }
    const elements = parseSlideElements(slideRoot, context)
    const backgroundColor = parseSlideBackground(slideRoot)

    const notesRel = slideRels.find(rel => rel.type.endsWith('/notesSlide') && rel.targetMode !== 'External')
    let notesPath: string | undefined
    let notes = ''
    if (notesRel !== undefined) {
      const resolved = resolvePartPath(slidePath, notesRel.target)
      if (getArchiveEntry(archive, resolved) !== undefined) {
        notesPath = resolved
        notes = parseNotesText(parseXmlRoot(getArchiveXml(archive, resolved)))
      }
    }

    for (const rel of slideRels) {
      if (rel.targetMode === 'External' || !rel.type.endsWith('/comments')) continue
      const commentsPath = resolvePartPath(slidePath, rel.target)
      const commentsXml = getArchiveXml(archive, commentsPath)
      comments.push(...parseSlideComments(
        commentsXml,
        authorNameById,
        slideId,
        slideNumber,
        slideWidthEmu,
        slideHeightEmu,
      ))
    }

    slides.push({
      id: slideId,
      slideNumber,
      slidePath,
      ...(backgroundColor !== undefined ? { backgroundColor } : {}),
      elements,
      notes,
      ...(notesPath !== undefined ? { notesPath } : {}),
    })
  }

  return {
    format: 'pptx',
    slideWidthEmu,
    slideHeightEmu,
    slides,
    comments,
    archive,
  }
}

function parseSlideSize(root: XmlElementNode): { slideWidthEmu: number; slideHeightEmu: number } {
  const sldSz = firstChildByLocalName(root, 'sldSz') ?? firstDescendantByLocalName(root, 'sldSz')
  if (sldSz === undefined) {
    return { slideWidthEmu: DEFAULT_SLIDE_WIDTH_EMU, slideHeightEmu: DEFAULT_SLIDE_HEIGHT_EMU }
  }
  const cx = parseNumber(getAttr(sldSz, 'cx') ?? getAttrByLocal(sldSz, 'cx'))
  const cy = parseNumber(getAttr(sldSz, 'cy') ?? getAttrByLocal(sldSz, 'cy'))
  return {
    slideWidthEmu: cx !== undefined && cx > 0 ? cx : DEFAULT_SLIDE_WIDTH_EMU,
    slideHeightEmu: cy !== undefined && cy > 0 ? cy : DEFAULT_SLIDE_HEIGHT_EMU,
  }
}

function resolveSlidePaths(
  archive: Readonly<Record<string, Uint8Array>>,
  presentationRoot: XmlElementNode,
  relMap: ReadonlyMap<string, Relationship>,
): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const sldIdLst = firstChildByLocalName(presentationRoot, 'sldIdLst')
  if (sldIdLst !== undefined) {
    for (const sldId of childrenByLocalName(sldIdLst, 'sldId')) {
      const rId = getAttr(sldId, 'r:id') ?? getPrefixedAttrByLocal(sldId, 'id')
      if (rId === undefined) continue
      const rel = relMap.get(rId)
      if (rel === undefined || rel.targetMode === 'External') continue
      const path = resolvePartPath(PRESENTATION_PART, rel.target)
      if (seen.has(path) || getArchiveEntry(archive, path) === undefined) continue
      seen.add(path)
      paths.push(path)
    }
  }
  if (paths.length > 0) return paths
  const fallback = Object.keys(archive)
    .filter(path => /^ppt\/slides\/slide\d+\.xml$/iu.test(path))
    .sort((a, b) => slideNumberFromPath(a) - slideNumberFromPath(b))
  return fallback
}

function slideNumberFromPath(path: string): number {
  const match = /slide(\d+)\.xml$/iu.exec(path)
  return match === null ? 0 : Number.parseInt(match[1]!, 10)
}

function resolveAuthorsPath(presentationRels: readonly Relationship[]): string {
  for (const rel of presentationRels) {
    if (rel.targetMode === 'External') continue
    if (rel.type === COMMENT_AUTHORS_REL_TYPE || rel.type.endsWith('/commentAuthors')) {
      return resolvePartPath(PRESENTATION_PART, rel.target)
    }
  }
  return COMMENT_AUTHORS_PART
}

function parseAuthorEntries(xml: string | undefined): AuthorEntry[] {
  const root = parseXmlRoot(xml)
  if (root === undefined) return []
  const entries: AuthorEntry[] = []
  for (const node of elementChildren(root)) {
    if (localName(node.name) !== 'cmAuthor') continue
    const id = parseNumber(getAttr(node, 'id') ?? getAttrByLocal(node, 'id'))
    if (id === undefined) continue
    const name = getAttr(node, 'name') ?? getAttrByLocal(node, 'name') ?? ''
    const initials = getAttr(node, 'initials') ?? getAttrByLocal(node, 'initials') ?? deriveInitials(name)
    entries.push({ id, name, initials })
  }
  return entries
}

function deriveInitials(author: string): string {
  const trimmed = author.trim()
  if (trimmed.length === 0) return ''
  const words = trimmed.split(/\s+/u).filter(word => word.length > 0)
  if (words.length > 1) return words.slice(0, 2).map(word => word[0] ?? '').join('').toUpperCase()
  return trimmed.slice(0, 2).toUpperCase()
}

function parseSlideElements(root: XmlElementNode, context: SlideParseContext): PptxElement[] {
  const elements: PptxElement[] = []
  const spTree = findSpTree(root)
  if (spTree === undefined) return elements
  parseSpTreeChildren(spTree, elements, context)
  return elements
}

function findSpTree(root: XmlElementNode): XmlElementNode | undefined {
  const cSld = firstChildByLocalName(root, 'cSld')
  if (cSld !== undefined) {
    const spTree = firstChildByLocalName(cSld, 'spTree')
    if (spTree !== undefined) return spTree
  }
  return firstDescendantByLocalName(root, 'spTree')
}

function parseSpTreeChildren(
  container: XmlElementNode,
  elements: PptxElement[],
  context: SlideParseContext,
): void {
  for (const child of elementChildren(container)) {
    const name = localName(child.name)
    if (name === 'sp') {
      elements.push(parseShapeElement(child, context))
    } else if (name === 'pic') {
      elements.push(parsePictureElement(child, context))
    } else if (name === 'graphicFrame') {
      const table = parseTableElement(child, context)
      if (table !== undefined) elements.push(table)
    } else if (name === 'grpSp') {
      parseSpTreeChildren(child, elements, context)
    }
  }
}

function findCNvPr(node: XmlElementNode): XmlElementNode | undefined {
  return firstDescendantByLocalName(node, 'cNvPr')
}

function elementIdentity(node: XmlElementNode, fallback: string): { id: string; name: string; descr: string | undefined } {
  const cNvPr = findCNvPr(node)
  const id = (cNvPr === undefined ? undefined : getAttr(cNvPr, 'id') ?? getAttrByLocal(cNvPr, 'id')) ?? fallback
  const name = (cNvPr === undefined ? undefined : getAttr(cNvPr, 'name') ?? getAttrByLocal(cNvPr, 'name')) ?? ''
  const descrRaw = cNvPr === undefined ? undefined : getAttr(cNvPr, 'descr') ?? getAttr(cNvPr, 'title')
  const descr = descrRaw !== undefined && descrRaw !== '' ? descrRaw : undefined
  return { id, name, descr }
}

function parsePlaceholderType(node: XmlElementNode): string | undefined {
  const nvPr = findNvPr(node)
  if (nvPr === undefined) return undefined
  const ph = firstChildByLocalName(nvPr, 'ph')
  if (ph === undefined) return undefined
  return (getAttr(ph, 'type') ?? getAttrByLocal(ph, 'type'))?.toLowerCase()
}

function findNvPr(node: XmlElementNode): XmlElementNode | undefined {
  for (const child of elementChildren(node)) {
    const ln = localName(child.name)
    if (ln === 'nvSpPr' || ln === 'nvPicPr' || ln === 'nvGraphicFramePr' || ln === 'nvGrpSpPr') {
      const nvPr = firstChildByLocalName(child, 'nvPr')
      if (nvPr !== undefined) return nvPr
      return child
    }
  }
  return undefined
}

interface BoxPercent {
  readonly xPct: number
  readonly yPct: number
  readonly wPct: number
  readonly hPct: number
}

function parseTransform(
  node: XmlElementNode,
  context: SlideParseContext,
  fallback: BoxPercent,
): BoxPercent {
  const xfrm = findXfrm(node)
  if (xfrm === undefined) return fallback
  const off = firstChildByLocalName(xfrm, 'off')
  const ext = firstChildByLocalName(xfrm, 'ext')
  const x = off === undefined ? undefined : parseNumber(getAttr(off, 'x') ?? getAttrByLocal(off, 'x'))
  const y = off === undefined ? undefined : parseNumber(getAttr(off, 'y') ?? getAttrByLocal(off, 'y'))
  const cx = ext === undefined ? undefined : parseNumber(getAttr(ext, 'cx') ?? getAttrByLocal(ext, 'cx'))
  const cy = ext === undefined ? undefined : parseNumber(getAttr(ext, 'cy') ?? getAttrByLocal(ext, 'cy'))
  return {
    xPct: x === undefined ? fallback.xPct : roundNumber((x / context.slideWidthEmu) * 100, 4),
    yPct: y === undefined ? fallback.yPct : roundNumber((y / context.slideHeightEmu) * 100, 4),
    wPct: cx === undefined ? fallback.wPct : roundNumber((cx / context.slideWidthEmu) * 100, 4),
    hPct: cy === undefined ? fallback.hPct : roundNumber((cy / context.slideHeightEmu) * 100, 4),
  }
}

function findXfrm(node: XmlElementNode): XmlElementNode | undefined {
  const spPr = firstChildByLocalName(node, 'spPr')
  if (spPr !== undefined) {
    const xfrm = firstChildByLocalName(spPr, 'xfrm')
    if (xfrm !== undefined) return xfrm
  }
  const direct = firstChildByLocalName(node, 'xfrm')
  if (direct !== undefined) return direct
  return firstDescendantByLocalName(node, 'xfrm')
}

function parseShapeElement(node: XmlElementNode, context: SlideParseContext): PptxShapeElement {
  const identity = elementIdentity(node, `shape-${nextFallback(context, 'shape')}`)
  const placeholderType = parsePlaceholderType(node)
  const isTitle = placeholderType === 'title' || placeholderType === 'ctrTitle'
  const fallback: BoxPercent = isTitle
    ? { xPct: 10, yPct: 8, wPct: 80, hPct: 15 }
    : { xPct: 10, yPct: 28, wPct: 80, hPct: 60 }
  const box = parseTransform(node, context, fallback)
  const fillColor = parseShapeFillColor(node)
  const txBody = firstChildByLocalName(node, 'txBody')
  const textContentParsed = txBody === undefined ? undefined : parseTxBody(txBody)
  const text = textContentParsed?.text ?? ''
  const runs = textContentParsed?.runs ?? []
  const align = textContentParsed?.align
  return {
    kind: 'shape',
    id: identity.id,
    name: identity.name,
    ...box,
    ...(fillColor !== undefined ? { fillColor } : {}),
    text,
    runs,
    ...(align !== undefined ? { align } : {}),
    ...(isTitle ? { isTitle: true } : {}),
  }
}

function nextFallback(context: SlideParseContext, kind: keyof SlideParseContext['fallbackIds']): number {
  context.fallbackIds[kind] += 1
  return context.fallbackIds[kind]
}

function parseShapeFillColor(node: XmlElementNode): string | undefined {
  const spPr = firstChildByLocalName(node, 'spPr')
  if (spPr === undefined) return undefined
  const solidFill = firstChildByLocalName(spPr, 'solidFill') ?? firstDescendantByLocalName(spPr, 'solidFill')
  if (solidFill === undefined) return undefined
  const srgb = firstDescendantByLocalName(solidFill, 'srgbClr')
  if (srgb === undefined) return undefined
  return normalizeHexColor(getAttr(srgb, 'val') ?? getAttrByLocal(srgb, 'val'))
}

function parseTxBody(txBody: XmlElementNode): {
  readonly text: string
  readonly runs: PptxTextRun[]
  readonly align?: PptxShapeElement['align']
} {
  const paragraphs = childrenByLocalName(txBody, 'p')
  const paragraphTexts: string[] = []
  const runs: PptxTextRun[] = []
  let align: PptxShapeElement['align']
  for (const paragraph of paragraphs) {
    const pPr = firstChildByLocalName(paragraph, 'pPr')
    if (align === undefined && pPr !== undefined) {
      align = parsePptxAlign(getAttr(pPr, 'algn') ?? getAttrByLocal(pPr, 'algn'))
    }
    let paragraphText = ''
    for (const child of elementChildren(paragraph)) {
      const name = localName(child.name)
      if (name === 'r' || name === 'fld') {
        const parsedRun = parsePptxRun(child)
        if (parsedRun !== undefined) {
          runs.push(parsedRun)
          paragraphText += parsedRun.text
        }
      } else if (name === 'br') {
        paragraphText += '\n'
      }
    }
    paragraphTexts.push(paragraphText)
  }
  return {
    text: paragraphTexts.join('\n'),
    runs,
    ...(align !== undefined ? { align } : {}),
  }
}

function parsePptxAlign(raw: string | undefined): PptxShapeElement['align'] {
  switch ((raw ?? '').toLowerCase()) {
    case 'ctr':
    case 'center':
      return 'center'
    case 'r':
    case 'right':
      return 'right'
    case 'l':
    case 'left':
      return 'left'
    default:
      return undefined
  }
}

function parsePptxRun(node: XmlElementNode): PptxTextRun | undefined {
  const t = firstChildByLocalName(node, 't')
  const text = t === undefined ? '' : textContent(t)
  const rPr = firstChildByLocalName(node, 'rPr')
  let bold: boolean | undefined
  let italic: boolean | undefined
  let color: string | undefined
  let fontSizePt: number | undefined
  if (rPr !== undefined) {
    const b = getAttr(rPr, 'b')
    if (b !== undefined) bold = parseBooleanAttribute(b)
    else if (rPr.attrs['b'] !== undefined) bold = parseBooleanAttribute(rPr.attrs['b'])
    const it = getAttr(rPr, 'i')
    if (it !== undefined) italic = parseBooleanAttribute(it)
    const sz = parseNumber(getAttr(rPr, 'sz') ?? getAttrByLocal(rPr, 'sz'))
    if (sz !== undefined) fontSizePt = sz / 100
    const solidFill = firstChildByLocalName(rPr, 'solidFill') ?? firstDescendantByLocalName(rPr, 'solidFill')
    if (solidFill !== undefined) {
      const srgb = firstDescendantByLocalName(solidFill, 'srgbClr')
      if (srgb !== undefined) color = normalizeHexColor(getAttr(srgb, 'val') ?? getAttrByLocal(srgb, 'val'))
    }
  }
  if (text.length === 0 && bold === undefined && italic === undefined && color === undefined && fontSizePt === undefined) {
    return undefined
  }
  return {
    text,
    ...(bold === true ? { bold: true } : {}),
    ...(italic === true ? { italic: true } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(fontSizePt !== undefined ? { fontSizePt } : {}),
  }
}

function parsePictureElement(node: XmlElementNode, context: SlideParseContext): PptxImageElement {
  const identity = elementIdentity(node, `image-${nextFallback(context, 'image')}`)
  const box = parseTransform(node, context, { xPct: 10, yPct: 10, wPct: 30, hPct: 30 })
  const blip = firstDescendantByLocalName(node, 'blip')
  const rId = blip === undefined
    ? undefined
    : getAttr(blip, 'r:embed') ?? getPrefixedAttrByLocal(blip, 'embed')
  let dataUrl = ''
  if (rId !== undefined) {
    const rel = context.slideRels.get(rId)
    if (rel !== undefined && rel.targetMode !== 'External') {
      const target = resolvePartPath(context.slidePath, rel.target)
      const bytes = getArchiveEntry(context.archive, target)
      if (bytes !== undefined) dataUrl = bytesToDataUrl(bytes, target)
    }
  }
  return {
    kind: 'image',
    id: identity.id,
    ...box,
    dataUrl,
    ...(identity.descr !== undefined ? { alt: identity.descr } : {}),
  }
}

function parseTableElement(node: XmlElementNode, context: SlideParseContext): PptxTableElement | undefined {
  const tbl = firstDescendantByLocalName(node, 'tbl')
  if (tbl === undefined) return undefined
  const identity = elementIdentity(node, `table-${nextFallback(context, 'table')}`)
  const box = parseTransform(node, context, { xPct: 10, yPct: 10, wPct: 80, hPct: 40 })
  const rows: string[][] = []
  for (const tr of childrenByLocalName(tbl, 'tr')) {
    const cells: string[] = []
    for (const tc of childrenByLocalName(tr, 'tc')) {
      cells.push(parseTableCellText(tc))
    }
    rows.push(cells)
  }
  return {
    kind: 'table',
    id: identity.id,
    ...box,
    rows,
  }
}

function parseTableCellText(tc: XmlElementNode): string {
  const txBody = firstChildByLocalName(tc, 'txBody')
  if (txBody === undefined) return ''
  return parseTxBody(txBody).text
}

function parseSlideBackground(root: XmlElementNode): string | undefined {
  const cSld = firstChildByLocalName(root, 'cSld')
  const bg = cSld === undefined ? firstDescendantByLocalName(root, 'bg') : firstChildByLocalName(cSld, 'bg')
  if (bg === undefined) return undefined
  const solidFill = firstDescendantByLocalName(bg, 'solidFill')
  if (solidFill === undefined) return undefined
  const srgb = firstDescendantByLocalName(solidFill, 'srgbClr')
  if (srgb === undefined) return undefined
  return normalizeHexColor(getAttr(srgb, 'val') ?? getAttrByLocal(srgb, 'val'))
}

function pickNotesShape(root: XmlElementNode | undefined): XmlElementNode | undefined {
  if (root === undefined) return undefined
  const shapes = descendantsByLocalName(root, 'sp')
  const bodyShape = shapes.find(shape => parsePlaceholderType(shape) === 'body' && firstChildByLocalName(shape, 'txBody') !== undefined)
  if (bodyShape !== undefined) return bodyShape
  const namedShape = shapes.find(shape => {
    const cNvPr = findCNvPr(shape)
    const name = cNvPr === undefined ? '' : getAttr(cNvPr, 'name') ?? ''
    return name.toLowerCase().includes('notes') && firstChildByLocalName(shape, 'txBody') !== undefined
  })
  if (namedShape !== undefined) return namedShape
  return shapes.find(shape => {
    const phType = parsePlaceholderType(shape)
    return phType !== 'sldImg' && phType !== 'sldNum' && phType !== 'hdr' && phType !== 'ftr' && phType !== 'dt'
      && firstChildByLocalName(shape, 'txBody') !== undefined
  })
}

function parseNotesText(notesRoot: XmlElementNode | undefined): string {
  const shape = pickNotesShape(notesRoot)
  if (shape === undefined) return ''
  const txBody = firstChildByLocalName(shape, 'txBody')
  if (txBody === undefined) return ''
  return parseTxBody(txBody).text
}

function parseSlideComments(
  xml: string | undefined,
  authorNames: ReadonlyMap<string, string>,
  slideId: string,
  slideNumber: number,
  slideWidthEmu: number,
  slideHeightEmu: number,
): OfficeComment[] {
  const root = parseXmlRoot(xml)
  if (root === undefined) return []
  const result: OfficeComment[] = []
  let fallbackIdx = 0
  for (const cm of elementChildren(root)) {
    if (localName(cm.name) !== 'cm') continue
    fallbackIdx += 1
    const idx = getAttr(cm, 'idx') ?? getAttrByLocal(cm, 'idx') ?? String(fallbackIdx)
    const authorId = getAttr(cm, 'authorId') ?? getAttrByLocal(cm, 'authorId')
    let author = authorId === undefined ? undefined : authorNames.get(authorId)
    if (author === undefined) author = authorId === undefined ? '' : `Author ${authorId}`
    const date = getAttr(cm, 'dt') ?? getAttrByLocal(cm, 'dt') ?? ''
    const pos = firstChildByLocalName(cm, 'pos')
    let x: number | undefined
    let y: number | undefined
    if (pos !== undefined) {
      x = convertCommentPosition(parseNumber(getAttr(pos, 'x') ?? getAttrByLocal(pos, 'x')), slideWidthEmu)
      y = convertCommentPosition(parseNumber(getAttr(pos, 'y') ?? getAttrByLocal(pos, 'y')), slideHeightEmu)
    }
    const textNode = firstChildByLocalName(cm, 'text')
    let text = textNode === undefined ? '' : textContent(textNode)
    if (textNode === undefined) {
      const txBody = firstChildByLocalName(cm, 'txBody')
      if (txBody !== undefined) text = parseTxBody(txBody).text
    }
    result.push({
      id: idx,
      author,
      date,
      text,
      anchorLabel: `??? ${slideNumber}`,
      anchorRef: `slide:${slideId}`,
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
    })
  }
  return result
}

function convertCommentPosition(raw: number | undefined, slideDimensionEmu: number): number | undefined {
  if (raw === undefined || !Number.isFinite(raw)) return undefined
  if (Math.abs(raw) <= 100) return roundNumber(raw, 4)
  if (Math.abs(raw) <= 100000) return roundNumber(raw / 1000, 4)
  return roundNumber((raw / slideDimensionEmu) * 100, 4)
}

function encodeCommentPosition(percent: number): number {
  return Math.round(percent * 1000)
}

/** Apply model edits to the archive and return a valid `.pptx` binary. */
export function savePptx(model: PptxPresentationModel): Uint8Array {
  const entries = cloneArchive(model.archive)

  for (const slide of model.slides) {
    applySlideEdits(entries, slide)
    if (slide.notesPath !== undefined) applyNotesEdit(entries, slide)
  }

  if (model.comments.length > 0) {
    applyComments(entries, model)
  }

  return zipArchive(entries)
}

function applySlideEdits(entries: Record<string, Uint8Array>, slide: PptxSlide): void {
  const slideXml = getArchiveXml(entries, slide.slidePath)
  if (slideXml === undefined) return
  const root = parseXmlRoot(slideXml)
  if (root === undefined) return
  let changed = false
  for (const element of slide.elements) {
    if (element.kind === 'shape') {
      const shapeNode = findElementById(root, 'sp', element.id)
      if (shapeNode !== undefined && updateShapeElement(shapeNode, element)) changed = true
    } else if (element.kind === 'table') {
      const tableNode = findElementById(root, 'graphicFrame', element.id)
      if (tableNode !== undefined && updateTableElement(tableNode, element)) changed = true
    }
  }
  if (changed) entries[slide.slidePath] = encodeXmlText(serializeXmlDocument(root))
}

function findElementById(root: XmlElementNode, local: string, id: string): XmlElementNode | undefined {
  const candidates = descendantsByLocalName(root, local)
  for (const candidate of candidates) {
    const cNvPr = findCNvPr(candidate)
    if (cNvPr === undefined) continue
    const candidateId = getAttr(cNvPr, 'id') ?? getAttrByLocal(cNvPr, 'id')
    if (candidateId === id) return candidate
  }
  return undefined
}

function updateShapeElement(shapeNode: XmlElementNode, shape: PptxShapeElement): boolean {
  const txBody = firstChildByLocalName(shapeNode, 'txBody')
  const existing = txBody === undefined ? undefined : parseTxBody(txBody)
  const existingText = existing?.text ?? ''
  const textChanged = existingText !== shape.text
  const alignChanged = shape.align !== undefined && existing?.align !== shape.align
  const runsChanged = shape.runs.length > 0 && !samePptxRuns(existing?.runs ?? [], shape.runs)
  if (!textChanged && !alignChanged && !runsChanged) return false
  if (txBody === undefined) {
    const created = el('a:txBody', {}, [el('a:bodyPr'), el('a:lstStyle')])
    shapeNode.children.push(created)
    rewriteTxBody(created, shape.text, {
      runs: shape.runs,
      ...(shape.align !== undefined ? { align: shape.align } : {}),
    })
    return true
  }
  rewriteTxBody(txBody, shape.text, {
    runs: shape.runs,
    ...(shape.align !== undefined ? { align: shape.align } : {}),
  })
  return true
}

function samePptxRuns(a: readonly PptxTextRun[], b: readonly PptxTextRun[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.text !== right.text
      || left.bold !== right.bold
      || left.italic !== right.italic
      || left.color !== right.color
      || left.fontSizePt !== right.fontSizePt
    ) return false
  }
  return true
}

function updateTableElement(tableNode: XmlElementNode, table: PptxTableElement): boolean {
  const tbl = firstDescendantByLocalName(tableNode, 'tbl')
  if (tbl === undefined) return false
  let changed = false
  const trs = childrenByLocalName(tbl, 'tr')
  for (let r = 0; r < trs.length && r < table.rows.length; r += 1) {
    const row = table.rows[r]!
    const tcs = childrenByLocalName(trs[r]!, 'tc')
    for (let c = 0; c < tcs.length && c < row.length; c += 1) {
      const cellText = row[c]!
      const tc = tcs[c]!
      let txBody = firstChildByLocalName(tc, 'txBody')
      const existingText = txBody === undefined ? '' : parseTxBody(txBody).text
      if (existingText === cellText) continue
      if (txBody === undefined) {
        txBody = el('a:txBody', {}, [el('a:bodyPr'), el('a:lstStyle')])
        const tcPrIndex = tc.children.findIndex(child => child.type === 'element' && localName(child.name) === 'tcPr')
        if (tcPrIndex === -1) tc.children.push(txBody)
        else tc.children.splice(tcPrIndex, 0, txBody)
      }
      rewriteTxBody(txBody, cellText, {})
      changed = true
    }
  }
  return changed
}

function applyNotesEdit(entries: Record<string, Uint8Array>, slide: PptxSlide): void {
  const notesPath = slide.notesPath
  if (notesPath === undefined) return
  const bytes = getArchiveEntry(entries, notesPath)
  if (bytes === undefined) return
  const root = parseXmlRoot(decodeXmlBytes(bytes))
  if (root === undefined) return
  if (parseNotesText(root) === slide.notes) return
  const shape = pickNotesShape(root)
  if (shape === undefined) return
  let txBody = firstChildByLocalName(shape, 'txBody')
  if (txBody === undefined) {
    txBody = el('a:txBody', {}, [el('a:bodyPr'), el('a:lstStyle')])
    shape.children.push(txBody)
  }
  rewriteTxBody(txBody, slide.notes, {})
  entries[notesPath] = encodeXmlText(serializeXmlDocument(root))
}

function rewriteTxBody(
  txBody: XmlElementNode,
  text: string,
  options: { readonly runs?: readonly PptxTextRun[]; readonly align?: PptxShapeElement['align'] },
): void {
  const paragraphs = childrenByLocalName(txBody, 'p')
  const firstParagraph = paragraphs[0]
  const basePPr = firstParagraph === undefined ? undefined : firstChildByLocalName(firstParagraph, 'pPr')
  const baseEndParaRPr = firstParagraph === undefined ? undefined : firstChildByLocalName(firstParagraph, 'endParaRPr')
  let baseRPr: XmlElementNode | undefined
  for (const paragraph of paragraphs) {
    for (const child of elementChildren(paragraph)) {
      const ln = localName(child.name)
      if (ln !== 'r' && ln !== 'fld') continue
      const rPr = firstChildByLocalName(child, 'rPr')
      if (rPr !== undefined) {
        baseRPr = rPr
        break
      }
    }
    if (baseRPr !== undefined) break
  }
  const leading = txBody.children.filter((node): node is XmlElementNode => (
    node.type === 'element' && localName(node.name) !== 'p' && localName(node.name) !== 'extLst'
  ))
  const trailing = txBody.children.filter((node): node is XmlElementNode => (
    node.type === 'element' && localName(node.name) === 'extLst'
  ))
  if (!leading.some(child => localName(child.name) === 'bodyPr')) {
    leading.unshift(el('a:bodyPr'))
  }
  const newParagraphs = buildPptxParagraphs(text, options, basePPr, baseRPr, baseEndParaRPr)
  txBody.children.splice(0, txBody.children.length, ...leading, ...newParagraphs, ...trailing)
}

function buildPptxParagraphs(
  text: string,
  options: { readonly runs?: readonly PptxTextRun[]; readonly align?: PptxShapeElement['align'] },
  basePPr: XmlElementNode | undefined,
  baseRPr: XmlElementNode | undefined,
  baseEndParaRPr: XmlElementNode | undefined,
): XmlElementNode[] {
  const normalized = text.replace(/\r\n?/gu, '\n')
  const lines = normalized.split('\n')
  const runs = options.runs ?? []
  const runsJoin = runs.map(run => run.text).join('')
  if (lines.length === 1 && runs.length > 0 && runsJoin === normalized) {
    return [buildPptxParagraph(runs, options.align, basePPr, baseRPr, baseEndParaRPr)]
  }
  if (normalized.length === 0) {
    return [buildPptxParagraph([], options.align, basePPr, baseRPr, baseEndParaRPr)]
  }
  const firstRun = runs[0]
  return lines.map(line => {
    const lineRuns: PptxTextRun[] = line.length === 0
      ? []
      : [{
          text: line,
          ...(firstRun?.bold !== undefined ? { bold: firstRun.bold } : {}),
          ...(firstRun?.italic !== undefined ? { italic: firstRun.italic } : {}),
          ...(firstRun?.color !== undefined ? { color: firstRun.color } : {}),
          ...(firstRun?.fontSizePt !== undefined ? { fontSizePt: firstRun.fontSizePt } : {}),
        }]
    return buildPptxParagraph(lineRuns, options.align, basePPr, baseRPr, baseEndParaRPr)
  })
}

function buildPptxParagraph(
  runs: readonly PptxTextRun[],
  align: PptxShapeElement['align'] | undefined,
  basePPr: XmlElementNode | undefined,
  baseRPr: XmlElementNode | undefined,
  baseEndParaRPr: XmlElementNode | undefined,
): XmlElementNode {
  const children: XmlNode[] = []
  let pPr: XmlElementNode | undefined
  if (basePPr !== undefined) pPr = cloneXmlNode(basePPr)
  if (align !== undefined) {
    if (pPr === undefined) pPr = el('a:pPr', {})
    pPr.attrs.algn = align === 'center' ? 'ctr' : align === 'right' ? 'r' : 'l'
  }
  if (pPr !== undefined) children.push(pPr)
  for (const run of runs) {
    if (run.text.length === 0) continue
    const rPr = buildPptxRunProperties(baseRPr, run)
    const tAttrs: Record<string, string> = /^\s|\s$/u.test(run.text) ? { 'xml:space': 'preserve' } : {}
    const tNode = el('a:t', tAttrs, [{ type: 'text', text: run.text }])
    const rChildren: XmlNode[] = []
    if (rPr !== undefined) rChildren.push(rPr)
    rChildren.push(tNode)
    children.push(el('a:r', {}, rChildren))
  }
  if (runs.every(run => run.text.length === 0)) {
    children.push(baseEndParaRPr !== undefined ? cloneXmlNode(baseEndParaRPr) : el('a:endParaRPr'))
  }
  return el('a:p', {}, children)
}

function buildPptxRunProperties(
  baseRPr: XmlElementNode | undefined,
  run: PptxTextRun,
): XmlElementNode | undefined {
  const hasOverride = run.bold !== undefined
    || run.italic !== undefined
    || run.color !== undefined
    || run.fontSizePt !== undefined
  if (!hasOverride) return baseRPr === undefined ? undefined : cloneXmlNode(baseRPr)
  const rPr = baseRPr === undefined ? el('a:rPr', {}) : cloneXmlNode(baseRPr)
  if (run.bold !== undefined) rPr.attrs.b = run.bold ? '1' : '0'
  if (run.italic !== undefined) rPr.attrs.i = run.italic ? '1' : '0'
  if (run.fontSizePt !== undefined && Number.isFinite(run.fontSizePt)) {
    rPr.attrs.sz = String(Math.max(100, Math.round(run.fontSizePt * 100)))
  }
  if (run.color !== undefined) applySolidFillColor(rPr, run.color)
  return rPr
}

function applySolidFillColor(rPr: XmlElementNode, color: string): void {
  const fillNames = new Set(['noFill', 'solidFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill'])
  const kept = rPr.children.filter(node => !(node.type === 'element' && fillNames.has(localName(node.name))))
  const solid = el('a:solidFill', {}, [el('a:srgbClr', { val: stripHashColor(color) })])
  let insertIndex = 0
  while (
    insertIndex < kept.length
    && kept[insertIndex]?.type === 'element'
    && localName((kept[insertIndex] as XmlElementNode).name) === 'ln'
  ) {
    insertIndex += 1
  }
  kept.splice(insertIndex, 0, solid)
  rPr.children.splice(0, rPr.children.length, ...kept)
}

function applyComments(entries: Record<string, Uint8Array>, model: PptxPresentationModel): void {
  const commentsBySlideId = new Map<string, OfficeComment[]>()
  const slideIds = new Set(model.slides.map(slide => slide.id))
  const firstSlideId = model.slides[0]?.id
  for (const comment of model.comments) {
    let slideId: string | undefined
    if (comment.anchorRef.startsWith('slide:')) {
      const parsed = comment.anchorRef.slice('slide:'.length)
      if (slideIds.has(parsed)) slideId = parsed
    }
    if (slideId === undefined) slideId = firstSlideId
    if (slideId === undefined) continue
    const list = commentsBySlideId.get(slideId)
    if (list === undefined) commentsBySlideId.set(slideId, [comment])
    else list.push(comment)
  }

  const authorsXml = getArchiveXml(entries, COMMENT_AUTHORS_PART)
  const authorEntries = parseAuthorEntries(authorsXml)
  const authorIdByName = new Map<string, number>()
  for (const entry of authorEntries) {
    if (!authorIdByName.has(entry.name)) authorIdByName.set(entry.name, entry.id)
  }
  let nextAuthorId = authorEntries.reduce((max, entry) => Math.max(max, entry.id), -1) + 1
  const ensureAuthor = (name: string): number => {
    const existing = authorIdByName.get(name)
    if (existing !== undefined) return existing
    const id = nextAuthorId
    nextAuthorId += 1
    authorEntries.push({ id, name, initials: deriveInitials(name) })
    authorIdByName.set(name, id)
    return id
  }

  const existingCommentNumbers = new Set<number>()
  for (const path of Object.keys(entries)) {
    const match = /^ppt\/comments\/comment(\d+)\.xml$/iu.exec(path)
    if (match !== null) existingCommentNumbers.add(Number.parseInt(match[1]!, 10))
  }
  let nextCommentNumber = existingCommentNumbers.size === 0
    ? 1
    : Math.max(...existingCommentNumbers) + 1

  const overrides: { partName: string; contentType: string }[] = []
  let wroteAnyComment = false

  for (const slide of model.slides) {
    const slideComments = commentsBySlideId.get(slide.id)
    if (slideComments === undefined || slideComments.length === 0) continue

    const slideRelsPath = relsPathForPart(slide.slidePath)
    const slideRelsXml = getArchiveXml(entries, slideRelsPath)
    const slideRels = parseRelationships(slideRelsXml)
    const existingRel = slideRels.find(rel => rel.type.endsWith('/comments') && rel.targetMode !== 'External')
    let commentPath: string
    if (existingRel !== undefined) {
      commentPath = resolvePartPath(slide.slidePath, existingRel.target)
    } else {
      while (existingCommentNumbers.has(nextCommentNumber) || getArchiveEntry(entries, `ppt/comments/comment${nextCommentNumber}.xml`) !== undefined) {
        nextCommentNumber += 1
      }
      commentPath = `ppt/comments/comment${nextCommentNumber}.xml`
      existingCommentNumbers.add(nextCommentNumber)
      nextCommentNumber += 1
      const target = relativePartTarget(slide.slidePath, commentPath)
      const updated = upsertRelationshipXml(slideRelsXml, {
        type: COMMENTS_REL_TYPE,
        target,
      })
      entries[slideRelsPath] = encodeXmlText(updated.xml)
    }

    const usedIdx = new Set<number>()
    const writeEntries: CommentWriteEntry[] = []
    for (const comment of slideComments) {
      const idx = assignCommentIdx(comment.id, usedIdx)
      usedIdx.add(idx)
      const author = comment.author === '' ? 'Unknown' : comment.author
      const authorId = ensureAuthor(author)
      writeEntries.push({ comment, authorId, idx })
    }
    entries[commentPath] = encodeXmlText(buildSlideCommentsXml(writeEntries))
    overrides.push({ partName: `/${commentPath}`, contentType: COMMENTS_CONTENT_TYPE })
    wroteAnyComment = true
  }

  if (!wroteAnyComment) return

  entries[COMMENT_AUTHORS_PART] = encodeXmlText(buildCommentAuthorsXml(authorEntries))
  overrides.push({ partName: `/${COMMENT_AUTHORS_PART}`, contentType: COMMENT_AUTHORS_CONTENT_TYPE })

  const presentationRelsXml = getArchiveXml(entries, PRESENTATION_RELS_PART)
  const updatedPresentationRels = upsertRelationshipXml(presentationRelsXml, {
    id: 'rIdCommentAuthors',
    type: COMMENT_AUTHORS_REL_TYPE,
    target: 'commentAuthors.xml',
  })
  entries[PRESENTATION_RELS_PART] = encodeXmlText(updatedPresentationRels.xml)

  const contentTypesXml = getArchiveXml(entries, '[Content_Types].xml')
  const updatedContentTypes = updateContentTypesXml(
    contentTypesXml,
    overrides,
    [
      { extension: 'rels', contentType: RELS_CONTENT_TYPE },
      { extension: 'xml', contentType: 'application/xml' },
    ],
  )
  entries['[Content_Types].xml'] = encodeXmlText(updatedContentTypes)
}

function assignCommentIdx(id: string, used: ReadonlySet<number>): number {
  if (/^\d+$/u.test(id)) {
    const parsed = Number.parseInt(id, 10)
    if (Number.isSafeInteger(parsed) && !used.has(parsed)) return parsed
  }
  let next = 1
  while (used.has(next)) next += 1
  return next
}

function buildSlideCommentsXml(entries: readonly CommentWriteEntry[]): string {
  const commentsXml = entries.map(({ comment, authorId, idx }) => {
    const date = comment.date === '' ? new Date().toISOString() : comment.date
    const pos = comment.x !== undefined || comment.y !== undefined
      ? `<p:pos x="${encodeCommentPosition(comment.x ?? 0)}" y="${encodeCommentPosition(comment.y ?? 0)}"/>`
      : ''
    return `<p:cm authorId="${authorId}" dt="${escapeXmlAttr(date)}" idx="${idx}">`
      + `${pos}<p:text>${escapeXmlText(comment.text)}</p:text></p:cm>`
  }).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
    + `<p:cmLst xmlns:p="${PRESENTATIONML_NS}" xmlns:a="${DRAWINGML_NS}">${commentsXml}</p:cmLst>`
}

function buildCommentAuthorsXml(entries: readonly AuthorEntry[]): string {
  const authorsXml = entries.map(entry => (
    `<p:cmAuthor id="${entry.id}" name="${escapeXmlAttr(entry.name)}" initials="${escapeXmlAttr(entry.initials)}"`
    + ` lastIdx="0" clrIdx="${Math.abs(entry.id) % 7}"/>`
  )).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
    + `<p:cmAuthorLst xmlns:p="${PRESENTATIONML_NS}">${authorsXml}</p:cmAuthorLst>`
}
