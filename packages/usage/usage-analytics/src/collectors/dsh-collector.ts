/**
 * Incremental collector for DSH sessions. Live sessions are read fresh from
 * `ctx.sessions`; persisted sessions are cached by their persistence revision
 * and read through a closed read handle. Token samples follow the exact
 * `token-meter` deduplication semantics: one settlement slot per turn/step,
 * replaced by a later settlement for the same slot and cleared by
 * `llm/retry-started`.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import { lastAssistantStreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-harness-registry/types'
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-title'
import { makeTokenBuckets } from '../pricing.ts'
import type { TokenBuckets } from '../types.ts'
import type { CollectedSession, CollectedUsageEvent } from './types.ts'

/** Native harness session ids bound to one DSH session. */
export interface BoundNativeSessions {
  readonly claude: ReadonlySet<string>
  readonly codex: ReadonlySet<string>
}

/** Parsed DSH session plus the native ids it binds. */
export interface ParsedDshSession {
  readonly session: CollectedSession
  readonly boundNativeSessions: BoundNativeSessions
}

/** Result of collecting all DSH sessions. */
export interface DshCollectionResult {
  readonly sessions: readonly CollectedSession[]
  readonly boundNativeSessions: BoundNativeSessions
}

const TITLE_MAX_CHARS = 80

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function shortTitle(text: string): string {
  const collapsed = collapseWhitespace(text)
  return collapsed.length <= TITLE_MAX_CHARS ? collapsed : `${collapsed.slice(0, TITLE_MAX_CHARS - 1)}…`
}

function userMessageText(event: SessionEvent<'user/message'>): string {
  const parts: string[] = []
  for (const block of event.data.content) {
    if (block.type === 'text' && block.text.trim().length > 0) parts.push(block.text)
  }
  return collapseWhitespace(parts.join(' '))
}

function usageOf(event: SessionEvent<'assistant/message' | 'assistant/attempt'>): TokenUsage | undefined {
  if (event.type === 'assistant/message' && event.data.usage !== undefined) return event.data.usage
  return lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
}

function bucketsFrom(usage: TokenUsage): TokenBuckets {
  return makeTokenBuckets(
    usage.inputTokens,
    usage.cacheReadTokens ?? 0,
    usage.cacheWriteTokens ?? 0,
    usage.outputTokens,
    usage.reasoningTokens ?? 0,
  )
}

function bucketsEqual(left: TokenBuckets, right: TokenBuckets): boolean {
  return left.uncachedInputTokens === right.uncachedInputTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens
    && left.outputTokens === right.outputTokens
}

function slotKey(turn: number, step: number): string {
  return `${turn}:${step}`
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function addBound(bound: { claude: Set<string>; codex: Set<string> }, harnessId: string, nativeSessionId: string): void {
  const id = nativeSessionId.trim()
  if (id.length === 0) return
  const normalizedHarness = harnessId.trim().toLowerCase()
  if (normalizedHarness.includes('claude')) bound.claude.add(id)
  else if (normalizedHarness.includes('codex')) bound.codex.add(id)
}

interface LastSlot {
  readonly turn: number
  readonly step: number
  readonly buckets: TokenBuckets
  readonly eventIndex: number
}

/**
 * Parse one DSH session's event log into normalized usage events. The turn/step
 * slot replacement and retry reset mirror `token-meter`'s usage fold exactly.
 * @param header - immutable session header supplying id, creation time, and workspace.
 * @param sessionId - string session identity used in collected rows.
 * @param events - complete event log in sequence order.
 * @returns the parsed session and the native harness session ids it binds.
 */
export function parseDshSession(
  header: SessionHeader,
  sessionId: string,
  events: readonly SessionEvent[],
): ParsedDshSession {
  const collectedEvents: CollectedUsageEvent[] = []
  const stepStartTimes = new Map<string, number>()
  const boundSets = { claude: new Set<string>(), codex: new Set<string>() }
  let lastSlot: LastSlot | undefined
  let lastProvider = 'unknown'
  let lastModel = 'unknown'
  let explicitTitle: string | undefined
  let firstHumanTitle: string | undefined
  let firstAnyTitle: string | undefined
  let lastEventTime = 0

  for (const event of events) {
    if (typeof event.time === 'number' && Number.isFinite(event.time) && event.time > lastEventTime) {
      lastEventTime = event.time
    }
    switch (event.type) {
      case 'step/start':
        stepStartTimes.set(slotKey(event.data.turn, event.data.step), event.time)
        break
      case 'request/context': {
        const provider = nonEmpty(event.data.provider)
        const model = nonEmpty(event.data.model)
        if (provider !== undefined) lastProvider = provider
        if (model !== undefined) lastModel = model
        break
      }
      case 'request/header': {
        const provider = nonEmpty(event.data.header.config.provider)
        const model = nonEmpty(event.data.header.config.model)
        if (provider !== undefined) lastProvider = provider
        if (model !== undefined) lastModel = model
        break
      }
      case 'session/title': {
        const title = nonEmpty(event.data.title)
        if (title !== undefined) explicitTitle = title
        break
      }
      case 'harness/session-bound':
        addBound(boundSets, String(event.data.harnessId), event.data.nativeSessionId)
        break
      case 'user/message': {
        const text = userMessageText(event)
        if (text.length > 0) {
          if (event.data.source.kind === 'user' && firstHumanTitle === undefined) firstHumanTitle = text
          if (firstAnyTitle === undefined) firstAnyTitle = text
        }
        break
      }
      case 'llm/retry-started':
        if (lastSlot !== undefined && lastSlot.turn === event.data.turn && lastSlot.step === event.data.step) {
          lastSlot = undefined
        }
        break
      case 'assistant/message':
      case 'assistant/attempt': {
        if (event.type === 'assistant/message') {
          const provider = nonEmpty(event.data.message.source.provider)
          const model = nonEmpty(event.data.message.source.model)
          if (provider !== undefined) lastProvider = provider
          if (model !== undefined) lastModel = model
        }
        const sample = usageOf(event)
        if (sample === undefined) break
        const { turn, step } = event.data
        const buckets = bucketsFrom(sample)
        const previous = lastSlot !== undefined && lastSlot.turn === turn && lastSlot.step === step ? lastSlot : undefined
        if (previous !== undefined && bucketsEqual(previous.buckets, buckets)) break
        const stepStart = stepStartTimes.get(slotKey(turn, step))
        const durationMs = event.type === 'assistant/message' && stepStart !== undefined && event.time >= stepStart
          ? event.time - stepStart
          : undefined
        const record: CollectedUsageEvent = {
          timestampMs: event.time,
          model: lastModel,
          provider: lastProvider,
          tokens: buckets,
          turn,
          step,
          ...(durationMs === undefined ? {} : { durationMs }),
        }
        if (previous !== undefined) {
          collectedEvents[previous.eventIndex] = record
          lastSlot = { turn, step, buckets, eventIndex: previous.eventIndex }
        } else {
          const eventIndex = collectedEvents.length
          collectedEvents.push(record)
          lastSlot = { turn, step, buckets, eventIndex }
        }
        break
      }
      default:
        break
    }
  }

  const titleSource = explicitTitle ?? firstHumanTitle ?? firstAnyTitle ?? sessionId
  const createdAt = Number.isFinite(header.createdAt) ? header.createdAt : lastEventTime
  let updatedAt = Math.max(createdAt, lastEventTime)
  for (const collected of collectedEvents) {
    if (collected.timestampMs > updatedAt) updatedAt = collected.timestampMs
  }
  const workspace = header.cwd !== undefined && header.cwd.trim().length > 0 ? header.cwd : undefined
  const session: CollectedSession = {
    sessionId,
    source: 'dsh',
    title: shortTitle(titleSource),
    ...(workspace === undefined ? {} : { workspace }),
    createdAt,
    updatedAt,
    canOpenInDsh: true,
    events: collectedEvents,
  }
  return {
    session,
    boundNativeSessions: { claude: boundSets.claude, codex: boundSets.codex },
  }
}

interface CachedPersistedSession {
  readonly revision: string
  readonly parsed: ParsedDshSession
}

/**
 * Stateful DSH collector holding the per-session persisted-parse cache.
 * Create one instance per service and reuse it across dashboard requests.
 */
export class DshCollector {
  private readonly persistedCache = new Map<string, CachedPersistedSession>()

  /**
   * Collect every live and persisted DSH session.
   * @param ctx - Host context carrying `sessions` and `sessionPersistence`.
   * @returns collected DSH sessions and the union of native session bindings.
   */
  async collect(ctx: Context): Promise<DshCollectionResult> {
    const sessions: CollectedSession[] = []
    const boundClaude = new Set<string>()
    const boundCodex = new Set<string>()
    const liveIds = new Set<string>()

    const liveSessions = ctx.sessions.list()
    const liveReads = await Promise.all(liveSessions.map(async (session) => {
      try {
        const events = await session.readEvents()
        return { session, events }
      } catch (_liveReadError: unknown) {
        // A disposed or unreadable live session must not fail the whole dashboard.
        return undefined
      }
    }))
    for (const live of liveReads) {
      if (live === undefined) continue
      const id = String(live.session.id)
      liveIds.add(id)
      const parsed = parseDshSession(live.session.header, id, live.events)
      this.persistedCache.delete(id)
      sessions.push(parsed.session)
      for (const value of parsed.boundNativeSessions.claude) boundClaude.add(value)
      for (const value of parsed.boundNativeSessions.codex) boundCodex.add(value)
    }

    let snapshots: readonly SessionPersistenceSnapshot[] = []
    try {
      snapshots = await ctx.sessionPersistence.list()
    } catch (_listPersistedError: unknown) {
      // A failing persistence listing still leaves live sessions usable.
      snapshots = []
    }

    for (const snapshot of snapshots) {
      const id = String(snapshot.header.id)
      if (liveIds.has(id)) continue
      const revision = String(snapshot.revision)
      const cached = this.persistedCache.get(id)
      if (cached !== undefined && cached.revision === revision) {
        sessions.push(cached.parsed.session)
        for (const value of cached.parsed.boundNativeSessions.claude) boundClaude.add(value)
        for (const value of cached.parsed.boundNativeSessions.codex) boundCodex.add(value)
        continue
      }
      let parsed: ParsedDshSession | undefined
      const handle = await ctx.sessionPersistence.open(snapshot.header.id, 'read').catch(() => undefined)
      if (handle !== undefined) {
        try {
          const readResult = await handle.read()
          parsed = parseDshSession(snapshot.header, id, readResult.events)
        } catch (_persistedReadError: unknown) {
          // Corrupt or unreadable legacy sessions are skipped without failing the dashboard.
          parsed = undefined
        } finally {
          await handle.close().catch(() => undefined)
        }
      }
      if (parsed === undefined) continue
      this.persistedCache.set(id, { revision, parsed })
      sessions.push(parsed.session)
      for (const value of parsed.boundNativeSessions.claude) boundClaude.add(value)
      for (const value of parsed.boundNativeSessions.codex) boundCodex.add(value)
    }

    return {
      sessions,
      boundNativeSessions: { claude: boundClaude, codex: boundCodex },
    }
  }
}
