/** Paper-style Word editor with inline paragraph and table editing plus comment highlighting. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconListPenOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { EditableContent } from './EditableContent.tsx'
import { docxRunsHtml } from './rich-text.ts'
import type {
  DocxDocumentModel, DocxParagraphBlock, DocxRun, DocxTableBlock, OfficeComment,
} from './ooxml/index.ts'
import type { CommentAnchor, FocusCommentRequest } from './types.ts'
import css from './WordEditorView.module.css'

type ParagraphStyle = NonNullable<DocxParagraphBlock['style']>
type TextAlign = NonNullable<DocxParagraphBlock['align']>

/** Props for the Word view. */
export interface WordEditorViewProps {
  readonly t: TranslateNS<'officeEditor'>
  readonly model: DocxDocumentModel
  readonly comments: readonly OfficeComment[]
  readonly activeCommentId: string | null
  readonly focusComment: FocusCommentRequest | null
  readonly commentsOpen: boolean
  readonly onToggleComments: () => void
  readonly onModelChange: (model: DocxDocumentModel) => void
  readonly onSelectAnchor: (anchor: CommentAnchor) => void
  readonly onOpenComment: (commentId: string) => void
}

const STYLE_OPTIONS: readonly { readonly value: ParagraphStyle; readonly label: 'word.style.normal' | 'word.style.h1' | 'word.style.h2' | 'word.style.h3' }[] = [
  { value: 'normal', label: 'word.style.normal' },
  { value: 'h1', label: 'word.style.h1' },
  { value: 'h2', label: 'word.style.h2' },
  { value: 'h3', label: 'word.style.h3' },
]

const ALIGN_OPTIONS: readonly { readonly value: TextAlign; readonly label: 'word.align.left' | 'word.align.center' | 'word.align.right' }[] = [
  { value: 'left', label: 'word.align.left' },
  { value: 'center', label: 'word.align.center' },
  { value: 'right', label: 'word.align.right' },
]

function paragraphAnchor(block: DocxParagraphBlock, t: TranslateNS<'officeEditor'>): CommentAnchor {
  const anchorLabel = t('word.anchor.paragraph', { index: block.index + 1 })
  return {
    anchorRef: `p:${block.id}`,
    anchorLabel,
    ...(block.text === '' ? {} : { quote: block.text }),
  }
}

function tableCellAnchor(
  block: DocxTableBlock, row: number, col: number, cellId: string, text: string, t: TranslateNS<'officeEditor'>,
): CommentAnchor {
  const anchorLabel = t('word.anchor.tableCell', { table: block.index + 1, row: row + 1, col: col + 1 })
  return {
    anchorRef: cellId,
    anchorLabel,
    ...(text === '' ? {} : { quote: text }),
  }
}

function collapsedRuns(block: DocxParagraphBlock, text: string): readonly DocxRun[] {
  const first = block.runs[0]
  return [first === undefined ? { text } : { ...first, text }]
}

function toggleBold(block: DocxParagraphBlock): DocxParagraphBlock {
  const next = !(block.runs.length > 0 && block.runs.every(run => run.bold === true))
  const runs: readonly DocxRun[] = block.runs.length === 0
    ? [{ text: block.text, bold: next }]
    : block.runs.map(run => ({ ...run, bold: next }))
  return { ...block, runs }
}

function toggleItalic(block: DocxParagraphBlock): DocxParagraphBlock {
  const next = !(block.runs.length > 0 && block.runs.every(run => run.italic === true))
  const runs: readonly DocxRun[] = block.runs.length === 0
    ? [{ text: block.text, italic: next }]
    : block.runs.map(run => ({ ...run, italic: next }))
  return { ...block, runs }
}

function toggleUnderline(block: DocxParagraphBlock): DocxParagraphBlock {
  const next = !(block.runs.length > 0 && block.runs.every(run => run.underline === true))
  const runs: readonly DocxRun[] = block.runs.length === 0
    ? [{ text: block.text, underline: next }]
    : block.runs.map(run => ({ ...run, underline: next }))
  return { ...block, runs }
}

function commentsForParagraph(block: DocxParagraphBlock, comments: readonly OfficeComment[]): readonly OfficeComment[] {
  return comments.filter(comment =>
    block.commentIds.includes(comment.id) || comment.anchorRef === block.id || comment.anchorRef === `p:${block.id}`)
}

function joinClasses(...values: readonly (string | false | undefined)[]): string {
  return values.filter((value): value is string => typeof value === 'string' && value !== '').join(' ')
}

/**
 * Render a Word document on a paper canvas with formatting controls and editable text.
 * @param props - document model, comments, active selection, and change callbacks.
 * @returns the Word editor surface.
 */
export function WordEditorView(props: WordEditorViewProps): ReactNode {
  const { t, model, comments, activeCommentId, focusComment } = props
  const firstParagraph = model.blocks.find((block): block is DocxParagraphBlock => block.kind === 'paragraph')
  const [activeBlockId, setActiveBlockId] = useState<string | null>(firstParagraph?.id ?? null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const latestModelRef = useRef(model)
  useEffect(() => { latestModelRef.current = model }, [model])
  const focusDataRef = useRef({ model, comments })
  focusDataRef.current = { model, comments }

  const applyModel = (transform: (current: DocxDocumentModel) => DocxDocumentModel): void => {
    const next = transform(latestModelRef.current)
    latestModelRef.current = next
    props.onModelChange(next)
  }

  const updateParagraph = (id: string, transform: (block: DocxParagraphBlock) => DocxParagraphBlock): void => {
    applyModel(current => ({
      ...current,
      blocks: current.blocks.map(block => block.kind === 'paragraph' && block.id === id ? transform(block) : block),
    }))
  }

  const updateTableCell = (blockId: string, cellId: string, text: string): void => {
    applyModel(current => ({
      ...current,
      blocks: current.blocks.map((block) => {
        if (block.kind !== 'table' || block.id !== blockId) return block
        return {
          ...block,
          rows: block.rows.map(row => row.map(cell => cell.id === cellId ? { ...cell, text } : cell)),
        }
      }),
    }))
  }

  const activeParagraph = model.blocks.find(
    (block): block is DocxParagraphBlock => block.kind === 'paragraph' && block.id === activeBlockId,
  )

  const syncParagraphAnchor = (blockId: string): void => {
    const current = latestModelRef.current.blocks.find(
      (block): block is DocxParagraphBlock => block.kind === 'paragraph' && block.id === blockId,
    )
    if (current !== undefined) props.onSelectAnchor(paragraphAnchor(current, t))
  }

  useEffect(() => {
    if (focusComment === null) return
    const data = focusDataRef.current
    const target = data.comments.find(comment => comment.id === focusComment.commentId)
    if (target === undefined) return
    const candidates = [target.anchorRef]
    if (target.anchorRef.startsWith('p:')) candidates.unshift(target.anchorRef.slice(2))
    for (const block of data.model.blocks) {
      if (block.kind === 'paragraph' && block.commentIds.includes(target.id)) candidates.unshift(block.id)
    }
    const root = rootRef.current
    if (root === null) return
    const elements = [...root.querySelectorAll<HTMLElement>('[data-anchor-id]')]
    for (const candidate of candidates) {
      const element = elements.find(node => node.dataset.anchorId === candidate)
      if (element !== undefined) {
        element.scrollIntoView({ behavior: 'smooth', block: 'center' })
        if (element.dataset.blockId !== undefined) setActiveBlockId(element.dataset.blockId)
        return
      }
    }
  }, [focusComment])

  const activeStyle: ParagraphStyle = activeParagraph?.style ?? 'normal'
  const activeAlign: TextAlign = activeParagraph?.align ?? 'left'
  const boldActive = activeParagraph !== undefined && activeParagraph.runs.length > 0
    && activeParagraph.runs.every(run => run.bold === true)
  const italicActive = activeParagraph !== undefined && activeParagraph.runs.length > 0
    && activeParagraph.runs.every(run => run.italic === true)
  const underlineActive = activeParagraph !== undefined && activeParagraph.runs.length > 0
    && activeParagraph.runs.every(run => run.underline === true)

  const toolbarButton = (active: boolean): string => active ? joinClasses(css.toolButton, css.toolButtonActive) : joinClasses(css.toolButton)

  return (
    <div className={css.view} ref={rootRef} data-office-word-editor>
      <div className={css.toolbar} role="toolbar" aria-label={t('format.docx')}>
        <div className={css.group}>
          {STYLE_OPTIONS.map(option => (
            <button key={option.value} type="button" className={toolbarButton(activeStyle === option.value)}
              aria-pressed={activeStyle === option.value}
              disabled={activeParagraph === undefined}
              onMouseDown={(event) => { event.preventDefault() }}
              onClick={() => {
                if (activeParagraph === undefined) return
                updateParagraph(activeParagraph.id, block => ({ ...block, style: option.value }))
              }}>
              {t(option.label)}
            </button>
          ))}
        </div>
        <span className={css.divider} aria-hidden="true" />
        <button type="button" className={toolbarButton(boldActive)} aria-pressed={boldActive}
          disabled={activeParagraph === undefined} title={t('word.bold')}
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={() => { if (activeParagraph !== undefined) updateParagraph(activeParagraph.id, toggleBold) }}>
          <strong>{t('word.bold')}</strong>
        </button>
        <button type="button" className={toolbarButton(italicActive)} aria-pressed={italicActive}
          disabled={activeParagraph === undefined} title={t('word.italic')}
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={() => { if (activeParagraph !== undefined) updateParagraph(activeParagraph.id, toggleItalic) }}>
          <em>{t('word.italic')}</em>
        </button>
        <button type="button" className={toolbarButton(underlineActive)} aria-pressed={underlineActive}
          disabled={activeParagraph === undefined} title={t('word.underline')}
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={() => { if (activeParagraph !== undefined) updateParagraph(activeParagraph.id, toggleUnderline) }}>
          <span className={css.underlined}>{t('word.underline')}</span>
        </button>
        <span className={css.divider} aria-hidden="true" />
        <div className={css.group}>
          {ALIGN_OPTIONS.map(option => (
            <button key={option.value} type="button" className={toolbarButton(activeAlign === option.value)}
              aria-pressed={activeAlign === option.value}
              disabled={activeParagraph === undefined}
              onMouseDown={(event) => { event.preventDefault() }}
              onClick={() => {
                if (activeParagraph === undefined) return
                updateParagraph(activeParagraph.id, block => ({ ...block, align: option.value }))
              }}>
              {t(option.label)}
            </button>
          ))}
        </div>
        <span className={css.divider} aria-hidden="true" />
        <button type="button" className={toolbarButton(activeStyle === 'quote')}
          aria-pressed={activeStyle === 'quote'} disabled={activeParagraph === undefined}
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={() => {
            if (activeParagraph === undefined) return
            updateParagraph(activeParagraph.id, block => ({ ...block, style: block.style === 'quote' ? 'normal' : 'quote' }))
          }}>
          {t('word.quote')}
        </button>
        <button type="button" className={toolbarButton(activeStyle === 'list')}
          aria-pressed={activeStyle === 'list'} disabled={activeParagraph === undefined}
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={() => {
            if (activeParagraph === undefined) return
            updateParagraph(activeParagraph.id, block => ({ ...block, style: block.style === 'list' ? 'normal' : 'list' }))
          }}>
          {t('word.style.list')}
        </button>
        <span className={css.spacer} />
        <button type="button" className={toolbarButton(props.commentsOpen)} aria-pressed={props.commentsOpen}
          title={t('word.toggleComments')} onClick={props.onToggleComments}>
          <IconListPenOutlineRegular size={14} />
          <span>{t('word.toggleComments')}</span>
        </button>
      </div>

      <div className={css.scroll}>
        <div className={css.paper}>
          {model.blocks.length === 0 && <p className={css.empty}>{t('word.empty')}</p>}
          {model.blocks.map((block) => {
            if (block.kind === 'table') {
              return (
                <div key={block.id} className={css.tableBlock} data-anchor-id={block.id} data-block-id={block.id}>
                  <table className={css.table}>
                    <tbody>
                      {block.rows.map((row, rowIndex) => (
                        <tr key={`${block.id}-r${String(rowIndex)}`}>
                          {row.map((cell, colIndex) => {
                            const related = comments.filter(comment => comment.anchorRef === cell.id)
                            const active = related.some(comment => comment.id === activeCommentId)
                            return (
                              <td key={cell.id} data-anchor-id={cell.id}
                                className={joinClasses(css.tableCellWrap, cell.bold === true ? css.boldCell : undefined,
                                  related.length > 0 ? css.cellCommented : undefined, active ? css.cellActive : undefined)}>
                                <EditableContent
                                  text={cell.text}
                                  html={docxRunsHtml(cell.bold === true ? [{ text: cell.text, bold: true }] : [], cell.text)}
                                  className={css.tableCellText}
                                  ariaLabel={tableCellAnchor(block, rowIndex, colIndex, cell.id, cell.text, t).anchorLabel}
                                  placeholder={t('word.placeholder')}
                                  onFocus={() => {
                                    setActiveBlockId(null)
                                    props.onSelectAnchor(tableCellAnchor(block, rowIndex, colIndex, cell.id, cell.text, t))
                                  }}
                                  onBlur={() => {
                                    const current = latestModelRef.current.blocks.find(
                                      (item): item is DocxTableBlock => item.kind === 'table' && item.id === block.id,
                                    )
                                    const latest = current?.rows[rowIndex]?.[colIndex]
                                    if (latest !== undefined) {
                                      props.onSelectAnchor(tableCellAnchor(block, rowIndex, colIndex, latest.id, latest.text, t))
                                    }
                                  }}
                                  onInput={(text) => { updateTableCell(block.id, cell.id, text) }}
                                />
                                {related.length > 0 && (
                                  <button type="button" className={css.commentBadge} title={t('word.commentBadge')}
                                    aria-label={t('word.commentBadge')}
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      const first = related[0]
                                      if (first !== undefined) props.onOpenComment(first.id)
                                    }}>
                                    <span>{related.length}</span>
                                  </button>
                                )}
                              </td>
                            )
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            }
            const related = commentsForParagraph(block, comments)
            const active = related.some(comment => comment.id === activeCommentId)
            const styleClass = block.style === 'h1' ? css.h1
              : block.style === 'h2' ? css.h2
                : block.style === 'h3' ? css.h3
                  : block.style === 'quote' ? css.quote
                    : block.style === 'list' ? css.list
                      : css.normal
            const alignClass = block.align === 'center' ? css.alignCenter
              : block.align === 'right' ? css.alignRight
                : block.align === 'justify' ? css.alignJustify
                  : css.alignLeft
            return (
              <div key={block.id} data-anchor-id={block.id} data-block-id={block.id}
                className={joinClasses(css.paragraph, styleClass, alignClass,
                  activeBlockId === block.id ? css.blockActive : undefined,
                  related.length > 0 ? css.blockCommented : undefined,
                  active ? css.blockCommentActive : undefined)}>
                <EditableContent
                  text={block.text}
                  html={docxRunsHtml(block.runs, block.text)}
                  className={css.paragraphText}
                  ariaLabel={paragraphAnchor(block, t).anchorLabel}
                  placeholder={t('word.placeholder')}
                  onFocus={() => {
                    setActiveBlockId(block.id)
                    syncParagraphAnchor(block.id)
                  }}
                  onBlur={() => { syncParagraphAnchor(block.id) }}
                  onInput={(text) => {
                    updateParagraph(block.id, current => ({
                      ...current,
                      text,
                      runs: collapsedRuns(current, text),
                    }))
                  }}
                />
                {block.images !== undefined && block.images.length > 0 && (
                  <div className={css.images}>
                    {block.images.map(image => (
                      <img key={image.rId} className={css.image} src={image.dataUrl} alt={image.alt ?? ''}
                        style={{
                          ...(image.widthPx === undefined ? {} : { width: `${String(image.widthPx)}px` }),
                          ...(image.heightPx === undefined ? {} : { height: `${String(image.heightPx)}px` }),
                        }} />
                    ))}
                  </div>
                )}
                {related.length > 0 && (
                  <button type="button" className={css.commentBadge} title={t('word.commentBadge')}
                    aria-label={t('word.commentBadge')}
                    onClick={(event) => {
                      event.stopPropagation()
                      const first = related[0]
                      if (first !== undefined) props.onOpenComment(first.id)
                    }}>
                    <span>{related.length}</span>
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
