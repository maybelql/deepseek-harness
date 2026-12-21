/**
 * Reactive pricing snapshot for Chat usage dialogs: hydrates currency, FX rate,
 * and the Host's effective pricing catalog (custom overrides + LiteLLM +
 * built-in defaults) from `ctx.remote.usageAnalytics.getPricing()`.
 *
 * Uses only type-only imports from `@deepseek-ai/dsh-api-remotes/client` so
 * `ui-chat` stays strictly compliant with `dsh-client-bundle-purity`.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CostBreakdown, ModelPriceEntry, UsageCurrency } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

/** Live client-side pricing state consumed by Chat turn and session usage dialogs. */
export interface ChatPricingSnapshot {
  readonly currency: UsageCurrency
  readonly usdToCnyRate: number
  readonly entries: readonly ModelPriceEntry[]
}

/** Default synchronous pricing state before Remote hydration completes. */
export const DEFAULT_CHAT_PRICING: ChatPricingSnapshot = {
  currency: 'USD',
  usdToCnyRate: 7.25,
  entries: [],
}

const KNOWN_PREFIXES = new Set([
  'anthropic', 'openai', 'google', 'gemini', 'deepseek', 'openrouter', 'azure', 'bedrock',
  'vertex', 'vertex_ai', 'vertexai', 'together', 'groq', 'mistral', 'meta', 'xai', 'qwen',
  'moonshot', 'zhipu', 'ollama', 'litellm', 'fireworks', 'perplexity', 'cohere', 'ai21',
  'amazon', 'aws', 'models', 'openai-compatible',
])

const TRAILING_DATE_RE = /-(?:19|20)\d{2}-?\d{2}-?\d{2}(?:-v\d+(?:-\d+)?)?$/u

/** Normalize a provider/model string for pricing lookup. */
function normalizeModel(raw: string): string {
  let model = raw.trim().toLowerCase()
  while (model.length > 0) {
    const harnessPrefix = /^harness:[^/]+\//u.exec(model)
    if (harnessPrefix !== null) {
      model = model.slice(harnessPrefix[0].length)
      continue
    }
    const slash = model.indexOf('/')
    if (slash > 0) {
      const prefix = model.slice(0, slash)
      if (KNOWN_PREFIXES.has(prefix) || prefix.startsWith('harness:')) {
        model = model.slice(slash + 1)
        continue
      }
    }
    break
  }
  const atIndex = model.indexOf('@')
  if (atIndex > 0) model = model.slice(0, atIndex)
  if (model.endsWith(':latest')) model = model.slice(0, -':latest'.length)
  return model.replace(TRAILING_DATE_RE, '')
}

/** Resolve one model id against the hydrated Host pricing entries (custom > litellm > builtin). */
function resolveEntry(model: string, entries: readonly ModelPriceEntry[]): ModelPriceEntry | undefined {
  if (entries.length === 0) return undefined
  const rawLower = model.trim().toLowerCase()
  const norm = normalizeModel(model)
  const tiers: readonly ModelPriceEntry['source'][] = ['custom', 'litellm', 'builtin']
  for (const tier of tiers) {
    const bucket = entries.filter(entry => entry.source === tier)
    const exact = bucket.find(entry => entry.modelPattern.trim().toLowerCase() === rawLower)
    if (exact !== undefined) return exact
    const normalized = bucket.find(entry => normalizeModel(entry.modelPattern) === norm)
    if (normalized !== undefined) return normalized
    let bestPrefix: ModelPriceEntry | undefined
    let bestLen = 0
    for (const entry of bucket) {
      const candidate = normalizeModel(entry.modelPattern)
      if (candidate !== '' && norm.startsWith(candidate) && candidate.length > bestLen) {
        bestPrefix = entry
        bestLen = candidate.length
      }
    }
    if (bestPrefix !== undefined) return bestPrefix
  }
  return undefined
}

/** Format a USD amount using the active Chat pricing snapshot currency and FX rate. */
export function formatChatCost(amountUsd: number, pricing: ChatPricingSnapshot): string {
  const symbol = pricing.currency === 'CNY' ? '¥' : '$'
  if (!Number.isFinite(amountUsd)) return `${symbol}0.00`
  const value = pricing.currency === 'CNY' ? amountUsd * pricing.usdToCnyRate : amountUsd
  if (!Number.isFinite(value)) return `${symbol}0.00`
  const absolute = Math.abs(value)
  const digits = absolute !== 0 && absolute < 0.01 ? 4 : 2
  return `${value < 0 ? '-' : ''}${symbol}${absolute.toFixed(digits)}`
}

/** Resolve and price one token sample for a given model id under the active pricing snapshot. */
export function priceChatTokens(
  model: string | undefined,
  buckets: {
    readonly uncachedInputTokens: number
    readonly cacheReadTokens: number
    readonly cacheWriteTokens: number
    readonly outputTokens: number
    readonly reasoningTokens?: number
  },
  pricing: ChatPricingSnapshot,
): CostBreakdown | null {
  if (model === undefined || model.trim() === '') return null
  const price = resolveEntry(model, pricing.entries)
  if (price === undefined) return null
  const inputCostUsd = (buckets.uncachedInputTokens * price.inputPerMillion) / 1_000_000
  const cacheReadCostUsd = (buckets.cacheReadTokens * price.cacheReadPerMillion) / 1_000_000
  const cacheWriteCostUsd = (buckets.cacheWriteTokens * price.cacheWritePerMillion) / 1_000_000
  const outputCostUsd = (buckets.outputTokens * price.outputPerMillion) / 1_000_000
  const cacheSavingsUsd = (buckets.cacheReadTokens * Math.max(0, price.inputPerMillion - price.cacheReadPerMillion)) / 1_000_000
  return {
    inputCostUsd,
    cacheReadCostUsd,
    cacheWriteCostUsd,
    outputCostUsd,
    totalCostUsd: inputCostUsd + cacheReadCostUsd + cacheWriteCostUsd + outputCostUsd,
    cacheSavingsUsd,
    unpricedTokens: 0,
  }
}

/**
 * Create a lightweight pricing snapshot store that hydrates from
 * `ctx.remote.usageAnalytics.getPricing()` whenever available.
 * @param ctx - Client plugin context.
 * @returns an observable pricing snapshot and a refresh trigger.
 */
export function createChatPricingStore(ctx: Context): {
  readonly store: ObservableSnapshot<ChatPricingSnapshot>
  readonly refresh: () => void
} {
  const store = createSnapshotStore<ChatPricingSnapshot>(DEFAULT_CHAT_PRICING)
  type UsageAnalyticsRemote = Context['remote']['usageAnalytics']
  let activeRemote: UsageAnalyticsRemote | undefined
  let inFlight = false
  const refresh = (): void => {
    if (inFlight) return
    const remote = activeRemote
    if (remote === undefined) return
    inFlight = true
    void remote.getPricing()
      .then((result) => {
        if (!result.ok) return
        store.set({
          currency: result.value.settings.currency,
          usdToCnyRate: result.value.settings.usdToCnyRate,
          entries: result.value.entries,
        })
      })
      .catch(() => {
        // Offline or unauthorized pricing read keeps the previous snapshot.
      })
      .finally(() => {
        inFlight = false
      })
  }
  ctx.inject(['remote.usageAnalytics'], (scope) => {
    activeRemote = scope.remote.usageAnalytics
    refresh()
    return () => {
      activeRemote = undefined
    }
  })
  return { store, refresh }
}
