/**
 * Portable Context Handoff: collects workspace facts and a budgeted transcript
 * digest when a Session switches external harnesses or resumes a native session
 * whose DSH watermark is behind the last committed turn.
 * @module
 */

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createProbeCli } from '@deepseek-ai/dsh-harness-registry'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'

/** One chronological conversation entry considered for a handoff digest. */
export interface HandoffEntry {
  /** Durable DSH turn number the entry belongs to, when one exists. */
  readonly turn: number
  /** Conversation role of the entry. */
  readonly role: 'user' | 'assistant' | 'tool'
  /** Producer provider or harness label for assistant attribution. */
  readonly provider?: string
  /** Plain text content of the entry. */
  readonly text: string
  /** Whether a tool result failed. */
  readonly isError?: boolean
}

/** Workspace facts injected into a handoff digest. */
export interface WorkspaceFacts {
  /** Current git branch, when available. */
  readonly branch?: string
  /** Current short commit id, when available. */
  readonly baseCommit?: string
  /** Raw `git status --short` lines. */
  readonly status: readonly string[]
  /** Raw `git diff --stat` output. */
  readonly diffStat: string
  /** Changed file paths parsed from status lines. */
  readonly changedFiles: readonly string[]
}

/** Options for building one portable handoff package. */
export interface BuildHandoffInput {
  /** Harness that supplied the prior history, or `dsh` for the native loop. */
  readonly fromHarnessId: string
  /** Harness receiving the handoff. */
  readonly toHarnessId: string
  /** Prior conversation entries in chronological order. */
  readonly entries: readonly HandoffEntry[]
  /** The current user instruction, appended verbatim at the end. */
  readonly currentPrompt: string
  /** Workspace facts captured from the session working directory. */
  readonly workspaceFacts?: WorkspaceFacts
  /** Maximum estimated tokens available to the handoff package. */
  readonly budgetTokens: number
  /** First inclusive DSH event sequence covered by this handoff. */
  readonly coveredFromSeq: SessionSeq
  /** Last inclusive DSH event sequence covered by this handoff. */
  readonly coveredThroughSeq: SessionSeq
}

/** One prepared handoff package ready for injection and persistence. */
export interface PortableHandoff {
  /** Prompt text handed to the receiving harness. */
  readonly prompt: string
  /** Structured handoff digest persisted in `harness/context-handoff`. */
  readonly summaryDigest: string
  /** Estimated token count of the digest. */
  readonly estimatedTokens: number
  /** Working-tree files changed before the handoff. */
  readonly changedFiles: string[]
  /** First inclusive DSH event sequence covered by this handoff. */
  readonly coveredFromSeq: SessionSeq
  /** Last inclusive DSH event sequence covered by this handoff. */
  readonly coveredThroughSeq: SessionSeq
  /** Whether older turns were folded out of the recent layer. */
  readonly hadToFold: boolean
  /** Number of historical turns folded into the outline. */
  readonly foldedTurnCount: number
}

/**
 * Estimate token count from text length using the conventional four-characters-per-token heuristic.
 * @param text - text to estimate.
 * @returns positive estimated token count.
 */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

/**
 * Parse changed file paths out of `git status --short` lines, including rename arrows and quoted paths.
 * @param lines - status output lines.
 * @returns unique changed file paths in observed order.
 */
export function parseStatusFiles(lines: readonly string[]): string[] {
  const files: string[] = []
  const seen = new Set<string>()
  for (const raw of lines) {
    const line = raw.trimEnd()
    if (line === '') continue
    const body = line.length > 3 ? line.slice(3).trim() : line.trim()
    if (body === '') continue
    const arrow = body.lastIndexOf(' -> ')
    let path = (arrow === -1 ? body : body.slice(arrow + 4)).trim()
    if (path.startsWith('"') && path.endsWith('"') && path.length > 1) path = path.slice(1, -1)
    if (path === '' || seen.has(path)) continue
    seen.add(path)
    files.push(path)
  }
  return files
}

/** Empty workspace facts used when git metadata is unavailable. */
export const EMPTY_WORKSPACE_FACTS: WorkspaceFacts = Object.freeze({
  status: [],
  diffStat: '',
  changedFiles: [],
})

/** Dependencies for reading workspace facts through the managed subprocess seam. */
export interface WorkspaceFactsOptions {
  /** Working directory to inspect; absent yields empty facts. */
  readonly cwd?: string | undefined
  /** Managed subprocess runtime used for git commands. */
  readonly subprocess: SubprocessRuntime
  /** Platform used by the CLI helper. */
  readonly platform: NodeJS.Platform
  /** Home directory used by the CLI helper. */
  readonly homeDir: string
  /** Per-command timeout in milliseconds. */
  readonly timeoutMs: number
}

/**
 * Collect git workspace facts for a handoff: branch, short commit, status, diff stat, and changed files.
 * Failures are contained and yield the facts gathered so far, so a non-git directory never blocks a handoff.
 * @param options - working directory and subprocess seams.
 * @returns workspace facts with empty collections when git is unavailable.
 */
export async function readWorkspaceFacts(options: WorkspaceFactsOptions): Promise<WorkspaceFacts> {
  const cwd = options.cwd
  if (cwd === undefined) return EMPTY_WORKSPACE_FACTS
  try {
    await stat(join(cwd, '.git'))
  } catch (_notAGitWorkspace: unknown) {
    return EMPTY_WORKSPACE_FACTS
  }
  const cli = createProbeCli({
    subprocess: options.subprocess,
    signal: new AbortController().signal,
    timeoutMs: options.timeoutMs,
    homeDir: options.homeDir,
    platform: options.platform,
  })
  try {
    const statusResult = await cli.run(['git', '-C', cwd, 'status', '--short']).catch(() => undefined)
    const status = statusResult?.exitCode === 0
      ? statusResult.stdout.split(/\r?\n/u).filter(line => line.trim() !== '')
      : []
    const diffResult = await cli.run(['git', '-C', cwd, 'diff', '--stat']).catch(() => undefined)
    const diffStat = diffResult?.exitCode === 0 ? diffResult.stdout.trim() : ''
    const branchResult = await cli.run(['git', '-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD']).catch(() => undefined)
    const branch = branchResult?.exitCode === 0 ? branchResult.stdout.trim() : undefined
    const headResult = await cli.run(['git', '-C', cwd, 'rev-parse', '--short', 'HEAD']).catch(() => undefined)
    const baseCommit = headResult?.exitCode === 0 ? headResult.stdout.trim() : undefined
    return {
      ...(branch === undefined || branch === '' ? {} : { branch }),
      ...(baseCommit === undefined || baseCommit === '' ? {} : { baseCommit }),
      status,
      diffStat,
      changedFiles: parseStatusFiles(status),
    }
  } finally {
    await cli.release()
  }
}

/** Internally collected text entry with its turn number. */
interface TextEntry {
  readonly turn: number
  readonly role: 'user' | 'assistant' | 'tool'
  readonly text: string
  readonly provider?: string
  readonly isError?: boolean
}

/** Collect the text blocks of a message-like content array. */
function messageText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as Record<string, unknown>
    if (record['type'] === 'text' && typeof record['text'] === 'string' && record['text'] !== '') {
      texts.push(record['text'])
    }
  }
  return texts.join('\n')
}

/**
 * Reconstruct chronological handoff entries from committed DSH Session events within an inclusive sequence range.
 * @param events - Session events in log order.
 * @param coveredFromSeq - first inclusive sequence included.
 * @param coveredThroughSeq - last inclusive sequence included.
 * @returns ordered entries with user prompts, assistant replies, and tool result summaries.
 */
export function collectHandoffEntries(
  events: readonly SessionEvent[],
  coveredFromSeq: SessionSeq,
  coveredThroughSeq: SessionSeq,
): HandoffEntry[] {
  const from = Number(coveredFromSeq)
  const through = Number(coveredThroughSeq)
  let turn = 0
  const toolNames = new Map<string, string>()
  const entries: TextEntry[] = []
  for (const event of events) {
    const seq = Number(event.seq)
    if (seq < from || seq > through) continue
    switch (event.type) {
      case 'turn/start':
        turn = event.data.turn
        break
      case 'user/message': {
        const text = messageText(event.data.content)
        if (text !== '') entries.push({ turn, role: 'user', text })
        break
      }
      case 'assistant/message': {
        const data = event.data
        const text = messageText(data.message.content)
        if (text !== '') {
          entries.push({ turn, role: 'assistant', text, provider: data.message.source.provider })
        }
        break
      }
      case 'tool/call':
        toolNames.set(event.data.callId, event.data.name)
        break
      case 'tool/result': {
        const result = event.data.message
        const name = toolNames.get(result.toolCallId) ?? 'tool'
        const text = messageText(result.content)
        const summary = text.length > 240 ? `${text.slice(0, 240)}…` : text
        entries.push({
          turn,
          role: 'tool',
          text: `[${name}] ${result.isError === true ? 'failed' : 'ok'}${summary === '' ? '' : `: ${summary}`}`,
          ...(result.isError === true ? { isError: true } : {}),
        })
        break
      }
      default:
        break
    }
  }
  return entries
}

/** Truncate text to an estimated token budget, appending an ellipsis when cut. */
function truncateToTokens(text: string, budgetTokens: number): string {
  const maxChars = Math.max(16, budgetTokens * 4)
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

/** Render one historical turn block. */
function renderTurn(turn: number, entries: readonly HandoffEntry[]): string {
  const lines: string[] = [`### Turn ${turn}`]
  for (const entry of entries) {
    if (entry.role === 'user') lines.push(`User: ${entry.text}`)
    else if (entry.role === 'assistant') {
      const tag = entry.provider === undefined || entry.provider === '' ? '' : ` (@${entry.provider})`
      lines.push(`Assistant${tag}: ${entry.text}`)
    } else lines.push(`Tool${entry.isError === true ? ' (failed)' : ''}: ${entry.text}`)
  }
  return lines.join('\n')
}

/** Render workspace facts as a digest section. */
function renderWorkspaceFacts(facts: WorkspaceFacts): string {
  const lines = ['## Workspace facts']
  if (facts.branch !== undefined && facts.branch !== '') lines.push(`Branch: ${facts.branch}`)
  if (facts.baseCommit !== undefined && facts.baseCommit !== '') lines.push(`Base commit: ${facts.baseCommit}`)
  if (facts.status.length > 0) {
    lines.push('git status --short:', '```text', ...facts.status, '```')
  } else {
    lines.push('git status --short: (clean or unavailable)')
  }
  if (facts.diffStat !== '') {
    lines.push('git diff --stat:', '```text', facts.diffStat, '```')
  }
  lines.push(`Changed files: ${facts.changedFiles.length === 0 ? '(none)' : facts.changedFiles.join(', ')}`)
  return lines.join('\n')
}

/**
 * Build one budgeted portable handoff digest. The initial user request and the current
 * instruction are never truncated; recent turns fill up to 70% of the token budget from
 * newest to oldest, and older turns are folded into a short outline.
 * @param input - history entries, workspace facts, budget, coverage range, and current instruction.
 * @returns the handoff package persisted and injected into the receiving harness.
 */
export function buildPortableHandoff(input: BuildHandoffInput): PortableHandoff {
  const changedFiles = [...(input.workspaceFacts?.changedFiles ?? [])]
  const headerLines = [
    '# Portable Context Handoff',
    `From: ${input.fromHarnessId}`,
    `To: ${input.toHarnessId}`,
    `Covered DSH seq: ${String(input.coveredFromSeq)}..${String(input.coveredThroughSeq)}`,
    `Budget: ${String(input.budgetTokens)} tokens`,
  ]
  if (Number(input.coveredFromSeq) > 0) {
    headerLines.push(`Mode: delta handoff after event ${String(Number(input.coveredFromSeq) - 1)}`)
  }
  const header = headerLines.join('\n')

  const turns = new Map<number, TextEntry[]>()
  for (const entry of input.entries) {
    const list = turns.get(entry.turn)
    if (list === undefined) turns.set(entry.turn, [entry])
    else list.push(entry)
  }
  const orderedTurns = [...turns.entries()].sort(([left], [right]) => left - right)

  const firstUser = input.entries.find(entry => entry.role === 'user')
  const anchorText = firstUser?.text ?? input.entries[0]?.text
  const anchorSection = anchorText === undefined ? undefined : `## Initial request\n${anchorText}`
  const workspaceSection = input.workspaceFacts === undefined ? undefined : renderWorkspaceFacts(input.workspaceFacts)

  const recentBudget = Math.max(200, Math.floor(input.budgetTokens * 0.7))
  const selected: string[] = []
  let usedTokens = 0
  let selectedTurns = 0
  for (let index = orderedTurns.length - 1; index >= 0; index -= 1) {
    const [turnNumber, turnEntries] = orderedTurns[index] as [number, TextEntry[]]
    const block = renderTurn(turnNumber, turnEntries)
    const blockTokens = estimateTokens(block)
    if (blockTokens <= recentBudget - usedTokens) {
      selected.unshift(block)
      usedTokens += blockTokens
      selectedTurns += 1
      continue
    }
    if (selected.length === 0) {
      const truncated = truncateToTokens(block, Math.max(64, recentBudget))
      selected.unshift(truncated)
      usedTokens += estimateTokens(truncated)
      selectedTurns += 1
    }
    break
  }
  const foldedTurns = orderedTurns.slice(0, Math.max(0, orderedTurns.length - selectedTurns))
  const foldedLine = foldedTurns.length === 0
    ? undefined
    : `## Earlier turns\nTurns ${String(foldedTurns[0]?.[0] ?? 0)}-${String(foldedTurns.at(-1)?.[0] ?? 0)} were folded to fit the ${String(input.budgetTokens)}-token budget. `
      + 'Full history remains available through `collab_read_session_history(sessionId, fromTurn, toTurn)`.'

  const sections: string[] = [header]
  if (anchorSection !== undefined) sections.push(anchorSection)
  if (workspaceSection !== undefined) sections.push(workspaceSection)
  if (selected.length > 0) sections.push(`## Recent conversation\n${selected.join('\n\n')}`)
  if (foldedLine !== undefined) sections.push(foldedLine)
  sections.push(`## Current instruction\n${input.currentPrompt}`)
  const summaryDigest = sections.join('\n\n')
  return {
    prompt: summaryDigest,
    summaryDigest,
    estimatedTokens: estimateTokens(summaryDigest),
    changedFiles,
    coveredFromSeq: input.coveredFromSeq,
    coveredThroughSeq: input.coveredThroughSeq,
    hadToFold: foldedTurns.length > 0,
    foldedTurnCount: foldedTurns.length,
  }
}
