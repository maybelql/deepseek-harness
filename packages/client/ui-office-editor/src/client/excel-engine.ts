/** ExcelJS-backed parsing and save-back between XLSX packages and FortuneSheet sheets. */
import ExcelJS, { type BorderStyle, type Cell as ExcelCell, type Color } from 'exceljs'
import type { Cell as FortuneCell, Sheet as FortuneSheet, SheetConfig } from '@fortune-sheet/core'
import { XMLParser } from 'fast-xml-parser'
import type { OfficeComment } from './ooxml/index.ts'

/** Parsed workbook state consumed by the Excel editor view. */
export interface ExcelWorkbookModel {
  readonly format: 'xlsx'
  readonly sheets: FortuneSheet[]
  readonly comments: readonly OfficeComment[]
}

/** Parsed cell anchor: `SheetName!B3`, with 0-based coordinates. */
export interface ParsedCellAnchor {
  readonly sheetName: string
  readonly address: string
  readonly row: number
  readonly column: number
}

const BORDER_CODES: Record<BorderStyle, number> = {
  thin: 1, hair: 2, dotted: 3, dashed: 4, dashDot: 5, dashDotDot: 6,
  double: 7, medium: 8, mediumDashed: 9, mediumDashDot: 10,
  mediumDashDotDot: 11, slantDashDot: 12, thick: 13,
}
const THEME_SLOTS = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']

/**
 * Parse an XLSX archive into FortuneSheet sheets, styles, merges, and cell comments.
 * @param bytes - complete workbook bytes.
 * @returns editable sheets plus unified comments anchored as `SheetName!A1`.
 * @throws when the archive cannot be parsed or contains no worksheets.
 */
export async function parseXlsx(bytes: Uint8Array): Promise<ExcelWorkbookModel> {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(toLoadInput(bytes) as never)
  if (workbook.worksheets.length === 0) throw new Error('xlsx: no worksheets')
  const theme = themeColors(workbook)
  const sheets: FortuneSheet[] = []
  const comments: OfficeComment[] = []
  let activeFound = false
  workbook.worksheets.forEach((worksheet, order) => {
    const config = { merge: {}, rowlen: {}, columnlen: {}, rowhidden: {}, colhidden: {} } as {
      merge: NonNullable<SheetConfig['merge']>
      rowlen: NonNullable<SheetConfig['rowlen']>
      columnlen: NonNullable<SheetConfig['columnlen']>
      rowhidden: NonNullable<SheetConfig['rowhidden']>
      colhidden: NonNullable<SheetConfig['colhidden']>
    }
    const borderInfo: NonNullable<SheetConfig['borderInfo']> = []
    const mergeRanges: { r: number; c: number; rs: number; cs: number }[] = []
    let maxRow = 1
    let maxCol = 1
    for (const range of worksheet.model.merges ?? []) {
      const [start, end] = range.split(':')
      if (start === undefined || end === undefined) continue
      const first = worksheet.getCell(start)
      const last = worksheet.getCell(end)
      const firstRow = Number(first.row)
      const firstCol = Number(first.col)
      const lastRow = Number(last.row)
      const lastCol = Number(last.col)
      const merge = {
        r: firstRow - 1, c: firstCol - 1,
        rs: lastRow - firstRow + 1, cs: lastCol - firstCol + 1,
      }
      config.merge[`${merge.r}_${merge.c}`] = merge
      mergeRanges.push(merge)
      maxRow = Math.max(maxRow, merge.r + merge.rs)
      maxCol = Math.max(maxCol, merge.c + merge.cs)
    }
    const columns = worksheet.columns as ExcelJS.Column[] | null
    ;(columns ?? []).forEach((column, index) => {
      if (column.width !== undefined) config.columnlen[index] = columnPixels(column.width)
      if (column.hidden) config.colhidden[index] = 0
    })
    const celldata: NonNullable<FortuneSheet['celldata']> = []
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      const r = row.number - 1
      maxRow = Math.max(maxRow, row.number)
      if (row.height !== undefined) config.rowlen[r] = row.height * 96 / 72
      if (row.hidden) config.rowhidden[r] = 0
      row.eachCell({ includeEmpty: false }, (cell) => {
        const c = Number(cell.col) - 1
        maxCol = Math.max(maxCol, c + 1)
        const value = convertCell(cell, theme)
        if (cell.isMerged) {
          const masterRow = Number(cell.master.row) - 1
          const masterCol = Number(cell.master.col) - 1
          const merge = mergeRanges.find(item => item.r === masterRow && item.c === masterCol)
          if (merge !== undefined) {
            value.mc = merge
            if (cell.address !== cell.master.address) {
              delete value.v
              delete value.m
              delete value.f
            }
          }
        }
        const border = borderInfoFor(cell, r, c, theme)
        if (border !== undefined) borderInfo.push({ rangeType: 'cell', value: border })
        const note = noteText(cell.note)
        const display = cellDisplay(cell)
        if (note.trim() !== '') {
          value.ps = { left: null, top: null, width: 200, height: 120, value: note, isShow: false }
          comments.push({
            id: `xlsx-${String(worksheet.id)}-${cell.address}-${String(comments.length)}`,
            author: 'Excel',
            date: new Date().toISOString(),
            text: note,
            anchorLabel: `${worksheet.name}!${cell.address}`,
            anchorRef: `${worksheet.name}!${cell.address}`,
            ...(display === '' ? {} : { quote: display }),
          })
        }
        celldata.push({ r, c, v: value })
      })
    })
    const visible = worksheet.state !== 'hidden' && worksheet.state !== 'veryHidden'
    const status = visible && !activeFound ? 1 : 0
    activeFound ||= visible
    const rows = Math.max(maxRow, 40)
    const cols = Math.max(maxCol, 16)
    const view = (worksheet.views as ExcelJS.WorksheetView[] | null)?.[0]
    const sheet: FortuneSheet = {
      id: String(worksheet.id),
      name: worksheet.name,
      order,
      status,
      hide: visible ? 0 : 1,
      row: rows,
      column: cols,
      config: { ...config, borderInfo },
      celldata,
      showGridLines: view?.showGridLines !== false,
      defaultRowHeight: (worksheet.properties.defaultRowHeight ?? 15) * 96 / 72,
      defaultColWidth: columnPixels(worksheet.properties.defaultColWidth ?? 8.43),
      luckysheet_select_save: [{ row: [0, 0], column: [0, 0], row_focus: 0, column_focus: 0 }],
    }
    sheets.push(sheet)
  })
  return { format: 'xlsx', sheets, comments }
}

/**
 * Write edited FortuneSheet sheets and comments back into the original XLSX package.
 * @param originalBytes - bytes the workbook was opened with, retaining untouched parts and styling.
 * @param sheets - current FortuneSheet sheet state with values, formulas, and merges.
 * @param comments - current unified comments written as native Excel cell notes.
 * @returns the updated XLSX bytes.
 */
export async function saveXlsx(
  originalBytes: Uint8Array,
  sheets: readonly FortuneSheet[],
  comments: readonly OfficeComment[],
): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(toLoadInput(originalBytes) as never)
  const byId = new Map<string, ExcelJS.Worksheet>()
  const byName = new Map<string, ExcelJS.Worksheet>()
  for (const worksheet of workbook.worksheets) {
    byId.set(String(worksheet.id), worksheet)
    byName.set(worksheet.name.toLowerCase(), worksheet)
  }
  const matched = new Set<ExcelJS.Worksheet>()
  for (const sheet of sheets) {
    const existing = (sheet.id === undefined ? undefined : byId.get(sheet.id)) ?? byName.get(sheet.name.toLowerCase())
    const target = existing ?? workbook.addWorksheet(sheet.name)
    matched.add(target)
    if (target.name !== sheet.name) {
      try {
        target.name = sheet.name
      } catch (error) {
        // An invalid worksheet name keeps the previous name rather than failing the whole save.
        void error
      }
    }
    applySheet(target, sheet)
  }
  for (const worksheet of [...workbook.worksheets]) {
    if (!matched.has(worksheet)) workbook.removeWorksheet(worksheet.id)
  }
  applyComments(workbook, comments)
  const output = await workbook.xlsx.writeBuffer()
  return new Uint8Array(output)
}

/**
 * Parse a `SheetName!B3` anchor reference with quoted sheet-name support.
 * @param anchorRef - comment anchor reference.
 * @returns sheet name, cell address, and 0-based row/column, or null when malformed.
 */
export function parseCellAnchorRef(anchorRef: string): ParsedCellAnchor | null {
  const bang = anchorRef.lastIndexOf('!')
  if (bang <= 0) return null
  let sheetName = anchorRef.slice(0, bang)
  if (sheetName.startsWith("'") && sheetName.endsWith("'")) {
    sheetName = sheetName.slice(1, -1).replaceAll("''", "'")
  }
  const address = anchorRef.slice(bang + 1).replaceAll('$', '').toUpperCase()
  const match = /^([A-Z]{1,3})([1-9]\d*)$/u.exec(address)
  if (match === null) return null
  const letters = match[1] ?? ''
  const rowNumber = Number(match[2])
  let column = 0
  for (const char of letters) column = column * 26 + (char.charCodeAt(0) - 64)
  return { sheetName, address, row: rowNumber - 1, column: column - 1 }
}

/**
 * Convert a 0-based column index to spreadsheet letters.
 * @param index - 0-based column.
 * @returns column label such as `A` or `AB`.
 */
export function columnName(index: number): string {
  let value = Math.max(0, Math.floor(index)) + 1
  let name = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    value = Math.floor((value - 1) / 26)
  }
  return name
}

function toLoadInput(bytes: Uint8Array): Uint8Array {
  return bytes.slice()
}

function columnPixels(width: number): number {
  return Math.floor(width < 1 ? width * 12 : width * 7 + 5)
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

function themeColors(workbook: ExcelJS.Workbook): readonly (string | undefined)[] {
  const themes: unknown = workbook.model.themes
  const xml = record(themes).theme1
  if (typeof xml !== 'string') return []
  let parsed: unknown
  const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, processEntities: false })
  try {
    parsed = parser.parse(xml)
  } catch (error) {
    void error
    return []
  }
  const scheme = record(record(record(record(parsed).theme).themeElements).clrScheme)
  return THEME_SLOTS.map((name) => {
    const entry = record(scheme[name])
    const srgb = record(entry.srgbClr)['@_val']
    const sys = record(entry.sysClr)['@_lastClr']
    return typeof srgb === 'string' ? srgb : typeof sys === 'string' ? sys : undefined
  })
}

function colorHex(color: Partial<Color> | undefined, theme: readonly (string | undefined)[]): string | undefined {
  if (color === undefined) return undefined
  const rgb = color.argb?.slice(-6) ?? (color.theme === undefined ? undefined : theme[color.theme])
  if (rgb === undefined || !/^[\da-f]{6}$/iu.test(rgb)) return undefined
  const tint: unknown = Reflect.get(color, 'tint')
  if (typeof tint !== 'number' || tint === 0) return `#${rgb.toUpperCase()}`
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(rgb.slice(offset, offset + 2), 16)
    const value = tint < 0 ? channel * (1 + tint) : channel * (1 - tint) + 255 * tint
    return Math.round(Math.max(0, Math.min(255, value))).toString(16).padStart(2, '0')
  })
  return `#${channels.join('').toUpperCase()}`
}

function fontStyle(font: Partial<ExcelJS.Font> | undefined, theme: readonly (string | undefined)[]): Partial<FortuneCell> {
  if (font === undefined) return {}
  const style: Partial<FortuneCell> = {}
  if (font.bold === true) style.bl = 1
  if (font.italic === true) style.it = 1
  if (font.strike === true) style.cl = 1
  if (font.underline !== undefined && font.underline !== false && font.underline !== 'none') style.un = 1
  if (font.name !== undefined) style.ff = font.name
  if (font.size !== undefined) style.fs = font.size
  const color = colorHex(font.color, theme)
  if (color !== undefined) style.fc = color
  return style
}

function convertCell(cell: ExcelCell, theme: readonly (string | undefined)[]): FortuneCell {
  const result: FortuneCell = fontStyle(cell.font, theme)
  const fill = cell.fill
  if (fill?.type === 'pattern' && fill.pattern === 'solid') {
    const bg = colorHex(fill.fgColor, theme)
    if (bg !== undefined) result.bg = bg
  }
  const alignment = cell.alignment
  if (alignment !== undefined) {
    if (alignment.horizontal !== undefined) {
      result.ht = alignment.horizontal === 'center' ? 0 : alignment.horizontal === 'right' ? 2 : 1
    }
    if (alignment.vertical !== undefined) result.vt = alignment.vertical === 'top' ? 1 : alignment.vertical === 'middle' ? 0 : 2
    if (alignment.wrapText === true) result.tb = '2'
  }
  const formula = cell.formula
  if (formula !== undefined && formula !== '') {
    result.f = formula.startsWith('=') ? formula : `=${formula}`
    const cached = cell.result
    if (cached instanceof Date) result.v = dateSerial(cached)
    else if (typeof cached === 'string' || typeof cached === 'number' || typeof cached === 'boolean') result.v = cached
  } else {
    const value = cell.value
    if (value instanceof Date) {
      result.v = dateSerial(value)
    } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      result.v = value
    } else if (typeof value === 'object' && value !== null) {
      const rich = richTextOf(value)
      if (rich !== undefined) {
        result.ct = { t: 'inlineStr', s: rich.map(run => ({ v: run.text, ...fontStyle(run.font, theme) })) }
        result.v = rich.map(run => run.text).join('')
      } else {
        const text: unknown = Reflect.get(value, 'text')
        if (typeof text === 'string') result.v = text
      }
    }
  }
  const numFmt = cell.numFmt ?? 'General'
  const type = typeof result.v === 'number' ? 'n' : typeof result.v === 'boolean' ? 'b' : 's'
  result.ct = { ...(result.ct ?? {}), fa: numFmt, t: result.ct?.t ?? type }
  const display = cellDisplay(cell)
  result.m = display
  return result
}

function richTextOf(value: ExcelJS.CellValue): readonly { readonly text: string; readonly font?: Partial<ExcelJS.Font> }[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const rich: unknown = Reflect.get(value, 'richText')
  if (!Array.isArray(rich)) return undefined
  return rich.map((entry) => {
    const item = record(entry)
    const text = typeof item.text === 'string' ? item.text : String(item.text ?? '')
    const font = typeof item.font === 'object' && item.font !== null ? item.font as Partial<ExcelJS.Font> : undefined
    return font === undefined ? { text } : { text, font }
  })
}

function dateSerial(date: Date): number {
  return date.getTime() / 86_400_000 + 25569
}

function cellDisplay(cell: ExcelCell): string {
  try {
    return cell.text ?? ''
  } catch (error) {
    // ExcelJS cannot format some malformed cell values; the raw value still round-trips.
    void error
    return ''
  }
}

function borderInfoFor(
  cell: ExcelCell, r: number, c: number, theme: readonly (string | undefined)[],
): Record<string, unknown> | undefined {
  const border = cell.border as Partial<ExcelJS.Borders> | undefined
  if (border === undefined) return undefined
  const value: Record<string, unknown> = { row_index: r, col_index: c }
  let hasEdge = false
  for (const [side, key] of [['top', 't'], ['bottom', 'b'], ['left', 'l'], ['right', 'r']] as const) {
    const edge = border[side]
    if (edge?.style === undefined) continue
    hasEdge = true
    value[key] = { style: BORDER_CODES[edge.style], color: colorHex(edge.color, theme) ?? '#000000' }
  }
  return hasEdge ? value : undefined
}

function noteText(note: string | ExcelJS.Comment | undefined): string {
  if (typeof note === 'string') return note
  if (note === undefined || note === null) return ''
  const texts = note.texts
  if (!Array.isArray(texts)) return ''
  return texts.map(item => item.text ?? '').join('')
}

function fortuneCells(sheet: FortuneSheet): Map<string, FortuneCell> {
  const cells = new Map<string, FortuneCell>()
  const isMergeSlave = (cell: FortuneCell, r: number, c: number): boolean =>
    cell.mc !== undefined && (cell.mc.r !== r || cell.mc.c !== c)
  if (sheet.data !== undefined) {
    sheet.data.forEach((row, r) => {
      if (row === null || row === undefined) return
      row.forEach((cell, c) => {
        if (cell !== null && cell !== undefined && !isMergeSlave(cell, r, c)) cells.set(`${String(r)}:${String(c)}`, cell)
      })
    })
    return cells
  }
  for (const entry of sheet.celldata ?? []) {
    if (entry.v !== null && entry.v !== undefined && !isMergeSlave(entry.v, entry.r, entry.c)) {
      cells.set(`${String(entry.r)}:${String(entry.c)}`, entry.v)
    }
  }
  return cells
}

function applySheet(worksheet: ExcelJS.Worksheet, sheet: FortuneSheet): void {
  const cells = fortuneCells(sheet)
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      if (cell.isMerged && cell.address !== cell.master.address) return
      const key = `${String(row.number - 1)}:${String(Number(cell.col) - 1)}`
      if (!cells.has(key)) cell.value = null
    })
  })
  for (const [key, cell] of cells) {
    const separator = key.indexOf(':')
    const r = Number(key.slice(0, separator))
    const c = Number(key.slice(separator + 1))
    writeCell(worksheet.getCell(r + 1, c + 1), cell)
  }
}

function writeCell(cell: ExcelJS.Cell, value: FortuneCell): void {
  if (cell.isMerged && cell.address !== cell.master.address) return
  const formula = value.f
  if (typeof formula === 'string' && formula.trim() !== '') {
    const expression = formula.startsWith('=') ? formula.slice(1) : formula
    const result = value.v
    cell.value = result === undefined
      ? { formula: expression }
      : { formula: expression, result }
    return
  }
  const raw = value.v
  if (raw === undefined || raw === null) {
    if (typeof value.m === 'string' && value.m !== '') cell.value = value.m
    else cell.value = null
    return
  }
  cell.value = raw
}

function applyComments(workbook: ExcelJS.Workbook, comments: readonly OfficeComment[]): void {
  const desired = new Map<ExcelJS.Worksheet, Map<string, string>>()
  for (const comment of comments) {
    if (comment.text.trim() === '') continue
    const anchor = parseCellAnchorRef(comment.anchorRef)
    if (anchor === null) continue
    const worksheet = findWorksheet(workbook, anchor.sheetName)
    if (worksheet === undefined) continue
    let targets = desired.get(worksheet)
    if (targets === undefined) {
      targets = new Map()
      desired.set(worksheet, targets)
    }
    const existing = targets.get(anchor.address)
    targets.set(anchor.address, existing === undefined ? comment.text : `${existing}\n${comment.text}`)
  }
  for (const worksheet of workbook.worksheets) {
    const targets = desired.get(worksheet)
    worksheet.eachRow({ includeEmpty: true }, (row) => {
      row.eachCell({ includeEmpty: true }, (cell) => {
        const target = targets?.get(cell.address)
        if (target !== undefined) {
          if (noteText(cell.note) !== target) cell.note = target
        } else if (cell.note !== undefined) {
          clearNote(cell)
        }
      })
    })
    if (targets !== undefined) {
      for (const [address, text] of targets) {
        const cell = worksheet.getCell(address)
        if (noteText(cell.note) !== text) cell.note = text
      }
    }
  }
}

function findWorksheet(workbook: ExcelJS.Workbook, name: string): ExcelJS.Worksheet | undefined {
  const exact = workbook.worksheets.find(worksheet => worksheet.name === name)
  if (exact !== undefined) return exact
  const lower = name.toLowerCase()
  return workbook.worksheets.find(worksheet => worksheet.name.toLowerCase() === lower)
}

function clearNote(cell: ExcelCell): void {
  if (cell.note === undefined) return
  const value = cell.value
  Reflect.deleteProperty(cell, '_comment')
  if (value !== undefined) cell.value = value
}
