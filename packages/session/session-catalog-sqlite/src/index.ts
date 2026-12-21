/**
 * Split-domain SQLite session catalog host service (`ctx.sessionCatalog`):
 * a hot `catalog.sqlite` for sessions, spawn edges, read receipts, durable
 * queues, and goal budgets, plus a separate `history-projection.sqlite` for
 * incremental JSONL turn/item projection.
 * @module @deepseek-ai/dsh-session-catalog-sqlite
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  CATALOG_DB_FILENAME,
  CatalogDatabase,
} from './catalog-db.ts'
import { HISTORY_DB_FILENAME, HistoryDatabase } from './history-db.ts'
import type {
  CatalogSessionRecord,
  EnqueueMessageRequest,
  EnqueueMessageResponse,
  GetGoalBudgetRequest,
  GoalBudgetRecord,
  GoalEvaluator,
  ListCatalogRequest,
  ListCatalogResponse,
  ListTurnsRequest,
  ListTurnsResponse,
  QueuedSessionInput,
  RecordGoalUsageRequest,
  SessionCatalogConfig,
  SetGoalBudgetRequest,
  SyncJsonlRequest,
  SyncJsonlResponse,
} from './types.ts'

export type * from './types.ts'
export {
  CATALOG_DB_FILENAME,
  CATALOG_SCHEMA_VERSION,
  CatalogDatabase,
  GoalBudgetGuardError,
} from './catalog-db.ts'
export type { CatalogSpawnEdge } from './catalog-db.ts'
export {
  HISTORY_DB_FILENAME,
  HISTORY_SCHEMA_VERSION,
  HistoryDatabase,
} from './history-db.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Split-domain SQLite session catalog, history projection, durable queue, and goal budgets. */
    sessionCatalog: SessionCatalogSqliteService
  }
}

/** Runtime configuration schema for the session catalog SQLite service. */
export const Config: z<{ dataDir: string; enabled?: boolean }, SessionCatalogConfig> = z.object({
  dataDir: z.string().min(1).required(),
  enabled: z.boolean().default(true),
})

/** Host service behind the `sessionCatalog` Remote namespace. */
export class SessionCatalogSqliteService extends TypertRemoteService {
  static Config = Config

  /** Configured data directory holding both SQLite databases. */
  readonly dataDir: string
  /** Whether both databases are open for this instance. */
  readonly enabled: boolean
  private catalog: CatalogDatabase | undefined
  private history: HistoryDatabase | undefined
  private disposed = false

  /**
   * @param ctx - owning Host context.
   * @param config - data directory and enabled switch.
   */
  constructor(ctx: Context, config: SessionCatalogConfig) {
    super(ctx, 'sessionCatalog')
    if (typeof config.dataDir !== 'string' || config.dataDir.length === 0) {
      throw new TypeError('Session catalog: dataDir must be a non-empty string.')
    }
    this.dataDir = config.dataDir
    this.enabled = config.enabled ?? true
    if (this.enabled) {
      const catalogPath = config.dataDir === ':memory:' ? ':memory:' : join(config.dataDir, CATALOG_DB_FILENAME)
      const historyPath = config.dataDir === ':memory:' ? ':memory:' : join(config.dataDir, HISTORY_DB_FILENAME)
      const catalog = new CatalogDatabase(catalogPath)
      try {
        this.history = new HistoryDatabase(historyPath)
        this.catalog = catalog
      } catch (error: unknown) {
        catalog.close()
        throw error
      }
    }
    ctx.effect(() => () => {
      this.dispose()
    }, 'session-catalog-sqlite.close')
  }

  /** Close both SQLite handles; repeated calls are no-ops. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const catalog = this.catalog
    const history = this.history
    this.catalog = undefined
    this.history = undefined
    const failures: unknown[] = []
    try {
      catalog?.close()
    } catch (error: unknown) {
      failures.push(error)
    }
    try {
      history?.close()
    } catch (error: unknown) {
      failures.push(error)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'Session catalog database disposal failed.')
  }

  private catalogOrThrow(): CatalogDatabase {
    if (this.disposed) throw new Error('Session catalog: service is disposed.')
    if (this.catalog === undefined) throw new Error('Session catalog: service is disabled.')
    return this.catalog
  }

  private historyOrThrow(): HistoryDatabase {
    if (this.disposed) throw new Error('Session catalog: service is disposed.')
    if (this.history === undefined) throw new Error('Session catalog: service is disabled.')
    return this.history
  }

  /**
   * List visible or archived catalog sessions with recency keyset pagination.
   * @param request - visibility, filter, limit, and cursor options.
   * @returns one catalog page.
   */
  @Remote
  listCatalog(request: ListCatalogRequest): ListCatalogResponse {
    return this.catalogOrThrow().listSessions(request ?? {})
  }

  /**
   * Insert or replace one session catalog record and its spawn edge and read receipt.
   * @param record - complete session catalog record.
   * @returns the stored record.
   */
  @Remote
  upsertSession(record: CatalogSessionRecord): CatalogSessionRecord {
    return this.catalogOrThrow().upsertSession(record)
  }

  /**
   * Incrementally project complete JSONL lines from the stored byte offset.
   * @param request - session id and JSONL log path.
   * @returns projection counts and the advanced byte/ordinal cursor.
   */
  @Remote
  syncJsonl(request: SyncJsonlRequest): SyncJsonlResponse {
    return this.historyOrThrow().syncFromJsonl(request.sessionId, request.jsonlPath)
  }

  /**
   * List projected turns with forward or backwards cursor pagination.
   * @param request - session id, cursor ordinal, direction, and limit.
   * @returns one turn page.
   */
  @Remote
  listTurns(request: ListTurnsRequest): ListTurnsResponse {
    return this.historyOrThrow().listTurns(request.sessionId, request)
  }

  /**
   * Append one durable queued message and return the trigger-maintained queue revision.
   * @param request - target session, payload JSON, and optional id, order, and timestamp.
   * @returns the stored item and current session queue revision.
   */
  @Remote
  enqueueMessage(request: EnqueueMessageRequest): EnqueueMessageResponse {
    const catalog = this.catalogOrThrow()
    const sessionId = request.sessionId
    const item: QueuedSessionInput = {
      id: request.id ?? randomUUID(),
      sessionId,
      payloadJson: request.payloadJson,
      queueOrder: request.queueOrder ?? catalog.nextQueueOrder(sessionId),
      createdAtMs: request.createdAtMs ?? Date.now(),
    }
    const stored = catalog.enqueueMessage(item)
    const revision = catalog.getQueueRevision(sessionId)
    return {
      item: stored,
      id: stored.id,
      sessionId: stored.sessionId,
      queueOrder: stored.queueOrder,
      revision,
    }
  }

  /**
   * Remove one queued message by id; triggers advance the owning session's revision.
   * @param itemId - queue item identifier.
   * @returns whether a queued item was removed.
   */
  @Remote
  dequeueMessage(itemId: string): boolean {
    return this.catalogOrThrow().dequeueMessage(itemId)
  }

  /**
   * Read one session's trigger-maintained queue revision.
   * @param sessionId - target session identifier.
   * @returns the latest revision, or 0 before any queue mutation.
   */
  @Remote
  getQueueRevision(sessionId: string): number {
    return this.catalogOrThrow().getQueueRevision(sessionId)
  }

  /**
   * Create or mutate one session's goal budget under the automatic-origin guard.
   * @param request - goal identity, origin, objective, budgets, usage, and summary.
   * @returns the stored goal budget record.
   */
  @Remote
  setGoalBudget(request: SetGoalBudgetRequest): GoalBudgetRecord {
    return this.catalogOrThrow().setGoalBudget(request)
  }

  /**
   * Read one session's goal budget record.
   * @param request - session whose goal budget to read.
   * @returns the goal budget record, or null when absent.
   */
  @Remote
  getGoalBudget(request: GetGoalBudgetRequest): GoalBudgetRecord | null {
    return this.catalogOrThrow().getGoalBudget(request.sessionId) ?? null
  }

  /**
   * Record incremental or absolute usage for one goal and enforce budget limits.
   * @param request - session id and token/time deltas or absolute totals.
   * @returns the updated goal budget record.
   */
  @Remote
  recordGoalUsage(request: RecordGoalUsageRequest): GoalBudgetRecord {
    const catalog = this.catalogOrThrow()
    const { sessionId, ...usage } = request
    return catalog.recordGoalUsage(sessionId, usage)
  }

  /**
   * Run an independent completion evaluator against a session's goal.
   * @param sessionId - session owning the goal.
   * @param evaluator - independent completion check.
   * @returns the updated goal budget record.
   */
  verifyGoalCompletion(sessionId: string, evaluator: GoalEvaluator): Promise<GoalBudgetRecord> {
    return this.catalogOrThrow().verifyGoalCompletion(sessionId, evaluator)
  }
}

export default SessionCatalogSqliteService
