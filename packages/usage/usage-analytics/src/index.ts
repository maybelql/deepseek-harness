/**
 * Usage analytics service (`ctx.usageAnalytics`): aggregates token usage and
 * estimated cost across live and persisted DSH sessions plus local Claude Code
 * and Codex CLI logs, manages the layered pricing catalog in durable storage,
 * and exposes the dashboard and per-session cost lookups through Typert Remote.
 * @module @deepseek-ai/dsh-usage-analytics
 */

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import type {
  CostBreakdown,
  ModelPriceEntry,
  PricingCatalogResponse,
  PricingSettings,
  SessionCostSummary,
  SessionModelCostRow,
  SyncLiteLlmResult,
  TokenBuckets,
  UpdatePricingSettingsRequest,
  UpsertCustomPriceRequest,
  UsageDashboardRequest,
  UsageDashboardResponse,
  UsageSourceKind,
} from './types.ts'
import {
  DEFAULT_BUILTIN_PRICING,
  DEFAULT_USD_TO_CNY_RATE,
  calculateCost,
  computeCacheHitRate,
  emptyCostBreakdown,
  emptyTokenBuckets,
  mergeCostBreakdowns,
  mergeTokenBuckets,
  normalizeModelId,
  resolveModelPrice,
} from './pricing.ts'
import { DEFAULT_LITELLM_PRICING_URL, fetchLiteLlmPricing } from './litellm-sync.ts'
import { usageAnalyticsDomain, type LiteLlmCacheRecord } from './storage.ts'
import { DshCollector } from './collectors/dsh-collector.ts'
import { ExternalCliCollector } from './collectors/external-cli-collector.ts'
import { CcSwitchCollector } from './collectors/cc-switch-collector.ts'
import type { CollectedSession } from './collectors/types.ts'
import { USAGE_SOURCE_ORDER, aggregateUsageDashboard, type ResolvedPricingContext } from './aggregator.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    usageAnalytics: UsageAnalyticsService
  }
}

/** Deployment configuration for usage analytics. */
export interface Config {
  /** Whether local Claude Code and Codex CLI logs are scanned. */
  readonly externalLogsEnabled?: boolean
  /** Override for the Claude home directory containing `projects/` (defaults to `~/.claude`). */
  readonly claudeHomeDir?: string
  /** Override for the Codex home directory containing `sessions/` (defaults to `~/.codex`). */
  readonly codexHomeDir?: string
  /** Override for the CC Switch SQLite database path (defaults to `~/.cc-switch/cc-switch.db`). */
  readonly ccSwitchDbPath?: string
  /** Override for the LiteLLM pricing snapshot URL. */
  readonly litellmPricingUrl?: string
  /** Timeout in milliseconds for one LiteLLM pricing download. */
  readonly syncTimeoutMs?: number
}

/** Configuration after schema defaults have been applied. */
type ResolvedConfig = Config & {
  readonly externalLogsEnabled: boolean
  readonly litellmPricingUrl: string
  readonly syncTimeoutMs: number
}

const DEFAULT_SYNC_TIMEOUT_MS = 15_000

const DEFAULT_SETTINGS: PricingSettings = {
  currency: 'USD',
  usdToCnyRate: DEFAULT_USD_TO_CNY_RATE,
  customOverrides: {},
}

function resolveConfig(config: Config): ResolvedConfig {
  return {
    externalLogsEnabled: config.externalLogsEnabled ?? true,
    ...(config.claudeHomeDir === undefined ? {} : { claudeHomeDir: config.claudeHomeDir }),
    ...(config.codexHomeDir === undefined ? {} : { codexHomeDir: config.codexHomeDir }),
    ...(config.ccSwitchDbPath === undefined ? {} : { ccSwitchDbPath: config.ccSwitchDbPath }),
    litellmPricingUrl: config.litellmPricingUrl ?? DEFAULT_LITELLM_PRICING_URL,
    syncTimeoutMs: config.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`usageAnalytics: ${label} must be a finite non-negative number`)
  }
}

function assertPositiveFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`usageAnalytics: ${label} must be a finite positive number`)
  }
}

function isUsageCurrency(value: unknown): value is 'USD' | 'CNY' {
  return value === 'USD' || value === 'CNY'
}

function sourceAvailabilityRecord(
  overrides: Partial<Record<UsageSourceKind, boolean>> = {},
): Readonly<Record<UsageSourceKind, boolean>> {
  const record = {} as Record<UsageSourceKind, boolean>
  for (const source of USAGE_SOURCE_ORDER) {
    record[source] = overrides[source] ?? false
  }
  return record
}

async function dirExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isDirectory()
  } catch (_missingDirectory: unknown) {
    return false
  }
}

interface CollectionBundle {
  readonly sessions: readonly CollectedSession[]
  readonly sourceAvailability: Readonly<Record<UsageSourceKind, boolean>>
}

interface SessionModelAccumulator {
  readonly provider: string
  readonly model: string
  tokens: TokenBuckets
  cost: CostBreakdown
}

/**
 * Host usage analytics service and Typert Remote namespace owner
 * (`usageAnalytics`).
 */
export class UsageAnalyticsService extends TypertRemoteService {
  /** The domain facility stores settings and the LiteLLM cache; sessions and persistence supply usage logs. */
  static inject = ['storageDomain', 'sessions', 'sessionPersistence']

  /** Runtime config schema with deployment defaults. */
  static Config: z<Config, ResolvedConfig> = z.object({
    externalLogsEnabled: z.boolean().default(true),
    claudeHomeDir: z.string(),
    codexHomeDir: z.string(),
    ccSwitchDbPath: z.string(),
    litellmPricingUrl: z.string().default(DEFAULT_LITELLM_PRICING_URL),
    syncTimeoutMs: z.number().step(1).min(1).max(2_147_483_647).default(DEFAULT_SYNC_TIMEOUT_MS),
  })

  private readonly config: ResolvedConfig
  private readonly dshCollector = new DshCollector()
  private readonly externalCollector: ExternalCliCollector
  private readonly ccSwitchCollector: CcSwitchCollector
  private settingsTable!: KvTable<'default', PricingSettings>
  private litellmCacheTable!: KvTable<'snapshot', LiteLlmCacheRecord>
  private settings: PricingSettings = DEFAULT_SETTINGS
  private litellmEntries: Readonly<Record<string, ModelPriceEntry>> = {}

  /**
   * @param ctx - Host context supplying storage, live sessions, and persisted sessions.
   * @param config - deployment configuration for external logs and LiteLLM sync.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'usageAnalytics')
    this.config = resolveConfig(config)
    const claudeHome = this.config.claudeHomeDir ?? join(homedir(), '.claude')
    const codexHome = this.config.codexHomeDir ?? join(homedir(), '.codex')
    this.externalCollector = new ExternalCliCollector({
      claudeProjectsDir: join(claudeHome, 'projects'),
      codexSessionsDir: join(codexHome, 'sessions'),
    })
    this.ccSwitchCollector = new CcSwitchCollector({
      ccSwitchDbPath: this.config.ccSwitchDbPath ?? join(homedir(), '.cc-switch', 'cc-switch.db'),
    })
  }

  protected async [Service.init](): Promise<void> {
    const domain = await this.ctx.storageDomain.open(usageAnalyticsDomain)
    this.settingsTable = domain.table('settings')
    this.litellmCacheTable = domain.table('litellm_cache')
    this.ctx.effect(() => () => domain.close(), 'usageAnalytics.domain')
    const storedSettings = this.settingsTable.get('default')
    this.settings = storedSettings ?? { ...DEFAULT_SETTINGS, customOverrides: {} }
    const cachedSnapshot = this.litellmCacheTable.get('snapshot')
    this.litellmEntries = cachedSnapshot === undefined ? {} : { ...cachedSnapshot.entries }
  }

  /**
   * Aggregate dashboard usage and cost for one time range and filter set.
   * @param request - range, granularity, and secondary filters.
   * @returns dashboard KPIs, series buckets, breakdowns, sessions, and filter options.
   */
  @Remote
  async getDashboard(request: UsageDashboardRequest): Promise<UsageDashboardResponse> {
    const nowMs = Date.now()
    const collection = await this.collectSessions()
    return aggregateUsageDashboard(
      collection.sessions,
      request,
      this.pricingContext(collection.sourceAvailability),
      nowMs,
    )
  }

  /**
   * Read the current pricing catalog and settings.
   * @returns settings plus the effective deduplicated price entries.
   */
  @Remote
  getPricing(): Promise<PricingCatalogResponse> {
    return Promise.resolve(this.pricingResponse())
  }

  /**
   * Update display currency and/or USD to CNY exchange rate.
   * @param patch - fields to change; omitted fields keep their stored values.
   * @returns the updated pricing catalog response.
   */
  @Remote
  async updatePricingSettings(patch: UpdatePricingSettingsRequest): Promise<PricingCatalogResponse> {
    if (patch.currency !== undefined && !isUsageCurrency(patch.currency)) {
      throw new Error('usageAnalytics: currency must be USD or CNY')
    }
    if (patch.usdToCnyRate !== undefined) assertPositiveFinite(patch.usdToCnyRate, 'usdToCnyRate')
    const next: PricingSettings = {
      ...this.settings,
      currency: patch.currency ?? this.settings.currency,
      usdToCnyRate: patch.usdToCnyRate ?? this.settings.usdToCnyRate,
    }
    await this.persistSettings(next)
    this.settings = next
    return this.pricingResponse()
  }

  /**
   * Insert or replace one custom model price override.
   * @param entry - model pattern and USD per-million prices.
   * @returns the updated pricing catalog response.
   */
  @Remote
  async upsertCustomPrice(entry: UpsertCustomPriceRequest): Promise<PricingCatalogResponse> {
    const modelPattern = entry.modelPattern.trim()
    if (modelPattern.length === 0) throw new Error('usageAnalytics: modelPattern must be non-empty')
    assertNonNegativeFinite(entry.inputPerMillion, 'inputPerMillion')
    assertNonNegativeFinite(entry.outputPerMillion, 'outputPerMillion')
    assertNonNegativeFinite(entry.cacheReadPerMillion, 'cacheReadPerMillion')
    assertNonNegativeFinite(entry.cacheWritePerMillion, 'cacheWritePerMillion')
    if (entry.contextWindow !== undefined) assertPositiveFinite(entry.contextWindow, 'contextWindow')
    const provider = entry.provider === undefined ? undefined : entry.provider.trim()
    const customEntry: ModelPriceEntry = {
      modelPattern,
      ...(provider === undefined || provider.length === 0 ? {} : { provider }),
      inputPerMillion: entry.inputPerMillion,
      outputPerMillion: entry.outputPerMillion,
      cacheReadPerMillion: entry.cacheReadPerMillion,
      cacheWritePerMillion: entry.cacheWritePerMillion,
      ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
      source: 'custom',
      updatedAt: Date.now(),
    }
    const next: PricingSettings = {
      ...this.settings,
      customOverrides: { ...this.settings.customOverrides, [modelPattern]: customEntry },
    }
    await this.persistSettings(next)
    this.settings = next
    return this.pricingResponse()
  }

  /**
   * Remove one custom price override keyed by its exact model pattern.
   * @param modelPattern - model pattern to remove.
   * @returns the updated pricing catalog response.
   */
  @Remote
  async deleteCustomPrice(modelPattern: string): Promise<PricingCatalogResponse> {
    const key = modelPattern.trim()
    if (Object.hasOwn(this.settings.customOverrides, key)) {
      const customOverrides: Record<string, ModelPriceEntry> = {}
      for (const [existingKey, entry] of Object.entries(this.settings.customOverrides)) {
        if (existingKey !== key) customOverrides[existingKey] = entry
      }
      const next: PricingSettings = { ...this.settings, customOverrides }
      await this.persistSettings(next)
      this.settings = next
    }
    return this.pricingResponse()
  }

  /**
   * Download the LiteLLM pricing feed, cache it durably, and update settings metadata.
   * @returns sync outcome with timestamp and model count, or an error message on failure.
   */
  @Remote
  async syncLiteLlmPricing(): Promise<SyncLiteLlmResult> {
    try {
      const entries = await fetchLiteLlmPricing(this.config.litellmPricingUrl, this.config.syncTimeoutMs)
      const syncedAt = Date.now()
      const modelCount = Object.keys(entries).length
      const snapshot: LiteLlmCacheRecord = { syncedAt, entries }
      await this.litellmCacheTable.put('snapshot', snapshot)
      const nextSettings: PricingSettings = {
        ...this.settings,
        litellmSyncedAt: syncedAt,
        litellmModelCount: modelCount,
      }
      await this.persistSettings(nextSettings)
      this.litellmEntries = entries
      this.settings = nextSettings
      return { ok: true, syncedAt, modelCount }
    } catch (error) {
      return {
        ok: false,
        syncedAt: this.settings.litellmSyncedAt ?? 0,
        modelCount: Object.keys(this.litellmEntries).length,
        error: errorMessage(error),
      }
    }
  }

  /**
   * Compute token and cost totals for one collected session.
   * @param sessionId - DSH or external CLI session id.
   * @returns the session cost summary, or null when no such session is collected.
   */
  @Remote
  async getSessionCost(sessionId: string): Promise<SessionCostSummary | null> {
    const collection = await this.collectSessions()
    const session = collection.sessions.find(candidate => candidate.sessionId === sessionId)
    if (session === undefined) return null
    const catalog = this.priceCatalog()
    const priceCache = new Map<string, ModelPriceEntry | undefined>()
    let tokens = emptyTokenBuckets()
    let cost = emptyCostBreakdown()
    const byModel = new Map<string, SessionModelAccumulator>()
    for (const event of session.events) {
      let price: ModelPriceEntry | undefined
      if (priceCache.has(event.model)) {
        price = priceCache.get(event.model)
      } else {
        price = resolveModelPrice(event.model, catalog)
        priceCache.set(event.model, price)
      }
      const eventCost = calculateCost(event.tokens, price)
      tokens = mergeTokenBuckets(tokens, event.tokens)
      cost = mergeCostBreakdowns(cost, eventCost)
      const key = `${event.provider}\u0000${event.model}`
      const existing = byModel.get(key)
      if (existing === undefined) {
        byModel.set(key, {
          provider: event.provider,
          model: event.model,
          tokens: event.tokens,
          cost: eventCost,
        })
      } else {
        existing.tokens = mergeTokenBuckets(existing.tokens, event.tokens)
        existing.cost = mergeCostBreakdowns(existing.cost, eventCost)
      }
    }
    const rows: SessionModelCostRow[] = [...byModel.values()]
      .map(acc => ({
        provider: acc.provider,
        model: acc.model,
        tokens: acc.tokens,
        cost: acc.cost,
      }))
      .sort((left, right) => {
        if (right.cost.totalCostUsd !== left.cost.totalCostUsd) return right.cost.totalCostUsd - left.cost.totalCostUsd
        return right.tokens.totalTokens - left.tokens.totalTokens
      })
    return {
      sessionId: session.sessionId,
      currency: this.settings.currency,
      usdToCnyRate: this.settings.usdToCnyRate,
      tokens,
      cost,
      cacheHitRate: computeCacheHitRate(tokens),
      byModel: rows,
    }
  }

  private async collectSessions(): Promise<CollectionBundle> {
    const dsh = await this.dshCollector.collect(this.ctx)
    if (!this.config.externalLogsEnabled) {
      return {
        sessions: dsh.sessions,
        sourceAvailability: sourceAvailabilityRecord({ dsh: true }),
      }
    }
    const external = await this.externalCollector.collect({
      excludeClaudeSessionIds: dsh.boundNativeSessions.claude,
      excludeCodexSessionIds: dsh.boundNativeSessions.codex,
    })
    const excludeClaude = new Set<string>(dsh.boundNativeSessions.claude)
    const excludeCodex = new Set<string>(dsh.boundNativeSessions.codex)
    for (const session of external.sessions) {
      if (session.source === 'claude-cli') excludeClaude.add(session.sessionId)
      else if (session.source === 'codex-cli') excludeCodex.add(session.sessionId)
    }
    const ccSwitch = await this.ccSwitchCollector.collect({
      excludeSessionIdsBySource: {
        'claude-cli': excludeClaude,
        'codex-cli': excludeCodex,
      },
    })
    const home = homedir()
    const [agyDir, geminiDir, opencodeDir, openclawDir] = await Promise.all([
      dirExists(join(home, '.gemini', 'antigravity', 'brain')),
      dirExists(join(home, '.gemini', 'tmp')),
      dirExists(join(home, '.local', 'share', 'opencode')),
      dirExists(join(home, '.openclaw')),
    ])
    const ccAvailable = ccSwitch.availableSources
    return {
      sessions: [...dsh.sessions, ...external.sessions, ...ccSwitch.sessions],
      sourceAvailability: sourceAvailabilityRecord({
        dsh: true,
        'claude-cli': external.claudeAvailable || ccAvailable.has('claude-cli'),
        'codex-cli': external.codexAvailable || ccAvailable.has('codex-cli'),
        agy: ccAvailable.has('agy') || agyDir,
        'gemini-cli': ccAvailable.has('gemini-cli') || geminiDir,
        opencode: ccAvailable.has('opencode') || opencodeDir,
        openclaw: ccAvailable.has('openclaw') || openclawDir,
        workbuddy: ccAvailable.has('workbuddy'),
        zcode: ccAvailable.has('zcode'),
        codebuddy: ccAvailable.has('codebuddy'),
        qoder: ccAvailable.has('qoder'),
        kimi: ccAvailable.has('kimi'),
        minimax: ccAvailable.has('minimax'),
        grok: ccAvailable.has('grok'),
        copilot: ccAvailable.has('copilot'),
        hermes: ccAvailable.has('hermes'),
        pi: ccAvailable.has('pi'),
      }),
    }
  }

  private priceCatalog(): {
    readonly customOverrides: Readonly<Record<string, ModelPriceEntry>>
    readonly litellmEntries: Readonly<Record<string, ModelPriceEntry>>
    readonly builtinEntries: readonly ModelPriceEntry[]
  } {
    return {
      customOverrides: this.settings.customOverrides,
      litellmEntries: this.litellmEntries,
      builtinEntries: DEFAULT_BUILTIN_PRICING,
    }
  }

  private pricingContext(
    sourceAvailability?: Readonly<Record<UsageSourceKind, boolean>>,
  ): ResolvedPricingContext {
    return {
      customOverrides: this.settings.customOverrides,
      litellmEntries: this.litellmEntries,
      builtinEntries: DEFAULT_BUILTIN_PRICING,
      currency: this.settings.currency,
      usdToCnyRate: this.settings.usdToCnyRate,
      ...(sourceAvailability === undefined ? {} : { sourceAvailability }),
    }
  }

  private pricingResponse(): PricingCatalogResponse {
    const effective = new Map<string, ModelPriceEntry>()
    for (const entry of DEFAULT_BUILTIN_PRICING) {
      effective.set(normalizeModelId(entry.modelPattern) || entry.modelPattern, entry)
    }
    for (const [pattern, entry] of Object.entries(this.litellmEntries)) {
      effective.set(normalizeModelId(pattern) || pattern, entry)
    }
    for (const [pattern, entry] of Object.entries(this.settings.customOverrides)) {
      effective.set(normalizeModelId(pattern) || pattern, entry)
    }
    const entries = [...effective.values()].sort((left, right) => {
      const byPattern = left.modelPattern.localeCompare(right.modelPattern)
      return byPattern !== 0 ? byPattern : left.source.localeCompare(right.source)
    })
    return {
      settings: this.settings,
      entries,
      effectiveCount: entries.length,
    }
  }

  private async persistSettings(settings: PricingSettings): Promise<void> {
    await this.settingsTable.put('default', settings)
  }
}

export default UsageAnalyticsService
