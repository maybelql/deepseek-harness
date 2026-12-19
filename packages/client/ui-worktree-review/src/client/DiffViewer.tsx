/** Unified Diff viewer for Worktree review: hunks, line numbers, add/delete highlighting, range selection, and inline comment drafts. */
import { Fragment, useCallback, useMemo, useState } from 'react'
import type { ChangeEvent, KeyboardEvent, MouseEvent, ReactNode, SubmitEvent } from 'react'
import type { LineComment } from '@deepseek-ai/dsh-api-remotes/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'
import css from './DiffViewer.module.css'

/** Translation seat for the Worktree review dictionaries. */
export type DiffViewerTranslate = TranslateNS<typeof NS>

/** One parsed line of a unified diff hunk. */
export interface DiffLine {
  /** Display classification of the line. */
  readonly kind: 'context' | 'addition' | 'deletion' | 'meta'
  /** One-based line number in the old file, when the line exists there. */
  readonly oldLine: number | undefined
  /** One-based line number in the new file, when the line exists there. */
  readonly newLine: number | undefined
  /** Line text without the unified-diff prefix. */
  readonly text: string
}

/** One parsed hunk of a unified diff file. */
export interface DiffHunk {
  /** Raw `@@ ... @@` header line. */
  readonly header: string
  /** Starting line number in the old file. */
  readonly oldStart: number
  /** Declared old-side line count. */
  readonly oldLines: number
  /** Starting line number in the new file. */
  readonly newStart: number
  /** Declared new-side line count. */
  readonly newLines: number
  /** Lines of the hunk in unified-diff order. */
  readonly lines: readonly DiffLine[]
}

/** One parsed file section of a unified diff. */
export interface DiffFile {
  /** Repository-relative path of the new file, or the old path for deletions. */
  readonly path: string
  /** Old-side path, or null for added files. */
  readonly oldPath: string | null
  /** New-side path, or null for deleted files. */
  readonly newPath: string | null
  /** Whether Git marked the section as binary. */
  readonly binary: boolean
  /** Parsed hunks of the file. */
  readonly hunks: readonly DiffHunk[]
}

interface MutableLine {
  kind: DiffLine['kind']
  oldLine: number | undefined
  newLine: number | undefined
  text: string
}

interface MutableHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: MutableLine[]
}

interface MutableFile {
  path: string
  oldPath: string | null
  newPath: string | null
  binary: boolean
  hunks: MutableHunk[]
}

function parseDiffPath(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '/dev/null') return null
  const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
    ? trimmed.slice(1, -1)
    : trimmed
  if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) return unquoted.slice(2)
  return unquoted
}

function parseHeaderPair(raw: string): { oldPath: string | null; newPath: string | null; path: string } {
  const rest = raw.startsWith('a/') ? raw.slice(2) : raw
  const separator = rest.indexOf(' b/')
  if (!raw.startsWith('a/') || separator < 0) {
    const path = parseDiffPath(raw) ?? raw
    return { oldPath: path, newPath: path, path }
  }
  const oldPath = rest.slice(0, separator)
  const newPath = rest.slice(separator + 3)
  return { oldPath, newPath, path: newPath }
}

/**
 * Parse a standard Git unified diff into files, hunks, and numbered lines.
 * @param diff - unified diff text.
 * @returns parsed file sections in diff order.
 */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: MutableFile[] = []
  let currentFile: MutableFile | undefined
  let currentHunk: MutableHunk | undefined
  let inHunk = false
  let oldLine = 0
  let newLine = 0
  const ensureFile = (path: string): MutableFile => {
    if (currentFile !== undefined) return currentFile
    currentFile = { path, oldPath: null, newPath: path, binary: false, hunks: [] }
    files.push(currentFile)
    return currentFile
  }
  for (const line of diff.split(/\r?\n/u)) {
    if (line.startsWith('diff --git ')) {
      const pair = parseHeaderPair(line.slice('diff --git '.length))
      currentFile = { path: pair.path, oldPath: pair.oldPath, newPath: pair.newPath, binary: false, hunks: [] }
      files.push(currentFile)
      currentHunk = undefined
      inHunk = false
      continue
    }
    if (line.startsWith('@@ ')) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line)
      if (match === null) continue
      const file = ensureFile('')
      const hunk: MutableHunk = {
        header: line,
        oldStart: Number(match[1] ?? '0'),
        oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3] ?? '0'),
        newLines: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      }
      file.hunks.push(hunk)
      currentHunk = hunk
      inHunk = true
      oldLine = hunk.oldStart
      newLine = hunk.newStart
      continue
    }
    if (inHunk && currentHunk !== undefined) {
      if (line.startsWith('+')) {
        currentHunk.lines.push({ kind: 'addition', oldLine: undefined, newLine, text: line.slice(1) })
        newLine += 1
      } else if (line.startsWith('-')) {
        currentHunk.lines.push({ kind: 'deletion', oldLine, newLine: undefined, text: line.slice(1) })
        oldLine += 1
      } else if (line.startsWith('\\')) {
        currentHunk.lines.push({ kind: 'meta', oldLine: undefined, newLine: undefined, text: line })
      } else {
        const text = line.startsWith(' ') ? line.slice(1) : line
        currentHunk.lines.push({ kind: 'context', oldLine, newLine, text })
        oldLine += 1
        newLine += 1
      }
      continue
    }
    if (line.startsWith('--- ')) {
      const oldPath = parseDiffPath(line.slice(4))
      const file = ensureFile(oldPath ?? '')
      file.oldPath = oldPath
      if (file.newPath === null && oldPath !== null) {
        file.path = oldPath
        file.newPath = oldPath
      }
      continue
    }
    if (line.startsWith('+++ ')) {
      const newPath = parseDiffPath(line.slice(4))
      const file = currentFile ?? ensureFile(newPath ?? '')
      file.newPath = newPath
      if (newPath !== null) {
        file.path = newPath
        if (file.oldPath === null) file.oldPath = newPath
      }
      continue
    }
    if ((line.startsWith('Binary files ') || line === 'GIT binary patch') && currentFile !== undefined) {
      currentFile.binary = true
    }
  }
  return files.map(file => ({
    ...file,
    hunks: file.hunks.map(hunk => ({ ...hunk, lines: [...hunk.lines] })),
  }))
}

/** One selected new-file line range inside a diff file. */
export interface DiffLineSelection {
  /** Repository-relative file path containing the selected lines. */
  readonly file: string
  /** One-based inclusive start line in the new file. */
  readonly startLine: number
  /** One-based inclusive end line in the new file. */
  readonly endLine: number
}

/** Props of the unified Diff viewer. */
export interface DiffViewerProps {
  /** Unified diff text to render. */
  readonly diff: string
  /** Existing line comments to attach beneath their starting line. */
  readonly comments?: readonly LineComment[]
  /** Called when a single new-file line is selected. */
  readonly onSelectLine?: (file: string, line: number) => void
  /** Called when a single line is clicked or Shift-click extends the draft range. */
  readonly onSelectRange?: (file: string, startLine: number, endLine: number) => void
  /** Called when the inline draft card saves a comment. */
  readonly onAddComment?: (comment: LineComment) => void
  /** Namespace translate. */
  readonly t: DiffViewerTranslate
}

const NO_COMMENTS: readonly LineComment[] = []

const LINE_CLASS = {
  context: undefined,
  addition: css.addition,
  deletion: css.deletion,
  meta: undefined,
} satisfies Record<DiffLine['kind'], string | undefined>

function commentRange(comment: LineComment): string {
  if (comment.endLine === undefined || comment.endLine === comment.startLine) return String(comment.startLine)
  return `${String(comment.startLine)}-${String(comment.endLine)}`
}

function parseEndLine(value: string, startLine: number): number {
  const parsed = Number.parseInt(value.trim(), 10)
  return Number.isSafeInteger(parsed) && parsed >= startLine ? parsed : startLine
}

interface ActiveDraft extends DiffLineSelection {
  /** Raw text of the end-line input. */
  readonly endLineDraft: string
  /** Current draft comment body. */
  readonly body: string
}

type SelectLineHandler = (file: string, line: number, shiftKey: boolean) => void

function DiffDraftCard({
  draft, onEndLineChange, onBodyChange, onSubmit, onCancel, t,
}: {
  readonly draft: ActiveDraft
  readonly onEndLineChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onBodyChange: (event: ChangeEvent<HTMLTextAreaElement>) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
  readonly t: DiffViewerTranslate
}): ReactNode {
  const { file, startLine, endLine, endLineDraft, body } = draft
  const range = startLine === endLine
    ? t('diff.lineNumber', { line: startLine })
    : t('diff.lineRange', { start: startLine, end: endLine })
  const canSave = body.trim() !== ''
  const handleSubmit = useCallback((event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (canSave) onSubmit()
  }, [canSave, onSubmit])
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      onCancel()
      return
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      if (canSave) onSubmit()
    }
  }, [canSave, onCancel, onSubmit])
  return <form className={css.draftCard} data-diff-draft="" data-file={file} data-start-line={String(startLine)}
    data-end-line={String(endLine)} onSubmit={handleSubmit}>
    <span className={css.draftAnchor}>{t('review.commentingOn', { file, line: range })}</span>
    <label className={css.draftField}>
      <span className={css.draftLabel}>{t('review.endLine')}</span>
      <input className={css.draftInput} type="number" min={startLine} value={endLineDraft}
        onChange={onEndLineChange} />
    </label>
    <textarea className={css.draftTextarea} aria-label={t('review.commentBody')}
      placeholder={t('review.commentBodyPlaceholder')} value={body} onChange={onBodyChange}
      onKeyDown={handleKeyDown} autoFocus />
    <div className={css.draftActions}>
      <Button type="submit" variant="primary" size="sm" disabled={!canSave}>{t('review.saveComment')}</Button>
      <Button variant="ghost" size="sm" onClick={onCancel}>{t('cancel')}</Button>
    </div>
  </form>
}

function DiffLineRow({
  file, line, comments, selected, onSelect, t,
}: {
  readonly file: string
  readonly line: DiffLine
  readonly comments: readonly LineComment[]
  readonly selected: boolean
  readonly onSelect: SelectLineHandler | undefined
  readonly t: DiffViewerTranslate
}): ReactNode {
  const lineNumber = line.newLine
  const handleSelect = useCallback((event: MouseEvent<HTMLButtonElement>): void => {
    if (lineNumber !== undefined && onSelect !== undefined) onSelect(file, lineNumber, event.shiftKey)
  }, [file, lineNumber, onSelect])
  if (line.kind === 'meta') {
    return <div className={css.metaLine} data-diff-line="" data-kind="meta">{line.text}</div>
  }
  let sign = ' '
  if (line.kind === 'addition') sign = '+'
  else if (line.kind === 'deletion') sign = '-'
  const className = [
    css.line,
    LINE_CLASS[line.kind],
    selected ? css.lineSelected : undefined,
  ].filter(part => part !== undefined && part !== '').join(' ')
  return <Fragment>
    <div className={className} data-diff-line="" data-kind={line.kind} data-selected={selected ? 'true' : undefined}
      data-old-line={line.oldLine === undefined ? undefined : String(line.oldLine)}
      data-new-line={line.newLine === undefined ? undefined : String(line.newLine)}>
      <span className={css.lineNumber}>{line.oldLine ?? ''}</span>
      {lineNumber === undefined
        ? <span className={css.lineNumber} />
        : <button type="button" className={[css.lineNumber, css.lineNumberButton].join(' ')}
          aria-label={t('diff.selectLine', { line: lineNumber })} aria-pressed={selected}
          onClick={handleSelect}>{lineNumber}</button>}
      <span className={css.sign} aria-hidden="true">{sign}</span>
      <code className={css.code}>{line.text}</code>
      {lineNumber !== undefined && onSelect !== undefined
        ? <button type="button" className={css.commentButton} aria-label={t('diff.commentLine', { line: lineNumber })}
          onClick={handleSelect}>{t('diff.comment')}</button>
        : <span className={css.commentSpacer} />}
    </div>
    {comments.map(comment => <div key={`${comment.file}:${String(comment.startLine)}:${comment.body}`}
      className={css.comment} data-diff-comment="">
      <span className={css.commentRange}>{t('diff.commentRange', { range: commentRange(comment) })}</span>
      <span className={css.commentBody}>{comment.body}</span>
    </div>)}
  </Fragment>
}

function DiffFileView({
  file, comments, draft, onSelect, onDraftEndLineChange, onDraftBodyChange, onDraftSubmit, onDraftCancel, t,
}: {
  readonly file: DiffFile
  readonly comments: readonly LineComment[]
  readonly draft: ActiveDraft | null
  readonly onSelect: SelectLineHandler | undefined
  readonly onDraftEndLineChange: (event: ChangeEvent<HTMLInputElement>) => void
  readonly onDraftBodyChange: (event: ChangeEvent<HTMLTextAreaElement>) => void
  readonly onDraftSubmit: () => void
  readonly onDraftCancel: () => void
  readonly t: DiffViewerTranslate
}): ReactNode {
  const localDraft = draft !== null && draft.file === file.path ? draft : null
  let anchorLine: number | null = null
  if (localDraft !== null) {
    const hasEndLine = file.hunks.some(hunk => hunk.lines.some(line => line.newLine === localDraft.endLine))
    anchorLine = hasEndLine ? localDraft.endLine : localDraft.startLine
  }
  return <section className={css.file} data-diff-file={file.path}>
    <header className={css.fileHeader}>
      <span className={css.filePath}>{file.path}</span>
      {file.binary ? <span className={css.fileNote}>{t('diff.binary')}</span> : null}
    </header>
    {file.hunks.map((hunk, hunkIndex) => <div key={`${file.path}:${String(hunkIndex)}`} className={css.hunk}>
      <div className={css.hunkHeader}>{hunk.header}</div>
      {hunk.lines.map((line, lineIndex) => {
        const attached = line.newLine === undefined
          ? NO_COMMENTS
          : comments.filter(comment => comment.file === file.path && comment.startLine === line.newLine)
        const selected = localDraft !== null && line.newLine !== undefined
          && line.newLine >= localDraft.startLine && line.newLine <= localDraft.endLine
        return <Fragment key={`${file.path}:${String(hunkIndex)}:${String(lineIndex)}`}>
          <DiffLineRow file={file.path} line={line} comments={attached} selected={selected}
            onSelect={onSelect} t={t} />
          {localDraft !== null && anchorLine !== null && line.newLine === anchorLine
            ? <DiffDraftCard draft={localDraft} onEndLineChange={onDraftEndLineChange}
              onBodyChange={onDraftBodyChange} onSubmit={onDraftSubmit} onCancel={onDraftCancel} t={t} />
            : null}
        </Fragment>
      })}
    </div>)}
  </section>
}

/**
 * Render a unified diff grouped by file and hunk, with old/new line numbers,
 * add/delete highlighting, line comments under their anchor lines, and an
 * inline comment draft card for a clicked line or Shift-click line range.
 * @param props - diff text, attached comments, selection/save callbacks, and copy.
 * @returns the diff viewer element or its empty state.
 */
export function DiffViewer({
  diff, comments = NO_COMMENTS, onSelectLine, onSelectRange, onAddComment, t,
}: DiffViewerProps): ReactNode {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff])
  const [draft, setDraft] = useState<DiffLineSelection | null>(null)
  const [endLineDraft, setEndLineDraft] = useState('')
  const [body, setBody] = useState('')
  const handleSelect = useCallback<SelectLineHandler>((file, line, shiftKey) => {
    const extend = shiftKey && draft !== null && draft.file === file
    const startLine = extend ? Math.min(draft.startLine, line) : line
    const endLine = extend ? Math.max(draft.startLine, line) : line
    setDraft({ file, startLine, endLine })
    setEndLineDraft(String(endLine))
    setBody('')
    if (!extend) onSelectLine?.(file, line)
    onSelectRange?.(file, startLine, endLine)
  }, [draft, onSelectLine, onSelectRange])
  const handleEndLineChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setEndLineDraft(event.target.value)
  }, [])
  const handleBodyChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>): void => {
    setBody(event.target.value)
  }, [])
  const handleCancel = useCallback((): void => {
    setDraft(null)
    setEndLineDraft('')
    setBody('')
  }, [])
  const handleSubmit = useCallback((): void => {
    if (draft === null) return
    const text = body.trim()
    if (text === '') return
    const endLine = parseEndLine(endLineDraft, draft.startLine)
    onAddComment?.({
      file: draft.file,
      startLine: draft.startLine,
      ...(endLine === draft.startLine ? {} : { endLine }),
      body: text,
    })
    handleCancel()
  }, [body, draft, endLineDraft, handleCancel, onAddComment])
  const activeDraft: ActiveDraft | null = draft === null ? null : {
    ...draft,
    endLine: parseEndLine(endLineDraft, draft.startLine),
    endLineDraft,
    body,
  }
  if (files.length === 0) return <div className={css.empty} role="status">{t('diff.empty')}</div>
  return <div className={css.viewer}>
    {files.map(file => <DiffFileView key={file.path} file={file} comments={comments}
      draft={activeDraft} onSelect={handleSelect}
      onDraftEndLineChange={handleEndLineChange} onDraftBodyChange={handleBodyChange}
      onDraftSubmit={handleSubmit} onDraftCancel={handleCancel} t={t} />)}
  </div>
}
