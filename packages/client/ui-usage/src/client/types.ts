/**
 * Client-side contract for the `usageAnalytics` Remote namespace.
 *
 * These interfaces mirror the payloads served by `@deepseek-ai/dsh-usage-analytics`
 * through `ctx.remote.usageAnalytics`. They stay structurally compatible with the
 * generated Remote declarations once `@deepseek-ai/dsh-api-remotes` re-exports them.
 */
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'

/** Harness or external CLI whose sessions contributed usage. */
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

/** Time window the dashboard aggregates over. */
export type UsageTimeRange = 'today' | '7d' | '30d' | 'all' | 'custom'

/** Currency used for every formatted cost figure. */
export type UsageCurrency = 'USD' | 'CNY'

/** Provenance of one effective model price. */
export type PriceSourceKind = 'builtin' | 'litellm' | 'custom'

/** One model price expressed per million tokens. */
export interface ModelPriceEntry {
  readonly modelPattern: string
  readonly provider?: string
  readonly inputPerMillion: number
  readonly outputPerMillion: number
  readonly cacheReadPerMillion: number
  readonly cacheWritePerMillion: number
  readonly contextWindow?: number
  readonly source: PriceSourceKind
  readonly updatedAt?: number
}

/** Persisted display-currency and override settings. */
export interface PricingSettings {
  readonly currency: UsageCurrency
  readonly usdToCnyRate: number
  readonly customOverrides: Readonly<Record<string, ModelPriceEntry>>
  readonly litellmSyncedAt?: number
  readonly litellmModelCount?: number
}

/** Token totals split by billing bucket. */
export interface TokenBuckets {
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
}

/** Estimated cost totals in USD, including counterfactual cache savings. */
export interface CostBreakdown {
  readonly inputCostUsd: number
  readonly cacheReadCostUsd: number
  readonly cacheWriteCostUsd: number
  readonly outputCostUsd: number
  readonly totalCostUsd: number
  readonly cacheSavingsUsd: number
  readonly unpricedTokens: number
}

/** Headline metrics for the selected scope. */
export interface UsageSummaryKpi {
  readonly tokens: TokenBuckets
  readonly cost: CostBreakdown
  readonly cacheHitRate: number | null
  readonly sessionCount: number
  readonly turnCount: number
  readonly stepCount: number
  readonly avgTokensPerSecond: number | null
  readonly topModel?: string
}

/** One time-series point in the dashboard trend chart. */
export interface UsageTimeBucket {
  readonly bucketKey: string
  readonly label: string
  readonly timestampMs: number
  readonly tokens: TokenBuckets
  readonly cost: CostBreakdown
  readonly cacheHitRate: number | null
  readonly turns: number
}

/** Aggregated usage for one model. */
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

/** Aggregated usage for one provider or harness. */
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

/** One session row in the dashboard breakdown. */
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

/** Availability and session count for one source filter chip. */
export interface UsageSourceAvailability {
  readonly source: UsageSourceKind
  readonly sessionCount: number
  readonly available: boolean
}

/** Request selecting the dashboard slice to aggregate. */
export interface UsageDashboardRequest {
  readonly range: UsageTimeRange
  readonly fromMs?: number
  readonly toMs?: number
  readonly sources?: readonly UsageSourceKind[]
  readonly provider?: string
  readonly model?: string
  readonly workspace?: string
  readonly granularity?: 'hour' | 'day'
}

/** Complete dashboard payload for one request. */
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

/** Effective pricing catalog plus persisted settings. */
export interface PricingCatalogResponse {
  readonly settings: PricingSettings
  readonly entries: readonly ModelPriceEntry[]
  readonly effectiveCount: number
}

/** Partial update to persisted pricing settings. */
export interface UpdatePricingSettingsRequest {
  readonly currency?: UsageCurrency
  readonly usdToCnyRate?: number
}

/** Custom model price submitted from the pricing dialog. */
export interface UpsertCustomPriceRequest {
  readonly modelPattern: string
  readonly provider?: string
  readonly inputPerMillion: number
  readonly outputPerMillion: number
  readonly cacheReadPerMillion: number
  readonly cacheWritePerMillion: number
  readonly contextWindow?: number
}

/** Outcome of a LiteLLM pricing catalog sync. */
export interface SyncLiteLlmResult {
  readonly ok: boolean
  readonly syncedAt: number
  readonly modelCount: number
  readonly error?: string
}

/** Typed Remote face for `ctx.remote.usageAnalytics`. */
export interface UsageAnalyticsRemoteClient {
  /**
   * Read the aggregated usage dashboard.
   * @param request - range and dimension filters.
   * @returns the dashboard payload or a Remote failure.
   */
  getDashboard(request: UsageDashboardRequest): Promise<RemoteResult<UsageDashboardResponse>>
  /**
   * Read the effective pricing catalog and settings.
   * @returns pricing entries and settings or a Remote failure.
   */
  getPricing(): Promise<RemoteResult<PricingCatalogResponse>>
  /**
   * Persist a currency or exchange-rate change.
   * @param patch - fields to update.
   * @returns the refreshed pricing catalog or a Remote failure.
   */
  updatePricingSettings(patch: UpdatePricingSettingsRequest): Promise<RemoteResult<PricingCatalogResponse>>
  /**
   * Create or replace a custom model price.
   * @param entry - custom price definition.
   * @returns the refreshed pricing catalog or a Remote failure.
   */
  upsertCustomPrice(entry: UpsertCustomPriceRequest): Promise<RemoteResult<PricingCatalogResponse>>
  /**
   * Delete a custom model price override.
   * @param modelPattern - pattern identifying the override.
   * @returns the refreshed pricing catalog or a Remote failure.
   */
  deleteCustomPrice(modelPattern: string): Promise<RemoteResult<PricingCatalogResponse>>
  /**
   * Sync the LiteLLM pricing catalog from its upstream source.
   * @returns sync outcome or a Remote failure.
   */
  syncLiteLlmPricing(): Promise<RemoteResult<SyncLiteLlmResult>>
}

/** Model row action that opens the pricing dialog with a model prefilled. */
export interface UsagePricePrefill {
  readonly modelPattern: string
  readonly provider?: string
}
