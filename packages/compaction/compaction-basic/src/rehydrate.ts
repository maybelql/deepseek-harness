/**
 * Active-file tracking and post-compaction Markdown rehydration helpers.
 *
 * @module @deepseek-ai/dsh-compaction-basic/rehydrate
 */

import { readFile } from 'node:fs/promises'
import { TextDecoder } from 'node:util'

/** File interaction kind recorded for one active file. */
export type TouchedFileAction = 'read' | 'write' | 'edit'

/** One recently touched file, ranked by action priority and recency. */
export interface TouchedFileEntry {
  /** File path as recorded from the tool arguments. */
  readonly path: string
  /** Millisecond timestamp of the latest touch. */
  readonly touchedAt: number
  /** Highest-priority action observed for this path. */
  readonly action: TouchedFileAction
}

/** Character and file budgets for post-compaction rehydration text. */
export interface BuildPostCompactRehydrationOptions {
  /** Maximum number of files included; defaults to `5`. */
  readonly maxFiles?: number
  /** Maximum characters read from one file; defaults to `2000`. */
  readonly maxCharsPerFile?: number
  /** Maximum characters across all included file excerpts; defaults to `8000`. */
  readonly maxTotalChars?: number
}

const DEFAULT_MAX_FILES = 5
const DEFAULT_MAX_CHARS_PER_FILE = 2000
const DEFAULT_MAX_TOTAL_CHARS = 8000
const TRUNCATION_MARKER = '\n... [truncated]'

/** Higher-priority actions sort before lower-priority ones. */
function actionPriority(action: TouchedFileAction): number {
  return action === 'read' ? 1 : 2
}

/** Rank writes and edits above reads, then newer touches above older ones. */
function compareTouchedFiles(left: TouchedFileEntry, right: TouchedFileEntry): number {
  const byPriority = actionPriority(right.action) - actionPriority(left.action)
  if (byPriority !== 0) return byPriority
  if (left.touchedAt !== right.touchedAt) return right.touchedAt - left.touchedAt
  if (left.path < right.path) return -1
  if (left.path > right.path) return 1
  return 0
}

/** Clamp a caller-supplied integer budget, falling back only when undefined. */
function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.floor(value))
}

/** Truncate by Unicode code points without splitting a surrogate pair. */
function truncateText(text: string, maxChars: number): string {
  const codePoints = Array.from(text)
  if (codePoints.length <= maxChars) return text
  if (maxChars <= 0) return ''
  const markerPoints = Array.from(TRUNCATION_MARKER)
  if (maxChars <= markerPoints.length) return codePoints.slice(0, maxChars).join('')
  return codePoints.slice(0, maxChars - markerPoints.length).join('') + TRUNCATION_MARKER
}

/** Choose a Markdown fence longer than any backtick run inside the excerpt. */
function fenceFor(content: string): string {
  let longest = 0
  for (const match of content.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length)
  }
  return '`'.repeat(Math.max(3, longest + 1))
}

/** Read a UTF-8 text file, returning undefined for missing, binary, or unreadable files. */
async function readTextFile(path: string): Promise<string | undefined> {
  let buffer: Buffer
  try {
    buffer = await readFile(path)
  } catch (_missingOrUnreadable) {
    return undefined
  }
  if (buffer.includes(0)) return undefined
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch (_invalidUtf8OrBinary) {
    return undefined
  }
  if (text.includes('\u0000')) return undefined
  return text
}

/** Tracks recently touched files per session for post-compaction rehydration. */
export class ActiveFileTracker {
  private readonly sessions = new Map<string, Map<string, TouchedFileEntry>>()

  /**
   * Record a successful read, write, or edit touch for one session.
   * Duplicate paths keep the highest-priority action and refresh their timestamp.
   * @param sessionId - owning session identifier.
   * @param path - touched file path.
   * @param action - interaction kind observed from the tool call.
   */
  record(sessionId: string, path: string, action: TouchedFileAction): void {
    const normalizedPath = path.trim()
    if (normalizedPath.length === 0) return
    let files = this.sessions.get(sessionId)
    if (files === undefined) {
      files = new Map()
      this.sessions.set(sessionId, files)
    }
    const previous = files.get(normalizedPath)
    const nextAction = previous !== undefined && actionPriority(previous.action) > actionPriority(action)
      ? previous.action
      : action
    files.set(normalizedPath, Object.freeze({
      path: normalizedPath,
      touchedAt: Date.now(),
      action: nextAction,
    }))
  }

  /**
   * Return the highest-ranked touched files for one session.
   * @param sessionId - session identifier to inspect.
   * @param limit - maximum number of entries to return; defaults to `5`.
   * @returns entries ordered with writes/edits above reads, then newest first.
   */
  getTopFiles(sessionId: string, limit = 5): readonly TouchedFileEntry[] {
    const files = this.sessions.get(sessionId)
    if (files === undefined) return []
    const max = normalizeLimit(limit, 5)
    if (max <= 0) return []
    return [...files.values()].sort(compareTouchedFiles).slice(0, max)
  }

  /**
   * Drop all recorded files for one session.
   * @param sessionId - session identifier to clear.
   */
  clear(sessionId: string): void {
    this.sessions.delete(sessionId)
  }
}

/**
 * Build a Markdown section rehydrating recently touched files after compaction.
 * Missing, binary, NUL-containing, or unreadable files are skipped without throwing.
 * @param files - touched files to consider, in priority order.
 * @param options - optional file-count and character budgets.
 * @returns a `<post-compact-active-files>` section, or undefined when no file could be included.
 */
export async function buildPostCompactRehydration(
  files: readonly TouchedFileEntry[],
  options: BuildPostCompactRehydrationOptions = {},
): Promise<string | undefined> {
  const maxFiles = normalizeLimit(options.maxFiles, DEFAULT_MAX_FILES)
  const maxCharsPerFile = normalizeLimit(options.maxCharsPerFile, DEFAULT_MAX_CHARS_PER_FILE)
  const maxTotalChars = normalizeLimit(options.maxTotalChars, DEFAULT_MAX_TOTAL_CHARS)
  if (maxFiles === 0 || maxCharsPerFile === 0 || maxTotalChars === 0) return undefined

  const sections: string[] = []
  let usedChars = 0
  for (const file of files.slice(0, maxFiles)) {
    if (usedChars >= maxTotalChars) break
    const content = await readTextFile(file.path)
    if (content === undefined) continue
    const allowance = Math.min(maxCharsPerFile, maxTotalChars - usedChars)
    if (allowance <= 0) break
    const excerpt = truncateText(content, allowance)
    usedChars += excerpt.length
    const fence = fenceFor(excerpt)
    sections.push(`### ${file.path} (${file.action})\n${fence}\n${excerpt}\n${fence}`)
  }
  if (sections.length === 0) return undefined
  return [
    '<post-compact-active-files>',
    'Recently read or modified files restored after compaction:',
    '',
    sections.join('\n\n'),
    '</post-compact-active-files>',
  ].join('\n')
}
