/** Editable FortuneSheet workbook surface scoped under the Office editor root. */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from 'react'
import { Workbook } from '@fortune-sheet/react'
import type { Hooks, Sheet } from '@fortune-sheet/core'
import fortuneCss from '@fortune-sheet/react/dist/index.css?inline'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { columnName, parseCellAnchorRef } from './excel-engine.ts'
import type { OfficeComment } from './ooxml/index.ts'
import type { CommentAnchor, FocusCommentRequest } from './types.ts'
import css from './ExcelEditorView.module.css'

const scopedStyles = `@scope ([data-office-excel-editor]) {\n${fortuneCss}\n}`

/** Props for the Excel view. */
export interface ExcelEditorViewProps {
  readonly t: TranslateNS<'officeEditor'>
  readonly sheets: readonly Sheet[]
  readonly comments: readonly OfficeComment[]
  readonly focusComment: FocusCommentRequest | null
  readonly onSheetsChange: (sheets: Sheet[], dirty: boolean) => void
  readonly onSelectAnchor: (anchor: CommentAnchor) => void
}

function initialSheetsOf(sheets: readonly Sheet[]): Sheet[] {
  if (typeof structuredClone === 'function') return [...structuredClone(sheets)]
  return sheets.map(sheet => ({ ...sheet }))
}

function primitiveText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/**
 * Host an editable FortuneSheet workbook with selection-to-anchor tracking.
 * @param props - initial sheets, comments for locating, and change callbacks.
 * @returns the isolated spreadsheet editor.
 */
export function ExcelEditorView(props: ExcelEditorViewProps): ReactNode {
  const { t, comments, focusComment } = props
  const [initialData] = useState<Sheet[]>(() => initialSheetsOf(props.sheets))
  const workbookRef = useRef<ComponentRef<typeof Workbook> | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const sheetsRef = useRef<Sheet[]>(initialData)
  const interactedRef = useRef(false)
  const callbacksRef = useRef({ onSheetsChange: props.onSheetsChange, onSelectAnchor: props.onSelectAnchor })
  callbacksRef.current = { onSheetsChange: props.onSheetsChange, onSelectAnchor: props.onSelectAnchor }
  const commentsRef = useRef(comments)
  commentsRef.current = comments
  const initialAnchorRef = useRef(false)

  useEffect(() => {
    if (initialAnchorRef.current) return
    const sheet = sheetsRef.current.find(item => item.status === 1) ?? sheetsRef.current[0]
    if (sheet === undefined) return
    initialAnchorRef.current = true
    callbacksRef.current.onSelectAnchor({ anchorRef: `${sheet.name}!A1`, anchorLabel: `${sheet.name}!A1` })
  }, [])

  const hooks = useMemo<Hooks>(() => ({
    afterSelectionChange: (sheetId, selection) => {
      const sheet = sheetsRef.current.find(item => item.id === sheetId) ?? sheetsRef.current[0]
      if (sheet === undefined) return
      const row = selection?.row_focus ?? selection?.row?.[0] ?? 0
      const column = selection?.column_focus ?? selection?.column?.[0] ?? 0
      const cellRef = `${sheet.name}!${columnName(column)}${row + 1}`
      let quote = primitiveText(workbookRef.current?.getCellValue(row, column, sheet.id === undefined ? undefined : { id: sheet.id }))
      if (quote === '') {
        const cell = sheet.data?.[row]?.[column]
        if (cell !== null && cell !== undefined) quote = primitiveText(cell.m ?? cell.v)
      }
      callbacksRef.current.onSelectAnchor({
        anchorRef: cellRef,
        anchorLabel: cellRef,
        ...(quote === '' ? {} : { quote }),
      })
    },
    afterUpdateCell: () => { interactedRef.current = true },
  }), [])

  const handleChange = useCallback((data: Sheet[]) => {
    sheetsRef.current = data
    callbacksRef.current.onSheetsChange(data, interactedRef.current)
  }, [])

  useEffect(() => {
    const element = containerRef.current
    if (element === null || typeof ResizeObserver === 'undefined') return
    // FortuneSheet measures its canvas on window resize, while pane resizing does not emit one.
    const observer = new ResizeObserver(() => { window.dispatchEvent(new Event('resize')) })
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [])

  useEffect(() => {
    if (focusComment === null) return
    const comment = commentsRef.current.find(item => item.id === focusComment.commentId)
    if (comment === undefined) return
    const anchor = parseCellAnchorRef(comment.anchorRef)
    if (anchor === null) return
    const lower = anchor.sheetName.toLowerCase()
    const sheet = sheetsRef.current.find(item => item.name.toLowerCase() === lower)
    const api = workbookRef.current
    if (sheet === undefined || api === null) return
    if (sheet.id !== undefined) api.activateSheet({ id: sheet.id })
    api.setSelection([{
      row: [anchor.row, anchor.row],
      column: [anchor.column, anchor.column],
    }], sheet.id === undefined ? undefined : { id: sheet.id })
    api.scroll({ targetRow: anchor.row, targetColumn: anchor.column })
    callbacksRef.current.onSelectAnchor({
      anchorRef: comment.anchorRef,
      anchorLabel: comment.anchorLabel,
      ...(comment.quote === undefined || comment.quote === '' ? {} : { quote: comment.quote }),
    })
  }, [focusComment])

  return (
    <section className={css.body} data-office-excel-editor aria-label={t('format.xlsx')}>
      <style>{scopedStyles}</style>
      <div
        ref={containerRef}
        className={css.workbook}
        onPointerDown={() => { interactedRef.current = true }}
        onKeyDown={() => { interactedRef.current = true }}>
        <Workbook
          ref={workbookRef}
          data={initialData}
          allowEdit
          showToolbar
          showFormulaBar
          showSheetTabs
          forceCalculation={false}
          hooks={hooks}
          onChange={handleChange}
        />
      </div>
    </section>
  )
}
