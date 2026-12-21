/** Collapsible review-comments panel with filtering, anchoring, and Agent handoff. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  IconCheckCircleFillRegular, IconCheckCircleOutlineRegular, IconCloseOutlineRegular,
  IconPaperPlaneOutlineRegular, IconPinOutlineRegular, IconSparkleRegular, IconTrashOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { OfficeComment } from './ooxml/index.ts'
import type { CommentAnchor } from './types.ts'
import css from './CommentsSidebar.module.css'

/** Filter applied to the visible comment list. */
type CommentFilter = 'all' | 'open' | 'resolved'

/** Props for the comments side panel. */
export interface CommentsSidebarProps {
  readonly t: TranslateNS<'officeEditor'>
  readonly comments: readonly OfficeComment[]
  readonly activeCommentId: string | null
  readonly selectedAnchor: CommentAnchor | null
  readonly author: string
  readonly onAuthorChange: (author: string) => void
  readonly onAddComment: (input: { readonly text: string; readonly author: string; readonly anchor: CommentAnchor }) => void
  readonly onResolveComment: (id: string, resolved: boolean) => void
  readonly onDeleteComment: (id: string) => void
  readonly onLocateComment: (comment: OfficeComment) => void
  readonly onSendComment: (comment: OfficeComment) => void
  readonly onSendAll: () => void
  readonly onClose: () => void
  readonly sendingKey: string | null
  readonly className?: string
}

function formatCommentDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  try {
    return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  } catch (error) {
    void error
    return value
  }
}

/**
 * Present document comments with filters, anchor-aware creation, and Agent handoff actions.
 * @param props - comment list, current anchor, author, and handlers.
 * @returns the collapsible right-side comments panel.
 */
export function CommentsSidebar(props: CommentsSidebarProps): ReactNode {
  const { t, comments, activeCommentId, selectedAnchor, author, sendingKey } = props
  const [filter, setFilter] = useState<CommentFilter>('all')
  const [draft, setDraft] = useState('')
  const listRef = useRef<HTMLDivElement | null>(null)

  const counts = useMemo(() => {
    let open = 0
    let resolved = 0
    for (const comment of comments) {
      if (comment.resolved === true) resolved += 1
      else open += 1
    }
    return { all: comments.length, open, resolved }
  }, [comments])

  const visible = useMemo(() => comments.filter((comment) => {
    if (filter === 'open') return comment.resolved !== true
    if (filter === 'resolved') return comment.resolved === true
    return true
  }), [comments, filter])

  useEffect(() => {
    if (activeCommentId === null) return
    const list = listRef.current
    if (list === null) return
    const item = [...list.querySelectorAll<HTMLElement>('[data-comment-id]')]
      .find(element => element.dataset.commentId === activeCommentId)
    item?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [activeCommentId, filter])

  const submit = (): void => {
    const text = draft.trim()
    if (text === '' || selectedAnchor === null) return
    const name = author.trim() === '' ? t('comments.defaultAuthor') : author.trim()
    props.onAddComment({ text, author: name, anchor: selectedAnchor })
    setDraft('')
  }

  const batchLabel = sendingKey === 'all' ? t('comments.sending') : t('comments.sendAllToAgent')
  const batchDisabled = comments.length === 0 || sendingKey !== null

  return (
    <aside className={[css.panel, props.className].filter((value): value is string => value !== undefined).join(' ')}
      aria-label={t('comments.title')} data-office-comments-panel>
      <header className={css.header}>
        <div className={css.titleRow}>
          <h2 className={css.title}>{t('comments.title')}</h2>
          <span className={css.count}>{t('comments.count', { count: comments.length })}</span>
        </div>
        <button type="button" className={css.iconButton} onClick={props.onClose}
          aria-label={t('comments.close')} title={t('comments.close')}>
          <IconCloseOutlineRegular size={16} />
        </button>
      </header>

      <div className={css.filters} role="tablist" aria-label={t('comments.filterAria')}>
        {(['all', 'open', 'resolved'] as const).map((key) => {
          const label = key === 'all' ? t('comments.filter.all') : key === 'open' ? t('comments.filter.open') : t('comments.filter.resolved')
          return (
            <button key={key} type="button" role="tab" aria-selected={filter === key}
              className={filter === key ? `${css.filter} ${css.filterActive}` : css.filter}
              onClick={() => { setFilter(key) }}>
              <span>{label}</span>
              <span className={css.filterCount}>{counts[key]}</span>
            </button>
          )
        })}
      </div>

      <div className={css.batchTop}>
        <button type="button" className={css.batchButton} onClick={props.onSendAll} disabled={batchDisabled}>
          <IconSparkleRegular size={14} />
          <span>{batchLabel}</span>
        </button>
      </div>

      <div className={css.composer}>
        <p className={css.anchorLine}>
          {selectedAnchor === null
            ? t('comments.noAnchor')
            : t('comments.anchor', { label: selectedAnchor.anchorLabel })}
        </p>
        <label className={css.authorField}>
          <span>{t('comments.author')}</span>
          <input className={css.authorInput} value={author} placeholder={t('comments.authorPlaceholder')}
            onChange={(event) => { props.onAuthorChange(event.target.value) }} />
        </label>
        <textarea className={css.textarea} value={draft} rows={3}
          placeholder={t('comments.addPlaceholder')}
          aria-label={t('comments.addPlaceholder')}
          onChange={(event) => { setDraft(event.target.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              submit()
            }
          }} />
        <button type="button" className={css.addButton} onClick={submit}
          disabled={selectedAnchor === null || draft.trim() === ''}>
          {t('comments.add')}
        </button>
      </div>

      <div className={css.list} ref={listRef}>
        {comments.length === 0 && <p className={css.empty}>{t('comments.empty')}</p>}
        {comments.length > 0 && visible.length === 0 && <p className={css.empty}>{t('comments.emptyFiltered')}</p>}
        {visible.map((comment) => {
          const resolved = comment.resolved === true
          const active = activeCommentId === comment.id
          const sending = sendingKey === comment.id
          return (
            <article key={comment.id} data-comment-id={comment.id}
              className={[css.comment, active ? css.commentActive : '', resolved ? css.commentResolved : '']
                .filter(Boolean).join(' ')}>
              <div className={css.commentHeader}>
                <span className={css.commentAuthor}>{comment.author}</span>
                <span className={css.commentDate}>{formatCommentDate(comment.date)}</span>
                {resolved && <span className={css.resolvedBadge}>{t('comments.filter.resolved')}</span>}
              </div>
              <div className={css.commentAnchor}>{comment.anchorLabel}</div>
              {comment.quote !== undefined && comment.quote.trim() !== '' && (
                <blockquote className={css.quote}>{comment.quote}</blockquote>
              )}
              <p className={css.commentText}>{comment.text}</p>
              <div className={css.commentActions}>
                <button type="button" className={css.action} onClick={() => { props.onLocateComment(comment) }}>
                  <IconPinOutlineRegular size={13} />
                  <span>{t('comments.locate')}</span>
                </button>
                <button type="button" className={css.action}
                  onClick={() => { props.onResolveComment(comment.id, !resolved) }}>
                  {resolved ? <IconCheckCircleOutlineRegular size={13} /> : <IconCheckCircleFillRegular size={13} />}
                  <span>{resolved ? t('comments.reopen') : t('comments.resolve')}</span>
                </button>
                <button type="button" className={`${css.action} ${css.actionDanger}`}
                  onClick={() => { props.onDeleteComment(comment.id) }}>
                  <IconTrashOutlineRegular size={13} />
                  <span>{t('comments.delete')}</span>
                </button>
                <button type="button" className={`${css.action} ${css.actionAgent}`}
                  disabled={sendingKey !== null} onClick={() => { props.onSendComment(comment) }}>
                  <IconPaperPlaneOutlineRegular size={13} />
                  <span>{sending ? t('comments.sending') : t('comments.sendToAgent')}</span>
                </button>
              </div>
            </article>
          )
        })}
      </div>

      <footer className={css.footer}>
        <button type="button" className={`${css.batchButton} ${css.batchPrimary}`} onClick={props.onSendAll} disabled={batchDisabled}>
          <IconSparkleRegular size={15} />
          <span>{batchLabel}</span>
        </button>
      </footer>
    </aside>
  )
}
