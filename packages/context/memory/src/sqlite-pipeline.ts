/** SQLite-backed settings and two-phase extraction/consolidation state for cross-session memory. @module @deepseek-ai/dsh-memory/sqlite-pipeline */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z as zod } from 'zod'

/** Default kind stored on consolidation jobs created from selected stage-one outputs. */
export const DEFAULT_MEMORY_JOB_KIND = 'consolidate'
/** Default lease duration in milliseconds for a claimed memory job. */
export const DEFAULT_JOB_LEASE_MS = 60_000
/** Default retry allowance for a newly enqueued memory job. */
export const DEFAULT_JOB_RETRY_LIMIT = 3

/** Lifecycle state of one leaseable memory job. */
export type MemoryJobStatus = 'pending' | 'leased' | 'completed' | 'failed'

/** Constructor input accepted by {@link MemorySqlitePipeline}. */
export interface MemoryPipelineOptions {
  /** SQLite database file path, or `:memory:`. */
  dbPath?: string
  /** Alternate spelling of `dbPath`. */
  path?: string
}

/** Input describing one phase-one extraction result. Camel and snake case field names are both accepted. */
export interface Stage1OutputInput {
  sessionId?: string
  session_id?: string
  sourceUpdatedAt?: number
  source_updated_at?: number
  rawMemory?: string
  raw_memory?: string
  summary?: string
}

/** Stored phase-one extraction output. */
export interface Stage1OutputRecord {
  sessionId: string
  sourceUpdatedAt: number
  rawMemory: string
  summary: string
  selectedForPhase2: boolean
  selectedSourceUpdatedAt: number | null
}

/** Stored memory job row mapped to camel-case fields. */
export interface MemoryJobRecord {
  kind: string
  jobKey: string
  status: MemoryJobStatus
  workerId: string | null
  ownershipToken: string | null
  leaseUntil: number | null
  retryAt: number | null
  retryRemaining: number
  inputWatermark: number | null
  lastSuccessWatermark: number | null
  lastError: string | null
}

/** Job returned by a successful lease claim. */
export type ClaimedMemoryJob = MemoryJobRecord & {
  status: 'leased'
  workerId: string
  ownershipToken: string
  leaseUntil: number
  retryAt: null
}

/** Options for claiming one available job. */
export interface ClaimJobRequest {
  workerId?: string
  worker_id?: string
  leaseMs?: number
  lease_ms?: number
  now?: number
  kind?: string
  jobKey?: string
  job_key?: string
  ownershipToken?: string
  ownership_token?: string
}

/** Options for completing a leased job with its fencing token. */
export interface CompleteJobRequest {
  kind?: string
  jobKey?: string
  job_key?: string
  ownershipToken?: string
  ownership_token?: string
  watermark?: number
  now?: number
}

/** Options for failing or retrying a leased job with its fencing token. */
export interface FailJobRequest {
  kind?: string
  jobKey?: string
  job_key?: string
  ownershipToken?: string
  ownership_token?: string
  error?: string
  message?: string
  now?: number
  retryDelayMs?: number
}

/** Options for enqueuing a job explicitly. */
export interface EnqueueJobRequest {
  kind?: string
  jobKey?: string
  job_key?: string
  inputWatermark?: number | null
  input_watermark?: number | null
  retryRemaining?: number
  retry_remaining?: number
}

const integerLike = zod.union([zod.number(), zod.bigint()]).transform(value => Number(value))
const nullableInteger = zod.union([zod.number(), zod.bigint(), zod.null()])
  .transform(value => value === null ? null : Number(value))

const stage1RowSchema = zod.object({
  session_id: zod.string(),
  source_updated_at: integerLike,
  raw_memory: zod.string(),
  summary: zod.string(),
  selected_for_phase2: integerLike.transform(value => value !== 0),
  selected_source_updated_at: nullableInteger,
})

const jobRowSchema = zod.object({
  kind: zod.string(),
  job_key: zod.string(),
  status: zod.enum(['pending', 'leased', 'completed', 'failed']),
  worker_id: zod.string().nullable(),
  ownership_token: zod.string().nullable(),
  lease_until: nullableInteger,
  retry_at: nullableInteger,
  retry_remaining: integerLike,
  input_watermark: nullableInteger,
  last_success_watermark: nullableInteger,
  last_error: zod.string().nullable(),
})

const countRowSchema = zod.object({ count: integerLike })

interface ParsedJobRow {
  kind: string
  job_key: string
  status: MemoryJobStatus
  worker_id: string | null
  ownership_token: string | null
  lease_until: number | null
  retry_at: number | null
  retry_remaining: number
  input_watermark: number | null
  last_success_watermark: number | null
  last_error: string | null
}

function mapJobRow(row: ParsedJobRow): MemoryJobRecord {
  return {
    kind: row.kind,
    jobKey: row.job_key,
    status: row.status,
    workerId: row.worker_id,
    ownershipToken: row.ownership_token,
    leaseUntil: row.lease_until,
    retryAt: row.retry_at,
    retryRemaining: row.retry_remaining,
    inputWatermark: row.input_watermark,
    lastSuccessWatermark: row.last_success_watermark,
    lastError: row.last_error,
  }
}

function normalizeStage1Input(input: Stage1OutputInput): {
  sessionId: string
  sourceUpdatedAt: number
  rawMemory: string
  summary: string
} {
  const sessionId = input.sessionId ?? input.session_id
  const sourceUpdatedAt = input.sourceUpdatedAt ?? input.source_updated_at
  const rawMemory = input.rawMemory ?? input.raw_memory
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new TypeError('recordStage1Output requires a non-empty sessionId.')
  }
  if (typeof sourceUpdatedAt !== 'number' || !Number.isFinite(sourceUpdatedAt)) {
    throw new TypeError('recordStage1Output requires a finite sourceUpdatedAt.')
  }
  if (typeof rawMemory !== 'string') {
    throw new TypeError('recordStage1Output requires rawMemory text.')
  }
  const summary = input.summary ?? rawMemory.split(/\r?\n/, 1)[0]?.trim() ?? ''
  return { sessionId, sourceUpdatedAt, rawMemory, summary }
}

function optionString(source: object, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value: unknown = Reflect.get(source, key)
    if (typeof value === 'string') return value
  }
  return undefined
}

function optionNumber(source: object, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value: unknown = Reflect.get(source, key)
    if (typeof value === 'number') return value
  }
  return undefined
}

function assertPositiveLease(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError('Memory job leaseMs must be a positive safe integer.')
  }
  return value
}

function describeError(value: unknown): string {
  if (value instanceof Error) return value.message
  return typeof value === 'string' ? value : String(value)
}

/**
 * Owns one SQLite connection through which memory toggle settings and the
 * two-phase extraction/consolidation state are persisted.
 */
export class MemorySqlitePipeline {
  private readonly db: DatabaseSync
  private closed = false

  /**
   * Open or create the SQLite database and initialize its tables in WAL mode.
   * @param database - Database path string, `:memory:`, or an options object naming `dbPath` or `path`.
   */
  constructor(database: string | MemoryPipelineOptions) {
    const requested = typeof database === 'string' ? database : database.dbPath ?? database.path
    if (typeof requested !== 'string' || requested.trim() === '') {
      throw new TypeError('MemorySqlitePipeline requires a database path.')
    }
    const actual = requested === ':memory:' ? ':memory:' : resolve(requested)
    if (actual !== ':memory:') mkdirSync(dirname(actual), { recursive: true })
    const db = new DatabaseSync(actual)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('PRAGMA journal_mode = WAL')
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_settings (
          scope TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS stage1_outputs (
          session_id TEXT PRIMARY KEY,
          source_updated_at INTEGER NOT NULL,
          raw_memory TEXT NOT NULL,
          summary TEXT NOT NULL,
          selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
          selected_source_updated_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS memory_jobs (
          kind TEXT NOT NULL,
          job_key TEXT NOT NULL,
          status TEXT NOT NULL,
          worker_id TEXT,
          ownership_token TEXT,
          lease_until INTEGER,
          retry_at INTEGER,
          retry_remaining INTEGER NOT NULL DEFAULT 3,
          input_watermark INTEGER,
          last_success_watermark INTEGER,
          last_error TEXT,
          PRIMARY KEY (kind, job_key)
        );
      `)
      this.db = db
    } catch (error: unknown) {
      db.close()
      throw error
    }
  }

  /** Close the SQLite connection; repeated calls are harmless. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  /** Close the SQLite connection; alias of {@link close}. */
  dispose(): void {
    this.close()
  }

  private runInTransaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error: unknown) {
      try {
        this.db.exec('ROLLBACK')
      } catch (rollbackError: unknown) {
        // The operation failure stays authoritative; a failed rollback leaves the connection for close().
        void rollbackError
      }
      throw error
    }
  }

  /**
   * Read one persisted scope toggle, defaulting to enabled when no row exists.
   * @param scope - `global` or a project setting scope key.
   * @returns The persisted ON/OFF value, or true when absent.
   */
  getEnabled(scope: string = 'global'): boolean {
    return this.getStoredEnabled(scope) ?? true
  }

  /**
   * Read one persisted scope toggle without applying the default.
   * @param scope - `global` or a project setting scope key.
   * @returns The persisted ON/OFF value, or undefined when the scope has no stored setting.
   */
  getStoredEnabled(scope: string = 'global'): boolean | undefined {
    const row: unknown = this.db.prepare('SELECT enabled FROM memory_settings WHERE scope = ?').get(scope)
    if (row === undefined) return undefined
    const parsed = zod.object({ enabled: integerLike }).parse(row)
    return parsed.enabled !== 0
  }

  /**
   * Persist one scope toggle.
   * @param scope - `global` or a project setting scope key.
   * @param enabled - Desired ON/OFF value.
   * @returns The persisted value.
   */
  setEnabled(scope: string, enabled: boolean): boolean {
    this.db.prepare(`
      INSERT INTO memory_settings (scope, enabled, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at
    `).run(scope, enabled ? 1 : 0, Date.now())
    return enabled
  }

  /** Number of pending or leased memory jobs; alias of {@link countPendingJobs}. */
  pendingJobCount(): number {
    return this.countPendingJobs()
  }

  /**
   * Read one phase-one extraction output.
   * @param sessionId - Session identity key of the output.
   * @returns The stored output, or undefined when absent.
   */
  getStage1Output(sessionId: string): Stage1OutputRecord | undefined {
    const row: unknown = this.db.prepare('SELECT * FROM stage1_outputs WHERE session_id = ?').get(sessionId)
    if (row === undefined) return undefined
    const parsed = stage1RowSchema.parse(row)
    return {
      sessionId: parsed.session_id,
      sourceUpdatedAt: parsed.source_updated_at,
      rawMemory: parsed.raw_memory,
      summary: parsed.summary,
      selectedForPhase2: parsed.selected_for_phase2,
      selectedSourceUpdatedAt: parsed.selected_source_updated_at,
    }
  }

  /**
   * List every phase-one extraction output in source-update order.
   * @returns All stored stage-one outputs.
   */
  listStage1Outputs(): Stage1OutputRecord[] {
    const rows: unknown[] = this.db.prepare('SELECT * FROM stage1_outputs ORDER BY source_updated_at ASC, session_id ASC').all()
    return rows.map((row) => {
      const parsed = stage1RowSchema.parse(row)
      return {
        sessionId: parsed.session_id,
        sourceUpdatedAt: parsed.source_updated_at,
        rawMemory: parsed.raw_memory,
        summary: parsed.summary,
        selectedForPhase2: parsed.selected_for_phase2,
        selectedSourceUpdatedAt: parsed.selected_source_updated_at,
      }
    })
  }

  /**
   * Record one phase-one extraction result, rejecting updates that are not newer than the stored watermark.
   * An update with a newer watermark keeps the previous selection timestamp so the freshness
   * mismatch is visible to {@link selectStaleOrPendingForPhase2}.
   * @param input - Structured output, or positional arguments `(sessionId, sourceUpdatedAt, rawMemory, summary)`.
   * @returns True when the output was inserted or updated; false when the incoming watermark was stale or duplicate.
   */
  recordStage1Output(input: Stage1OutputInput): boolean
  recordStage1Output(sessionId: string, sourceUpdatedAt: number, rawMemory: string, summary: string): boolean
  recordStage1Output(sessionId: string, rawMemory: string, summary: string, sourceUpdatedAt?: number): boolean
  recordStage1Output(
    input: Stage1OutputInput | string,
    second?: number | string,
    third?: string,
    fourth?: string | number,
  ): boolean {
    let normalizedInput: Stage1OutputInput
    if (typeof input === 'string') {
      if (typeof second === 'number') {
        normalizedInput = {
          sessionId: input,
          sourceUpdatedAt: second,
          rawMemory: typeof third === 'string' ? third : '',
          summary: typeof fourth === 'string' ? fourth : '',
        }
      } else {
        normalizedInput = {
          sessionId: input,
          rawMemory: typeof second === 'string' ? second : '',
          summary: typeof third === 'string' ? third : '',
          ...(typeof fourth === 'number' ? { sourceUpdatedAt: fourth } : {}),
        }
      }
    } else {
      normalizedInput = input
    }
    const normalized = normalizeStage1Input(normalizedInput)
    const existing = this.getStage1Output(normalized.sessionId)
    if (existing !== undefined && normalized.sourceUpdatedAt <= existing.sourceUpdatedAt) return false
    if (existing === undefined) {
      this.db.prepare(`
        INSERT INTO stage1_outputs
          (session_id, source_updated_at, raw_memory, summary, selected_for_phase2, selected_source_updated_at)
        VALUES (?, ?, ?, ?, 0, NULL)
      `).run(normalized.sessionId, normalized.sourceUpdatedAt, normalized.rawMemory, normalized.summary)
      return true
    }
    this.db.prepare(`
      UPDATE stage1_outputs
      SET source_updated_at = ?, raw_memory = ?, summary = ?
      WHERE session_id = ?
    `).run(normalized.sourceUpdatedAt, normalized.rawMemory, normalized.summary, normalized.sessionId)
    return true
  }

  private enqueueJobInternal(
    kind: string,
    jobKey: string,
    inputWatermark: number | null,
    retryRemaining: number = DEFAULT_JOB_RETRY_LIMIT,
  ): void {
    const existing = this.getJob(kind, jobKey)
    if (existing === undefined) {
      this.db.prepare(`
        INSERT INTO memory_jobs
          (kind, job_key, status, worker_id, ownership_token, lease_until, retry_at, retry_remaining,
           input_watermark, last_success_watermark, last_error)
        VALUES (?, ?, 'pending', NULL, NULL, NULL, NULL, ?, ?, NULL, NULL)
      `).run(kind, jobKey, retryRemaining, inputWatermark)
      return
    }
    if (existing.status === 'pending' && existing.inputWatermark === inputWatermark) return
    if (existing.status === 'completed' && existing.lastSuccessWatermark === inputWatermark) return
    this.db.prepare(`
      UPDATE memory_jobs
      SET status = 'pending', worker_id = NULL, ownership_token = NULL, lease_until = NULL,
          retry_at = NULL, retry_remaining = ?, input_watermark = ?, last_error = NULL
      WHERE kind = ? AND job_key = ?
    `).run(retryRemaining, inputWatermark, kind, jobKey)
  }

  /**
   * Enqueue or reset one memory job.
   * @param input - Structured request, or positional arguments `(kind, jobKey, inputWatermark?, retryRemaining?)`.
   */
  enqueueJob(input: EnqueueJobRequest): void
  enqueueJob(kind: string, jobKey: string, inputWatermark?: number | null, retryRemaining?: number): void
  enqueueJob(input: EnqueueJobRequest | string, jobKey?: string, inputWatermark?: number | null, retryRemaining?: number): void {
    let kind: string
    let key: string
    let watermark: number | null
    let retries: number
    if (typeof input === 'string') {
      kind = input
      key = jobKey ?? ''
      watermark = inputWatermark ?? null
      retries = retryRemaining ?? DEFAULT_JOB_RETRY_LIMIT
    } else {
      kind = input.kind ?? DEFAULT_MEMORY_JOB_KIND
      key = input.jobKey ?? input.job_key ?? ''
      watermark = input.inputWatermark ?? input.input_watermark ?? null
      retries = input.retryRemaining ?? input.retry_remaining ?? DEFAULT_JOB_RETRY_LIMIT
    }
    if (kind.trim() === '' || key.trim() === '') throw new TypeError('Memory job kind and jobKey are required.')
    if (!Number.isSafeInteger(retries) || retries < 0) {
      throw new TypeError('Memory job retryRemaining must be a non-negative safe integer.')
    }
    this.enqueueJobInternal(kind, key, watermark, retries)
  }

  /**
   * Select unselected or freshness-mismatched stage-one outputs for phase two.
   * Selected rows are marked with the watermark they were selected at, and one
   * consolidation job is enqueued or refreshed for each selected session.
   * @param limit - Maximum number of outputs selected.
   * @returns The selected outputs in selection order.
   */
  selectStaleOrPendingForPhase2(limit: number | { limit?: number } = 100): Stage1OutputRecord[] {
    const requestedLimit = typeof limit === 'number' ? limit : limit.limit ?? 100
    const max = Math.max(0, Math.floor(requestedLimit))
    if (max === 0) return []
    return this.runInTransaction(() => {
      const rows: unknown[] = this.db.prepare(`
        SELECT * FROM stage1_outputs
        WHERE selected_for_phase2 = 0
           OR selected_source_updated_at IS NULL
           OR selected_source_updated_at <> source_updated_at
        ORDER BY source_updated_at ASC, session_id ASC
        LIMIT ?
      `).all(max)
      const selected: Stage1OutputRecord[] = []
      for (const raw of rows) {
        const row = stage1RowSchema.parse(raw)
        this.db.prepare(`
          UPDATE stage1_outputs
          SET selected_for_phase2 = 1, selected_source_updated_at = ?
          WHERE session_id = ?
        `).run(row.source_updated_at, row.session_id)
        this.enqueueJobInternal(DEFAULT_MEMORY_JOB_KIND, row.session_id, row.source_updated_at, DEFAULT_JOB_RETRY_LIMIT)
        selected.push({
          sessionId: row.session_id,
          sourceUpdatedAt: row.source_updated_at,
          rawMemory: row.raw_memory,
          summary: row.summary,
          selectedForPhase2: true,
          selectedSourceUpdatedAt: row.source_updated_at,
        })
      }
      return selected
    })
  }

  /**
   * Read one job by kind and key.
   * @param kindOrRequest - Job kind, key (with default kind), or structured request.
   * @param jobKey - Job key when the first argument is a kind.
   * @returns The stored job, or undefined when absent.
   */
  getJob(kindOrRequest: string | { kind?: string; jobKey?: string; job_key?: string }, jobKey?: string): MemoryJobRecord | undefined {
    let kind: string
    let key: string | undefined
    if (typeof kindOrRequest === 'string') {
      if (jobKey === undefined) {
        kind = DEFAULT_MEMORY_JOB_KIND
        key = kindOrRequest
      } else {
        kind = kindOrRequest
        key = jobKey
      }
    } else {
      kind = kindOrRequest.kind ?? DEFAULT_MEMORY_JOB_KIND
      key = kindOrRequest.jobKey ?? kindOrRequest.job_key
    }
    if (key === undefined || key === '') return undefined
    const row: unknown = this.db.prepare('SELECT * FROM memory_jobs WHERE kind = ? AND job_key = ?').get(kind, key)
    if (row === undefined) return undefined
    return mapJobRow(jobRowSchema.parse(row))
  }

  /** List every stored job ordered by kind and key. */
  listJobs(): MemoryJobRecord[] {
    const rows: unknown[] = this.db.prepare('SELECT * FROM memory_jobs ORDER BY kind ASC, job_key ASC').all()
    return rows.map(row => mapJobRow(jobRowSchema.parse(row)))
  }

  /** Count jobs that are pending or currently leased. */
  countPendingJobs(): number {
    const row: unknown = this.db.prepare(`
      SELECT COUNT(*) AS count FROM memory_jobs WHERE status IN ('pending', 'leased')
    `).get()
    return countRowSchema.parse(row).count
  }

  /**
   * Claim one available pending or expired-lease job and assign a new fencing token.
   * @param request - Structured claim options, or positional arguments
   *   `(workerId, leaseMs?, now?)` or `(kind, jobKey, workerId, leaseMs?, now?)`.
   * @returns The leased job with its ownership token, or undefined when no job is claimable.
   */
  claimJob(request?: ClaimJobRequest): ClaimedMemoryJob | undefined
  claimJob(workerId: string, leaseMs?: number, now?: number): ClaimedMemoryJob | undefined
  claimJob(kind: string, jobKey: string, workerId: string, leaseMs?: number, now?: number): ClaimedMemoryJob | undefined
  claimJob(
    first?: ClaimJobRequest | string,
    second?: string | number,
    third?: number | string,
    fourth?: number,
    fifth?: number,
  ): ClaimedMemoryJob | undefined {
    let request: ClaimJobRequest
    if (first === undefined) {
      request = {}
    } else if (typeof first === 'string') {
      if (typeof third === 'string') {
        if (typeof second !== 'string') throw new TypeError('claimJob requires kind, jobKey, and workerId strings.')
        request = {
          kind: first,
          jobKey: second,
          workerId: third,
          ...(typeof fourth === 'number' ? { leaseMs: fourth } : {}),
          ...(typeof fifth === 'number' ? { now: fifth } : {}),
        }
      } else {
        request = {
          workerId: first,
          ...(typeof second === 'number' ? { leaseMs: second } : {}),
          ...(typeof third === 'number' ? { now: third } : {}),
        }
      }
    } else {
      request = first
    }
    const workerId = (request.workerId ?? optionString(request, 'worker_id'))?.trim() || 'worker'
    const leaseMs = assertPositiveLease(request.leaseMs ?? optionNumber(request, 'lease_ms') ?? DEFAULT_JOB_LEASE_MS)
    const now = request.now ?? Date.now()
    const kind = request.kind
    const jobKey = request.jobKey ?? request.job_key
    return this.runInTransaction(() => {
      const conditions = [
        "((status = 'pending' AND (retry_at IS NULL OR retry_at <= ?)) OR (status = 'leased' AND (lease_until IS NULL OR lease_until <= ?)))",
      ]
      const parameters: (string | number)[] = [now, now]
      if (kind !== undefined) {
        conditions.push('kind = ?')
        parameters.push(kind)
      }
      if (jobKey !== undefined) {
        conditions.push('job_key = ?')
        parameters.push(jobKey)
      }
      const sql = `SELECT * FROM memory_jobs WHERE ${conditions.join(' AND ')} ORDER BY kind ASC, job_key ASC LIMIT 1`
      const raw: unknown = this.db.prepare(sql).get(...parameters)
      if (raw === undefined) return undefined
      const row = jobRowSchema.parse(raw)
      const ownershipToken = request.ownershipToken ?? request.ownership_token ?? randomUUID()
      const leaseUntil = now + leaseMs
      this.db.prepare(`
        UPDATE memory_jobs
        SET status = 'leased', worker_id = ?, ownership_token = ?, lease_until = ?, retry_at = NULL
        WHERE kind = ? AND job_key = ?
      `).run(workerId, ownershipToken, leaseUntil, row.kind, row.job_key)
      return {
        ...mapJobRow(row),
        status: 'leased' as const,
        workerId,
        ownershipToken,
        leaseUntil,
        retryAt: null,
      }
    })
  }

  private parseCompleteArgs(
    first: CompleteJobRequest | string,
    second?: string,
    third?: string | number,
    fourth?: number,
  ): { kind: string; jobKey: string; ownershipToken: string; watermark: number | undefined } {
    let kind: string
    let jobKey: string | undefined
    let ownershipToken: string | undefined
    let watermark: number | undefined
    if (typeof first === 'string') {
      if (typeof third === 'string') {
        kind = first
        jobKey = second
        ownershipToken = third
      } else {
        kind = DEFAULT_MEMORY_JOB_KIND
        jobKey = first
        ownershipToken = second
      }
    } else {
      kind = optionString(first, 'kind') ?? DEFAULT_MEMORY_JOB_KIND
      jobKey = optionString(first, 'jobKey', 'job_key')
      ownershipToken = optionString(first, 'ownershipToken', 'ownership_token')
      watermark = optionNumber(first, 'watermark')
    }
    void fourth
    if (jobKey === undefined || jobKey === '') throw new TypeError('completeJob requires a jobKey.')
    if (ownershipToken === undefined || ownershipToken === '') {
      throw new TypeError('completeJob requires an ownership token.')
    }
    return { kind, jobKey, ownershipToken, watermark }
  }

  /**
   * Complete one leased job only when its ownership token still fences this worker.
   * @param request - Structured options, or positional arguments
   *   `(kind, jobKey, ownershipToken, now?)` or `(jobKey, ownershipToken, now?)`.
   * @returns True when the job transitioned to completed; false on a missing, non-leased, or stale-token job.
   */
  completeJob(request: CompleteJobRequest): boolean
  completeJob(kind: string, jobKey: string, ownershipToken: string, now?: number): boolean
  completeJob(jobKey: string, ownershipToken: string, now?: number): boolean
  completeJob(
    first: CompleteJobRequest | string,
    second?: string,
    third?: string | number,
    fourth?: number,
  ): boolean {
    const parsed = this.parseCompleteArgs(first, second, third, fourth)
    return this.runInTransaction(() => {
      const current = this.getJob(parsed.kind, parsed.jobKey)
      if (current === undefined || current.status !== 'leased' || current.ownershipToken !== parsed.ownershipToken) {
        return false
      }
      const watermark = parsed.watermark ?? current.inputWatermark ?? current.lastSuccessWatermark
      this.db.prepare(`
        UPDATE memory_jobs
        SET status = 'completed', last_success_watermark = ?, worker_id = NULL, ownership_token = NULL,
            lease_until = NULL, retry_at = NULL, last_error = NULL
        WHERE kind = ? AND job_key = ? AND status = 'leased' AND ownership_token = ?
      `).run(watermark, parsed.kind, parsed.jobKey, parsed.ownershipToken)
      return true
    })
  }

  private failJobImpl(args: readonly unknown[]): boolean {
    let kind = DEFAULT_MEMORY_JOB_KIND
    let jobKey: string | undefined
    let ownershipToken: string | undefined
    let errorMessage: string | undefined
    let now = Date.now()
    let retryDelayMs = 0
    const first = args[0]
    if (typeof first === 'object' && first !== null) {
      const kindValue = optionString(first, 'kind')
      if (kindValue !== undefined) kind = kindValue
      jobKey = optionString(first, 'jobKey', 'job_key')
      ownershipToken = optionString(first, 'ownershipToken', 'ownership_token')
      errorMessage = optionString(first, 'error', 'message')
      const nowValue = optionNumber(first, 'now')
      if (nowValue !== undefined) now = nowValue
      const retryDelayValue = optionNumber(first, 'retryDelayMs')
      if (retryDelayValue !== undefined) retryDelayMs = retryDelayValue
    } else if (typeof first === 'string') {
      const second = args[1]
      if (typeof second !== 'string') throw new TypeError('failJob requires a jobKey and ownership token.')
      const third = args[2]
      const fourth = args[3]
      const fifth = args[4]
      let useTriple: boolean
      if (args.length >= 5) {
        useTriple = true
      } else if (args.length === 4 && typeof fourth === 'string') {
        useTriple = true
      } else if (args.length === 4 && typeof fourth === 'number') {
        const kindJob = this.getJob(first, second)
        const defaultJob = this.getJob(DEFAULT_MEMORY_JOB_KIND, first)
        useTriple = kindJob !== undefined || defaultJob === undefined
      } else if (args.length === 3 && typeof third === 'string') {
        const kindJob = this.getJob(first, second)
        const defaultJob = this.getJob(DEFAULT_MEMORY_JOB_KIND, first)
        useTriple = !(defaultJob !== undefined && kindJob === undefined)
      } else if (args.length === 3 && typeof third === 'number') {
        useTriple = false
      } else {
        useTriple = typeof third === 'string'
      }
      if (useTriple) {
        if (typeof third !== 'string') throw new TypeError('failJob requires an ownership token.')
        kind = first
        jobKey = second
        ownershipToken = third
        if (typeof fourth === 'string') errorMessage = fourth
        else if (typeof fourth === 'number') now = fourth
        if (typeof fifth === 'number') now = fifth
      } else {
        jobKey = first
        ownershipToken = second
        if (typeof third === 'string') errorMessage = third
        else if (typeof third === 'number') now = third
        if (typeof fourth === 'number') now = fourth
      }
    } else {
      throw new TypeError('failJob requires a request object or positional arguments.')
    }
    if (jobKey === undefined || jobKey === '') throw new TypeError('failJob requires a jobKey.')
    if (ownershipToken === undefined || ownershipToken === '') {
      throw new TypeError('failJob requires an ownership token.')
    }
    const key = jobKey
    const token = ownershipToken
    return this.runInTransaction(() => {
      const current = this.getJob(kind, key)
      if (current === undefined || current.status !== 'leased' || current.ownershipToken !== token) {
        return false
      }
      const message = errorMessage ?? current.lastError ?? 'Memory job failed.'
      if (current.retryRemaining > 0) {
        const remaining = current.retryRemaining - 1
        const retryAt = now + Math.max(0, Math.floor(retryDelayMs))
        this.db.prepare(`
          UPDATE memory_jobs
          SET status = 'pending', retry_remaining = ?, retry_at = ?, last_error = ?,
              worker_id = NULL, ownership_token = NULL, lease_until = NULL
          WHERE kind = ? AND job_key = ? AND status = 'leased' AND ownership_token = ?
        `).run(remaining, retryAt, message, kind, key, token)
        return true
      }
      this.db.prepare(`
        UPDATE memory_jobs
        SET status = 'failed', retry_remaining = 0, retry_at = NULL, last_error = ?,
            worker_id = NULL, ownership_token = NULL, lease_until = NULL
        WHERE kind = ? AND job_key = ? AND status = 'leased' AND ownership_token = ?
      `).run(message, kind, key, token)
      return false
    })
  }

  /**
   * Fail a leased job, returning it to the pending queue while retries remain.
   * @param request - Structured options, or positional arguments.
   * @returns True when a retry was scheduled; false when retries were exhausted or fencing failed.
   */
  failJob(request: FailJobRequest): boolean
  failJob(kind: string, jobKey: string, ownershipToken: string, error?: string, now?: number): boolean
  failJob(jobKey: string, ownershipToken: string, error?: string, now?: number): boolean
  failJob(...args: (FailJobRequest | string | number | undefined)[]): boolean {
    return this.failJobImpl(args)
  }

  /**
   * Alias of {@link failJob}: fail a leased job and schedule a retry while allowance remains.
   * @param request - Structured options, or positional arguments.
   * @returns True when a retry was scheduled; false when retries were exhausted or fencing failed.
   */
  retryJob(request: FailJobRequest): boolean
  retryJob(kind: string, jobKey: string, ownershipToken: string, error?: string, now?: number): boolean
  retryJob(jobKey: string, ownershipToken: string, error?: string, now?: number): boolean
  retryJob(...args: (FailJobRequest | string | number | undefined)[]): boolean {
    return this.failJobImpl(args)
  }

  /**
   * Alias of {@link failJob}: release a leased job with an optional error message.
   * @param request - Structured options, or positional arguments.
   * @returns True when a retry was scheduled; false when retries were exhausted or fencing failed.
   */
  releaseJob(request: FailJobRequest): boolean
  releaseJob(kind: string, jobKey: string, ownershipToken: string, error?: string, now?: number): boolean
  releaseJob(jobKey: string, ownershipToken: string, error?: string, now?: number): boolean
  releaseJob(...args: (FailJobRequest | string | number | undefined)[]): boolean {
    return this.failJobImpl(args)
  }
}

/** Alternate class names kept as aliases for consumers importing by a shorter name. */
export {
  MemorySqlitePipeline as SqliteMemoryPipeline,
  MemorySqlitePipeline as MemoryPipeline,
  MemorySqlitePipeline as SqlitePipeline,
}

export default MemorySqlitePipeline

/** Normalize an error value for job diagnostics. */
export { describeError as describeMemoryError }
