/**
 * History projection database (`history-projection.sqlite`): incremental
 * byte-offset JSONL tailing into turn and item rows with backwards cursor
 * pagination.
 * @module @deepseek-ai/dsh-session-catalog-sqlite/history-db
 */

import { closeSync, fstatSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z as zod } from 'zod'
import type {
  CatalogItemRecord,
  CatalogTurnRecord,
  CatalogTurnStatus,
  ListTurnsOptions,
  ListTurnsResponse,
  SyncJsonlResponse,
} from './types.ts'

/** File name of the history projection database inside the configured data directory. */
export const HISTORY_DB_FILENAME = 'history-projection.sqlite'

/** Monotonic schema version stored in `PRAGMA user_version` of `history-projection.sqlite`. */
export const HISTORY_SCHEMA_VERSION = 1

const DEFAULT_TURN_LIMIT = 50

type CursorRow = {
  next_byte_offset: number
  next_ordinal: number
}

type TurnRow = {
  session_id: string
  turn_id: string
  ordinal: number
  status: string
  started_at_ms: number
  completed_at_ms: number | null
  item_count: number
}

type StoredTurnRow = {
  ordinal: number
  status: string
  started_at_ms: number
  completed_at_ms: number | null
}

type ItemRow = {
  session_id: string
  turn_id: string
  item_id: string
  ordinal: number
  item_type: string
  payload_json: string
  created_at_ms: number
}

type ProjectedTurnLine = {
  kind: 'turn'
  turnId: string
  status?: CatalogTurnStatus
  startedAtMs?: number
  completedAtMs?: number
}

type ProjectedItemLine = {
  kind: 'item'
  turnId: string
  itemId: string
  itemType: string
  payloadJson: string
  createdAtMs: number
}

type ProjectedJsonlLine = ProjectedTurnLine | ProjectedItemLine

const jsonlObjectSchema = zod.record(zod.string(), zod.unknown())

const TURN_TYPE_NAMES = new Set([
  'turn', 'turn/start', 'turn/end', 'turn_start', 'turn_end', 'thread_turn', 'turn_record',
])
const GENERIC_ITEM_TYPE_NAMES = new Set(['item', 'thread_item', 'item_record'])

function resolveHistoryDatabasePath(candidate: string): string {
  if (candidate === ':memory:') return candidate
  try {
    if (statSync(candidate).isDirectory()) return join(candidate, HISTORY_DB_FILENAME)
  } catch (_missingPath: unknown) {
    // A path that does not exist is treated as the database file itself.
  }
  return candidate
}

function openHistoryDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const handle = openSync(path, 'a', 0o600)
    closeSync(handle)
  }
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec('PRAGMA busy_timeout = 5000')
    ensureHistorySchema(db)
    return db
  } catch (error: unknown) {
    db.close()
    throw error
  }
}

function ensureHistorySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projection_cursors (
      session_id       TEXT PRIMARY KEY,
      next_byte_offset INTEGER NOT NULL,
      next_ordinal     INTEGER NOT NULL
    ) STRICT
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_turns (
      session_id      TEXT NOT NULL,
      turn_id         TEXT NOT NULL,
      ordinal         INTEGER NOT NULL,
      status          TEXT NOT NULL CHECK (status IN ('inProgress', 'completed', 'interrupted', 'failed')),
      started_at_ms   INTEGER NOT NULL,
      completed_at_ms INTEGER,
      PRIMARY KEY (session_id, turn_id)
    ) STRICT
  `)
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_turns_order
    ON session_turns(session_id, ordinal)
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_items (
      session_id    TEXT NOT NULL,
      turn_id       TEXT NOT NULL,
      item_id       TEXT NOT NULL,
      ordinal       INTEGER NOT NULL,
      item_type     TEXT NOT NULL,
      payload_json  TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (session_id, turn_id, item_id)
    ) STRICT
  `)
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_items_turn_order
    ON session_items(session_id, turn_id, ordinal)
  `)
  db.exec(`PRAGMA user_version = ${HISTORY_SCHEMA_VERSION}`)
}

function assertNonEmptyString(value: string, field: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`Session history: ${field} must be a non-empty string.`)
  }
}

function readString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function readIdentifier(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return undefined
}

function readNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

function readRecord(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = record[key]
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return undefined
}

function normalizeTurnStatus(value: string | undefined): CatalogTurnStatus | undefined {
  if (value === undefined) return undefined
  const normalized = value.replace(/[_\s-]/gu, '').toLowerCase()
  switch (normalized) {
    case 'inprogress':
    case 'running':
    case 'active':
      return 'inProgress'
    case 'completed':
    case 'complete':
    case 'done':
    case 'success':
      return 'completed'
    case 'interrupted':
    case 'cancelled':
    case 'canceled':
    case 'aborted':
      return 'interrupted'
    case 'failed':
    case 'failure':
    case 'error':
      return 'failed'
    default:
      throw new TypeError(`Session history: unknown turn status "${value}".`)
  }
}

function turnIdFromEvent(record: Record<string, unknown>, data: Record<string, unknown> | undefined): string | undefined {
  return readIdentifier(record, ['turnId', 'turn_id', 'turn', 'id'])
    ?? (data === undefined ? undefined : readIdentifier(data, ['turnId', 'turn_id', 'turn']))
}

function normalizeTurnEndStatus(reason: Record<string, unknown> | undefined): CatalogTurnStatus {
  if (reason === undefined) return 'completed'
  const kind = readString(reason, ['kind', 'type', 'code'])?.toLowerCase()
  if (kind === undefined) return 'completed'
  if (kind.includes('cancel') || kind.includes('interrupt') || kind.includes('abort')) return 'interrupted'
  if (kind.includes('error') || kind.includes('fail')) return 'failed'
  return 'completed'
}

function normalizeJsonlLine(raw: string, lineNumber: number, sessionId: string): ProjectedJsonlLine | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause: unknown) {
    throw new Error(`Session history: invalid JSON in line ${lineNumber} for session "${sessionId}".`, { cause })
  }
  const objectResult = jsonlObjectSchema.safeParse(parsed)
  if (!objectResult.success || Array.isArray(parsed)) {
    throw new Error(`Session history: line ${lineNumber} for session "${sessionId}" must be a JSON object.`)
  }
  const record = objectResult.data
  const explicitType = readString(record, ['type', 'recordType', 'record_type', 'eventType', 'event_type', 'entryType', 'entry_type', 'record'])
    ?? readString(record, ['kind'])
  const loweredType = explicitType?.toLowerCase()
  if (loweredType === 'session' || loweredType === 'session/header' || loweredType === 'header') return null
  const data = readRecord(record, 'data')
  const hasItemId = record['itemId'] !== undefined || record['item_id'] !== undefined
  const isTurnKind = loweredType !== undefined && TURN_TYPE_NAMES.has(loweredType)
  const isItemKind = loweredType !== undefined && GENERIC_ITEM_TYPE_NAMES.has(loweredType)
  const isEventStyle = explicitType !== undefined && explicitType.includes('/')
  const isTurn = isTurnKind
    || (!isItemKind && !hasItemId && loweredType === undefined
      && (record['status'] !== undefined || record['startedAtMs'] !== undefined || record['completedAtMs'] !== undefined))
  if (isTurn) {
    if (loweredType === 'turn/start' || loweredType === 'turn_start') {
      const turnId = turnIdFromEvent(record, data)
      if (turnId === undefined) {
        throw new Error(`Session history: turn/start line ${lineNumber} for session "${sessionId}" lacks a turn id.`)
      }
      const startedAtMs = readNumber(record, ['startedAtMs', 'started_at_ms', 'time', 'timestamp'])
        ?? (data === undefined ? undefined : readNumber(data, ['startedAtMs', 'started_at_ms', 'time']))
        ?? Date.now()
      return { kind: 'turn', turnId, status: 'inProgress', startedAtMs }
    }
    if (loweredType === 'turn/end' || loweredType === 'turn_end') {
      const turnId = turnIdFromEvent(record, data)
      if (turnId === undefined) {
        throw new Error(`Session history: turn/end line ${lineNumber} for session "${sessionId}" lacks a turn id.`)
      }
      const completedAtMs = readNumber(record, ['completedAtMs', 'completed_at_ms', 'time', 'timestamp'])
        ?? Date.now()
      const reason = data === undefined ? undefined : readRecord(data, 'reason')
      return { kind: 'turn', turnId, status: normalizeTurnEndStatus(reason), completedAtMs }
    }
    const turnId = turnIdFromEvent(record, data)
    if (turnId === undefined) {
      throw new Error(`Session history: turn line ${lineNumber} for session "${sessionId}" lacks a turn id.`)
    }
    const completedAtMs = readNumber(record, ['completedAtMs', 'completed_at_ms', 'completedAt', 'endedAtMs', 'ended_at_ms'])
    const startedAtMs = readNumber(record, ['startedAtMs', 'started_at_ms', 'startedAt', 'createdAtMs', 'created_at_ms', 'time', 'timestamp'])
    const status = normalizeTurnStatus(readString(record, ['status', 'state']))
      ?? (completedAtMs !== undefined ? 'completed' : 'inProgress')
    return {
      kind: 'turn',
      turnId,
      status,
      ...(startedAtMs === undefined ? {} : { startedAtMs }),
      ...(completedAtMs === undefined ? {} : { completedAtMs }),
    }
  }
  const turnId = turnIdFromEvent(record, data)
  if (turnId === undefined) {
    if (isEventStyle) return null
    throw new Error(`Session history: line ${lineNumber} for session "${sessionId}" lacks a turn id.`)
  }
  const nestedMessage = data === undefined ? undefined : readRecord(data, 'message')
  const itemId = readIdentifier(record, ['itemId', 'item_id', 'id'])
    ?? (data === undefined ? undefined : readIdentifier(data, ['itemId', 'item_id', 'id']))
    ?? (nestedMessage === undefined ? undefined : readIdentifier(nestedMessage, ['itemId', 'item_id', 'id']))
    ?? (() => {
      const seq = readNumber(record, ['seq'])
      return seq === undefined ? undefined : String(seq)
    })()
  if (itemId === undefined) {
    throw new Error(`Session history: item line ${lineNumber} for session "${sessionId}" lacks an item id.`)
  }
  const itemType = readString(record, ['itemType', 'item_type', 'contentType', 'content_type'])
    ?? (explicitType !== undefined && !isItemKind && !isTurnKind ? explicitType : undefined)
    ?? readString(record, ['kind', 'eventType', 'event_type'])
    ?? 'item'
  const payloadJsonField = readString(record, ['payloadJson', 'payload_json'])
  let payloadJson: string
  if (payloadJsonField !== undefined) {
    payloadJson = payloadJsonField
  } else {
    const payload = Object.hasOwn(record, 'payload')
      ? record['payload']
      : Object.hasOwn(record, 'data')
        ? record['data']
        : record
    payloadJson = JSON.stringify(payload) ?? 'null'
  }
  const createdAtMs = readNumber(record, ['createdAtMs', 'created_at_ms', 'createdAt', 'time', 'timestamp']) ?? Date.now()
  return { kind: 'item', turnId, itemId, itemType, payloadJson, createdAtMs }
}

function mapTurnRow(row: TurnRow): CatalogTurnRecord {
  return {
    sessionId: row.session_id,
    turnId: row.turn_id,
    ordinal: row.ordinal,
    status: row.status as CatalogTurnStatus,
    startedAtMs: row.started_at_ms,
    itemCount: row.item_count,
    ...(row.completed_at_ms === null ? {} : { completedAtMs: row.completed_at_ms }),
  }
}

function mapItemRow(row: ItemRow): CatalogItemRecord {
  return {
    sessionId: row.session_id,
    turnId: row.turn_id,
    itemId: row.item_id,
    ordinal: row.ordinal,
    itemType: row.item_type,
    payloadJson: row.payload_json,
    createdAtMs: row.created_at_ms,
  }
}

/** SQLite-backed incremental JSONL history projection keyed by session id. */
export class HistoryDatabase {
  /** Absolute path of the opened database, or `:memory:`. */
  readonly path: string
  private readonly db: DatabaseSync
  private closed = false

  /**
   * Open or create `history-projection.sqlite` in WAL mode and initialize its schema.
   * @param databasePath - path of the history projection database file, an existing directory in which to place it, or `:memory:`.
   */
  constructor(databasePath: string) {
    assertNonEmptyString(databasePath, 'database path')
    const resolved = resolveHistoryDatabasePath(databasePath)
    this.path = resolved
    this.db = openHistoryDatabase(resolved)
  }

  /** Close the underlying SQLite handle; repeated calls are no-ops. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private assertOpen(): void {
    if (this.closed) throw new Error(`Session history database "${this.path}" is closed.`)
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error: unknown) {
      try {
        this.db.exec('ROLLBACK')
      } catch (_rollbackError: unknown) {
        // The primary transaction failure remains actionable when rollback also fails.
      }
      throw error
    }
  }

  /**
   * Incrementally project complete JSONL lines starting at the stored byte
   * offset. Trailing bytes without a newline stay pending. Turn and item rows
   * and the advanced cursor commit in one transaction; ordinal assignment is
   * stable across syncs.
   * @param sessionId - session that owns the projected rows.
   * @param jsonlPath - path of the JSONL log to read.
   * @returns byte offsets, projected counts, and the advanced cursor.
   */
  syncFromJsonl(sessionId: string, jsonlPath: string): SyncJsonlResponse {
    this.assertOpen()
    assertNonEmptyString(sessionId, 'sessionId')
    assertNonEmptyString(jsonlPath, 'jsonlPath')
    const cursor = this.getCursor(sessionId)
    let byteOffset = cursor?.next_byte_offset ?? 0
    let nextOrdinal = cursor?.next_ordinal ?? 0
    const fd = openSync(jsonlPath, 'r')
    let delta: Buffer
    try {
      const stats = fstatSync(fd)
      const fileSize = Number(stats.size)
      if (fileSize < byteOffset) byteOffset = 0
      const deltaLength = fileSize - byteOffset
      if (deltaLength <= 0) {
        delta = Buffer.alloc(0)
      } else {
        const buffer = Buffer.allocUnsafe(deltaLength)
        let total = 0
        while (total < deltaLength) {
          const bytesRead = readSync(fd, buffer, total, deltaLength - total, byteOffset + total)
          if (bytesRead === 0) break
          total += bytesRead
        }
        delta = total === deltaLength ? buffer : buffer.subarray(0, total)
      }
    } finally {
      closeSync(fd)
    }
    if (delta.length === 0) {
      return {
        sessionId,
        bytesRead: 0,
        pendingTrailingBytes: 0,
        linesProcessed: 0,
        turnsUpserted: 0,
        itemsUpserted: 0,
        nextByteOffset: byteOffset,
        nextOrdinal,
      }
    }
    const lastNewline = delta.lastIndexOf(0x0a)
    const consumedBytes = lastNewline >= 0 ? lastNewline + 1 : 0
    const pendingTrailingBytes = delta.length - consumedBytes
    if (consumedBytes === 0) {
      return {
        sessionId,
        bytesRead: 0,
        pendingTrailingBytes,
        linesProcessed: 0,
        turnsUpserted: 0,
        itemsUpserted: 0,
        nextByteOffset: byteOffset,
        nextOrdinal,
      }
    }
    const text = delta.toString('utf8', 0, consumedBytes)
    const rawLines = text.split('\n')
    const projectedLines: ProjectedJsonlLine[] = []
    for (let index = 0; index < rawLines.length; index += 1) {
      const rawLine = rawLines[index] ?? ''
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (line.trim().length === 0) continue
      const projected = normalizeJsonlLine(line, index + 1, sessionId)
      if (projected !== null) projectedLines.push(projected)
    }
    let turnsUpserted = 0
    let itemsUpserted = 0
    this.transaction(() => {
      for (const projected of projectedLines) {
        if (projected.kind === 'turn') {
          nextOrdinal = this.applyTurn(sessionId, projected, nextOrdinal)
          turnsUpserted += 1
        } else {
          nextOrdinal = this.applyItem(sessionId, projected, nextOrdinal)
          itemsUpserted += 1
        }
      }
      const nextByteOffset = byteOffset + consumedBytes
      this.db.prepare(`
        INSERT INTO projection_cursors (session_id, next_byte_offset, next_ordinal)
        VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          next_byte_offset = excluded.next_byte_offset,
          next_ordinal = excluded.next_ordinal
      `).run(sessionId, nextByteOffset, nextOrdinal)
    })
    return {
      sessionId,
      bytesRead: consumedBytes,
      pendingTrailingBytes,
      linesProcessed: projectedLines.length,
      turnsUpserted,
      itemsUpserted,
      nextByteOffset: byteOffset + consumedBytes,
      nextOrdinal,
    }
  }

  /**
   * List projected turns with cursor pagination. Backwards paging selects
   * `ordinal <= cursorOrdinal` so the anchor turn is re-included and concurrent
   * updates to that turn are not missed.
   * @param sessionId - owning session identifier.
   * @param options - cursor ordinal, direction, and limit.
   * @returns one page of turns in traversal order plus continuation metadata.
   */
  listTurns(sessionId: string, options: ListTurnsOptions = {}): ListTurnsResponse {
    this.assertOpen()
    assertNonEmptyString(sessionId, 'sessionId')
    const limit = options.limit ?? DEFAULT_TURN_LIMIT
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('Session history: limit must be a positive safe integer.')
    }
    if (options.cursorOrdinal !== undefined && (!Number.isSafeInteger(options.cursorOrdinal) || options.cursorOrdinal < 0)) {
      throw new RangeError('Session history: cursorOrdinal must be a non-negative safe integer.')
    }
    const direction = options.direction ?? 'forward'
    if (direction !== 'forward' && direction !== 'backward') {
      throw new TypeError(`Session history: invalid direction "${String(direction)}".`)
    }
    const conditions = ['t.session_id = ?']
    const parameters: Array<string | number> = [sessionId]
    if (options.cursorOrdinal !== undefined) {
      conditions.push(direction === 'backward' ? 't.ordinal <= ?' : 't.ordinal > ?')
      parameters.push(options.cursorOrdinal)
    }
    parameters.push(limit + 1)
    const rows = this.db.prepare(`
      SELECT
        t.session_id, t.turn_id, t.ordinal, t.status, t.started_at_ms, t.completed_at_ms,
        (
          SELECT COUNT(*)
          FROM session_items i
          WHERE i.session_id = t.session_id AND i.turn_id = t.turn_id
        ) AS item_count
      FROM session_turns t
      WHERE ${conditions.join(' AND ')}
      ORDER BY t.ordinal ${direction === 'backward' ? 'DESC' : 'ASC'}
      LIMIT ?
    `).all(...parameters) as TurnRow[]
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const last = page[page.length - 1]
    return {
      turns: page.map(mapTurnRow),
      hasMore,
      ...(hasMore && last !== undefined ? { nextCursorOrdinal: last.ordinal } : {}),
    }
  }

  /**
   * List projected items of one turn in item order.
   * @param sessionId - owning session identifier.
   * @param turnId - owning turn identifier.
   * @returns projected items ordered by ordinal.
   */
  listItems(sessionId: string, turnId: string): CatalogItemRecord[] {
    this.assertOpen()
    const rows = this.db.prepare(`
      SELECT session_id, turn_id, item_id, ordinal, item_type, payload_json, created_at_ms
      FROM session_items
      WHERE session_id = ? AND turn_id = ?
      ORDER BY ordinal ASC
    `).all(sessionId, turnId) as ItemRow[]
    return rows.map(mapItemRow)
  }

  /**
   * Read the stored projection cursor of one session.
   * @param sessionId - owning session identifier.
   * @returns next byte offset and next ordinal, or undefined before any sync.
   */
  getProjectionCursor(sessionId: string): { nextByteOffset: number; nextOrdinal: number } | undefined {
    this.assertOpen()
    const cursor = this.getCursor(sessionId)
    return cursor === undefined
      ? undefined
      : { nextByteOffset: cursor.next_byte_offset, nextOrdinal: cursor.next_ordinal }
  }

  private getCursor(sessionId: string): CursorRow | undefined {
    return this.db.prepare(
      'SELECT next_byte_offset, next_ordinal FROM projection_cursors WHERE session_id = ?',
    ).get(sessionId) as CursorRow | undefined
  }

  private getTurnRow(sessionId: string, turnId: string): StoredTurnRow | undefined {
    return this.db.prepare(`
      SELECT ordinal, status, started_at_ms, completed_at_ms
      FROM session_turns
      WHERE session_id = ? AND turn_id = ?
    `).get(sessionId, turnId) as StoredTurnRow | undefined
  }

  private applyTurn(sessionId: string, line: ProjectedTurnLine, nextOrdinal: number): number {
    const existing = this.getTurnRow(sessionId, line.turnId)
    let ordinal: number
    let updatedNextOrdinal = nextOrdinal
    if (existing !== undefined) {
      ordinal = existing.ordinal
    } else {
      ordinal = nextOrdinal
      updatedNextOrdinal = nextOrdinal + 1
    }
    const startedAtMs = line.startedAtMs
      ?? existing?.started_at_ms
      ?? line.completedAtMs
      ?? Date.now()
    const completedAtMs = line.completedAtMs !== undefined
      ? line.completedAtMs
      : existing?.completed_at_ms ?? null
    const status: CatalogTurnStatus = line.status
      ?? (existing === undefined ? undefined : existing.status as CatalogTurnStatus)
      ?? (line.completedAtMs !== undefined ? 'completed' : 'inProgress')
    this.db.prepare(`
      INSERT INTO session_turns (session_id, turn_id, ordinal, status, started_at_ms, completed_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, turn_id) DO UPDATE SET
        status = excluded.status,
        started_at_ms = excluded.started_at_ms,
        completed_at_ms = excluded.completed_at_ms
    `).run(sessionId, line.turnId, ordinal, status, startedAtMs, completedAtMs)
    return updatedNextOrdinal
  }

  private applyItem(sessionId: string, line: ProjectedItemLine, nextOrdinal: number): number {
    let updatedNextOrdinal = nextOrdinal
    const existingTurn = this.getTurnRow(sessionId, line.turnId)
    if (existingTurn === undefined) {
      this.db.prepare(`
        INSERT INTO session_turns (session_id, turn_id, ordinal, status, started_at_ms, completed_at_ms)
        VALUES (?, ?, ?, 'inProgress', ?, NULL)
      `).run(sessionId, line.turnId, updatedNextOrdinal, line.createdAtMs)
      updatedNextOrdinal += 1
    }
    const existingItem = this.db.prepare(`
      SELECT ordinal
      FROM session_items
      WHERE session_id = ? AND turn_id = ? AND item_id = ?
    `).get(sessionId, line.turnId, line.itemId) as { ordinal: number } | undefined
    let itemOrdinal: number
    if (existingItem !== undefined) {
      itemOrdinal = existingItem.ordinal
    } else {
      const maxRow = this.db.prepare(`
        SELECT COALESCE(MAX(ordinal), -1) AS max_ordinal
        FROM session_items
        WHERE session_id = ? AND turn_id = ?
      `).get(sessionId, line.turnId) as { max_ordinal: number } | undefined
      itemOrdinal = (maxRow?.max_ordinal ?? -1) + 1
    }
    this.db.prepare(`
      INSERT INTO session_items (
        session_id, turn_id, item_id, ordinal, item_type, payload_json, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, turn_id, item_id) DO UPDATE SET
        item_type = excluded.item_type,
        payload_json = excluded.payload_json,
        created_at_ms = excluded.created_at_ms
    `).run(sessionId, line.turnId, line.itemId, itemOrdinal, line.itemType, line.payloadJson, line.createdAtMs)
    return updatedNextOrdinal
  }
}
