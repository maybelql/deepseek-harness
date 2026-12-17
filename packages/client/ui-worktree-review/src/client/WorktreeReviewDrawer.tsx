/** Worktree Diff review and merge drawer: lane summary, files, unified diff, human/model review, checkpoints, and merge. */
import { useCallback, useEffect, useState } from 'react'
import type { ChangeEvent, ReactNode, SubmitEvent } from 'react'
import type {
  HarnessId, LaneDiffSummary, LineComment, MergeLaneResult, MergeStrategy, ReadDiffOptions,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-collab-worktree-lanes/types'
import { DiffViewer, type DiffViewerTranslate } from './DiffViewer.tsx'
import type {
  MergeLaneInput, RequestModelReviewInput, SubmitReviewInput, WorktreeReviewState,
} from './review-store.ts'
import { NS, type WorktreeReviewKey } from './locales.ts'
import css from './WorktreeReviewDrawer.module.css'

/** Reviewer harnesses offered by the model cross-review selector. */
export const REVIEWER_HARNESSES = ['antigravity', 'codex', 'claude', 'dsh'] as const

/** Default reviewer harness selection. */
const DEFAULT_REVIEWER_HARNESS = 'codex' as HarnessId

/** Merge strategies offered by the merge selector. */
export const MERGE_STRATEGIES: readonly MergeStrategy[] = [
  'squash', 'merge-no-ff', 'ff-only', 'cherry-pick', 'apply-staged',
]

const MERGEABILITY_KEYS = {
  clean: 'mergeability.clean',
  conflicts: 'mergeability.conflicts',
  'no-changes': 'mergeability.noChanges',
} satisfies Record<LaneDiffSummary['mergeability'], WorktreeReviewKey>

const STRATEGY_KEYS = {
  squash: 'merge.strategy.squash',
  'merge-no-ff': 'merge.strategy.merge-no-ff',
  'ff-only': 'merge.strategy.ff-only',
  'cherry-pick': 'merge.strategy.cherry-pick',
  'apply-staged': 'merge.strategy.apply-staged',
} satisfies Record<MergeStrategy, WorktreeReviewKey>

const FILE_STATUS_KEYS = {
  added: 'file.added',
  modified: 'file.modified',
  deleted: 'file.deleted',
  renamed: 'file.renamed',
} satisfies Record<LaneDiffSummary['files'][number]['status'], WorktreeReviewKey>

const MERGEABILITY_BADGE_CLASS = {
  clean: 'badgeClean',
  conflicts: 'badgeConflicts',
  'no-changes': 'badgeNoChanges',
} satisfies Record<LaneDiffSummary['mergeability'], string>

/** Store and actions injected into the Worktree review drawer. */
export interface WorktreeReviewInjected {
  /** Shared controller snapshot bound as `useWorktreeReview`. */
  readonly hooks: {
    /** Lane summary, diff, filter, busy, and error state. */
    readonly worktreeReview: SnapshotStore<WorktreeReviewState>
  }
  /** Load one lane's summary and diff. */
  readonly load: (laneId: string) => Promise<void>
  /** Re-read the current lane summary and diff. */
  readonly refresh: () => Promise<void>
  /** Read the current lane diff with explicit filters. */
  readonly readDiff: (options?: ReadDiffOptions) => Promise<void>
  /** Select a file filter and re-read the diff; null shows every file. */
  readonly selectFile: (file: string | null) => Promise<void>
  /** Apply a turn checkpoint range and re-read the diff. */
  readonly setTurnRange: (fromTurn: number | null, toTurn: number | null) => Promise<void>
  /** Submit a human review verdict. */
  readonly submitReview: (request: SubmitReviewInput) => Promise<void>
  /** Start a read-only reviewer harness session. */
  readonly requestModelReview: (request: RequestModelReviewInput) => Promise<void>
  /** Merge the lane with the selected strategy. */
  readonly mergeLane: (request: MergeLaneInput) => Promise<void>
  /** Ask the lane's worker to rebase and resolve conflicts. */
  readonly dispatchConflictResolution: () => Promise<void>
  /** Restore the lane to a hidden checkpoint turn. */
  readonly restoreCheckpoint: (turn: number) => Promise<void>
}

/** Props assembled by the Session panel renderer. */
export type WorktreeReviewDrawerProps =
  PropsRuntime<'conversation.session.panel.section'>
  & PropsLocale<typeof NS>
  & InjectFace<WorktreeReviewInjected>

function parseTurn(value: string): number | null {
  const trimmed = value.trim()
  if (trimmed === '') return null
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function asReviewerHarness(value: string): HarnessId {
  return REVIEWER_HARNESSES.some(id => id === value) ? value as HarnessId : DEFAULT_REVIEWER_HARNESS
}

function commentRange(comment: LineComment): string {
  if (comment.endLine === undefined || comment.endLine === comment.startLine) return String(comment.startLine)
  return `${String(comment.startLine)}-${String(comment.endLine)}`
}

function chipClass(base: string | undefined, extra: string | undefined): string {
  return [base, extra].filter(part => part !== undefined && part !== '').join(' ')
}

function FileRow({
  file, selected, onSelect, t,
}: {
  readonly file: LaneDiffSummary['files'][number]
  readonly selected: boolean
  readonly onSelect: (path: string) => void
  readonly t: DiffViewerTranslate
}): ReactNode {
  const handleClick = useCallback((): void => { onSelect(file.path) }, [file.path, onSelect])
  return <li>
    <button type="button" className={chipClass(css.fileRow, selected ? css.fileRowSelected : undefined)}
      aria-pressed={selected} data-file-path={file.path} onClick={handleClick}>
      <span className={css.fileStatus} data-status={file.status}>{t(FILE_STATUS_KEYS[file.status])}</span>
      <span className={css.filePath} title={file.path}>{file.path}</span>
      <span className={css.fileStats}>{`+${String(file.insertions)} -${String(file.deletions)}`}</span>
    </button>
  </li>
}

function DraftCommentRow({
  comment, index, onRemove, t,
}: {
  readonly comment: LineComment
  readonly index: number
  readonly onRemove: (index: number) => void
  readonly t: DiffViewerTranslate
}): ReactNode {
  const handleRemove = useCallback((): void => { onRemove(index) }, [index, onRemove])
  return <li className={css.draftComment} data-draft-comment="">
    <span className={css.commentRange}>{t('review.commentLabel', { range: commentRange(comment) })}</span>
    <span className={css.commentBody}>{comment.body}</span>
    <Button variant="ghost" size="sm" onClick={handleRemove}>{t('review.removeComment')}</Button>
  </li>
}

function mergeResultNode(
  result: MergeLaneResult,
  summary: LaneDiffSummary,
  t: DiffViewerTranslate,
): ReactNode {
  if (result.ok) {
    return <p className={css.notice} role="status" data-merge-result="ok">
      {t('merge.success', { sha: result.commitSha ?? '' })}
    </p>
  }
  if (result.reason === 'conflicts') {
    const count = result.conflictFiles?.length ?? summary.conflictFiles.length
    return <p className={css.error} role="alert" data-merge-result="conflicts">
      {t('merge.conflictResult', { count })}
    </p>
  }
  return <p className={css.error} role="alert" data-merge-result="dirty-target">{t('merge.dirtyTarget')}</p>
}

/**
 * Render the Worktree Diff review and merge drawer for the Session's bound lane.
 * @param props - Session shares, lane projection, controller store, actions, and copy.
 * @returns the drawer element, or null while the Session has no worktree lane.
 */
export function WorktreeReviewDrawer(props: WorktreeReviewDrawerProps): ReactNode {
  const {
    useWorktreeReview, useProjection, load, refresh, selectFile, setTurnRange,
    submitReview, requestModelReview, mergeLane, dispatchConflictResolution, restoreCheckpoint, t,
  } = props
  const state = useWorktreeReview(value => value)
  const lane = useProjection('worktreeLane')
  const laneId = lane?.laneId ?? state.laneId
  const [reviewSummary, setReviewSummary] = useState('')
  const [comments, setComments] = useState<readonly LineComment[]>([])
  const [commentAnchor, setCommentAnchor] = useState<{ readonly file: string; readonly line: number } | null>(null)
  const [commentEndLine, setCommentEndLine] = useState('')
  const [commentBody, setCommentBody] = useState('')
  const [reviewerHarness, setReviewerHarness] = useState<HarnessId>(DEFAULT_REVIEWER_HARNESS)
  const [reviewerFocus, setReviewerFocus] = useState('')
  const [mergeStrategy, setMergeStrategy] = useState<MergeStrategy>('squash')
  const [commitMessage, setCommitMessage] = useState('')
  const [cleanupWorktree, setCleanupWorktree] = useState(true)
  const [fromTurnDraft, setFromTurnDraft] = useState('')
  const [toTurnDraft, setToTurnDraft] = useState('')
  const [restoreTurnDraft, setRestoreTurnDraft] = useState('')

  useEffect(() => {
    if (laneId !== null) void load(laneId)
  }, [laneId, load])

  const handleRefresh = useCallback((): void => { void refresh() }, [refresh])
  const handleSelectAll = useCallback((): void => { void selectFile(null) }, [selectFile])
  const handleSelectFile = useCallback((path: string): void => { void selectFile(path) }, [selectFile])
  const handleFromTurnChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setFromTurnDraft(event.target.value)
  }, [])
  const handleToTurnChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setToTurnDraft(event.target.value)
  }, [])
  const handleApplyTurns = useCallback((): void => {
    void setTurnRange(parseTurn(fromTurnDraft), parseTurn(toTurnDraft))
  }, [fromTurnDraft, setTurnRange, toTurnDraft])
  const handleRestoreTurnChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setRestoreTurnDraft(event.target.value)
  }, [])
  const handleRestoreCheckpoint = useCallback((): void => {
    const turn = parseTurn(restoreTurnDraft)
    if (turn === null) return
    void restoreCheckpoint(turn)
  }, [restoreCheckpoint, restoreTurnDraft])
  const handleLineSelected = useCallback((file: string, line: number): void => {
    setCommentAnchor({ file, line })
    setCommentEndLine(String(line))
    setCommentBody('')
  }, [])
  const handleEndLineChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setCommentEndLine(event.target.value)
  }, [])
  const handleCommentBodyChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>): void => {
    setCommentBody(event.target.value)
  }, [])
  const handleCancelComment = useCallback((): void => {
    setCommentAnchor(null)
    setCommentEndLine('')
    setCommentBody('')
  }, [])
  const handleSaveComment = useCallback((event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (commentAnchor === null) return
    const body = commentBody.trim()
    if (body === '') return
    const parsedEnd = Number.parseInt(commentEndLine.trim(), 10)
    const endLine = Number.isSafeInteger(parsedEnd) && parsedEnd >= commentAnchor.line ? parsedEnd : commentAnchor.line
    setComments(current => [
      ...current,
      {
        file: commentAnchor.file,
        startLine: commentAnchor.line,
        ...(endLine === commentAnchor.line ? {} : { endLine }),
        body,
      },
    ])
    handleCancelComment()
  }, [commentAnchor, commentBody, commentEndLine, handleCancelComment])
  const handleRemoveComment = useCallback((index: number): void => {
    setComments(current => current.filter((_comment, at) => at !== index))
  }, [])
  const handleReviewSummaryChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>): void => {
    setReviewSummary(event.target.value)
  }, [])
  const handleSubmitApprove = useCallback((): void => {
    void submitReview({ verdict: 'approve', summary: reviewSummary.trim(), comments: [...comments] })
  }, [comments, reviewSummary, submitReview])
  const handleSubmitRequestChanges = useCallback((): void => {
    void submitReview({
      verdict: 'request-changes',
      summary: reviewSummary.trim(),
      comments: [...comments],
      autoDispatchFix: true,
    })
  }, [comments, reviewSummary, submitReview])
  const handleReviewerHarnessChange = useCallback((event: ChangeEvent<HTMLSelectElement>): void => {
    setReviewerHarness(asReviewerHarness(event.target.value))
  }, [])
  const handleReviewerFocusChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setReviewerFocus(event.target.value)
  }, [])
  const handleRequestModelReview = useCallback((): void => {
    const focus = reviewerFocus.trim()
    void requestModelReview({
      reviewerHarness,
      ...(focus === '' ? {} : { focus }),
    })
  }, [requestModelReview, reviewerFocus, reviewerHarness])
  const handleStrategyChange = useCallback((event: ChangeEvent<HTMLSelectElement>): void => {
    setMergeStrategy(event.target.value as MergeStrategy)
  }, [])
  const handleCommitMessageChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setCommitMessage(event.target.value)
  }, [])
  const handleCleanupChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setCleanupWorktree(event.target.checked)
  }, [])
  const handleMerge = useCallback((): void => {
    const message = commitMessage.trim()
    void mergeLane({
      strategy: mergeStrategy,
      ...(message === '' ? {} : { commitMessage: message }),
      cleanupWorktree,
    })
  }, [cleanupWorktree, commitMessage, mergeLane, mergeStrategy])
  const handleResolveConflicts = useCallback((): void => {
    void dispatchConflictResolution()
  }, [dispatchConflictResolution])

  if (laneId === null) return null

  const summary = state.summary
  const files = summary?.files ?? []
  const insertions = files.reduce((total, file) => total + file.insertions, 0)
  const deletions = files.reduce((total, file) => total + file.deletions, 0)
  const branch = summary?.branch ?? lane?.branch ?? laneId
  const baseBranch = summary?.baseBranch ?? lane?.baseBranch ?? ''
  const mergeability = summary?.mergeability ?? null
  const mergeabilityText = summary === null
    ? null
    : t(MERGEABILITY_KEYS[summary.mergeability], { count: summary.conflictFiles.length })
  const badgeClass = mergeability === null ? undefined : css[MERGEABILITY_BADGE_CLASS[mergeability]]
  const submitting = state.busy.includes('submitReview')
  const modelReviewBusy = state.busy.includes('requestModelReview')
  const merging = state.busy.includes('mergeLane')
  const resolving = state.busy.includes('dispatchConflictResolution')
  const restoring = state.busy.includes('restoreCheckpoint')

  return <section className={css.drawer} data-worktree-review="" data-lane-id={laneId}>
    <header className={css.header}>
      <div className={css.heading}>
        <span className={css.eyebrow}>{t('title')}</span>
        <span className={css.branch} title={branch}>{branch}</span>
        {baseBranch === '' ? null : <span className={css.base}>{t('baseBranch', { branch: baseBranch })}</span>}
      </div>
      <div className={css.stats}>
        {mergeabilityText === null ? null
          : <span className={chipClass(css.badge, badgeClass)} data-mergeability={mergeability ?? undefined}>{mergeabilityText}</span>}
        <span className={css.statAdd} data-stat="insertions">{`+${String(insertions)}`}</span>
        <span className={css.statDel} data-stat="deletions">{`-${String(deletions)}`}</span>
        <span className={css.fileCount}>{t('fileCount', { count: files.length })}</span>
        <Button variant="outline" size="sm" disabled={state.status === 'loading' || state.diffStatus === 'loading'}
          onClick={handleRefresh}>{t('refresh')}</Button>
      </div>
    </header>
    {state.status === 'loading' && summary === null
      ? <p className={css.status} role="status">{t('loading')}</p>
      : null}
    {state.error !== null
      ? <p className={css.error} role="alert">{t('loadFailed', { message: state.error })}</p>
      : null}
    {state.actionError !== null
      ? <p className={css.error} role="alert">{t('actionFailed', { message: state.actionError })}</p>
      : null}
    {summary === null ? null : <div className={css.body}>
      <div className={css.toolbar}>
        <label className={css.turnField}>
          <span className={css.fieldLabel}>{t('checkpoint.fromTurn')}</span>
          <input className={css.turnInput} type="number" min={0} value={fromTurnDraft} onChange={handleFromTurnChange} />
        </label>
        <label className={css.turnField}>
          <span className={css.fieldLabel}>{t('checkpoint.toTurn')}</span>
          <input className={css.turnInput} type="number" min={0} value={toTurnDraft} onChange={handleToTurnChange} />
        </label>
        <Button variant="outline" size="sm" disabled={state.diffStatus === 'loading'}
          onClick={handleApplyTurns}>{t('checkpoint.apply')}</Button>
        <span className={css.toolbarSpacer} />
        <label className={css.turnField}>
          <span className={css.fieldLabel}>{t('checkpoint.turn')}</span>
          <input className={css.turnInput} type="number" min={0} value={restoreTurnDraft}
            onChange={handleRestoreTurnChange} />
        </label>
        <Button variant="outline" size="sm" disabled={restoring || parseTurn(restoreTurnDraft) === null}
          onClick={handleRestoreCheckpoint}>{t('checkpoint.restore')}</Button>
      </div>
      {state.restoredTurn === null ? null
        : <p className={css.notice} role="status">{t('checkpoint.restored', { turn: state.restoredTurn })}</p>}
      <div className={css.columns}>
        <aside className={css.files}>
          <button type="button" className={chipClass(css.fileRow, state.selectedFile === null ? css.fileRowSelected : undefined)}
            aria-pressed={state.selectedFile === null} onClick={handleSelectAll}>{t('allFiles')}</button>
          <ul className={css.fileList}>
            {files.map(file => <FileRow key={file.path} file={file} selected={state.selectedFile === file.path}
              onSelect={handleSelectFile} t={t} />)}
          </ul>
        </aside>
        <div className={css.diffPane}>
          {state.diffStatus === 'loading'
            ? <p className={css.status} role="status">{t('diff.loading')}</p>
            : null}
          {state.diffError !== null
            ? <p className={css.error} role="alert">{t('diff.error', { message: state.diffError })}</p>
            : null}
          {state.diffStatus === 'ready' && state.diff !== ''
            ? <DiffViewer diff={state.diff} comments={comments} onSelectLine={handleLineSelected} t={t} />
            : null}
          {state.diffStatus === 'ready' && state.diff === ''
            ? <p className={css.status} role="status">{t('diff.empty')}</p>
            : null}
          {commentAnchor === null ? null : <form className={css.commentForm} onSubmit={handleSaveComment} data-comment-form="">
            <span className={css.commentAnchor}>
              {t('review.commentingOn', { file: commentAnchor.file, line: commentAnchor.line })}
            </span>
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('review.endLine')}</span>
              <input className={css.input} type="number" min={commentAnchor.line} value={commentEndLine}
                onChange={handleEndLineChange} />
            </label>
            <textarea className={css.textarea} aria-label={t('review.commentBody')}
              placeholder={t('review.commentBodyPlaceholder')} value={commentBody} onChange={handleCommentBodyChange} />
            <div className={css.actionRow}>
              <Button type="submit" variant="primary" size="sm" disabled={commentBody.trim() === ''}>
                {t('review.saveComment')}
              </Button>
              <Button variant="ghost" size="sm" onClick={handleCancelComment}>{t('cancel')}</Button>
            </div>
          </form>}
        </div>
      </div>
      <section className={css.panel}>
        <h3 className={css.sectionTitle}>{t('review.title')}</h3>
        <label className={css.field}>
          <span className={css.fieldLabel}>{t('review.summary')}</span>
          <textarea className={css.textarea} aria-label={t('review.summary')}
            placeholder={t('review.summaryPlaceholder')} value={reviewSummary} onChange={handleReviewSummaryChange} />
        </label>
        <div className={css.commentsBlock}>
          <span className={css.fieldLabel}>{t('review.comments', { count: comments.length })}</span>
          {comments.length === 0
            ? <p className={css.hint}>{t('review.noComments')}</p>
            : <ul className={css.commentList}>
              {comments.map((comment, index) => <DraftCommentRow
                key={`${comment.file}:${String(comment.startLine)}:${String(index)}`}
                comment={comment} index={index} onRemove={handleRemoveComment} t={t} />)}
            </ul>}
        </div>
        <div className={css.actionRow}>
          <Button variant="outline" size="sm" disabled={submitting} onClick={handleSubmitApprove}>
            {submitting ? t('review.submitting') : t('review.approve')}
          </Button>
          <Button variant="primary" size="sm" disabled={submitting} onClick={handleSubmitRequestChanges}>
            {t('review.requestChanges', { count: comments.length })}
          </Button>
        </div>
        {state.reviewId === null ? null
          : <p className={css.notice} role="status">{t('review.submitted', { id: state.reviewId })}</p>}
      </section>
      <section className={css.panel}>
        <h3 className={css.sectionTitle}>{t('model.title')}</h3>
        <div className={css.formGrid}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('model.harness')}</span>
            <select className={css.select} value={reviewerHarness} onChange={handleReviewerHarnessChange}>
              {REVIEWER_HARNESSES.map(id => <option key={id} value={id}>{id}</option>)}
            </select>
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('model.focus')}</span>
            <input className={css.input} type="text" value={reviewerFocus}
              placeholder={t('model.focusPlaceholder')} onChange={handleReviewerFocusChange} />
          </label>
        </div>
        <div className={css.actionRow}>
          <Button variant="outline" size="sm" disabled={modelReviewBusy} onClick={handleRequestModelReview}>
            {modelReviewBusy ? t('model.requesting') : t('model.action')}
          </Button>
        </div>
        {state.reviewerSessionId === null ? null
          : <p className={css.notice} role="status">{t('model.started', { sessionId: state.reviewerSessionId })}</p>}
      </section>
      <section className={css.panel}>
        <h3 className={css.sectionTitle}>{t('merge.title')}</h3>
        <div className={css.formGrid}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('merge.strategy')}</span>
            <select className={css.select} value={mergeStrategy} onChange={handleStrategyChange}>
              {MERGE_STRATEGIES.map(strategy => <option key={strategy} value={strategy}>{t(STRATEGY_KEYS[strategy])}</option>)}
            </select>
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('merge.commitMessage')}</span>
            <input className={css.input} type="text" value={commitMessage}
              placeholder={t('merge.commitMessagePlaceholder')} onChange={handleCommitMessageChange} />
          </label>
        </div>
        <label className={css.checkboxField}>
          <input type="checkbox" checked={cleanupWorktree} onChange={handleCleanupChange} />
          <span>{t('merge.cleanupWorktree')}</span>
        </label>
        {summary.mergeability === 'conflicts' ? <div className={css.conflict} data-conflict="">
          <p className={css.conflictFiles}>{t('merge.conflictFiles', { files: summary.conflictFiles.join(', ') })}</p>
          <Button variant="primary" size="sm" disabled={resolving} onClick={handleResolveConflicts}>
            {resolving ? t('merge.resolving') : t('merge.resolveConflicts')}
          </Button>
        </div> : null}
        <div className={css.actionRow}>
          <Button variant="primary" size="sm" disabled={merging || summary.mergeability === 'conflicts'} onClick={handleMerge}>
            {merging ? t('merge.merging') : t('merge.action')}
          </Button>
        </div>
        {state.conflictMessageId === null ? null
          : <p className={css.notice} role="status">{t('merge.resolved', { id: state.conflictMessageId })}</p>}
        {state.mergeResult === null ? null : mergeResultNode(state.mergeResult, summary, t)}
      </section>
    </div>}
  </section>
}
