/**
 * Collector for CC Switch's local proxy request log database
 * (`~/.cc-switch/cc-switch.db`). Reads `proxy_request_logs` through Node 24's
 * built-in `node:sqlite` module in read-only mode, maps every CC Switch
 * `app_type` to a {@link UsageSourceKind}, skips DSH rows (collected natively),
 * and caches the parsed snapshot by database and WAL `(mtimeMs, size)` so
 * unchanged refreshes never reopen SQLite.
 * @module
 */

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { makeTokenBuckets } from '../pricing.ts'
import type { UsageSourceKind } from '../types.ts'
import type { CollectedSession, CollectedUsageEvent } from './types.ts'

/** Injectable configuration for the CC Switch collector. */
export interface CcSwitchCollectorOptions {
  /** Path to the CC Switch SQLite database (defaults to `~/.cc-switch/cc-switch.db`). */
  readonly ccSwitchDbPath?: string
}

/** Session ids to exclude because another collector already owns those sessions. */
export interface CcSwitchCollectionOptions {
  /** Per-source native session ids already collected by DSH or external CLI collectors. */
  readonly excludeSessionIdsBySource?: Partial<Record<UsageSourceKind, ReadonlySet<string>>>
}

/** Collection result including the set of sources actually present in the database. */
export interface CcSwitchCollectionResult {
  /** Collected sessions after exclusions. */
  readonly sessions: readonly CollectedSession[]
  /** Sources that have at least one usable log row in the CC Switch database. */
  readonly availableSources: ReadonlySet<UsageSourceKind>
}

/** Read-cache counters exposed for diagnostics and tests. */
export interface CcSwitchParseStats {
  /** Database snapshots parsed since collector creation. */
  readonly dbReads: number
  /** Reads served from the unchanged-file cache without reopening SQLite. */
  readonly cacheHits: number
  /** Whether a parsed snapshot is currently cached. */
  readonly cached: boolean
}

const DEFAULT_CC_SWITCH_DB_PATH = join(homedir(), '.cc-switch', 'cc-switch.db')

const APP_TYPE_TO_SOURCE = new Map<string, UsageSourceKind>([
  ['dsh', 'dsh'],
  ['claude', 'claude-cli'],
  ['claude-cli', 'claude-cli'],
  ['claude-code', 'claude-cli'],
  ['claude_code', 'claude-cli'],
  ['claude-desktop', 'claude-cli'],
  ['codex', 'codex-cli'],
  ['codex-cli', 'codex-cli'],
  ['agy', 'agy'],
  ['antigravity', 'agy'],
  ['gemini', 'gemini-cli'],
  ['gemini-cli', 'gemini-cli'],
  ['opencode', 'opencode'],
  ['openclaw', 'openclaw'],
  ['workbuddy', 'workbuddy'],
  ['zcode', 'zcode'],
  ['codebuddy', 'codebuddy'],
  ['qoder', 'qoder'],
  ['kimi', 'kimi'],
  ['kimi-code', 'kimi'],
  ['minimax', 'minimax'],
  ['minimax-code', 'minimax'],
  ['grok', 'grok'],
  ['grok-build', 'grok'],
  ['copilot', 'copilot'],
  ['github-copilot', 'copilot'],
  ['hermes', 'hermes'],
  ['pi', 'pi'],
  ['oh-my-pi', 'pi'],
])

interface FileStamp {
  readonly mtimeMs: number
  readonly size: number
}

interface CachedSnapshot {
  readonly signature: string
  readonly sessions: readonly CollectedSession[]
  readonly availableSources: ReadonlySet<UsageSourceKind>
}

interface MutableSession {
  readonly sessionId: string
  readonly source: UsageSourceKind
  createdAt: number
  updatedAt: number
  readonly events: { readonly event: CollectedUsageEvent; readonly order: number }[]
}

function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function numberOf(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'bigint') {
    const converted = Number(value)
    return Number.isFinite(converted) ? converted : undefined
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const converted = Number(value)
    return Number.isFinite(converted) ? converted : undefined
  }
  return undefined
}

function tokenCountOf(value: unknown): number {
  return Math.max(0, numberOf(value) ?? 0)
}

function dateKeyOf(timestampMs: number): string {
  const date = new Date(timestampMs)
  if (Number.isNaN(date.getTime())) return 'unknown'
  return date.toISOString().slice(0, 10)
}

async function safeStat(path: string): Promise<FileStamp | undefined> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return undefined
    return { mtimeMs: info.mtimeMs, size: info.size }
  } catch (_missingFile: unknown) {
    return undefined
  }
}

const QUERY_PROXY_REQUEST_LOGS = `
  SELECT request_id, provider_id, app_type, model, input_tokens, output_tokens,
         cache_read_tokens, cache_creation_tokens, session_id, created_at,
         latency_ms, duration_ms, input_token_semantics
  FROM proxy_request_logs
  WHERE app_type IS NOT NULL AND model IS NOT NULL
`

/**
 * Stateful CC Switch log collector with an in-memory database snapshot cache.
 * Create one instance per service and reuse it across dashboard requests.
 */
export class CcSwitchCollector {
  private readonly ccSwitchDbPath: string
  private cached: CachedSnapshot | undefined
  private dbReads = 0
  private cacheHits = 0

  /**
   * @param options - injectable CC Switch database path.
   */
  constructor(options: CcSwitchCollectorOptions = {}) {
    this.ccSwitchDbPath = options.ccSwitchDbPath ?? DEFAULT_CC_SWITCH_DB_PATH
  }

  /**
   * Return cache counters for diagnostics and tests.
   * @returns database-read and cache-hit counters plus the cache state.
   */
  parseStats(): CcSwitchParseStats {
    return { dbReads: this.dbReads, cacheHits: this.cacheHits, cached: this.cached !== undefined }
  }

  /**
   * Read CC Switch request logs, serving unchanged database snapshots from
   * cache. Missing, locked, or schema-incomplete databases yield an empty
   * result without throwing.
   * @param options - per-source session ids that must not be double-counted.
   * @returns collected sessions and the sources present in the database.
   */
  async collect(options: CcSwitchCollectionOptions = {}): Promise<CcSwitchCollectionResult> {
    const dbStamp = await safeStat(this.ccSwitchDbPath)
    const walStamp = await safeStat(`${this.ccSwitchDbPath}-wal`)
    const signature = dbStamp === undefined
      ? 'missing'
      : `${String(dbStamp.mtimeMs)}:${String(dbStamp.size)}:${String(walStamp?.mtimeMs ?? -1)}:${String(walStamp?.size ?? -1)}`

    let snapshot = this.cached
    if (snapshot === undefined || snapshot.signature !== signature) {
      if (dbStamp === undefined) {
        snapshot = { signature, sessions: [], availableSources: new Set() }
      } else {
        this.dbReads += 1
        snapshot = { signature, ...this.readDatabase() }
      }
      this.cached = snapshot
    } else {
      this.cacheHits += 1
    }

    const sessions = filterExcludedSessions(snapshot.sessions, options.excludeSessionIdsBySource)
    return { sessions, availableSources: snapshot.availableSources }
  }

  private readDatabase(): { sessions: readonly CollectedSession[]; availableSources: ReadonlySet<UsageSourceKind> } {
    let rows: Record<string, unknown>[] | undefined
    try {
      const db = new DatabaseSync(this.ccSwitchDbPath, { readOnly: true })
      try {
        const table = db.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'proxy_request_logs'",
        ).get()
        if (table !== undefined) {
          rows = db.prepare(QUERY_PROXY_REQUEST_LOGS).all() as Record<string, unknown>[]
        }
      } finally {
        db.close()
      }
    } catch (_unreadableDatabase: unknown) {
      // Missing tables, schema drift, or locked files degrade to an empty result.
      return { sessions: [], availableSources: new Set() }
    }
    if (rows === undefined) return { sessions: [], availableSources: new Set() }

    const availableSources = new Set<UsageSourceKind>()
    const sessions = new Map<string, MutableSession>()

    rows.forEach((row, order) => {
      const appType = textOf(row['app_type'])
      const model = textOf(row['model'])
      if (appType === undefined || model === undefined) return
      const source = APP_TYPE_TO_SOURCE.get(appType.toLowerCase())
      if (source === undefined || source === 'dsh') return
      availableSources.add(source)

      const createdRaw = numberOf(row['created_at'])
      if (createdRaw === undefined) return
      const timestampMs = createdRaw < 1e12 ? createdRaw * 1000 : createdRaw
      if (!Number.isFinite(timestampMs)) return

      const rawSessionId = textOf(row['session_id'])
      const dateKey = dateKeyOf(timestampMs)
      const sessionId = rawSessionId ?? `cc-switch-${source}-${dateKey}`
      const sessionKey = `${source}\u0000${sessionId}`

      const inputTokens = tokenCountOf(row['input_tokens'])
      const outputTokens = tokenCountOf(row['output_tokens'])
      const cacheReadTokens = tokenCountOf(row['cache_read_tokens'])
      const cacheWriteTokens = tokenCountOf(row['cache_creation_tokens'])
      const semantics = numberOf(row['input_token_semantics'])
      const uncachedInputTokens = semantics === 1
        ? Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens)
        : Math.max(0, inputTokens)
      const tokens = makeTokenBuckets(
        uncachedInputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        0,
      )
      const provider = textOf(row['provider_id']) ?? source
      const durationRaw = numberOf(row['duration_ms'])
      const latencyRaw = numberOf(row['latency_ms'])
      const durationMs = durationRaw !== undefined && durationRaw > 0
        ? durationRaw
        : latencyRaw !== undefined && latencyRaw > 0
          ? latencyRaw
          : undefined
      const event: CollectedUsageEvent = {
        timestampMs,
        model,
        provider,
        tokens,
        ...(durationMs === undefined ? {} : { durationMs }),
      }

      let session = sessions.get(sessionKey)
      if (session === undefined) {
        session = {
          sessionId,
          source,
          createdAt: timestampMs,
          updatedAt: timestampMs,
          events: [],
        }
        sessions.set(sessionKey, session)
      } else {
        session.createdAt = Math.min(session.createdAt, timestampMs)
        session.updatedAt = Math.max(session.updatedAt, timestampMs)
      }
      session.events.push({ event, order })
    })

    const collected: CollectedSession[] = [...sessions.values()]
      .map((session) => {
        const ordered = session.events
          .sort((left, right) => left.event.timestampMs - right.event.timestampMs || left.order - right.order)
          .map((entry, index) => ({ ...entry.event, turn: 1, step: index + 1 }))
        return {
          sessionId: session.sessionId,
          source: session.source,
          title: session.sessionId,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          canOpenInDsh: false,
          events: ordered,
        }
      })
      .sort((left, right) => right.updatedAt - left.updatedAt || left.sessionId.localeCompare(right.sessionId))

    return { sessions: collected, availableSources }
  }
}

function filterExcludedSessions(
  sessions: readonly CollectedSession[],
  excludeSessionIdsBySource: Partial<Record<UsageSourceKind, ReadonlySet<string>>> | undefined,
): readonly CollectedSession[] {
  if (excludeSessionIdsBySource === undefined) return sessions
  return sessions.filter((session) => {
    const excluded = excludeSessionIdsBySource[session.source]
    return excluded?.has(session.sessionId) !== true
  })
}
