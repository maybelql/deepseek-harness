/**
 * Pure dashboard aggregation over normalized collected sessions: time-range
 * filtering, contiguous bucket series, dimensional breakdowns, KPI, and
 * availability options.
 * @module @deepseek-ai/dsh-usage-analytics/aggregator
 */

import {
  DEFAULT_BUILTIN_PRICING,
  DEFAULT_USD_TO_CNY_RATE,
  calculateCost,
  computeCacheHitRate,
  emptyCostBreakdown,
  emptyTokenBuckets,
  mergeCostBreakdowns,
  mergeTokenBuckets,
  resolveModelPrice,
} from './pricing.ts'
import type {
  CostBreakdown,
  ModelPriceEntry,
  TokenBuckets,
  UsageCurrency,
  UsageDashboardRequest,
  UsageDashboardResponse,
  UsageModelRow,
  UsageProviderRow,
  UsageSessionRow,
  UsageSourceAvailability,
  UsageSourceKind,
  UsageTimeBucket,
  UsageTimeRange,
  UsageWorkspaceRow,
} from './types.ts'
import type { CollectedSession, CollectedUsageEvent } from './collectors/types.ts'

/** Pricing and display settings consumed by the pure aggregator. */
export interface ResolvedPricingContext {
  /** Custom user overrides keyed by model pattern. */
  readonly customOverrides?: Readonly<Record<string, ModelPriceEntry>>
  /** Synchronized LiteLLM entries keyed by model pattern. */
  readonly litellmEntries?: Readonly<Record<string, ModelPriceEntry>>
  /** Built-in entries; defaults to the packaged catalog. */
  readonly builtinEntries?: readonly ModelPriceEntry[]
  /** Display currency; defaults to USD. */
  readonly currency?: UsageCurrency
  /** USD to CNY exchange rate; defaults to the package default. */
  readonly usdToCnyRate?: number
  /** Host-reported source availability; defaults to inferred availability. */
  readonly sourceAvailability?: Readonly<Partial<Record<UsageSourceKind, boolean>>>
}

interface TimeWindow {
  readonly range: UsageTimeRange
  readonly granularity: 'hour' | 'day'
  readonly fromMs: number
  readonly toMs: number
  readonly seriesStartMs: number
  readonly seriesEndMs: number
}

interface MutableBucket {
  readonly bucketKey: string
  readonly label: string
  readonly timestampMs: number
  tokens: TokenBuckets
  cost: CostBreakdown
  readonly turnKeys: Set<string>
}

interface ModelAccumulator {
  readonly model: string
  readonly provider: string
  readonly source: UsageSourceKind
  tokens: TokenBuckets
  cost: CostBreakdown
  readonly sessionIds: Set<string>
  readonly stepKeys: Set<string>
  readonly price: ModelPriceEntry | undefined
}

interface ProviderAccumulator {
  readonly provider: string
  readonly source: UsageSourceKind
  tokens: TokenBuckets
  cost: CostBreakdown
  readonly sessionIds: Set<string>
  readonly models: Set<string>
}

interface WorkspaceAccumulator {
  readonly workspace: string
  tokens: TokenBuckets
  cost: CostBreakdown
  readonly sessionIds: Set<string>
}

/** Canonical display order for all usage sources. */
export const USAGE_SOURCE_ORDER: readonly UsageSourceKind[] = [
  'dsh',
  'claude-cli',
  'codex-cli',
  'agy',
  'gemini-cli',
  'opencode',
  'openclaw',
  'workbuddy',
  'zcode',
  'codebuddy',
  'qoder',
  'kimi',
  'minimax',
  'grok',
  'copilot',
  'hermes',
  'pi',
]

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function startOfLocalDay(ms: number): number {
  const date = new Date(ms)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function startOfLocalHour(ms: number): number {
  const date = new Date(ms)
  date.setMinutes(0, 0, 0)
  return date.getTime()
}

function addLocalDays(ms: number, days: number): number {
  const date = new Date(ms)
  date.setDate(date.getDate() + days)
  return date.getTime()
}

function addLocalHours(ms: number, hours: number): number {
  const date = new Date(ms)
  date.setHours(date.getHours() + hours)
  return date.getTime()
}

function dayKey(ms: number): string {
  const date = new Date(ms)
  return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function hourKey(ms: number): string {
  const date = new Date(ms)
  return `${dayKey(ms)} ${pad2(date.getHours())}:00`
}

function hourLabel(ms: number): string {
  const date = new Date(ms)
  return `${pad2(date.getHours())}:00`
}

function earliestEventTimestamp(sessions: readonly CollectedSession[]): number | undefined {
  let earliest: number | undefined
  for (const session of sessions) {
    for (const event of session.events) {
      if (!Number.isFinite(event.timestampMs)) continue
      earliest = earliest === undefined ? event.timestampMs : Math.min(earliest, event.timestampMs)
    }
  }
  return earliest
}

function resolveWindow(request: UsageDashboardRequest, sessions: readonly CollectedSession[], nowMs: number): TimeWindow {
  const defaultGranularity: 'hour' | 'day' = request.range === 'today' ? 'hour' : 'day'
  const granularity = request.granularity ?? defaultGranularity
  const todayStart = startOfLocalDay(nowMs)
  let fromMs: number
  let toMs: number
  switch (request.range) {
    case 'today':
      fromMs = todayStart
      toMs = nowMs
      break
    case '7d':
      fromMs = addLocalDays(todayStart, -6)
      toMs = nowMs
      break
    case '30d':
      fromMs = addLocalDays(todayStart, -29)
      toMs = nowMs
      break
    case 'all':
      fromMs = Number.NEGATIVE_INFINITY
      toMs = nowMs
      break
    case 'custom': {
      const requestedFrom = request.fromMs ?? todayStart
      const requestedTo = request.toMs ?? nowMs
      fromMs = requestedFrom
      toMs = Math.max(requestedFrom, requestedTo)
      break
    }
  }

  let seriesStartMs = granularity === 'day' ? startOfLocalDay(fromMs) : startOfLocalHour(fromMs)
  let seriesEndMs = granularity === 'day' ? startOfLocalDay(toMs) : startOfLocalHour(toMs)
  if (request.range === 'today') {
    seriesStartMs = todayStart
    if (granularity === 'hour') {
      const end = new Date(todayStart)
      end.setHours(23, 0, 0, 0)
      seriesEndMs = end.getTime()
    } else {
      seriesEndMs = todayStart
    }
  } else if (request.range === 'all') {
    const earliest = earliestEventTimestamp(sessions)
    if (earliest !== undefined && Number.isFinite(earliest)) {
      seriesStartMs = granularity === 'day' ? startOfLocalDay(earliest) : startOfLocalHour(earliest)
    } else {
      seriesStartMs = granularity === 'day' ? todayStart : startOfLocalHour(nowMs)
      seriesEndMs = granularity === 'day' ? todayStart : startOfLocalHour(nowMs)
    }
    if (granularity === 'day') seriesEndMs = todayStart
  }
  if (!Number.isFinite(seriesStartMs)) seriesStartMs = todayStart
  if (!Number.isFinite(seriesEndMs)) seriesEndMs = seriesStartMs
  if (seriesEndMs < seriesStartMs) seriesEndMs = seriesStartMs
  return { range: request.range, granularity, fromMs, toMs, seriesStartMs, seriesEndMs }
}

function buildBuckets(window: TimeWindow): { readonly buckets: Map<string, MutableBucket>; readonly ordered: MutableBucket[] } {
  const buckets = new Map<string, MutableBucket>()
  const ordered: MutableBucket[] = []
  if (window.granularity === 'day') {
    let cursor = startOfLocalDay(window.seriesStartMs)
    const end = startOfLocalDay(window.seriesEndMs)
    let guard = 0
    while (cursor <= end && guard < 40_000) {
      const key = dayKey(cursor)
      const bucket: MutableBucket = {
        bucketKey: key,
        label: key,
        timestampMs: cursor,
        tokens: emptyTokenBuckets(),
        cost: emptyCostBreakdown(),
        turnKeys: new Set(),
      }
      buckets.set(key, bucket)
      ordered.push(bucket)
      cursor = addLocalDays(cursor, 1)
      guard += 1
    }
  } else {
    let cursor = startOfLocalHour(window.seriesStartMs)
    const end = startOfLocalHour(window.seriesEndMs)
    let guard = 0
    while (cursor <= end && guard < 80_000) {
      const key = hourKey(cursor)
      const bucket: MutableBucket = {
        bucketKey: key,
        label: hourLabel(cursor),
        timestampMs: cursor,
        tokens: emptyTokenBuckets(),
        cost: emptyCostBreakdown(),
        turnKeys: new Set(),
      }
      buckets.set(key, bucket)
      ordered.push(bucket)
      cursor = addLocalHours(cursor, 1)
      guard += 1
    }
  }
  return { buckets, ordered }
}

function providerLabel(provider: string): string {
  const lower = provider.toLowerCase()
  switch (lower) {
    case 'deepseek': return 'DeepSeek'
    case 'anthropic': return 'Anthropic'
    case 'openai': return 'OpenAI'
    case 'google': return 'Google'
    case 'gemini': return 'Google Gemini'
    case 'claude': return 'Claude Code'
    case 'codex': return 'Codex CLI'
    case 'dsh': return 'DSH'
    default: {
      if (lower.startsWith('harness:')) {
        const harness = provider.slice('harness:'.length)
        if (harness.toLowerCase().includes('claude')) return 'Claude Code'
        if (harness.toLowerCase().includes('codex')) return 'Codex CLI'
        return harness.length === 0 ? provider : `${harness[0]?.toUpperCase() ?? ''}${harness.slice(1)}`
      }
      return provider
    }
  }
}

function compareCostThenTokens(
  left: { readonly cost: CostBreakdown; readonly tokens: TokenBuckets },
  right: { readonly cost: CostBreakdown; readonly tokens: TokenBuckets },
): number {
  if (right.cost.totalCostUsd !== left.cost.totalCostUsd) return right.cost.totalCostUsd - left.cost.totalCostUsd
  return right.tokens.totalTokens - left.tokens.totalTokens
}

interface SessionEventEntry {
  readonly event: CollectedUsageEvent
  readonly index: number
}

interface SessionSlice {
  readonly session: CollectedSession
  readonly events: readonly SessionEventEntry[]
}

function sliceSessionsWithinRange(sessions: readonly CollectedSession[], window: TimeWindow): SessionSlice[] {
  const slices: SessionSlice[] = []
  for (const session of sessions) {
    const events: SessionEventEntry[] = []
    for (let index = 0; index < session.events.length; index += 1) {
      const event = session.events[index]
      if (event === undefined) continue
      if (!Number.isFinite(event.timestampMs)) continue
      if (event.timestampMs < window.fromMs || event.timestampMs > window.toMs) continue
      events.push({ event, index })
    }
    if (events.length > 0) slices.push({ session, events })
  }
  return slices
}

function isActiveFilter(value: string | undefined): value is string {
  return value !== undefined && value !== ''
}

/**
 * Aggregate collected sessions into the dashboard response for one request.
 * Availability option lists are computed over the time-filtered data before
 * applying source/provider/model/workspace filters so selectors stay usable.
 * @param sessions - normalized sessions from every collector.
 * @param request - time range, granularity, and secondary filters.
 * @param pricing - resolved pricing layers and display currency.
 * @param nowMs - current time in Unix epoch milliseconds.
 * @returns the complete dashboard response with zero-filled series buckets.
 */
export function aggregateUsageDashboard(
  sessions: readonly CollectedSession[],
  request: UsageDashboardRequest,
  pricing: ResolvedPricingContext,
  nowMs: number,
): UsageDashboardResponse {
  const window = resolveWindow(request, sessions, nowMs)
  const slices = sliceSessionsWithinRange(sessions, window)
  const { buckets, ordered } = buildBuckets(window)

  const overallSources = new Set<UsageSourceKind>()
  for (const session of sessions) {
    if (session.events.length > 0) overallSources.add(session.source)
  }

  const sourceSessionCounts = new Map<UsageSourceKind, number>()
  const availableProviders = new Set<string>()
  const availableModels = new Set<string>()
  const availableWorkspaces = new Set<string>()
  for (const slice of slices) {
    sourceSessionCounts.set(slice.session.source, (sourceSessionCounts.get(slice.session.source) ?? 0) + 1)
    const workspace = slice.session.workspace
    if (workspace !== undefined && workspace.trim().length > 0) availableWorkspaces.add(workspace)
    for (const { event } of slice.events) {
      availableProviders.add(event.provider)
      availableModels.add(event.model)
    }
  }

  const sourceAvailability: UsageSourceAvailability[] = USAGE_SOURCE_ORDER
    .map((source) => {
      const explicit = pricing.sourceAvailability?.[source]
      const available = explicit ?? (source === 'dsh' ? true : overallSources.has(source))
      return {
        source,
        sessionCount: sourceSessionCounts.get(source) ?? 0,
        available,
      }
    })
    .filter(entry => entry.available || entry.sessionCount > 0)

  const customOverrides = pricing.customOverrides ?? {}
  const litellmEntries = pricing.litellmEntries ?? {}
  const builtinEntries = pricing.builtinEntries ?? DEFAULT_BUILTIN_PRICING
  const priceCache = new Map<string, ModelPriceEntry | undefined>()
  const priceFor = (model: string): ModelPriceEntry | undefined => {
    if (priceCache.has(model)) return priceCache.get(model)
    const price = resolveModelPrice(model, { customOverrides, litellmEntries, builtinEntries })
    priceCache.set(model, price)
    return price
  }

  const requestedSources = new Set(request.sources ?? [])
  const providerFilter = isActiveFilter(request.provider) ? request.provider : undefined
  const modelFilter = isActiveFilter(request.model) ? request.model : undefined
  const workspaceFilter = isActiveFilter(request.workspace) ? request.workspace : undefined

  const modelAccumulators = new Map<string, ModelAccumulator>()
  const providerAccumulators = new Map<string, ProviderAccumulator>()
  const workspaceAccumulators = new Map<string, WorkspaceAccumulator>()
  const modelTotals = new Map<string, { tokens: TokenBuckets; cost: CostBreakdown }>()
  let totalTokens = emptyTokenBuckets()
  let totalCost = emptyCostBreakdown()
  const turnKeys = new Set<string>()
  const stepKeys = new Set<string>()
  let decodeTokens = 0
  let decodeDurationMs = 0
  const sessionRows: UsageSessionRow[] = []

  for (const slice of slices) {
    const { session } = slice
    if (requestedSources.size > 0 && !requestedSources.has(session.source)) continue
    const sessionWorkspace = session.workspace ?? ''
    if (workspaceFilter !== undefined && sessionWorkspace !== workspaceFilter) continue

    const filteredEvents = slice.events.filter(({ event }) => {
      if (providerFilter !== undefined && event.provider !== providerFilter) return false
      if (modelFilter !== undefined && event.model !== modelFilter) return false
      return true
    })
    if (filteredEvents.length === 0) continue

    let sessionTokens = emptyTokenBuckets()
    let sessionCost = emptyCostBreakdown()
    const sessionTurnKeys = new Set<string>()
    const sessionStepKeys = new Set<string>()
    const sessionProviders = new Set<string>()
    const sessionModels = new Set<string>()
    const sessionId = session.sessionId

    for (const entry of filteredEvents) {
      const { event, index } = entry
      const price = priceFor(event.model)
      const cost = calculateCost(event.tokens, price)
      const turnKey = event.turn !== undefined
        ? `${sessionId}\u0000turn:${String(event.turn)}`
        : `${sessionId}\u0000event:${String(index)}`
      const stepKey = event.turn !== undefined && event.step !== undefined
        ? `${sessionId}\u0000turn:${String(event.turn)}\u0000step:${String(event.step)}`
        : event.step !== undefined
          ? `${sessionId}\u0000step:${String(event.step)}\u0000event:${String(index)}`
          : `${sessionId}\u0000event:${String(index)}`

      totalTokens = mergeTokenBuckets(totalTokens, event.tokens)
      totalCost = mergeCostBreakdowns(totalCost, cost)
      sessionTokens = mergeTokenBuckets(sessionTokens, event.tokens)
      sessionCost = mergeCostBreakdowns(sessionCost, cost)
      turnKeys.add(turnKey)
      stepKeys.add(stepKey)
      sessionTurnKeys.add(turnKey)
      sessionStepKeys.add(stepKey)
      sessionProviders.add(event.provider)
      sessionModels.add(event.model)

      if (event.durationMs !== undefined && event.durationMs > 0) {
        decodeTokens += event.tokens.outputTokens
        decodeDurationMs += event.durationMs
      }

      const bucketKey = window.granularity === 'day' ? dayKey(event.timestampMs) : hourKey(event.timestampMs)
      const bucket = buckets.get(bucketKey)
      if (bucket !== undefined) {
        bucket.tokens = mergeTokenBuckets(bucket.tokens, event.tokens)
        bucket.cost = mergeCostBreakdowns(bucket.cost, cost)
        bucket.turnKeys.add(turnKey)
      }

      const modelKey = `${session.source}\u0000${event.provider}\u0000${event.model}`
      const modelAcc = modelAccumulators.get(modelKey)
      if (modelAcc === undefined) {
        modelAccumulators.set(modelKey, {
          model: event.model,
          provider: event.provider,
          source: session.source,
          tokens: event.tokens,
          cost,
          sessionIds: new Set([sessionId]),
          stepKeys: new Set([stepKey]),
          price,
        })
      } else {
        modelAcc.tokens = mergeTokenBuckets(modelAcc.tokens, event.tokens)
        modelAcc.cost = mergeCostBreakdowns(modelAcc.cost, cost)
        modelAcc.sessionIds.add(sessionId)
        modelAcc.stepKeys.add(stepKey)
      }

      const providerKey = `${session.source}\u0000${event.provider}`
      const providerAcc = providerAccumulators.get(providerKey)
      if (providerAcc === undefined) {
        providerAccumulators.set(providerKey, {
          provider: event.provider,
          source: session.source,
          tokens: event.tokens,
          cost,
          sessionIds: new Set([sessionId]),
          models: new Set([event.model]),
        })
      } else {
        providerAcc.tokens = mergeTokenBuckets(providerAcc.tokens, event.tokens)
        providerAcc.cost = mergeCostBreakdowns(providerAcc.cost, cost)
        providerAcc.sessionIds.add(sessionId)
        providerAcc.models.add(event.model)
      }

      const workspaceAcc = workspaceAccumulators.get(sessionWorkspace)
      if (workspaceAcc === undefined) {
        workspaceAccumulators.set(sessionWorkspace, {
          workspace: sessionWorkspace,
          tokens: event.tokens,
          cost,
          sessionIds: new Set([sessionId]),
        })
      } else {
        workspaceAcc.tokens = mergeTokenBuckets(workspaceAcc.tokens, event.tokens)
        workspaceAcc.cost = mergeCostBreakdowns(workspaceAcc.cost, cost)
        workspaceAcc.sessionIds.add(sessionId)
      }

      const modelTotal = modelTotals.get(event.model)
      if (modelTotal === undefined) {
        modelTotals.set(event.model, { tokens: event.tokens, cost })
      } else {
        modelTotal.tokens = mergeTokenBuckets(modelTotal.tokens, event.tokens)
        modelTotal.cost = mergeCostBreakdowns(modelTotal.cost, cost)
      }
    }

    sessionRows.push({
      sessionId,
      title: session.title,
      ...(session.workspace === undefined ? {} : { workspace: session.workspace }),
      source: session.source,
      canOpenInDsh: session.canOpenInDsh,
      providers: [...sessionProviders].sort(),
      models: [...sessionModels].sort(),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      turns: sessionTurnKeys.size,
      steps: sessionStepKeys.size,
      tokens: sessionTokens,
      cost: sessionCost,
      cacheHitRate: computeCacheHitRate(sessionTokens),
    })
  }

  const series: UsageTimeBucket[] = ordered.map(bucket => ({
    bucketKey: bucket.bucketKey,
    label: bucket.label,
    timestampMs: bucket.timestampMs,
    tokens: bucket.tokens,
    cost: bucket.cost,
    cacheHitRate: computeCacheHitRate(bucket.tokens),
    turns: bucket.turnKeys.size,
  }))

  const byModel: UsageModelRow[] = [...modelAccumulators.values()].map(acc => ({
    model: acc.model,
    provider: acc.provider,
    source: acc.source,
    tokens: acc.tokens,
    cost: acc.cost,
    cacheHitRate: computeCacheHitRate(acc.tokens),
    sessionCount: acc.sessionIds.size,
    stepCount: acc.stepKeys.size,
    ...(acc.price === undefined ? {} : { priceApplied: acc.price }),
    missingPrice: acc.price === undefined,
  })).sort((left, right) => compareCostThenTokens(left, right)
    || left.model.localeCompare(right.model)
    || left.provider.localeCompare(right.provider))

  const byProvider: UsageProviderRow[] = [...providerAccumulators.values()].map(acc => ({
    provider: acc.provider,
    label: providerLabel(acc.provider),
    source: acc.source,
    tokens: acc.tokens,
    cost: acc.cost,
    cacheHitRate: computeCacheHitRate(acc.tokens),
    sessionCount: acc.sessionIds.size,
    modelCount: acc.models.size,
  })).sort((left, right) => compareCostThenTokens(left, right)
    || left.provider.localeCompare(right.provider)
    || left.source.localeCompare(right.source))

  const byWorkspace: UsageWorkspaceRow[] = [...workspaceAccumulators.values()].map(acc => ({
    workspace: acc.workspace,
    label: acc.workspace.length > 0 ? acc.workspace : 'No workspace',
    tokens: acc.tokens,
    cost: acc.cost,
    cacheHitRate: computeCacheHitRate(acc.tokens),
    sessionCount: acc.sessionIds.size,
  })).sort((left, right) => compareCostThenTokens(left, right)
    || left.workspace.localeCompare(right.workspace))

  sessionRows.sort((left, right) => right.updatedAt - left.updatedAt || left.sessionId.localeCompare(right.sessionId))

  let topModel: string | undefined
  let topModelTokens = -1
  let topModelCost = -1
  for (const [model, totals] of modelTotals) {
    if (totals.tokens.totalTokens > topModelTokens
      || (totals.tokens.totalTokens === topModelTokens && totals.cost.totalCostUsd > topModelCost)
      || (totals.tokens.totalTokens === topModelTokens && totals.cost.totalCostUsd === topModelCost
        && topModel !== undefined && model.localeCompare(topModel) < 0)) {
      topModel = model
      topModelTokens = totals.tokens.totalTokens
      topModelCost = totals.cost.totalCostUsd
    }
  }

  const rate = pricing.usdToCnyRate !== undefined && Number.isFinite(pricing.usdToCnyRate) && pricing.usdToCnyRate > 0
    ? pricing.usdToCnyRate
    : DEFAULT_USD_TO_CNY_RATE
  return {
    generatedAt: nowMs,
    range: window.range,
    granularity: window.granularity,
    currency: pricing.currency ?? 'USD',
    usdToCnyRate: rate,
    kpi: {
      tokens: totalTokens,
      cost: totalCost,
      cacheHitRate: computeCacheHitRate(totalTokens),
      sessionCount: sessionRows.length,
      turnCount: turnKeys.size,
      stepCount: stepKeys.size,
      avgTokensPerSecond: decodeDurationMs > 0 ? decodeTokens / (decodeDurationMs / 1000) : null,
      ...(topModel === undefined ? {} : { topModel }),
    },
    series,
    byModel,
    byProvider,
    byWorkspace,
    sessions: sessionRows,
    availableSources: sourceAvailability,
    availableProviders: [...availableProviders].sort(),
    availableModels: [...availableModels].sort(),
    availableWorkspaces: [...availableWorkspaces].sort(),
  }
}
