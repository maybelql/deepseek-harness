import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  parseDocx,
  parsePptx,
  saveDocx,
  savePptx,
  type DocxBlock,
  type DocxParagraphBlock,
  type DocxTableBlock,
  type OfficeComment,
  type PptxPresentationModel,
  type PptxShapeElement,
  type PptxSlide,
  type PptxTableElement,
} from '../src/client/ooxml/index.ts'
import { base64ToBytes } from '../src/client/ooxml/xml-utils.ts'

const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'

const PIXEL_PNG = base64ToBytes(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
)

function zipFiles(files: Record<string, string | Uint8Array>): Uint8Array {
  const entries: Record<string, Uint8Array> = {}
  for (const [path, content] of Object.entries(files)) {
    entries[path] = typeof content === 'string' ? strToU8(content) : content
  }
  return zipSync(entries, { level: 6 })
}

function buildDocxFixture(): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W_NS}" xmlns:r="${REL_NS}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="${A_NS}" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
<w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="FF0000"/><w:sz w:val="32"/></w:rPr><w:t>Original Title</w:t></w:r></w:p>
<w:p><w:commentRangeStart w:id="0"/><w:r><w:t xml:space="preserve">Hello world</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve"> italic</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>
<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr>
<w:tr><w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Cell A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Cell B1</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>Cell A2</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cell B2</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>Centered</w:t></w:r></w:p>
<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="952500" cy="952500"/><wp:docPr id="1" name="Picture 1" descr="Tiny pixel"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="Picture 1"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg1"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader1"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
</w:body>
</w:document>`

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>
</Types>`

  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdStyles" Type="${REL_NS}/styles" Target="styles.xml"/>
<Relationship Id="rIdHeader1" Type="${REL_NS}/header" Target="header1.xml"/>
<Relationship Id="rIdImg1" Type="${REL_NS}/image" Target="media/image1.png"/>
<Relationship Id="rIdComments" Type="${REL_NS}/comments" Target="comments.xml"/>
</Relationships>`

  const commentsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments xmlns:w="${W_NS}"><w:comment w:id="0" w:author="Reviewer" w:date="2025-05-06T07:08:09Z" w:initials="R"><w:p><w:r><w:t>Existing comment</w:t></w:r></w:p></w:comment></w:comments>`

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W_NS}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`

  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="${W_NS}"><w:p><w:r><w:t>Header text</w:t></w:r></w:p></w:hdr>`

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="word/document.xml"/>
</Relationships>`

  return zipFiles({
    '[Content_Types].xml': contentTypes,
    '_rels/.rels': rootRels,
    'word/document.xml': documentXml,
    'word/_rels/document.xml.rels': documentRels,
    'word/comments.xml': commentsXml,
    'word/styles.xml': stylesXml,
    'word/header1.xml': headerXml,
    'word/media/image1.png': PIXEL_PNG,
  })
}

function buildPptxFixture(): Uint8Array {
  const presentationXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="${A_NS}" xmlns:r="${REL_NS}" xmlns:p="${P_NS}">
<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster1"/></p:sldMasterIdLst>
<p:sldIdLst><p:sldId id="256" r:id="rIdSlide1"/><p:sldId id="257" r:id="rIdSlide2"/></p:sldIdLst>
<p:sldSz cx="9144000" cy="6858000" type="screen4x3"/>
<p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`

  const presentationRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdSlide1" Type="${REL_NS}/slide" Target="slides/slide1.xml"/>
<Relationship Id="rIdSlide2" Type="${REL_NS}/slide" Target="slides/slide2.xml"/>
<Relationship Id="rIdMaster1" Type="${REL_NS}/slideMaster" Target="slideMasters/slideMaster1.xml"/>
<Relationship Id="rIdAuthors" Type="${REL_NS}/commentAuthors" Target="commentAuthors.xml"/>
</Relationships>`

  const slide1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A_NS}" xmlns:r="${REL_NS}" xmlns:p="${P_NS}">
<p:cSld>
<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
<p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
<p:sp>
<p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
<p:spPr><a:xfrm><a:off x="914400" y="548640"/><a:ext cx="7315200" cy="1028700"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="3200" b="1"><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:rPr><a:t>Original Title</a:t></a:r></a:p></p:txBody>
</p:sp>
<p:sp>
<p:nvSpPr><p:cNvPr id="3" name="Content Placeholder 2"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
<p:spPr><a:xfrm><a:off x="914400" y="1828800"/><a:ext cx="7315200" cy="3657600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="F2F2F2"/></a:solidFill></p:spPr>
<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1800" i="1"/><a:t>Hello slide</a:t></a:r></a:p></p:txBody>
</p:sp>
<p:pic>
<p:nvPicPr><p:cNvPr id="4" name="Picture 2" descr="Logo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
<p:blipFill><a:blip r:embed="rIdImg1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
<p:spPr><a:xfrm><a:off x="1828800" y="914400"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
</p:pic>
<p:graphicFrame>
<p:nvGraphicFramePr><p:cNvPr id="5" name="Table 3"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>
<p:xfrm><a:off x="914400" y="914400"/><a:ext cx="3657600" cy="1371600"/></p:xfrm>
<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid><a:gridCol w="1828800"/><a:gridCol w="1828800"/></a:tblGrid>
<a:tr><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>A1</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>B1</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr>
<a:tr><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>A2</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>B2</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr>
</a:tbl></a:graphicData></a:graphic>
</p:graphicFrame>
</p:spTree>
</p:cSld>
<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`

  const slide1Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${REL_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
<Relationship Id="rId2" Type="${REL_NS}/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
<Relationship Id="rIdImg1" Type="${REL_NS}/image" Target="../media/image1.png"/>
</Relationships>`

  const slide2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A_NS}" xmlns:r="${REL_NS}" xmlns:p="${P_NS}">
<p:cSld><p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr/>
<p:sp>
<p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
<p:spPr><a:xfrm><a:off x="914400" y="548640"/><a:ext cx="7315200" cy="1028700"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Second Slide</a:t></a:r></a:p></p:txBody>
</p:sp>
</p:spTree></p:cSld>
</p:sld>`

  const slide2Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${REL_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
<Relationship Id="rId2" Type="${REL_NS}/comments" Target="../comments/comment1.xml"/>
</Relationships>`

  const notesSlideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="${A_NS}" xmlns:r="${REL_NS}" xmlns:p="${P_NS}">
<p:cSld><p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr/>
<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>
<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Initial notes</a:t></a:r></a:p></p:txBody></p:sp>
</p:spTree></p:cSld>
</p:notes>`

  const commentAuthorsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:cmAuthorLst xmlns:p="${P_NS}"><p:cmAuthor id="0" name="Bob" initials="B" lastIdx="0" clrIdx="0"/></p:cmAuthorLst>`

  const slide2CommentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:cmLst xmlns:p="${P_NS}" xmlns:a="${A_NS}"><p:cm authorId="0" dt="2025-01-01T00:00:00Z" idx="1"><p:pos x="30000" y="40000"/><p:text>Existing note</p:text></p:cm></p:cmLst>`

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>
<Override PartName="/ppt/commentAuthors.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml"/>
<Override PartName="/ppt/comments/comment1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.comments+xml"/>
<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
</Types>`

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`

  return zipFiles({
    '[Content_Types].xml': contentTypes,
    '_rels/.rels': rootRels,
    'ppt/presentation.xml': presentationXml,
    'ppt/_rels/presentation.xml.rels': presentationRels,
    'ppt/slides/slide1.xml': slide1Xml,
    'ppt/slides/_rels/slide1.xml.rels': slide1Rels,
    'ppt/slides/slide2.xml': slide2Xml,
    'ppt/slides/_rels/slide2.xml.rels': slide2Rels,
    'ppt/notesSlides/notesSlide1.xml': notesSlideXml,
    'ppt/commentAuthors.xml': commentAuthorsXml,
    'ppt/comments/comment1.xml': slide2CommentXml,
    'ppt/media/image1.png': PIXEL_PNG,
    'ppt/slideLayouts/slideLayout1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:sldLayout xmlns:p="${P_NS}" xmlns:a="${A_NS}"><p:cSld name="Title Only"/></p:sldLayout>`,
    'ppt/slideMasters/slideMaster1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:sldMaster xmlns:p="${P_NS}" xmlns:a="${A_NS}"><p:cSld name="Master"/></p:sldMaster>`,
    'ppt/theme/theme1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<a:theme xmlns:a="${A_NS}"><a:name val="Test Theme"/></a:theme>`,
  })
}

describe('OOXML DOCX engine', () => {
  it('parses, edits, saves and reparses a docx while preserving untouched archive entries', () => {
    const source = buildDocxFixture()
    const model = parseDocx(source)

    expect(model.format).toBe('docx')
    const heading = model.blocks[0] as DocxParagraphBlock
    expect(heading.kind).toBe('paragraph')
    expect(heading.style).toBe('h1')
    expect(heading.text).toBe('Original Title')
    expect(heading.runs[0]).toMatchObject({ text: 'Original Title', bold: true, color: '#FF0000', fontSizePt: 16 })

    const body = model.blocks[1] as DocxParagraphBlock
    expect(body.text).toBe('Hello world italic')
    expect(body.runs[1]).toMatchObject({ text: ' italic', italic: true })
    expect(body.commentIds).toEqual(['0'])

    const table = model.blocks[2] as DocxTableBlock
    expect(table.kind).toBe('table')
    expect(table.rows.map(row => row.map(cell => cell.text))).toEqual([
      ['Cell A1', 'Cell B1'],
      ['Cell A2', 'Cell B2'],
    ])
    expect(table.rows[0]![0]!.bold).toBe(true)

    const centered = model.blocks[3] as DocxParagraphBlock
    expect(centered.align).toBe('center')
    expect(centered.style).toBe('normal')

    const imageParagraph = model.blocks[4] as DocxParagraphBlock
    expect(imageParagraph.images).toHaveLength(1)
    expect(imageParagraph.images![0]!.rId).toBe('rIdImg1')
    expect(imageParagraph.images![0]!.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect(imageParagraph.images![0]!.alt).toBe('Tiny pixel')
    expect(imageParagraph.images![0]!.widthPx).toBe(100)

    expect(model.comments).toHaveLength(1)
    expect(model.comments[0]).toMatchObject({
      id: '0',
      author: 'Reviewer',
      text: 'Existing comment',
      anchorRef: `p:${body.id}`,
      anchorLabel: '? 2 ?',
      quote: 'Hello world italic',
    })

    const editedBlocks: DocxBlock[] = model.blocks.map(block => {
      if (block.kind === 'paragraph' && block.index === 0) {
        return {
          ...block,
          text: 'Edited Heading',
          style: 'h2',
          align: 'center',
          runs: [{ text: 'Edited Heading', bold: true, color: '#00AA00', fontSizePt: 18 }],
        }
      }
      if (block.kind === 'paragraph' && block.index === 1) {
        return {
          ...block,
          text: 'Updated body text',
          style: 'quote',
          align: 'right',
          runs: [{ text: 'Updated body text', italic: true }],
          commentIds: [...block.commentIds, '1'],
        }
      }
      if (block.kind === 'table') {
        return {
          ...block,
          rows: block.rows.map((row, r) => row.map((cell, c) => (
            r === 0 && c === 1 ? { ...cell, text: 'Updated B1', bold: true } : cell
          ))),
        }
      }
      if (block.kind === 'paragraph' && block.index === 3) {
        return { ...block, style: 'list' }
      }
      return block
    })
    const addedComment: OfficeComment = {
      id: '1',
      author: 'Alice',
      date: '2026-01-02T03:04:05Z',
      text: 'Please revise this',
      anchorLabel: '',
      anchorRef: 'p:p-1',
      quote: 'Updated body text',
      resolved: true,
    }
    const editedModel = {
      ...model,
      blocks: editedBlocks,
      comments: [...model.comments, addedComment],
    }

    const saved = saveDocx(editedModel)
    const savedEntries = unzipSync(saved)
    const originalEntries = unzipSync(source)
    expect(savedEntries['word/styles.xml']).toEqual(originalEntries['word/styles.xml'])
    expect(savedEntries['word/header1.xml']).toEqual(originalEntries['word/header1.xml'])
    expect(savedEntries['word/media/image1.png']).toEqual(originalEntries['word/media/image1.png'])

    const savedDocumentXml = strFromU8(savedEntries['word/document.xml']!)
    expect(savedDocumentXml).toContain('<w:pgSz w:w="12240" w:h="15840"/>')
    expect(savedDocumentXml).toContain('w:headerReference')
    expect(strFromU8(savedEntries['[Content_Types].xml']!)).toContain('/word/comments.xml')
    expect(strFromU8(savedEntries['[Content_Types].xml']!)).toContain('/word/numbering.xml')
    expect(strFromU8(savedEntries['word/_rels/document.xml.rels']!)).toContain('/relationships/comments')
    expect(strFromU8(savedEntries['word/_rels/document.xml.rels']!)).toContain('/relationships/numbering')
    expect(savedEntries['word/numbering.xml']).toBeDefined()
    expect(strFromU8(savedEntries['word/comments.xml']!)).toContain('Please revise this')

    const reparsed = parseDocx(saved)
    const newHeading = reparsed.blocks[0] as DocxParagraphBlock
    expect(newHeading.text).toBe('Edited Heading')
    expect(newHeading.style).toBe('h2')
    expect(newHeading.align).toBe('center')
    expect(newHeading.runs).toEqual([{ text: 'Edited Heading', bold: true, color: '#00AA00', fontSizePt: 18 }])

    const newBody = reparsed.blocks[1] as DocxParagraphBlock
    expect(newBody.text).toBe('Updated body text')
    expect(newBody.style).toBe('quote')
    expect(newBody.align).toBe('right')
    expect(newBody.runs).toEqual([{ text: 'Updated body text', italic: true }])
    expect(newBody.commentIds).toEqual(['0', '1'])

    const newTable = reparsed.blocks[2] as DocxTableBlock
    expect(newTable.rows[0]![1]!.text).toBe('Updated B1')
    expect(newTable.rows[0]![1]!.bold).toBe(true)
    expect(newTable.rows[1]![0]!.text).toBe('Cell A2')

    const newList = reparsed.blocks[3] as DocxParagraphBlock
    expect(newList.style).toBe('list')
    expect(newList.align).toBe('center')

    const newImage = reparsed.blocks[4] as DocxParagraphBlock
    expect(newImage.images).toHaveLength(1)
    expect(newImage.images![0]!.dataUrl.startsWith('data:image/png;base64,')).toBe(true)

    expect(reparsed.comments).toHaveLength(2)
    const alice = reparsed.comments.find(comment => comment.id === '1')
    expect(alice).toMatchObject({
      author: 'Alice',
      date: '2026-01-02T03:04:05Z',
      text: 'Please revise this',
      resolved: true,
      anchorRef: `p:${newBody.id}`,
      anchorLabel: '? 2 ?',
      quote: 'Updated body text',
    })
    const reviewer = reparsed.comments.find(comment => comment.id === '0')
    expect(reviewer).toMatchObject({
      author: 'Reviewer',
      text: 'Existing comment',
      anchorRef: `p:${newBody.id}`,
      anchorLabel: '? 2 ?',
      quote: 'Updated body text',
    })
  })

  it('creates comments part, relationship and content type from a minimal docx', () => {
    const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles xmlns:w="${W_NS}"/>`
    const source = zipFiles({
      '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
      '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="word/document.xml"/>
</Relationships>`,
      'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W_NS}"><w:body><w:p><w:r><w:t>Hello minimal</w:t></w:r></w:p></w:body></w:document>`,
      'word/styles.xml': styles,
    })
    const model = parseDocx(source)
    const paragraph = model.blocks[0] as DocxParagraphBlock
    expect(paragraph.text).toBe('Hello minimal')
    expect(paragraph.style).toBe('normal')

    const added: OfficeComment = {
      id: 'note-a',
      author: 'Min',
      date: '2026-02-03T04:05:06Z',
      text: 'Minimal comment',
      anchorLabel: '',
      anchorRef: `p:${paragraph.id}`,
    }
    const saved = saveDocx({
      ...model,
      blocks: model.blocks.map(block => (
        block.kind === 'paragraph' ? { ...block, commentIds: [added.id] } : block
      )),
      comments: [added],
    })
    const entries = unzipSync(saved)
    expect(entries['word/comments.xml']).toBeDefined()
    expect(entries['word/_rels/document.xml.rels']).toBeDefined()
    expect(strFromU8(entries['_rels/.rels'] ?? new Uint8Array())).toContain('officeDocument')
    expect(entries['word/styles.xml']).toEqual(strToU8(styles))

    const reparsed = parseDocx(saved)
    expect(reparsed.comments).toHaveLength(1)
    expect(reparsed.comments[0]).toMatchObject({
      author: 'Min',
      date: '2026-02-03T04:05:06Z',
      text: 'Minimal comment',
      anchorRef: 'p:p-0',
      anchorLabel: '? 1 ?',
    })
    expect(reparsed.comments[0]!.id).toMatch(/^\d+$/u)
  })
})

describe('OOXML PPTX engine', () => {
  it('parses, edits shapes/tables/notes, adds a native comment, saves and reparses a pptx', () => {
    const source = buildPptxFixture()
    const model = parsePptx(source)

    expect(model.format).toBe('pptx')
    expect(model.slideWidthEmu).toBe(9144000)
    expect(model.slideHeightEmu).toBe(6858000)
    expect(model.slides).toHaveLength(2)

    const slide1 = model.slides[0]!
    expect(slide1.slidePath).toBe('ppt/slides/slide1.xml')
    expect(slide1.notesPath).toBe('ppt/notesSlides/notesSlide1.xml')
    expect(slide1.notes).toBe('Initial notes')
    expect(slide1.backgroundColor).toBe('#FFFFFF')

    const title = slide1.elements.find(element => element.kind === 'shape' && element.id === '2') as PptxShapeElement
    expect(title.isTitle).toBe(true)
    expect(title.name).toBe('Title 1')
    expect(title.text).toBe('Original Title')
    expect(title.align).toBe('center')
    expect(title.xPct).toBe(10)
    expect(title.yPct).toBe(8)
    expect(title.wPct).toBe(80)
    expect(title.hPct).toBe(15)
    expect(title.runs).toEqual([{ text: 'Original Title', bold: true, color: '#112233', fontSizePt: 32 }])

    const body = slide1.elements.find(element => element.kind === 'shape' && element.id === '3') as PptxShapeElement
    expect(body.fillColor).toBe('#F2F2F2')
    expect(body.text).toBe('Hello slide')
    expect(body.runs).toEqual([{ text: 'Hello slide', italic: true, fontSizePt: 18 }])

    const image = slide1.elements.find(element => element.kind === 'image')
    expect(image).toMatchObject({ kind: 'image', id: '4', alt: 'Logo', xPct: 20, wPct: 10 })
    expect(image?.kind === 'image' && image.dataUrl.startsWith('data:image/png;base64,')).toBe(true)

    const table = slide1.elements.find(element => element.kind === 'table' && element.id === '5') as PptxTableElement
    expect(table.rows).toEqual([['A1', 'B1'], ['A2', 'B2']])
    expect(table.wPct).toBe(40)
    expect(table.hPct).toBe(20)

    const slide2 = model.slides[1]!
    const title2 = slide2.elements.find(element => element.kind === 'shape' && element.id === '2') as PptxShapeElement
    expect(title2.text).toBe('Second Slide')

    expect(model.comments).toHaveLength(1)
    expect(model.comments[0]).toMatchObject({
      id: '1',
      author: 'Bob',
      text: 'Existing note',
      anchorRef: `slide:${slide2.id}`,
      anchorLabel: '??? 2',
      x: 30,
      y: 40,
    })

    const editedElements = slide1.elements.map(element => {
      if (element.kind === 'shape' && element.id === '2') {
        return {
          ...element,
          text: 'Edited Title',
          runs: [{ text: 'Edited Title', bold: true, color: '#FF0000', fontSizePt: 28 }],
        }
      }
      if (element.kind === 'shape' && element.id === '3') {
        return { ...element, text: 'Updated body' }
      }
      if (element.kind === 'table' && element.id === '5') {
        return {
          ...element,
          rows: element.rows.map((row, r) => row.map((cell, c) => (r === 0 && c === 1 ? 'Updated B1' : cell))),
        }
      }
      return element
    })
    const editedSlide1: PptxSlide = {
      ...slide1,
      elements: editedElements,
      notes: 'Updated speaker notes\nSecond line',
    }
    const addedComment: OfficeComment = {
      id: '7',
      author: 'Alice',
      date: '2026-03-04T05:06:07Z',
      text: 'New comment on slide one',
      anchorLabel: '',
      anchorRef: `slide:${slide1.id}`,
      x: 50,
      y: 25,
    }
    const editedModel: PptxPresentationModel = {
      ...model,
      slides: [editedSlide1, slide2],
      comments: [...model.comments, addedComment],
    }

    const saved = savePptx(editedModel)
    const savedEntries = unzipSync(saved)
    const originalEntries = unzipSync(source)
    expect(savedEntries['ppt/theme/theme1.xml']).toEqual(originalEntries['ppt/theme/theme1.xml'])
    expect(savedEntries['ppt/slideLayouts/slideLayout1.xml']).toEqual(originalEntries['ppt/slideLayouts/slideLayout1.xml'])
    expect(savedEntries['ppt/slideMasters/slideMaster1.xml']).toEqual(originalEntries['ppt/slideMasters/slideMaster1.xml'])
    expect(savedEntries['ppt/slides/slide2.xml']).toEqual(originalEntries['ppt/slides/slide2.xml'])
    expect(savedEntries['ppt/media/image1.png']).toEqual(originalEntries['ppt/media/image1.png'])

    expect(savedEntries['ppt/comments/comment1.xml']).toBeDefined()
    expect(savedEntries['ppt/comments/comment2.xml']).toBeDefined()
    expect(savedEntries['ppt/commentAuthors.xml']).toBeDefined()
    const savedContentTypes = strFromU8(savedEntries['[Content_Types].xml']!)
    expect(savedContentTypes).toContain('/ppt/comments/comment1.xml')
    expect(savedContentTypes).toContain('/ppt/comments/comment2.xml')
    expect(savedContentTypes).toContain('/ppt/commentAuthors.xml')
    expect(strFromU8(savedEntries['ppt/_rels/presentation.xml.rels']!)).toContain('/relationships/commentAuthors')
    expect(strFromU8(savedEntries['ppt/slides/_rels/slide1.xml.rels']!)).toContain('/relationships/comments')
    expect(strFromU8(savedEntries['ppt/slides/_rels/slide1.xml.rels']!)).toContain('../comments/comment2.xml')
    expect(strFromU8(savedEntries['ppt/commentAuthors.xml']!)).toContain('Alice')

    const reparsed = parsePptx(saved)
    const reparsedSlide1 = reparsed.slides[0]!
    expect(reparsedSlide1.backgroundColor).toBe('#FFFFFF')
    expect(reparsedSlide1.notes).toBe('Updated speaker notes\nSecond line')
    expect(reparsedSlide1.notesPath).toBe('ppt/notesSlides/notesSlide1.xml')

    const reparsedTitle = reparsedSlide1.elements.find(element => element.kind === 'shape' && element.id === '2') as PptxShapeElement
    expect(reparsedTitle.text).toBe('Edited Title')
    expect(reparsedTitle.isTitle).toBe(true)
    expect(reparsedTitle.align).toBe('center')
    expect(reparsedTitle.xPct).toBe(10)
    expect(reparsedTitle.yPct).toBe(8)
    expect(reparsedTitle.wPct).toBe(80)
    expect(reparsedTitle.hPct).toBe(15)
    expect(reparsedTitle.runs).toEqual([{ text: 'Edited Title', bold: true, color: '#FF0000', fontSizePt: 28 }])

    const reparsedBody = reparsedSlide1.elements.find(element => element.kind === 'shape' && element.id === '3') as PptxShapeElement
    expect(reparsedBody.text).toBe('Updated body')
    expect(reparsedBody.fillColor).toBe('#F2F2F2')
    expect(reparsedBody.xPct).toBe(10)
    expect(reparsedBody.wPct).toBe(80)

    const reparsedImage = reparsedSlide1.elements.find(element => element.kind === 'image')
    expect(reparsedImage?.kind === 'image' && reparsedImage.dataUrl.startsWith('data:image/png;base64,')).toBe(true)

    const reparsedTable = reparsedSlide1.elements.find(element => element.kind === 'table' && element.id === '5') as PptxTableElement
    expect(reparsedTable.rows).toEqual([['A1', 'Updated B1'], ['A2', 'B2']])
    expect(reparsedTable.wPct).toBe(40)

    expect(reparsed.comments).toHaveLength(2)
    const alice = reparsed.comments.find(comment => comment.text === 'New comment on slide one')
    expect(alice).toMatchObject({
      id: '7',
      author: 'Alice',
      date: '2026-03-04T05:06:07Z',
      anchorRef: `slide:${reparsedSlide1.id}`,
      anchorLabel: '??? 1',
      x: 50,
      y: 25,
    })
    const bob = reparsed.comments.find(comment => comment.text === 'Existing note')
    expect(bob).toMatchObject({
      id: '1',
      author: 'Bob',
      anchorRef: `slide:${reparsed.slides[1]!.id}`,
      anchorLabel: '??? 2',
      x: 30,
      y: 40,
    })
  })

  it('creates comment authors, slide rels and slide comments from a minimal pptx', () => {
    const source = zipFiles({
      '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`,
      '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
      'ppt/presentation.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="${A_NS}" xmlns:r="${REL_NS}" xmlns:p="${P_NS}">
<p:sldIdLst><p:sldId id="256" r:id="rIdSlide1"/></p:sldIdLst>
<p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`,
      'ppt/_rels/presentation.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdSlide1" Type="${REL_NS}/slide" Target="slides/slide1.xml"/>
</Relationships>`,
      'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A_NS}" xmlns:r="${REL_NS}" xmlns:p="${P_NS}"><p:cSld><p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
<p:spPr><a:xfrm><a:off x="1219200" y="685800"/><a:ext cx="9753600" cy="1371600"/></a:xfrm></p:spPr>
<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Minimal Title</a:t></a:r></a:p></p:txBody></p:sp>
</p:spTree></p:cSld></p:sld>`,
    })
    const model = parsePptx(source)
    expect(model.slideWidthEmu).toBe(12192000)
    expect(model.slides).toHaveLength(1)
    const slide = model.slides[0]!
    expect(slide.slidePath).toBe('ppt/slides/slide1.xml')
    expect(slide.elements).toHaveLength(1)
    const title = slide.elements[0] as PptxShapeElement
    expect(title.text).toBe('Minimal Title')
    expect(title.xPct).toBe(10)
    expect(title.yPct).toBe(10)
    expect(title.wPct).toBe(80)
    expect(title.hPct).toBe(20)

    const added: OfficeComment = {
      id: 'comment-a',
      author: 'Min',
      date: '2026-02-03T04:05:06Z',
      text: 'Slide comment',
      anchorLabel: '',
      anchorRef: `slide:${slide.id}`,
      x: 25,
      y: 75,
    }
    const saved = savePptx({
      ...model,
      comments: [added],
    })
    const entries = unzipSync(saved)
    expect(entries['ppt/commentAuthors.xml']).toBeDefined()
    expect(entries['ppt/comments/comment1.xml']).toBeDefined()
    expect(entries['ppt/slides/_rels/slide1.xml.rels']).toBeDefined()
    expect(strFromU8(entries['[Content_Types].xml']!)).toContain('/ppt/comments/comment1.xml')
    expect(strFromU8(entries['ppt/_rels/presentation.xml.rels']!)).toContain('/relationships/commentAuthors')
    expect(strFromU8(entries['ppt/_rels/presentation.xml.rels']!)).toContain('slides/slide1.xml')

    const reparsed = parsePptx(saved)
    expect(reparsed.comments).toHaveLength(1)
    expect(reparsed.comments[0]).toMatchObject({
      author: 'Min',
      date: '2026-02-03T04:05:06Z',
      text: 'Slide comment',
      anchorRef: `slide:${reparsed.slides[0]!.id}`,
      anchorLabel: '??? 1',
      x: 25,
      y: 75,
    })
  })
})
