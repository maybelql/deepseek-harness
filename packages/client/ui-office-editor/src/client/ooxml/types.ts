export interface OfficeComment {
  readonly id: string
  readonly author: string
  readonly date: string
  readonly text: string
  readonly anchorLabel: string
  readonly anchorRef: string
  readonly quote?: string
  readonly resolved?: boolean
  readonly x?: number
  readonly y?: number
}

export interface DocxRun {
  readonly text: string
  readonly bold?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
  readonly strike?: boolean
  readonly color?: string
  readonly fontSizePt?: number
}

export interface DocxImageRef {
  readonly rId: string
  readonly dataUrl: string
  readonly alt?: string
  readonly widthPx?: number
  readonly heightPx?: number
}

export interface DocxParagraphBlock {
  readonly kind: 'paragraph'
  readonly id: string
  readonly index: number
  readonly style?: 'normal' | 'h1' | 'h2' | 'h3' | 'h4' | 'quote' | 'list'
  readonly align?: 'left' | 'center' | 'right' | 'justify'
  readonly text: string
  readonly runs: readonly DocxRun[]
  readonly images?: readonly DocxImageRef[]
  readonly commentIds: readonly string[]
}

export interface DocxTableCell {
  readonly id: string
  readonly text: string
  readonly bold?: boolean
}

export interface DocxTableBlock {
  readonly kind: 'table'
  readonly id: string
  readonly index: number
  readonly rows: readonly (readonly DocxTableCell[])[]
}

export type DocxBlock = DocxParagraphBlock | DocxTableBlock

export interface DocxDocumentModel {
  readonly format: 'docx'
  readonly blocks: readonly DocxBlock[]
  readonly comments: readonly OfficeComment[]
  /** Retained original ZIP entries for surgical round-trip save. */
  readonly archive: Readonly<Record<string, Uint8Array>>
}

export interface PptxTextRun {
  readonly text: string
  readonly bold?: boolean
  readonly italic?: boolean
  readonly color?: string
  readonly fontSizePt?: number
}

export interface PptxShapeElement {
  readonly kind: 'shape'
  readonly id: string
  readonly name: string
  readonly xPct: number
  readonly yPct: number
  readonly wPct: number
  readonly hPct: number
  readonly fillColor?: string
  readonly text: string
  readonly runs: readonly PptxTextRun[]
  readonly align?: 'left' | 'center' | 'right'
  readonly isTitle?: boolean
}

export interface PptxImageElement {
  readonly kind: 'image'
  readonly id: string
  readonly xPct: number
  readonly yPct: number
  readonly wPct: number
  readonly hPct: number
  readonly dataUrl: string
  readonly alt?: string
}

export interface PptxTableElement {
  readonly kind: 'table'
  readonly id: string
  readonly xPct: number
  readonly yPct: number
  readonly wPct: number
  readonly hPct: number
  readonly rows: readonly (readonly string[])[]
}

export type PptxElement = PptxShapeElement | PptxImageElement | PptxTableElement

export interface PptxSlide {
  readonly id: string
  readonly slideNumber: number
  readonly slidePath: string
  readonly backgroundColor?: string
  readonly elements: readonly PptxElement[]
  readonly notes: string
  readonly notesPath?: string
}

export interface PptxPresentationModel {
  readonly format: 'pptx'
  readonly slideWidthEmu: number
  readonly slideHeightEmu: number
  readonly slides: readonly PptxSlide[]
  readonly comments: readonly OfficeComment[]
  /** Retained original ZIP entries for surgical round-trip save. */
  readonly archive: Readonly<Record<string, Uint8Array>>
}
