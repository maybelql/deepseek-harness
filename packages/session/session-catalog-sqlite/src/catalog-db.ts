/**
 * Hot catalog database (`catalog.sqlite`): session catalog rows, spawn edges,
 * read receipts, durable queued inputs with trigger-maintained revisions, and
 * goal budgets with user-authorization provenance.
 * @module @deepseek-ai/dsh-session-catalog-sqlite/catalog-db
 */

import { closeSync, mkdirSync, openSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  CatalogSessionRecord,
  GoalBudgetRecord,
  GoalBudgetStatus,
  GoalEvaluator,
  GoalMutationOrigin,
  ListCatalogRequest,
  ListCatalogResponse,
  QueuedSessionInput,
  RecordGoalUsageRequest,
  SetGoalBudgetRequest,
} from './types.ts'

/** File name of the hot catalog database inside the configured data directory. */
export const CATALOG_DB_FILENAME = 'catalog.sqlite'

/** Monotonic schema version stored in `PRAGMA user_version` of `catalog.sqlite`. */
export const CATALOG_SCHEMA_VERSION = 1

const DEFAULT_CATALOG_LIMIT = 50

const GOAL_STATUSES: readonly GoalBudgetStatus[] = [
  'active', 'paused', 'blocked', 'usage_limited', 'budget_limited', 'complete',
]
const GOAL_ORIGINS: readonly GoalMutationOrigin[] = ['user', 'automatic']

type SessionRow = {
  id: string
  title: string
  preview: string
  cwd: string
  model: string | null
  provider: string | null
  archived: number
  pinned: number
  section_id: string | null
  parent_session_id: string | null
  tokens_used: number
  created_at_ms: number
  updated_at_ms: number
  recency_at_ms: number
  first_unread_turn: string | null
}

type SpawnEdgeRow = {
  parent_session_id: string
  child_session_id: string
  status: string
}

type QueueRow = {
  id: string
  session_id: string
  payload_json: string
  queue_order: number
  created_at_ms: number
}

type GoalBudgetRow = {
  session_id: string
  goal_id: string
  objective: string
  status: string
  origin: string
  token_budget: number | null
  tokens_used: number
  time_budget_sec: number | null
  time_used_sec: number
  verification_summary: string | null
  updated_at_ms: number
}

type GoalAuthorizationRow = {
  session_id: string
  goal_id: string | null
  token_budget: number | null
  time_budget_sec: number | null
}

/** Thrown when an automatic goal mutation would raise a budget above the user-authorized ceiling. */
export class GoalBudgetGuardError extends Error {
  /**
   * @param message - explanation naming the session, field, and ceiling.
   */
  constructor(message: string) {
    super(message)
    this.name = 'GoalBudgetGuardError'
  }
}

/** Spawn edge between a parent session and a spawned child session. */
export interface CatalogSpawnEdge {
  /** Parent session identifier. */
  parentSessionId: string
  /** Child session identifier. */
  childSessionId: string
  /** Edge lifecycle status. */
  status: string
}

interface CatalogCursor {
  readonly recencyAtMs: number
  readonly id: string
}

const SESSION_COLUMNS = [
  'id', 'title', 'preview', 'cwd', 'model', 'provider', 'archived', 'pinned', 'section_id',
  'parent_session_id', 'tokens_used', 'created_at_ms', 'updated_at_ms', 'recency_at_ms', 'first_unread_turn',
].join(', ')

const GOAL_BUDGET_COLUMNS = [
  'session_id', 'goal_id', 'objective', 'status', 'origin', 'token_budget', 'tokens_used',
  'time_budget_sec', 'time_used_sec', 'verification_summary', 'updated_at_ms',
].join(', ')

const GOAL_AUTHORIZATION_COLUMNS = 'session_id, goal_id, token_budget, time_budget_sec'

function resolveCatalogDatabasePath(candidate: string): string {
  if (candidate === ':memory:') return candidate
  try {
    if (statSync(candidate).isDirectory()) return join(candidate, CATALOG_DB_FILENAME)
  } catch (_missingPath: unknown) {
    // A path that does not exist is treated as the database file itself.
  }
  return candidate
}

function openCatalogDatabase(path: string): DatabaseSync {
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
    db.exec('PRAGMA foreign_keys = ON')
    ensureCatalogSchema(db)
    return db
  } catch (error: unknown) {
    db.close()
    throw error
  }
}

function ensureCatalogSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id                TEXT PRIMARY KEY,
      title             TEXT NOT NULL,
      preview           TEXT NOT NULL,
      cwd               TEXT NOT NULL,
      model             TEXT,
      provider          TEXT,
      archived          INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      pinned            INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
      section_id        TEXT,
      parent_session_id TEXT,
      tokens_used       INTEGER NOT NULL DEFAULT 0,
      created_at_ms     INTEGER NOT NULL,
      updated_at_ms     INTEGER NOT NULL,
      recency_at_ms     INTEGER NOT NULL,
      first_unread_turn TEXT
    ) STRICT
  `)
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_visible_recency
    ON sessions(archived, recency_at_ms DESC, id DESC)
    WHERE archived = 0 AND preview <> ''
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_spawn_edges (
      parent_session_id TEXT NOT NULL,
      child_session_id  TEXT PRIMARY KEY,
      status            TEXT NOT NULL
    ) STRICT
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_read_receipts (
      session_id        TEXT PRIMARY KEY,
      first_unread_turn TEXT,
      revision          INTEGER NOT NULL
    ) STRICT
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS queued_items (
      id            TEXT PRIMARY KEY,
      session_id    TEXT NOT NULL,
      payload_json  TEXT NOT NULL,
      queue_order   INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL
    ) STRICT
  `)
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_queued_items_session_order
    ON queued_items(session_id, queue_order, created_at_ms, id)
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS queue_revision_clock (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      revision  INTEGER NOT NULL
    ) STRICT
  `)
  db.exec('INSERT OR IGNORE INTO queue_revision_clock (singleton, revision) VALUES (1, 0)')
  db.exec(`
    CREATE TABLE IF NOT EXISTS queued_revisions (
      session_id TEXT PRIMARY KEY,
      revision   INTEGER NOT NULL
    ) STRICT
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS queued_items_after_insert
    AFTER INSERT ON queued_items
    BEGIN
      UPDATE queue_revision_clock SET revision = revision + 1 WHERE singleton = 1;
      INSERT INTO queued_revisions (session_id, revision)
      VALUES (NEW.session_id, (SELECT revision FROM queue_revision_clock WHERE singleton = 1))
      ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision;
    END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS queued_items_after_update
    AFTER UPDATE ON queued_items
    BEGIN
      UPDATE queue_revision_clock SET revision = revision + 1 WHERE singleton = 1;
      INSERT INTO queued_revisions (session_id, revision)
      VALUES (NEW.session_id, (SELECT revision FROM queue_revision_clock WHERE singleton = 1))
      ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision;
      UPDATE queued_revisions
      SET revision = (SELECT revision FROM queue_revision_clock WHERE singleton = 1)
      WHERE OLD.session_id <> NEW.session_id AND session_id = OLD.session_id;
    END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS queued_items_after_delete
    AFTER DELETE ON queued_items
    BEGIN
      UPDATE queue_revision_clock SET revision = revision + 1 WHERE singleton = 1;
      INSERT INTO queued_revisions (session_id, revision)
      VALUES (OLD.session_id, (SELECT revision FROM queue_revision_clock WHERE singleton = 1))
      ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision;
    END
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS goal_budgets (
      session_id                  TEXT PRIMARY KEY,
      goal_id                     TEXT NOT NULL,
      objective                   TEXT NOT NULL,
      status                      TEXT NOT NULL CHECK (
        status IN ('active', 'paused', 'blocked', 'usage_limited', 'budget_limited', 'complete')
      ),
      origin                      TEXT NOT NULL CHECK (origin IN ('user', 'automatic')),
      token_budget                INTEGER,
      tokens_used                 INTEGER NOT NULL DEFAULT 0,
      time_budget_sec             INTEGER,
      time_used_sec               INTEGER NOT NULL DEFAULT 0,
      verification_summary        TEXT,
      updated_at_ms               INTEGER NOT NULL
    ) STRICT
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS goal_budget_authorizations (
      session_id      TEXT PRIMARY KEY,
      goal_id         TEXT,
      token_budget    INTEGER,
      time_budget_sec INTEGER
    ) STRICT
  `)
  db.exec(`PRAGMA user_version = ${CATALOG_SCHEMA_VERSION}`)
}

function assertNonEmptyString(value: string, field: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`Session catalog: ${field} must be a non-empty string.`)
  }
}

function assertString(value: string, field: string): void {
  if (typeof value !== 'string') {
    throw new TypeError(`Session catalog: ${field} must be a string.`)
  }
}

function assertNonNegativeSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Session catalog: ${field} must be a non-negative safe integer.`)
  }
}

function assertSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`Session catalog: ${field} must be a safe integer.`)
  }
}

function encodeCatalogCursor(recencyAtMs: number, id: string): string {
  return Buffer.from(JSON.stringify({ recencyAtMs, id }), 'utf8').toString('base64url')
}

function decodeCatalogCursor(cursor: string): CatalogCursor {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch (cause: unknown) {
    throw new Error('Session catalog: invalid listing cursor.', { cause })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Session catalog: invalid listing cursor.')
  }
  const record = parsed as Record<string, unknown>
  const recencyAtMs = record['recencyAtMs']
  const id = record['id']
  if (typeof recencyAtMs !== 'number' || !Number.isSafeInteger(recencyAtMs) || typeof id !== 'string' || id.length === 0) {
    throw new Error('Session catalog: invalid listing cursor.')
  }
  return { recencyAtMs, id }
}

function mapSessionRow(row: SessionRow): CatalogSessionRecord {
  return {
    id: row.id,
    title: row.title,
    preview: row.preview,
    cwd: row.cwd,
    archived: row.archived !== 0,
    pinned: row.pinned !== 0,
    tokensUsed: row.tokens_used,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    recencyAtMs: row.recency_at_ms,
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.provider === null ? {} : { provider: row.provider }),
    ...(row.section_id === null ? {} : { sectionId: row.section_id }),
    ...(row.parent_session_id === null ? {} : { parentSessionId: row.parent_session_id }),
    ...(row.first_unread_turn === null ? {} : { firstUnreadTurn: row.first_unread_turn }),
  }
}

function mapQueueRow(row: QueueRow): QueuedSessionInput {
  return {
    id: row.id,
    sessionId: row.session_id,
    payloadJson: row.payload_json,
    queueOrder: row.queue_order,
    createdAtMs: row.created_at_ms,
  }
}

function mapGoalBudgetRow(row: GoalBudgetRow): GoalBudgetRecord {
  return {
    sessionId: row.session_id,
    goalId: row.goal_id,
    objective: row.objective,
    status: row.status as GoalBudgetStatus,
    origin: row.origin as GoalMutationOrigin,
    tokensUsed: row.tokens_used,
    timeUsedSec: row.time_used_sec,
    updatedAtMs: row.updated_at_ms,
    ...(row.token_budget === null ? {} : { tokenBudget: row.token_budget }),
    ...(row.time_budget_sec === null ? {} : { timeBudgetSec: row.time_budget_sec }),
    ...(row.verification_summary === null ? {} : { verificationSummary: row.verification_summary }),
  }
}

function budgetExceeded(
  tokensUsed: number,
  tokenBudget: number | null,
  timeUsedSec: number,
  timeBudgetSec: number | null,
): boolean {
  return (tokenBudget !== null && tokensUsed >= tokenBudget)
    || (timeBudgetSec !== null && timeUsedSec >= timeBudgetSec)
}

/** SQLite-backed hot catalog, queue, read-receipt, spawn-edge, and goal-budget store. */
export class CatalogDatabase {
  /** Absolute path of the opened database, or `:memory:`. */
  readonly path: string
  private readonly db: DatabaseSync
  private closed = false

  /**
   * Open or create `catalog.sqlite` in WAL mode and initialize its schema.
   * @param databasePath - path of the catalog database file, an existing directory in which to place it, or `:memory:`.
   */
  constructor(databasePath: string) {
    assertNonEmptyString(databasePath, 'database path')
    const resolved = resolveCatalogDatabasePath(databasePath)
    this.path = resolved
    this.db = openCatalogDatabase(resolved)
  }

  /** Close the underlying SQLite handle; repeated calls are no-ops. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private assertOpen(): void {
    if (this.closed) throw new Error(`Session catalog database "${this.path}" is closed.`)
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
   * Insert or replace one session catalog row, synchronize its spawn edge and
   * read receipt, and return the stored record.
   * @param record - complete session catalog row to store.
   * @returns the stored catalog record.
   */
  upsertSession(record: CatalogSessionRecord): CatalogSessionRecord {
    this.assertOpen()
    assertNonEmptyString(record.id, 'session id')
    assertString(record.title, 'title')
    assertString(record.preview, 'preview')
    assertString(record.cwd, 'cwd')
    if (record.model !== undefined) assertString(record.model, 'model')
    if (record.provider !== undefined) assertString(record.provider, 'provider')
    if (record.sectionId !== undefined) assertString(record.sectionId, 'sectionId')
    if (record.parentSessionId !== undefined) assertNonEmptyString(record.parentSessionId, 'parentSessionId')
    if (record.firstUnreadTurn !== undefined) assertNonEmptyString(record.firstUnreadTurn, 'firstUnreadTurn')
    const tokensUsed = record.tokensUsed ?? 0
    const createdAtMs = record.createdAtMs ?? Date.now()
    const updatedAtMs = record.updatedAtMs ?? createdAtMs
    const recencyAtMs = record.recencyAtMs ?? updatedAtMs
    assertNonNegativeSafeInteger(tokensUsed, 'tokensUsed')
    assertNonNegativeSafeInteger(createdAtMs, 'createdAtMs')
    assertNonNegativeSafeInteger(updatedAtMs, 'updatedAtMs')
    assertNonNegativeSafeInteger(recencyAtMs, 'recencyAtMs')
    const model = record.model ?? null
    const provider = record.provider ?? null
    const sectionId = record.sectionId ?? null
    const parentSessionId = record.parentSessionId ?? null
    const firstUnreadTurn = record.firstUnreadTurn ?? null
    return this.transaction(() => {
      const existing = this.getSessionRow(record.id)
      this.db.prepare(`
        INSERT INTO sessions (
          id, title, preview, cwd, model, provider, archived, pinned, section_id, parent_session_id,
          tokens_used, created_at_ms, updated_at_ms, recency_at_ms, first_unread_turn
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          preview = excluded.preview,
          cwd = excluded.cwd,
          model = excluded.model,
          provider = excluded.provider,
          archived = excluded.archived,
          pinned = excluded.pinned,
          section_id = excluded.section_id,
          parent_session_id = excluded.parent_session_id,
          tokens_used = excluded.tokens_used,
          created_at_ms = excluded.created_at_ms,
          updated_at_ms = excluded.updated_at_ms,
          recency_at_ms = excluded.recency_at_ms,
          first_unread_turn = excluded.first_unread_turn
      `).run(
        record.id,
        record.title,
        record.preview,
        record.cwd,
        model,
        provider,
        record.archived === true ? 1 : 0,
        record.pinned === true ? 1 : 0,
        sectionId,
        parentSessionId,
        tokensUsed,
        createdAtMs,
        updatedAtMs,
        recencyAtMs,
        firstUnreadTurn,
      )
      if (parentSessionId === null) {
        this.db.prepare('DELETE FROM session_spawn_edges WHERE child_session_id = ?').run(record.id)
      } else {
        this.db.prepare(`
          INSERT INTO session_spawn_edges (parent_session_id, child_session_id, status)
          VALUES (?, ?, 'active')
          ON CONFLICT(child_session_id) DO UPDATE SET parent_session_id = excluded.parent_session_id
        `).run(parentSessionId, record.id)
      }
      const previousUnread = existing?.first_unread_turn ?? null
      if (firstUnreadTurn !== previousUnread && (firstUnreadTurn !== null || existing !== undefined)) {
        this.writeReadReceipt(record.id, firstUnreadTurn)
      }
      const stored = this.getSessionRow(record.id)
      if (stored === undefined) throw new Error(`Session catalog: session "${record.id}" vanished after upsert.`)
      return mapSessionRow(stored)
    })
  }

  /**
   * Read one session catalog row.
   * @param id - session identifier.
   * @returns the stored record, or undefined when absent.
   */
  getSession(id: string): CatalogSessionRecord | undefined {
    this.assertOpen()
    const row = this.getSessionRow(id)
    return row === undefined ? undefined : mapSessionRow(row)
  }

  /**
   * List visible or archived sessions in recency order with a keyset cursor.
   * @param request - visibility filters, optional section/parent filters, limit, and cursor.
   * @returns one page of catalog records and the continuation cursor when more exist.
   */
  listSessions(request: ListCatalogRequest = {}): ListCatalogResponse {
    this.assertOpen()
    const limit = request.limit ?? DEFAULT_CATALOG_LIMIT
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('Session catalog: limit must be a positive safe integer.')
    }
    const clauses: string[] = [request.archived === true ? 'archived = 1' : 'archived = 0']
    const parameters: Array<string | number> = []
    if (request.includeEmptyPreview !== true) clauses.push("preview <> ''")
    if (request.sectionId !== undefined) {
      clauses.push('section_id = ?')
      parameters.push(request.sectionId)
    }
    if (request.parentSessionId !== undefined) {
      clauses.push('parent_session_id = ?')
      parameters.push(request.parentSessionId)
    }
    if (request.cursor !== undefined) {
      const cursor = decodeCatalogCursor(request.cursor)
      clauses.push('(recency_at_ms < ? OR (recency_at_ms = ? AND id < ?))')
      parameters.push(cursor.recencyAtMs, cursor.recencyAtMs, cursor.id)
    }
    parameters.push(limit + 1)
    const rows = this.db.prepare(`
      SELECT ${SESSION_COLUMNS}
      FROM sessions
      WHERE ${clauses.join(' AND ')}
      ORDER BY recency_at_ms DESC, id DESC
      LIMIT ?
    `).all(...parameters) as SessionRow[]
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const last = page[page.length - 1]
    return {
      sessions: page.map(mapSessionRow),
      ...(hasMore && last !== undefined
        ? { nextCursor: encodeCatalogCursor(last.recency_at_ms, last.id) }
        : {}),
    }
  }

  /**
   * Insert or update one parent-to-child spawn edge.
   * @param parentSessionId - parent session identifier.
   * @param childSessionId - spawned child session identifier.
   * @param status - edge lifecycle status; defaults to `active`.
   */
  upsertSpawnEdge(parentSessionId: string, childSessionId: string, status = 'active'): void {
    this.assertOpen()
    assertNonEmptyString(parentSessionId, 'parentSessionId')
    assertNonEmptyString(childSessionId, 'childSessionId')
    assertNonEmptyString(status, 'status')
    this.db.prepare(`
      INSERT INTO session_spawn_edges (parent_session_id, child_session_id, status)
      VALUES (?, ?, ?)
      ON CONFLICT(child_session_id) DO UPDATE SET
        parent_session_id = excluded.parent_session_id,
        status = excluded.status
    `).run(parentSessionId, childSessionId, status)
  }

  /**
   * List spawn edges, optionally restricted to one parent.
   * @param parentSessionId - parent session identifier; omitted lists every edge.
   * @returns spawn edges ordered by parent and child identifier.
   */
  listSpawnEdges(parentSessionId?: string): CatalogSpawnEdge[] {
    this.assertOpen()
    const rows = parentSessionId === undefined
      ? this.db.prepare(`
          SELECT parent_session_id, child_session_id, status
          FROM session_spawn_edges
          ORDER BY parent_session_id, child_session_id
        `).all() as SpawnEdgeRow[]
      : this.db.prepare(`
          SELECT parent_session_id, child_session_id, status
          FROM session_spawn_edges
          WHERE parent_session_id = ?
          ORDER BY child_session_id
        `).all(parentSessionId) as SpawnEdgeRow[]
    return rows.map(row => ({
      parentSessionId: row.parent_session_id,
      childSessionId: row.child_session_id,
      status: row.status,
    }))
  }

  /**
   * Append one durable queued input; SQLite triggers advance the session queue revision.
   * @param input - complete queue row to store.
   * @returns the stored queue row.
   */
  enqueueMessage(input: QueuedSessionInput): QueuedSessionInput {
    this.assertOpen()
    assertNonEmptyString(input.id, 'queue item id')
    assertNonEmptyString(input.sessionId, 'queue sessionId')
    assertString(input.payloadJson, 'payloadJson')
    assertSafeInteger(input.queueOrder, 'queueOrder')
    assertNonNegativeSafeInteger(input.createdAtMs, 'createdAtMs')
    this.db.prepare(`
      INSERT INTO queued_items (id, session_id, payload_json, queue_order, created_at_ms)
      VALUES (?, ?, ?, ?, ?)
    `).run(input.id, input.sessionId, input.payloadJson, input.queueOrder, input.createdAtMs)
    return { ...input }
  }

  /**
   * Remove one queued input by id; SQLite triggers advance the owning session's queue revision.
   * @param id - queue item identifier.
   * @returns whether a queued row was deleted.
   */
  dequeueMessage(id: string): boolean {
    this.assertOpen()
    assertNonEmptyString(id, 'queue item id')
    const result = this.db.prepare('DELETE FROM queued_items WHERE id = ?').run(id)
    return Number(result.changes) > 0
  }

  /**
   * Read the next queue ordering key for one session.
   * @param sessionId - target session identifier.
   * @returns one greater than the largest existing ordering key, or 0 for an empty queue.
   */
  nextQueueOrder(sessionId: string): number {
    this.assertOpen()
    const row = this.db.prepare(
      'SELECT COALESCE(MAX(queue_order), -1) AS max_order FROM queued_items WHERE session_id = ?',
    ).get(sessionId) as { max_order: number } | undefined
    return (row?.max_order ?? -1) + 1
  }

  /**
   * List one session's queued inputs in queue order.
   * @param sessionId - target session identifier.
   * @returns queued inputs ordered by queue key, enqueue time, and id.
   */
  listQueue(sessionId: string): QueuedSessionInput[] {
    this.assertOpen()
    const rows = this.db.prepare(`
      SELECT id, session_id, payload_json, queue_order, created_at_ms
      FROM queued_items
      WHERE session_id = ?
      ORDER BY queue_order ASC, created_at_ms ASC, id ASC
    `).all(sessionId) as QueueRow[]
    return rows.map(mapQueueRow)
  }

  /**
   * Read one session's trigger-maintained queue revision.
   * @param sessionId - target session identifier.
   * @returns the latest global queue revision recorded for the session, or 0 before any change.
   */
  getQueueRevision(sessionId: string): number {
    this.assertOpen()
    const row = this.db.prepare(
      'SELECT revision FROM queued_revisions WHERE session_id = ?',
    ).get(sessionId) as { revision: number } | undefined
    return row?.revision ?? 0
  }

  /**
   * Create or update one session's goal budget. Automatic mutations cannot raise
   * token or time budgets above the latest user-authorized ceiling; usage at or
   * above a configured budget transitions a non-complete goal to `budget_limited`.
   * @param request - goal identity, origin, objective, status, budgets, usage, and summary.
   * @returns the stored goal budget record.
   * @throws {GoalBudgetGuardError} when an automatic mutation raises a user-authorized budget.
   */
  setGoalBudget(request: SetGoalBudgetRequest): GoalBudgetRecord {
    this.assertOpen()
    assertNonEmptyString(request.sessionId, 'sessionId')
    assertNonEmptyString(request.goalId, 'goalId')
    assertString(request.objective, 'objective')
    if (!GOAL_ORIGINS.includes(request.origin)) {
      throw new TypeError(`Session catalog: invalid goal origin "${String(request.origin)}".`)
    }
    if (request.status !== undefined && !GOAL_STATUSES.includes(request.status)) {
      throw new TypeError(`Session catalog: invalid goal status "${String(request.status)}".`)
    }
    if (request.tokenBudget !== undefined) assertNonNegativeSafeInteger(request.tokenBudget, 'tokenBudget')
    if (request.timeBudgetSec !== undefined) assertNonNegativeSafeInteger(request.timeBudgetSec, 'timeBudgetSec')
    if (request.tokensUsed !== undefined) assertNonNegativeSafeInteger(request.tokensUsed, 'tokensUsed')
    if (request.timeUsedSec !== undefined) assertNonNegativeSafeInteger(request.timeUsedSec, 'timeUsedSec')
    if (request.updatedAtMs !== undefined) assertNonNegativeSafeInteger(request.updatedAtMs, 'updatedAtMs')
    if (request.verificationSummary !== undefined) assertString(request.verificationSummary, 'verificationSummary')
    return this.transaction(() => {
      const existing = this.getGoalBudgetRow(request.sessionId)
      const authorization = this.getGoalAuthorizationRow(request.sessionId)
      const requestedTokenBudget = request.tokenBudget ?? null
      const requestedTimeBudgetSec = request.timeBudgetSec ?? null
      const existingTokenBudget = existing?.token_budget ?? null
      const existingTimeBudgetSec = existing?.time_budget_sec ?? null
      const authorizedTokenBudget = authorization?.token_budget ?? null
      const authorizedTimeBudgetSec = authorization?.time_budget_sec ?? null
      if (request.origin === 'automatic') {
        const desiredTokenBudget = request.tokenBudget !== undefined ? requestedTokenBudget : existingTokenBudget
        if (authorizedTokenBudget !== null && desiredTokenBudget !== null && desiredTokenBudget > authorizedTokenBudget) {
          throw new GoalBudgetGuardError(
            `Session catalog: automatic goal mutation cannot raise tokenBudget above the user-authorized budget ${authorizedTokenBudget}.`,
          )
        }
        const desiredTimeBudget = request.timeBudgetSec !== undefined ? requestedTimeBudgetSec : existingTimeBudgetSec
        if (authorizedTimeBudgetSec !== null && desiredTimeBudget !== null && desiredTimeBudget > authorizedTimeBudgetSec) {
          throw new GoalBudgetGuardError(
            `Session catalog: automatic goal mutation cannot raise timeBudgetSec above the user-authorized budget ${authorizedTimeBudgetSec}.`,
          )
        }
      }
      const tokenBudget = request.tokenBudget !== undefined ? requestedTokenBudget : existingTokenBudget
      const timeBudgetSec = request.timeBudgetSec !== undefined ? requestedTimeBudgetSec : existingTimeBudgetSec
      const sameGoal = existing !== undefined && existing.goal_id === request.goalId
      const nextAuthorizedToken = request.origin === 'user'
        ? (request.tokenBudget !== undefined ? requestedTokenBudget : sameGoal ? authorizedTokenBudget : null)
        : authorizedTokenBudget
      const nextAuthorizedTime = request.origin === 'user'
        ? (request.timeBudgetSec !== undefined ? requestedTimeBudgetSec : sameGoal ? authorizedTimeBudgetSec : null)
        : authorizedTimeBudgetSec
      const tokensUsed = request.tokensUsed ?? existing?.tokens_used ?? 0
      const timeUsedSec = request.timeUsedSec ?? existing?.time_used_sec ?? 0
      let status: GoalBudgetStatus = request.status ?? (existing?.status as GoalBudgetStatus | undefined) ?? 'active'
      if (status !== 'complete' && budgetExceeded(tokensUsed, tokenBudget, timeUsedSec, timeBudgetSec)) {
        status = 'budget_limited'
      }
      const verificationSummary = request.verificationSummary !== undefined
        ? request.verificationSummary
        : existing?.verification_summary ?? null
      const updatedAtMs = Math.max(
        request.updatedAtMs ?? Date.now(),
        existing?.updated_at_ms ?? 0,
      )
      this.db.prepare(`
        INSERT INTO goal_budgets (
          session_id, goal_id, objective, status, origin, token_budget, tokens_used,
          time_budget_sec, time_used_sec, verification_summary, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          goal_id = excluded.goal_id,
          objective = excluded.objective,
          status = excluded.status,
          origin = excluded.origin,
          token_budget = excluded.token_budget,
          tokens_used = excluded.tokens_used,
          time_budget_sec = excluded.time_budget_sec,
          time_used_sec = excluded.time_used_sec,
          verification_summary = excluded.verification_summary,
          updated_at_ms = excluded.updated_at_ms
      `).run(
        request.sessionId,
        request.goalId,
        request.objective,
        status,
        request.origin,
        tokenBudget,
        tokensUsed,
        timeBudgetSec,
        timeUsedSec,
        verificationSummary,
        updatedAtMs,
      )
      this.db.prepare(`
        INSERT INTO goal_budget_authorizations (session_id, goal_id, token_budget, time_budget_sec)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          goal_id = excluded.goal_id,
          token_budget = excluded.token_budget,
          time_budget_sec = excluded.time_budget_sec
      `).run(request.sessionId, request.goalId, nextAuthorizedToken, nextAuthorizedTime)
      const stored = this.getGoalBudgetRow(request.sessionId)
      if (stored === undefined) throw new Error(`Session catalog: goal budget for "${request.sessionId}" vanished after upsert.`)
      return mapGoalBudgetRow(stored)
    })
  }

  /**
   * Read one session's goal budget record.
   * @param sessionId - session whose goal budget to read.
   * @returns the goal budget record, or undefined when absent.
   */
  getGoalBudget(sessionId: string): GoalBudgetRecord | undefined {
    this.assertOpen()
    const row = this.getGoalBudgetRow(sessionId)
    return row === undefined ? undefined : mapGoalBudgetRow(row)
  }

  /**
   * Record incremental or absolute usage for one goal, transitioning a
   * non-complete goal to `budget_limited` when usage reaches its configured
   * token or time budget.
   * @param sessionId - session owning the goal.
   * @param usage - token and time deltas, or absolute totals.
   * @returns the updated goal budget record.
   */
  recordGoalUsage(sessionId: string, usage: Omit<RecordGoalUsageRequest, 'sessionId'>): GoalBudgetRecord {
    this.assertOpen()
    assertNonEmptyString(sessionId, 'sessionId')
    const tokensDelta = usage.tokensDelta ?? 0
    const timeDeltaSec = usage.timeDeltaSec ?? 0
    assertNonNegativeSafeInteger(tokensDelta, 'tokensDelta')
    assertNonNegativeSafeInteger(timeDeltaSec, 'timeDeltaSec')
    if (usage.tokensUsed !== undefined) assertNonNegativeSafeInteger(usage.tokensUsed, 'tokensUsed')
    if (usage.timeUsedSec !== undefined) assertNonNegativeSafeInteger(usage.timeUsedSec, 'timeUsedSec')
    return this.transaction(() => {
      const existing = this.getGoalBudgetRow(sessionId)
      if (existing === undefined) {
        throw new Error(`Session catalog: no goal budget exists for session "${sessionId}".`)
      }
      const tokensUsed = usage.tokensUsed !== undefined
        ? usage.tokensUsed
        : existing.tokens_used + tokensDelta
      const timeUsedSec = usage.timeUsedSec !== undefined
        ? usage.timeUsedSec
        : existing.time_used_sec + timeDeltaSec
      if (!Number.isSafeInteger(tokensUsed) || tokensUsed < 0) {
        throw new RangeError('Session catalog: tokensUsed must remain a non-negative safe integer.')
      }
      if (!Number.isSafeInteger(timeUsedSec) || timeUsedSec < 0) {
        throw new RangeError('Session catalog: timeUsedSec must remain a non-negative safe integer.')
      }
      let status = existing.status as GoalBudgetStatus
      if (status !== 'complete' && budgetExceeded(tokensUsed, existing.token_budget, timeUsedSec, existing.time_budget_sec)) {
        status = 'budget_limited'
      }
      const updatedAtMs = Math.max(Date.now(), existing.updated_at_ms)
      this.db.prepare(`
        UPDATE goal_budgets
        SET tokens_used = ?, time_used_sec = ?, status = ?, updated_at_ms = ?
        WHERE session_id = ?
      `).run(tokensUsed, timeUsedSec, status, updatedAtMs, sessionId)
      const stored = this.getGoalBudgetRow(sessionId)
      if (stored === undefined) throw new Error(`Session catalog: goal budget for "${sessionId}" vanished after usage update.`)
      return mapGoalBudgetRow(stored)
    })
  }

  /**
   * Run an independent completion evaluator against one goal and mark it
   * `complete` only when the evaluator reports `passed === true`; otherwise the
   * non-complete status is preserved and the failure summary is recorded.
   * @param sessionId - session owning the goal.
   * @param evaluator - independent completion check receiving the stored goal record.
   * @returns the updated goal budget record.
   */
  async verifyGoalCompletion(sessionId: string, evaluator: GoalEvaluator): Promise<GoalBudgetRecord> {
    this.assertOpen()
    assertNonEmptyString(sessionId, 'sessionId')
    const initial = this.getGoalBudgetRow(sessionId)
    if (initial === undefined) {
      throw new Error(`Session catalog: no goal budget exists for session "${sessionId}".`)
    }
    const result = await evaluator(mapGoalBudgetRow(initial))
    if (typeof result !== 'object' || result === null || typeof result.passed !== 'boolean' || typeof result.reason !== 'string') {
      throw new TypeError('Session catalog: goal evaluator must return a result with boolean passed and string reason.')
    }
    const missingCriteria = result.missingCriteria?.filter(
      (criterion): criterion is string => typeof criterion === 'string' && criterion.length > 0,
    ) ?? []
    const summary = missingCriteria.length > 0
      ? `${result.reason} (missing: ${missingCriteria.join(', ')})`
      : result.reason
    return this.transaction(() => {
      const existing = this.getGoalBudgetRow(sessionId)
      if (existing === undefined) {
        throw new Error(`Session catalog: no goal budget exists for session "${sessionId}".`)
      }
      let status = existing.status as GoalBudgetStatus
      if (result.passed === true) {
        status = 'complete'
      } else if (status === 'complete') {
        status = 'active'
      }
      const updatedAtMs = Math.max(Date.now(), existing.updated_at_ms)
      this.db.prepare(`
        UPDATE goal_budgets
        SET status = ?, verification_summary = ?, updated_at_ms = ?
        WHERE session_id = ?
      `).run(status, summary, updatedAtMs, sessionId)
      const stored = this.getGoalBudgetRow(sessionId)
      if (stored === undefined) throw new Error(`Session catalog: goal budget for "${sessionId}" vanished after verification.`)
      return mapGoalBudgetRow(stored)
    })
  }

  private getSessionRow(id: string): SessionRow | undefined {
    return this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined
  }

  private writeReadReceipt(sessionId: string, firstUnreadTurn: string | null): void {
    const row = this.db.prepare(
      'SELECT COALESCE(MAX(revision), 0) AS latest FROM session_read_receipts',
    ).get() as { latest: number } | undefined
    const revision = (row?.latest ?? 0) + 1
    this.db.prepare(`
      INSERT INTO session_read_receipts (session_id, first_unread_turn, revision)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        first_unread_turn = excluded.first_unread_turn,
        revision = excluded.revision
    `).run(sessionId, firstUnreadTurn, revision)
  }

  private getGoalBudgetRow(sessionId: string): GoalBudgetRow | undefined {
    return this.db.prepare(
      `SELECT ${GOAL_BUDGET_COLUMNS} FROM goal_budgets WHERE session_id = ?`,
    ).get(sessionId) as GoalBudgetRow | undefined
  }

  private getGoalAuthorizationRow(sessionId: string): GoalAuthorizationRow | undefined {
    return this.db.prepare(
      `SELECT ${GOAL_AUTHORIZATION_COLUMNS} FROM goal_budget_authorizations WHERE session_id = ?`,
    ).get(sessionId) as GoalAuthorizationRow | undefined
  }
}
