/**
 * Records, requests, and responses of the split-domain SQLite session catalog.
 * @module @deepseek-ai/dsh-session-catalog-sqlite/types
 */

/** One row of the hot session catalog (`catalog.sqlite`). */
export interface CatalogSessionRecord {
  /** Stable session identifier. */
  id: string
  /** Display title shown in catalog listings. */
  title: string
  /** Short preview text; an empty preview hides the session from the visible partial index. */
  preview: string
  /** Working directory associated with the session. */
  cwd: string
  /** Model name recorded for the session, when known. */
  model?: string
  /** Model provider recorded for the session, when known. */
  provider?: string
  /** Whether the session is archived. */
  archived: boolean
  /** Whether the session is pinned in its section. */
  pinned: boolean
  /** Optional catalog section identifier. */
  sectionId?: string
  /** Direct parent session for spawned child sessions. */
  parentSessionId?: string
  /** Cumulative tokens consumed by the session. */
  tokensUsed: number
  /** Unix epoch milliseconds when the session was created. */
  createdAtMs: number
  /** Unix epoch milliseconds when the session metadata last changed. */
  updatedAtMs: number
  /** Unix epoch milliseconds used for recency ordering. */
  recencyAtMs: number
  /** First turn that has not been read yet, when the session has unread output. */
  firstUnreadTurn?: string
}

/** Status of one projected turn in session history. */
export type CatalogTurnStatus = 'inProgress' | 'completed' | 'interrupted' | 'failed'

/** One projected turn row of `history-projection.sqlite`. */
export interface CatalogTurnRecord {
  /** Owning session identifier. */
  sessionId: string
  /** Turn identifier stable within the session. */
  turnId: string
  /** Monotonic zero-based turn order within the session. */
  ordinal: number
  /** Lifecycle status of the turn. */
  status: CatalogTurnStatus
  /** Unix epoch milliseconds when the turn started. */
  startedAtMs: number
  /** Unix epoch milliseconds when the turn completed, when it has. */
  completedAtMs?: number
  /** Number of projected items belonging to the turn. */
  itemCount: number
}

/** One projected item row of `history-projection.sqlite`. */
export interface CatalogItemRecord {
  /** Owning session identifier. */
  sessionId: string
  /** Owning turn identifier. */
  turnId: string
  /** Item identifier stable within the turn. */
  itemId: string
  /** Zero-based item order within the turn. */
  ordinal: number
  /** Item kind discriminator. */
  itemType: string
  /** Exact JSON payload text of the item. */
  payloadJson: string
  /** Unix epoch milliseconds when the item was created. */
  createdAtMs: number
}

/** One durable queued user input stored in `catalog.sqlite`. */
export interface QueuedSessionInput {
  /** Queue item identifier. */
  id: string
  /** Target session identifier. */
  sessionId: string
  /** Exact JSON payload text of the queued input. */
  payloadJson: string
  /** Ordering key within the target session's queue. */
  queueOrder: number
  /** Unix epoch milliseconds when the item was enqueued. */
  createdAtMs: number
}

/** Lifecycle status of a goal budget record. */
export type GoalBudgetStatus =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'usage_limited'
  | 'budget_limited'
  | 'complete'

/** Provenance of the mutation that produced a goal budget state. */
export type GoalMutationOrigin = 'user' | 'automatic'

/** Durable goal objective and budget state stored in `catalog.sqlite`. */
export interface GoalBudgetRecord {
  /** Session owning the goal. */
  sessionId: string
  /** Goal identifier stable within the session. */
  goalId: string
  /** Human-readable goal objective. */
  objective: string
  /** Current lifecycle status. */
  status: GoalBudgetStatus
  /** Origin of the latest mutation. */
  origin: GoalMutationOrigin
  /** Maximum tokens authorized for the goal, when token-bounded. */
  tokenBudget?: number
  /** Tokens consumed so far. */
  tokensUsed: number
  /** Maximum elapsed time in seconds authorized for the goal, when time-bounded. */
  timeBudgetSec?: number
  /** Elapsed time in seconds consumed so far. */
  timeUsedSec: number
  /** Latest verification result summary, when verification has run. */
  verificationSummary?: string
  /** Unix epoch milliseconds of the last update. */
  updatedAtMs: number
}

/** Result reported by an independent {@link GoalEvaluator}. */
export interface GoalEvaluatorResult {
  /** Whether the goal satisfied every completion criterion. */
  passed: boolean
  /** Human-readable explanation of the verdict. */
  reason: string
  /** Criteria that remain unsatisfied when the goal is not complete. */
  missingCriteria?: readonly string[]
}

/** Independent completion evaluator run by {@link CatalogDatabase.verifyGoalCompletion}. */
export type GoalEvaluator = (goal: GoalBudgetRecord) => Promise<GoalEvaluatorResult> | GoalEvaluatorResult

/** Service configuration for the split-domain SQLite catalog. */
export interface SessionCatalogConfig {
  /** Directory holding `catalog.sqlite` and `history-projection.sqlite`. */
  dataDir: string
  /** Whether the service opens and serves the databases. */
  enabled: boolean
}

/** Request for one keyset-paginated catalog listing. */
export interface ListCatalogRequest {
  /** List archived sessions when true; visible sessions when omitted or false. */
  archived?: boolean
  /** Include sessions whose preview is empty; omitted or false uses the visible partial index. */
  includeEmptyPreview?: boolean
  /** Restrict results to one catalog section. */
  sectionId?: string
  /** Restrict results to children of one parent session. */
  parentSessionId?: string
  /** Maximum rows to return; defaults to 50. */
  limit?: number
  /** Opaque cursor returned by the previous page. */
  cursor?: string
}

/** Response of one catalog listing page. */
export interface ListCatalogResponse {
  /** Sessions ordered by descending recency, then descending id. */
  sessions: CatalogSessionRecord[]
  /** Opaque continuation cursor when another page exists. */
  nextCursor?: string
}

/** Request to incrementally project a session JSONL log into history SQLite. */
export interface SyncJsonlRequest {
  /** Session identifier that owns the projected rows. */
  sessionId: string
  /** Path of the JSONL log to tail from the stored byte offset. */
  jsonlPath: string
}

/** Summary of one incremental JSONL projection sync. */
export interface SyncJsonlResponse {
  /** Session identifier that was synced. */
  sessionId: string
  /** Complete-line bytes consumed by this sync. */
  bytesRead: number
  /** Bytes trailing after the final newline that remain pending for the next sync. */
  pendingTrailingBytes: number
  /** Number of non-empty complete lines projected. */
  linesProcessed: number
  /** Number of turn records applied. */
  turnsUpserted: number
  /** Number of item records applied. */
  itemsUpserted: number
  /** Next byte offset stored in `projection_cursors`. */
  nextByteOffset: number
  /** Next turn ordinal stored in `projection_cursors`. */
  nextOrdinal: number
}

/** Common cursor pagination options for turn listings. */
export interface ListTurnsOptions {
  /** Anchor turn ordinal; backwards paging re-includes the anchor turn. */
  cursorOrdinal?: number
  /** Sort direction; defaults to `forward`. */
  direction?: 'forward' | 'backward'
  /** Maximum turns to return; defaults to 50. */
  limit?: number
}

/** Request to list projected turns of one session. */
export interface ListTurnsRequest extends ListTurnsOptions {
  /** Owning session identifier. */
  sessionId: string
}

/** Response of one turn listing page. */
export interface ListTurnsResponse {
  /** Turns in the requested traversal order. */
  turns: CatalogTurnRecord[]
  /** Whether more turns exist past this page. */
  hasMore: boolean
  /** Ordinal to pass as the next `cursorOrdinal` when `hasMore` is true. */
  nextCursorOrdinal?: number
}

/** Request to append one durable queued input. */
export interface EnqueueMessageRequest {
  /** Optional caller-provided item id; generated when omitted. */
  id?: string
  /** Target session identifier. */
  sessionId: string
  /** Exact JSON payload text of the queued input. */
  payloadJson: string
  /** Optional queue ordering key; appended to the session queue when omitted. */
  queueOrder?: number
  /** Optional enqueue time in Unix epoch milliseconds; defaults to now. */
  createdAtMs?: number
}

/** Response of one enqueue operation. */
export interface EnqueueMessageResponse {
  /** Stored queue item. */
  item: QueuedSessionInput
  /** Stored item identifier. */
  id: string
  /** Target session identifier. */
  sessionId: string
  /** Queue ordering key. */
  queueOrder: number
  /** Current trigger-maintained revision of the target session's queue. */
  revision: number
}

/** Request to read one session's goal budget state. */
export interface GetGoalBudgetRequest {
  /** Session whose goal budget to read. */
  sessionId: string
}

/** Request to create or mutate a session's goal budget. */
export interface SetGoalBudgetRequest {
  /** Session owning the goal. */
  sessionId: string
  /** Goal identifier stable within the session. */
  goalId: string
  /** Human-readable goal objective. */
  objective: string
  /** Replacement status; defaults to the existing status, or `active` for a new goal. */
  status?: GoalBudgetStatus
  /** Provenance of this mutation; `automatic` mutations cannot raise user-authorized budgets. */
  origin: GoalMutationOrigin
  /** Replacement token budget; omitted preserves the existing budget. */
  tokenBudget?: number
  /** Replacement token usage total; omitted preserves the existing total. */
  tokensUsed?: number
  /** Replacement time budget in seconds; omitted preserves the existing budget. */
  timeBudgetSec?: number
  /** Replacement elapsed-time usage total in seconds; omitted preserves the existing total. */
  timeUsedSec?: number
  /** Replacement verification summary; omitted preserves the existing summary. */
  verificationSummary?: string
  /** Replacement update time in Unix epoch milliseconds; defaults to now and never moves backwards. */
  updatedAtMs?: number
}

/** Request to record incremental or absolute goal usage. */
export interface RecordGoalUsageRequest {
  /** Session whose goal budget to update. */
  sessionId: string
  /** Additional tokens to add to the current total. */
  tokensDelta?: number
  /** Additional seconds to add to the current elapsed-time total. */
  timeDeltaSec?: number
  /** Absolute token total to record; overrides `tokensDelta` when present. */
  tokensUsed?: number
  /** Absolute elapsed-time total in seconds to record; overrides `timeDeltaSec` when present. */
  timeUsedSec?: number
}
