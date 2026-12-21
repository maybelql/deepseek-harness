/**
 * Collector for local external CLI logs: Claude Code project transcripts under
 * `~/.claude/projects/**\/*.jsonl` and Codex CLI rollouts under
 * `~/.codex/sessions/**\/*.jsonl`. Files are cached by `(mtimeMs, size)` so
 * unchanged transcripts are never re-parsed; sessions bound to DSH through
 * `harness/session-bound` are excluded to prevent double counting.
 * @module
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { makeTokenBuckets } from '../pricing.ts'
import type { TokenBuckets } from '../types.ts'
import type { CollectedSession, CollectedUsageEvent } from './types.ts'

/** Injectable directory configuration for the external CLI collector. */
export interface ExternalCliCollectorOptions {
  /** Root directory containing Claude Code project directories. */
  readonly claudeProjectsDir: string
  /** Root directory containing Codex CLI dated session directories. */
  readonly codexSessionsDir: string
}

/** Session ids to exclude because DSH already owns the underlying native session. */
export interface ExternalCliExclusionOptions {
  /** Native Claude session ids bound to DSH sessions. */
  readonly excludeClaudeSessionIds?: ReadonlySet<string>
  /** Native Codex session ids bound to DSH sessions. */
  readonly excludeCodexSessionIds?: ReadonlySet<string>
}

/** Collection result including directory availability flags. */
export interface ExternalCliCollectionResult {
  /** Collected sessions from both CLI sources after exclusions. */
  readonly sessions: readonly CollectedSession[]
  /** Whether the Claude projects directory was readable. */
  readonly claudeAvailable: boolean
  /** Whether the Codex sessions directory was readable. */
  readonly codexAvailable: boolean
}

/** Parse-cache counters exposed for diagnostics and tests. */
export interface ExternalCliParseStats {
  /** Files parsed since collector creation. */
  readonly parsedFiles: number
  /** File cache hits served without parsing. */
  readonly cacheHits: number
  /** Current cache entry count. */
  readonly cachedFiles: number
}

const TITLE_MAX_CHARS = 80

interface CachedFileEntry {
  readonly mtimeMs: number
  readonly size: number
  readonly sessions: readonly CollectedSession[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeNumber(value: unknown): number | undefined {
  const number = finiteNumber(value)
  return number !== undefined && number >= 0 ? number : undefined
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function shortTitle(text: string): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim()
  return collapsed.length <= TITLE_MAX_CHARS ? collapsed : `${collapsed.slice(0, TITLE_MAX_CHARS - 1)}…`
}

function parseJsonLine(line: string): unknown {
  try {
    const value: unknown = JSON.parse(line)
    return value
  } catch (_malformedJsonLine: unknown) {
    // Malformed JSONL lines are skipped without discarding the rest of the file.
    return undefined
  }
}

function linesOf(text: string): string[] {
  const normalized = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
  return normalized.split(/\r?\n/u)
}

function textFromContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  const parts: string[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if ((item.type === 'text' || item.type === 'input_text') && typeof item.text === 'string') parts.push(item.text)
  }
  return parts.join(' ')
}

interface ClaudeSessionAccumulator {
  readonly sessionId: string
  cwd: string | undefined
  title: string | undefined
  summaryTitle: string | undefined
  createdAt: number | undefined
  updatedAt: number | undefined
  turn: number
  readonly stepByTurn: Map<number, number>
}

interface ClaudeRecordEntry {
  readonly sessionId: string
  readonly order: number
  record: CollectedUsageEvent
}

function updateRange(
  state: { createdAt: number | undefined; updatedAt: number | undefined },
  timestamp: number,
): void {
  state.createdAt = state.createdAt === undefined ? timestamp : Math.min(state.createdAt, timestamp)
  state.updatedAt = state.updatedAt === undefined ? timestamp : Math.max(state.updatedAt, timestamp)
}

/**
 * Parse one Claude Code JSONL transcript into unfiltered sessions. Assistant
 * usage snapshots sharing a `message.id` are deduplicated within the file,
 * keeping the snapshot with the highest output token count (last seen on ties).
 * @param text - complete JSONL file contents.
 * @param options - fallback timestamp and session id used when a line omits them.
 * @param options.fallbackTimestampMs - timestamp used when a record has no valid timestamp.
 * @param options.fallbackSessionId - session id used when records omit `sessionId`.
 * @returns one collected session per distinct session id present in the file.
 */
export function parseClaudeJsonl(
  text: string,
  options: { readonly fallbackTimestampMs: number; readonly fallbackSessionId?: string },
): CollectedSession[] {
  const accounts = new Map<string, ClaudeSessionAccumulator>()
  const records = new Map<string, ClaudeRecordEntry>()
  const fallbackId = options.fallbackSessionId ?? 'claude-session'
  let currentSessionId = fallbackId
  let order = 0

  const accountOf = (sessionId: string): ClaudeSessionAccumulator => {
    let account = accounts.get(sessionId)
    if (account === undefined) {
      account = {
        sessionId,
        cwd: undefined,
        title: undefined,
        summaryTitle: undefined,
        createdAt: undefined,
        updatedAt: undefined,
        turn: 0,
        stepByTurn: new Map(),
      }
      accounts.set(sessionId, account)
    }
    return account
  }

  for (const rawLine of linesOf(text)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const parsed = parseJsonLine(line)
    if (!isRecord(parsed)) continue
    const sessionId = nonEmptyString(parsed.sessionId) ?? currentSessionId
    currentSessionId = sessionId
    const account = accountOf(sessionId)
    const timestamp = parseTimestamp(parsed.timestamp) ?? options.fallbackTimestampMs
    const cwd = nonEmptyString(parsed.cwd)
    if (cwd !== undefined && account.cwd === undefined) account.cwd = cwd
    const type = nonEmptyString(parsed.type)
    const message = isRecord(parsed.message) ? parsed.message : undefined

    if (type === 'summary') {
      updateRange(account, timestamp)
      const summary = nonEmptyString(parsed.summary)
      if (account.summaryTitle === undefined && summary !== undefined) account.summaryTitle = summary
      continue
    }

    if (type === 'user') {
      if (parsed.isMeta === true || message === undefined) continue
      const textValue = textFromContent(message.content)
      if (textValue.trim().length === 0) continue
      updateRange(account, timestamp)
      if (account.title === undefined) account.title = textValue
      account.turn += 1
      continue
    }

    if (type !== 'assistant' || message === undefined) continue
    const usage = isRecord(message.usage) ? message.usage : undefined
    if (usage === undefined) continue
    const inputTokens = nonNegativeNumber(usage.input_tokens)
    const outputTokens = nonNegativeNumber(usage.output_tokens)
    if (inputTokens === undefined || outputTokens === undefined) continue
    let cacheReadTokens = 0
    if (usage.cache_read_input_tokens !== undefined) {
      const parsedValue = nonNegativeNumber(usage.cache_read_input_tokens)
      if (parsedValue === undefined) continue
      cacheReadTokens = parsedValue
    }
    let cacheWriteTokens = 0
    if (usage.cache_creation_input_tokens !== undefined) {
      const parsedValue = nonNegativeNumber(usage.cache_creation_input_tokens)
      if (parsedValue === undefined) continue
      cacheWriteTokens = parsedValue
    }
    updateRange(account, timestamp)
    const reasoningTokens = nonNegativeNumber(usage.reasoning_tokens) ?? 0
    const model = nonEmptyString(message.model) ?? 'unknown'
    const messageId = nonEmptyString(message.id) ?? `line:${String(order)}`
    const tokens = makeTokenBuckets(inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens)
    const existing = records.get(messageId)
    if (existing !== undefined && tokens.outputTokens < existing.record.tokens.outputTokens) continue
    let turn: number
    let step: number
    if (existing === undefined) {
      turn = Math.max(1, account.turn)
      step = (account.stepByTurn.get(turn) ?? 0) + 1
      account.stepByTurn.set(turn, step)
    } else {
      turn = existing.record.turn ?? Math.max(1, account.turn)
      step = existing.record.step ?? 1
    }
    const record: CollectedUsageEvent = {
      timestampMs: timestamp,
      model,
      provider: 'anthropic',
      tokens,
      turn,
      step,
    }
    if (existing !== undefined && existing.sessionId === sessionId) {
      existing.record = record
    } else {
      records.set(messageId, { sessionId, order, record })
      order += 1
    }
  }

  const eventsBySession = new Map<string, ClaudeRecordEntry[]>()
  for (const entry of records.values()) {
    const list = eventsBySession.get(entry.sessionId) ?? []
    list.push(entry)
    eventsBySession.set(entry.sessionId, list)
  }

  const sessions: CollectedSession[] = []
  for (const account of accounts.values()) {
    const entries = eventsBySession.get(account.sessionId) ?? []
    const events = entries
      .sort((left, right) => left.record.timestampMs - right.record.timestampMs || left.order - right.order)
      .map(entry => entry.record)
    const eventTimes = events.map(event => event.timestampMs)
    const createdAt = account.createdAt ?? eventTimes[0] ?? options.fallbackTimestampMs
    const updatedAt = account.updatedAt ?? eventTimes.at(-1) ?? createdAt
    const titleSource = account.title ?? account.summaryTitle ?? account.sessionId
    sessions.push({
      sessionId: account.sessionId,
      source: 'claude-cli',
      title: shortTitle(titleSource),
      ...(account.cwd === undefined ? {} : { workspace: account.cwd }),
      createdAt,
      updatedAt,
      canOpenInDsh: false,
      events,
    })
  }
  return sessions
}

interface CodexTotals {
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningOutputTokens: number
}

function parseCodexTotals(value: Record<string, unknown>): CodexTotals | undefined {
  const inputTokens = nonNegativeNumber(value.input_tokens)
  const outputTokens = nonNegativeNumber(value.output_tokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  let cachedInputTokens = 0
  if (value.cached_input_tokens !== undefined) {
    const parsed = nonNegativeNumber(value.cached_input_tokens)
    if (parsed === undefined) return undefined
    cachedInputTokens = parsed
  }
  let reasoningOutputTokens = 0
  if (value.reasoning_output_tokens !== undefined) {
    const parsed = nonNegativeNumber(value.reasoning_output_tokens)
    if (parsed === undefined) return undefined
    reasoningOutputTokens = parsed
  }
  return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens }
}

function totalsEqual(left: CodexTotals, right: CodexTotals): boolean {
  return left.inputTokens === right.inputTokens
    && left.cachedInputTokens === right.cachedInputTokens
    && left.outputTokens === right.outputTokens
    && left.reasoningOutputTokens === right.reasoningOutputTokens
}

function totalsDelta(previous: CodexTotals | undefined, current: CodexTotals): CodexTotals {
  if (previous === undefined) return current
  if (current.inputTokens < previous.inputTokens
    || current.cachedInputTokens < previous.cachedInputTokens
    || current.outputTokens < previous.outputTokens
    || current.reasoningOutputTokens < previous.reasoningOutputTokens) {
    return current
  }
  return {
    inputTokens: current.inputTokens - previous.inputTokens,
    cachedInputTokens: current.cachedInputTokens - previous.cachedInputTokens,
    outputTokens: current.outputTokens - previous.outputTokens,
    reasoningOutputTokens: current.reasoningOutputTokens - previous.reasoningOutputTokens,
  }
}

function codexBuckets(totals: CodexTotals): TokenBuckets {
  const cacheReadTokens = Math.max(0, Math.min(totals.cachedInputTokens, totals.inputTokens))
  const uncachedInputTokens = Math.max(0, totals.inputTokens - cacheReadTokens)
  return makeTokenBuckets(uncachedInputTokens, cacheReadTokens, 0, totals.outputTokens, totals.reasoningOutputTokens)
}

/**
 * Parse one Codex CLI JSONL rollout into an unfiltered session. Token counts
 * come from incremental deltas of `total_token_usage` (identical repeated
 * totals are skipped) with `last_token_usage` as the fallback, and cached input
 * tokens are subtracted from input tokens into a disjoint cache-read bucket.
 * @param text - complete JSONL file contents.
 * @param options - fallback timestamp and session id used when records omit them.
 * @param options.fallbackTimestampMs - timestamp used when a record has no valid timestamp.
 * @param options.fallbackSessionId - session id used when `session_meta` is absent.
 * @returns one collected session whose id falls back to the filename stem when `session_meta` is absent.
 */
export function parseCodexJsonl(
  text: string,
  options: { readonly fallbackTimestampMs: number; readonly fallbackSessionId?: string },
): CollectedSession[] {
  let sessionId = options.fallbackSessionId ?? 'codex-session'
  let cwd: string | undefined
  let model = 'unknown'
  let metaModel: string | undefined
  let title: string | undefined
  let lastUserText: string | undefined
  let createdAt: number | undefined
  let updatedAt: number | undefined
  let currentTurn = 0
  let step = 0
  let previousTotal: CodexTotals | undefined
  const events: CollectedUsageEvent[] = []

  const noteTimestamp = (timestamp: number): void => {
    if (timestamp <= 0) return
    createdAt = createdAt === undefined ? timestamp : Math.min(createdAt, timestamp)
    updatedAt = updatedAt === undefined ? timestamp : Math.max(updatedAt, timestamp)
  }

  const noteUserText = (value: string | undefined): void => {
    if (value === undefined) return
    const trimmed = value.trim()
    if (trimmed.length === 0) return
    if (title === undefined) title = trimmed
    if (trimmed !== lastUserText) {
      lastUserText = trimmed
      currentTurn += 1
      step = 0
    }
  }

  for (const rawLine of linesOf(text)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const parsed = parseJsonLine(line)
    if (!isRecord(parsed)) continue
    const timestamp = parseTimestamp(parsed.timestamp) ?? options.fallbackTimestampMs
    noteTimestamp(timestamp)
    const type = nonEmptyString(parsed.type)
    const payload = isRecord(parsed.payload) ? parsed.payload : undefined

    if (type === 'session_meta' && payload !== undefined) {
      const metaId = nonEmptyString(payload.id)
      if (metaId !== undefined) sessionId = metaId
      const metaCwd = nonEmptyString(payload.cwd)
      if (metaCwd !== undefined) cwd = metaCwd
      metaModel = nonEmptyString(payload.model) ?? metaModel
      const metaTimestamp = parseTimestamp(payload.timestamp)
      if (metaTimestamp !== undefined) noteTimestamp(metaTimestamp)
      continue
    }

    if (type === 'turn_context' && payload !== undefined) {
      const contextModel = nonEmptyString(payload.model)
      if (contextModel !== undefined) model = contextModel
      const contextCwd = nonEmptyString(payload.cwd)
      if (contextCwd !== undefined && cwd === undefined) cwd = contextCwd
      continue
    }

    if (type === 'event_msg' && payload !== undefined) {
      const payloadType = nonEmptyString(payload.type)
      if (payloadType === 'user_message') {
        const messageText = nonEmptyString(payload.message) ?? nonEmptyString(payload.text)
        noteUserText(messageText)
        continue
      }
      if (payloadType === 'token_count') {
        const info = isRecord(payload.info) ? payload.info : undefined
        if (info === undefined) continue
        const totalRecord = isRecord(info.total_token_usage) ? info.total_token_usage : undefined
        const lastRecord = isRecord(info.last_token_usage) ? info.last_token_usage : undefined
        let totals: CodexTotals | undefined
        if (totalRecord !== undefined) {
          const current = parseCodexTotals(totalRecord)
          if (current === undefined) continue
          if (previousTotal !== undefined && totalsEqual(previousTotal, current)) continue
          totals = totalsDelta(previousTotal, current)
          previousTotal = current
        } else if (lastRecord !== undefined) {
          totals = parseCodexTotals(lastRecord)
        }
        if (totals === undefined) continue
        const tokens = codexBuckets(totals)
        if (tokens.totalTokens <= 0) continue
        const eventModel = model !== 'unknown' ? model : (metaModel ?? 'unknown')
        currentTurn = Math.max(1, currentTurn)
        step += 1
        events.push({
          timestampMs: timestamp,
          model: eventModel,
          provider: 'openai',
          tokens,
          turn: currentTurn,
          step,
        })
      }
      continue
    }

    if (type === 'response_item' && payload !== undefined) {
      const payloadType = nonEmptyString(payload.type)
      if (payloadType !== 'message') continue
      if (nonEmptyString(payload.role) !== 'user') continue
      noteUserText(textFromContent(payload.content))
    }
  }

  const resolvedCreatedAt = createdAt ?? options.fallbackTimestampMs
  const resolvedUpdatedAt = updatedAt ?? resolvedCreatedAt
  return [{
    sessionId,
    source: 'codex-cli',
    title: shortTitle(title ?? sessionId),
    ...(cwd === undefined ? {} : { workspace: cwd }),
    createdAt: resolvedCreatedAt,
    updatedAt: resolvedUpdatedAt,
    canOpenInDsh: false,
    events,
  }]
}

async function walkJsonlFiles(dir: string, depth: number, maxDepth: number, files: string[]): Promise<void> {
  if (depth > maxDepth) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (_unreadableDirectory: unknown) {
    // Unreadable subdirectories are skipped while sibling logs remain collectible.
    return
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
      files.push(full)
    } else if (entry.isDirectory() && depth < maxDepth) {
      await walkJsonlFiles(full, depth + 1, maxDepth, files)
    }
  }
}

async function scanJsonlFiles(root: string, maxDepth: number): Promise<{ readonly available: boolean; readonly files: string[] }> {
  try {
    await readdir(root)
  } catch (_missingRoot: unknown) {
    // A missing or unreadable root means this external CLI is unavailable on the host.
    return { available: false, files: [] }
  }
  const files: string[] = []
  await walkJsonlFiles(root, 0, maxDepth, files)
  files.sort()
  return { available: true, files }
}

function mergeCollectedSessions(
  target: Map<string, CollectedSession>,
  incoming: readonly CollectedSession[],
): void {
  for (const session of incoming) {
    const existing = target.get(session.sessionId)
    if (existing === undefined) {
      target.set(session.sessionId, session)
      continue
    }
    const events = [...existing.events, ...session.events]
      .map((event, index) => ({ event, index }))
      .sort((left, right) => left.event.timestampMs - right.event.timestampMs || left.index - right.index)
      .map(item => item.event)
    target.set(session.sessionId, {
      sessionId: session.sessionId,
      source: session.source,
      title: existing.title.length >= session.title.length ? existing.title : session.title,
      ...(existing.workspace !== undefined
        ? { workspace: existing.workspace }
        : session.workspace === undefined ? {} : { workspace: session.workspace }),
      createdAt: Math.min(existing.createdAt, session.createdAt),
      updatedAt: Math.max(existing.updatedAt, session.updatedAt),
      canOpenInDsh: false,
      events,
    })
  }
}

/**
 * Stateful external CLI log collector with an in-memory parsed-file cache.
 * Create one instance per service and reuse it across dashboard requests.
 */
export class ExternalCliCollector {
  private readonly claudeProjectsDir: string
  private readonly codexSessionsDir: string
  private readonly fileCache = new Map<string, CachedFileEntry>()
  private parsedFiles = 0
  private cacheHits = 0

  /**
   * @param options - injectable Claude projects and Codex sessions root directories.
   */
  constructor(options: ExternalCliCollectorOptions) {
    this.claudeProjectsDir = options.claudeProjectsDir
    this.codexSessionsDir = options.codexSessionsDir
  }

  /**
   * Return cache counters for diagnostics and tests.
   * @returns parsed-file and cache-hit counters plus the current entry count.
   */
  parseStats(): ExternalCliParseStats {
    return { parsedFiles: this.parsedFiles, cacheHits: this.cacheHits, cachedFiles: this.fileCache.size }
  }

  /**
   * Scan both external CLI log trees and return sessions not excluded by DSH
   * bindings. Unchanged files are served from the `(mtimeMs, size)` cache.
   * @param options - native session ids bound to DSH sessions that must be skipped.
   * @returns collected external sessions and directory availability flags.
   */
  async collect(options: ExternalCliExclusionOptions = {}): Promise<ExternalCliCollectionResult> {
    const claude = await scanJsonlFiles(this.claudeProjectsDir, 4)
    const codex = await scanJsonlFiles(this.codexSessionsDir, 5)
    const claudeSessions = new Map<string, CollectedSession>()
    const codexSessions = new Map<string, CollectedSession>()

    for (const file of claude.files) {
      const parsed = await this.loadFile(file, parseClaudeJsonl)
      mergeCollectedSessions(claudeSessions, parsed)
    }
    for (const file of codex.files) {
      const parsed = await this.loadFile(file, parseCodexJsonl)
      mergeCollectedSessions(codexSessions, parsed)
    }

    const sessions: CollectedSession[] = []
    const excludedClaude = options.excludeClaudeSessionIds
    for (const session of claudeSessions.values()) {
      if (excludedClaude?.has(session.sessionId) === true) continue
      if (session.events.length === 0) continue
      sessions.push(session)
    }
    const excludedCodex = options.excludeCodexSessionIds
    for (const session of codexSessions.values()) {
      if (excludedCodex?.has(session.sessionId) === true) continue
      if (session.events.length === 0) continue
      sessions.push(session)
    }
    return {
      sessions,
      claudeAvailable: claude.available,
      codexAvailable: codex.available,
    }
  }

  private async loadFile(
    filePath: string,
    parser: (
      text: string,
      options: { readonly fallbackTimestampMs: number; readonly fallbackSessionId?: string },
    ) => CollectedSession[],
  ): Promise<readonly CollectedSession[]> {
    let fileStat
    try {
      fileStat = await stat(filePath)
    } catch (_statFailed: unknown) {
      // A file removed between directory listing and stat is skipped.
      this.fileCache.delete(filePath)
      return []
    }
    const cached = this.fileCache.get(filePath)
    if (cached !== undefined && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      this.cacheHits += 1
      return cached.sessions
    }
    let text: string
    try {
      text = await readFile(filePath, 'utf8')
    } catch (_readFailed: unknown) {
      // An unreadable log file is skipped while other files remain collectible.
      return []
    }
    const fallbackSessionId = basename(filePath).replace(/\.jsonl$/iu, '')
    const sessions = parser(text, { fallbackTimestampMs: fileStat.mtimeMs, fallbackSessionId })
    this.parsedFiles += 1
    this.fileCache.set(filePath, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, sessions })
    return sessions
  }
}
