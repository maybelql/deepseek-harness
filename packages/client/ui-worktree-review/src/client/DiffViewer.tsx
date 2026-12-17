/** Unified Diff viewer for Worktree review: hunks, line numbers, add/delete highlighting, and line comments. */
import { Fragment, useCallback, useMemo } from 'react'
import type { ReactNode } from 'react'
import type { LineComment } from '@deepseek-ai/dsh-api-remotes/client'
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

/** Props of the unified Diff viewer. */
export interface DiffViewerProps {
  /** Unified diff text to render. */
  readonly diff: string
  /** Existing line comments to attach beneath their starting line. */
  readonly comments?: readonly LineComment[]
  /** Called when the reader asks to comment on a new-file line. */
  readonly onSelectLine?: (file: string, line: number) => void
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

function DiffLineRow({
  file, line, comments, onSelectLine, t,
}: {
  readonly file: string
  readonly line: DiffLine
  readonly comments: readonly LineComment[]
  readonly onSelectLine: ((file: string, line: number) => void) | undefined
  readonly t: DiffViewerTranslate
}): ReactNode {
  const lineNumber = line.newLine
  const handleSelect = useCallback((): void => {
    if (lineNumber !== undefined && onSelectLine !== undefined) onSelectLine(file, lineNumber)
  }, [file, lineNumber, onSelectLine])
  if (line.kind === 'meta') {
    return <div className={css.metaLine} data-diff-line="" data-kind="meta">{line.text}</div>
  }
  const sign = line.kind === 'addition' ? '+' : line.kind === 'deletion' ? '-' : ' '
  const className = [css.line, LINE_CLASS[line.kind]].filter(part => part !== undefined && part !== '').join(' ')
  return <Fragment>
    <div className={className} data-diff-line="" data-kind={line.kind}
      data-old-line={line.oldLine === undefined ? undefined : String(line.oldLine)}
      data-new-line={line.newLine === undefined ? undefined : String(line.newLine)}>
      <span className={css.lineNumber}>{line.oldLine ?? ''}</span>
      <span className={css.lineNumber}>{line.newLine ?? ''}</span>
      <span className={css.sign} aria-hidden="true">{sign}</span>
      <code className={css.code}>{line.text}</code>
      {lineNumber !== undefined && onSelectLine !== undefined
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
  file, comments, onSelectLine, t,
}: {
  readonly file: DiffFile
  readonly comments: readonly LineComment[]
  readonly onSelectLine: ((file: string, line: number) => void) | undefined
  readonly t: DiffViewerTranslate
}): ReactNode {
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
        return <DiffLineRow key={`${file.path}:${String(hunkIndex)}:${String(lineIndex)}`} file={file.path}
          line={line} comments={attached} onSelectLine={onSelectLine} t={t} />
      })}
    </div>)}
  </section>
}

/**
 * Render a unified diff grouped by file and hunk, with old/new line numbers,
 * add/delete highlighting, and line comments under their anchor lines.
 * @param props - diff text, attached comments, optional line selection, and copy.
 * @returns the diff viewer element or its empty state.
 */
export function DiffViewer({ diff, comments = NO_COMMENTS, onSelectLine, t }: DiffViewerProps): ReactNode {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff])
  if (files.length === 0) return <div className={css.empty} role="status">{t('diff.empty')}</div>
  return <div className={css.viewer}>
    {files.map(file => <DiffFileView key={file.path} file={file} comments={comments}
      onSelectLine={onSelectLine} t={t} />)}
  </div>
}
