/**
 * Shared usage-analytics vocabulary exchanged by the Host service and its
 * client consumers. Types only: runtime pricing helpers live in `./pricing`
 * and the service implementation lives in `./index`.
 * @module @deepseek-ai/dsh-usage-analytics/types
 */

/** Source family that produced a session's usage. */
export type UsageSourceKind =
  | 'dsh'
  | 'claude-cli'
  | 'codex-cli'
  | 'agy'
  | 'gemini-cli'
  | 'opencode'
  | 'openclaw'
  | 'workbuddy'
  | 'zcode'
  | 'codebuddy'
  | 'qoder'
  | 'kimi'
  | 'minimax'
  | 'grok'
  | 'copilot'
  | 'hermes'
  | 'pi'

/** Time window selector for dashboard aggregation. */
export type UsageTimeRange = 'today' | '7d' | '30d' | 'all' | 'custom'

/** Display and settlement currency. */
export type UsageCurrency = 'USD' | 'CNY'

/** Which catalog layer supplied one price rule. */
export type PriceSourceKind = 'builtin' | 'litellm' | 'custom'

/** One model price rule in USD per one million tokens. */
export interface ModelPriceEntry {
  readonly modelPattern: string
  readonly provider?: string
  /** USD per 1M uncached input tokens. */
  readonly inputPerMillion: number
  /** USD per 1M output tokens (including reasoning tokens). */
  readonly outputPerMillion: number
  /** USD per 1M cache-read input tokens. */
  readonly cacheReadPerMillion: number
  /** USD per 1M cache-write / cache-creation input tokens. */
  readonly cacheWritePerMillion: number
  readonly contextWindow?: number
  readonly source: PriceSourceKind
  readonly updatedAt?: number
}

/** Durable pricing configuration and last LiteLLM synchronization summary. */
export interface PricingSettings {
  readonly currency: UsageCurrency
  readonly usdToCnyRate: number
  readonly customOverrides: Readonly<Record<string, ModelPriceEntry>>
  readonly litellmSyncedAt?: number
  readonly litellmModelCount?: number
}

/** Disjoint token accounting buckets. */
export interface TokenBuckets {
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  /** uncachedInput + cacheRead + cacheWrite + output (reasoning is inside output). */
  readonly totalTokens: number
}

/** USD cost breakdown for one token sample or aggregate. */
export interface CostBreakdown {
  readonly inputCostUsd: number
  readonly cacheReadCostUsd: number
  readonly cacheWriteCostUsd: number
  readonly outputCostUsd: number
  readonly totalCostUsd: number
  /** Estimated USD saved by prompt cache hits: cacheReadTokens * max(0, inputPerMillion - cacheReadPerMillion) / 1e6. */
  readonly cacheSavingsUsd: number
  /** Tokens belonging to models with no matching price rule. */
  readonly unpricedTokens: number
}

/** Top-level dashboard KPI summary. */
export interface UsageSummaryKpi {
  readonly tokens: TokenBuckets
  readonly cost: CostBreakdown
  /** 0..1 ratio: cacheReadTokens / (uncachedInput + cacheRead + cacheWrite), or null when prompt tokens = 0. */
  readonly cacheHitRate: number | null
  readonly sessionCount: number
  readonly turnCount: number
  readonly stepCount: number
  readonly avgTokensPerSecond: number | null
  readonly topModel?: string
}

/** One zero-filled hourly or daily series point. */
export interface UsageTimeBucket {
  /** 'YYYY-MM-DD' for day granularity, 'YYYY-MM-DD HH:00' for hour granularity. */
  readonly bucketKey: string
  readonly label: string
  readonly timestampMs: number
  readonly tokens: TokenBuckets
  readonly cost: CostBreakdown
  readonly cacheHitRate: number | null
  readonly turns: number
}

/** Aggregated usage for one model route within one source. */
export interface UsageModelRow {
  readonly model: string
  readonly provider: string
  readonly source: UsageSourceKind
  readonly tokens: TokenBuckets
  readonly cost: CostBreakdown
  readonly cacheHitRate: number | null
  readonly sessionCount: number
  readonly stepCount: number
  readonly priceApplied?: ModelPriceEntry
  readonly missingPrice: boolean
}

/** Aggregated usage for one provider route within one source. */
export interface UsageProviderRow {
  readonly provider: string
  readonly label: string
  readonly source: UsageSourceKind
  readonly tokens: TokenBuckets
  readonly cost: CostBreakdown
  readonly cacheHitRate: number | null
  readonly sessionCount: number
  readonly modelCount: number
}

/** Aggregated usage for one workspace. */
export interface UsageWorkspaceRow {
  readonly workspace: string
  readonly label: string
  readonly tokens: TokenBuckets
  readonly cost: CostBreakdown
  readonly cacheHitRate: number | null
  readonly sessionCount: number
}

/** One session's usage row in the dashboard table. */
export interface UsageSessionRow {
  readonly sessionId: string
  readonly title: string
  readonly workspace?: string
  readonly source: UsageSourceKind
  readonly canOpenInDsh: boolean
  readonly providers: readonly string[]
  readonly models: readonly string[]
  readonly createdAt: number
  readonly updatedAt: number
  readonly turns: number
  readonly steps: number
  readonly tokens: TokenBuckets
  readonly cost: CostBreakdown
  readonly cacheHitRate: number | null
}

/** Availability summary for one usage source. */
export interface UsageSourceAvailability {
  readonly source: UsageSourceKind
  readonly sessionCount: number
  readonly available: boolean
}

/** Dashboard query filters and range selection. */
export interface UsageDashboardRequest {
  readonly range: UsageTimeRange
  readonly fromMs?: number
  readonly toMs?: number
  /** Undefined or empty means all sources. */
  readonly sources?: readonly UsageSourceKind[]
  readonly provider?: string
  readonly model?: string
  readonly workspace?: string
  readonly granularity?: 'hour' | 'day'
}

/** Full dashboard aggregation payload. */
export interface UsageDashboardResponse {
  readonly generatedAt: number
  readonly range: UsageTimeRange
  readonly granularity: 'hour' | 'day'
  readonly currency: UsageCurrency
  readonly usdToCnyRate: number
  readonly kpi: UsageSummaryKpi
  readonly series: readonly UsageTimeBucket[]
  readonly byModel: readonly UsageModelRow[]
  readonly byProvider: readonly UsageProviderRow[]
  readonly byWorkspace: readonly UsageWorkspaceRow[]
  readonly sessions: readonly UsageSessionRow[]
  readonly availableSources: readonly UsageSourceAvailability[]
  readonly availableProviders: readonly string[]
  readonly availableModels: readonly string[]
  readonly availableWorkspaces: readonly string[]
}

/** One provider/model cost row inside a session. */
export interface SessionModelCostRow {
  readonly provider: string
  readonly model: string
  readonly tokens: TokenBuckets
  readonly cost: CostBreakdown
}

/** Per-session cost summary returned by `getSessionCost`. */
export interface SessionCostSummary {
  readonly sessionId: string
  readonly currency: UsageCurrency
  readonly usdToCnyRate: number
  readonly tokens: TokenBuckets
  readonly cost: CostBreakdown
  readonly cacheHitRate: number | null
  readonly byModel: readonly SessionModelCostRow[]
}

/** Full pricing catalog response. */
export interface PricingCatalogResponse {
  readonly settings: PricingSettings
  readonly entries: readonly ModelPriceEntry[]
  readonly effectiveCount: number
}

/** Mutable pricing settings patch. */
export interface UpdatePricingSettingsRequest {
  readonly currency?: UsageCurrency
  readonly usdToCnyRate?: number
}

/** Custom price override upsert request. */
export interface UpsertCustomPriceRequest {
  readonly modelPattern: string
  readonly provider?: string
  readonly inputPerMillion: number
  readonly outputPerMillion: number
  readonly cacheReadPerMillion: number
  readonly cacheWritePerMillion: number
  readonly contextWindow?: number
}

/** Result of a LiteLLM pricing synchronization attempt. */
export interface SyncLiteLlmResult {
  readonly ok: boolean
  readonly syncedAt: number
  readonly modelCount: number
  readonly error?: string
}
