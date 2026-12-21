/**
 * Pure, client-safe model pricing vocabulary and arithmetic. This module has
 * zero Node dependencies so browser plugins can import it from the `./pricing`
 * subpath alongside the shared types.
 * @module @deepseek-ai/dsh-usage-analytics/pricing
 */

import type { CostBreakdown, ModelPriceEntry, TokenBuckets, UsageCurrency } from './types.ts'

/** Default USD to CNY exchange rate used until the user overrides it. */
export const DEFAULT_USD_TO_CNY_RATE = 7.25

/** Build one built-in catalog entry. */
function builtin(
  modelPattern: string,
  inputPerMillion: number,
  outputPerMillion: number,
  cacheReadPerMillion: number,
  cacheWritePerMillion: number,
): ModelPriceEntry {
  return {
    modelPattern,
    inputPerMillion,
    outputPerMillion,
    cacheReadPerMillion,
    cacheWritePerMillion,
    source: 'builtin',
  }
}

/**
 * Built-in pricing table in USD per one million tokens. Values are defaults
 * only; LiteLLM synchronization and custom overrides take precedence at
 * resolution time.
 */
export const DEFAULT_BUILTIN_PRICING: readonly ModelPriceEntry[] = [
  // DeepSeek
  builtin('deepseek-chat', 0.28, 0.42, 0.028, 0.28),
  builtin('deepseek-reasoner', 0.28, 0.42, 0.028, 0.28),
  builtin('deepseek-v3', 0.28, 0.42, 0.028, 0.28),
  builtin('deepseek-r1', 0.55, 2.19, 0.14, 0.55),
  // Anthropic Claude
  builtin('claude-opus-4-6', 15, 75, 1.5, 18.75),
  builtin('claude-opus-4-5', 15, 75, 1.5, 18.75),
  builtin('claude-opus-4-1', 15, 75, 1.5, 18.75),
  builtin('claude-opus-4', 15, 75, 1.5, 18.75),
  builtin('claude-sonnet-4-6', 3, 15, 0.3, 3.75),
  builtin('claude-sonnet-4-5', 3, 15, 0.3, 3.75),
  builtin('claude-sonnet-4', 3, 15, 0.3, 3.75),
  builtin('claude-3-7-sonnet', 3, 15, 0.3, 3.75),
  builtin('claude-3-5-sonnet', 3, 15, 0.3, 3.75),
  builtin('claude-haiku-4-5', 1, 5, 0.1, 1.25),
  builtin('claude-3-5-haiku', 0.8, 4, 0.08, 1),
  // OpenAI / Codex
  builtin('gpt-5.4', 2.5, 15, 0.25, 2.5),
  builtin('gpt-5.3-codex', 1.75, 14, 0.175, 1.75),
  builtin('gpt-5.2-codex', 1.75, 14, 0.175, 1.75),
  builtin('gpt-5.2', 1.75, 14, 0.175, 1.75),
  builtin('gpt-5.1-codex', 1.25, 10, 0.125, 1.25),
  builtin('gpt-5', 1.25, 10, 0.125, 1.25),
  builtin('gpt-5-mini', 0.25, 2, 0.025, 0.25),
  builtin('gpt-4.1', 2, 8, 0.5, 2),
  builtin('gpt-4.1-mini', 0.4, 1.6, 0.1, 0.4),
  builtin('gpt-4o', 2.5, 10, 1.25, 2.5),
  builtin('gpt-4o-mini', 0.15, 0.6, 0.075, 0.15),
  builtin('o3', 2, 8, 0.5, 2),
  builtin('o4-mini', 1.1, 4.4, 0.275, 1.1),
  // Google Gemini
  builtin('gemini-3.1-pro', 2, 12, 0.2, 2),
  builtin('gemini-3-pro', 2, 12, 0.2, 2),
  builtin('gemini-3-flash', 0.5, 3, 0.05, 0.5),
  builtin('gemini-2.5-pro', 1.25, 10, 0.125, 1.25),
  builtin('gemini-2.5-flash', 0.3, 2.5, 0.03, 0.3),
  builtin('gemini-2.5-flash-lite', 0.1, 0.4, 0.01, 0.1),
  // Other popular coding models
  builtin('kimi-k2', 0.6, 2.5, 0.15, 0.6),
  builtin('qwen3-coder', 0.3, 1.2, 0.06, 0.3),
  builtin('glm-4.7', 0.5, 2, 0.1, 0.5),
]

const KNOWN_PROVIDER_PREFIXES: ReadonlySet<string> = new Set([
  'anthropic', 'openai', 'google', 'gemini', 'deepseek', 'openrouter', 'azure', 'bedrock',
  'vertex', 'vertex_ai', 'vertexai', 'together', 'groq', 'mistral', 'meta', 'xai', 'qwen',
  'moonshot', 'zhipu', 'ollama', 'litellm', 'fireworks', 'perplexity', 'cohere', 'ai21',
  'amazon', 'aws', 'models', 'openai-compatible',
])

const TRAILING_DATE_SUFFIX = /-(?:19|20)\d{2}-?\d{2}-?\d{2}(?:-v\d+(?:-\d+)?)?$/u

/**
 * Normalize one model id for catalog matching: lowercase, trim, strip known
 * provider prefixes and routing tags, and strip trailing date and `:latest`
 * suffixes.
 * @param raw - model id as reported by a provider or log file.
 * @returns the normalized lookup id.
 */
export function normalizeModelId(raw: string): string {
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
      if (KNOWN_PROVIDER_PREFIXES.has(prefix) || prefix.startsWith('harness:')) {
        model = model.slice(slash + 1)
        continue
      }
    }
    break
  }
  const atIndex = model.indexOf('@')
  if (atIndex > 0) model = model.slice(0, atIndex)
  if (model.endsWith(':latest')) model = model.slice(0, -':latest'.length)
  model = model.replace(TRAILING_DATE_SUFFIX, '')
  return model
}

function lookupRecordEntries(record: Readonly<Record<string, ModelPriceEntry>>): ReadonlyArray<{
  readonly key: string
  readonly entry: ModelPriceEntry
}> {
  return Object.entries(record).map(([key, entry]) => ({ key, entry }))
}

/** Resolve one price entry within a single source: exact, normalized exact, then longest prefix. */
function resolveInSource(
  normalized: string,
  exactMatch: ModelPriceEntry | undefined,
  entries: ReadonlyArray<{ readonly key: string; readonly entry: ModelPriceEntry }>,
): ModelPriceEntry | undefined {
  if (exactMatch !== undefined) return exactMatch
  let best: ModelPriceEntry | undefined
  let bestLength = -1
  for (const { key, entry } of entries) {
    const pattern = normalizeModelId(key.length > 0 ? key : entry.modelPattern)
    if (pattern.length === 0) continue
    if (normalized !== pattern && !normalized.startsWith(pattern)) continue
    if (pattern.length > bestLength) {
      best = entry
      bestLength = pattern.length
    }
  }
  return best
}

/**
 * Resolve the effective price entry for one model id. Priority is custom
 * overrides, then LiteLLM entries, then the built-in table; within each layer
 * matching tries an exact key, a normalized exact key, and finally the longest
 * normalized prefix.
 * @param model - model id as reported by usage data.
 * @param catalog - layered price catalog entries.
 * @param catalog.customOverrides - user-defined overrides keyed by model pattern.
 * @param catalog.litellmEntries - synchronized LiteLLM entries keyed by model pattern.
 * @param catalog.builtinEntries - built-in entries; defaults to {@link DEFAULT_BUILTIN_PRICING}.
 * @returns the resolved entry, or undefined when no layer matches.
 */
export function resolveModelPrice(
  model: string,
  catalog: {
    readonly customOverrides?: Readonly<Record<string, ModelPriceEntry>>
    readonly litellmEntries?: Readonly<Record<string, ModelPriceEntry>>
    readonly builtinEntries?: readonly ModelPriceEntry[]
  },
): ModelPriceEntry | undefined {
  const normalized = normalizeModelId(model)
  if (normalized.length === 0) return undefined
  const custom = catalog.customOverrides
  if (custom !== undefined) {
    const exact = custom[model] ?? custom[normalized]
    const resolved = resolveInSource(normalized, exact, lookupRecordEntries(custom))
    if (resolved !== undefined) return resolved
  }
  const litellm = catalog.litellmEntries
  if (litellm !== undefined) {
    const exact = litellm[model] ?? litellm[normalized]
    const resolved = resolveInSource(normalized, exact, lookupRecordEntries(litellm))
    if (resolved !== undefined) return resolved
  }
  const builtinEntries = catalog.builtinEntries ?? DEFAULT_BUILTIN_PRICING
  const exactBuiltin = builtinEntries.find((entry) => {
    const pattern = normalizeModelId(entry.modelPattern)
    return entry.modelPattern === model || pattern === normalized
  })
  return resolveInSource(
    normalized,
    exactBuiltin,
    builtinEntries.map(entry => ({ key: entry.modelPattern, entry })),
  )
}

/**
 * Create an empty token-bucket record.
 * @returns zero buckets with a zero total.
 */
export function emptyTokenBuckets(): TokenBuckets {
  return {
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  }
}

/**
 * Build disjoint token buckets from their component counts.
 * @param uncachedInputTokens - uncached input tokens.
 * @param cacheReadTokens - cache-read input tokens.
 * @param cacheWriteTokens - cache-write input tokens.
 * @param outputTokens - output tokens including reasoning tokens.
 * @param reasoningTokens - reasoning subset of output tokens.
 * @returns the bucket record with `totalTokens` derived from the disjoint parts.
 */
export function makeTokenBuckets(
  uncachedInputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  outputTokens: number,
  reasoningTokens = 0,
): TokenBuckets {
  return {
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: uncachedInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
  }
}

/**
 * Sum two token-bucket records.
 * @param left - first bucket record.
 * @param right - second bucket record.
 * @returns the component-wise sum.
 */
export function mergeTokenBuckets(left: TokenBuckets, right: TokenBuckets): TokenBuckets {
  return makeTokenBuckets(
    left.uncachedInputTokens + right.uncachedInputTokens,
    left.cacheReadTokens + right.cacheReadTokens,
    left.cacheWriteTokens + right.cacheWriteTokens,
    left.outputTokens + right.outputTokens,
    left.reasoningTokens + right.reasoningTokens,
  )
}

/**
 * Create an empty cost breakdown.
 * @returns zero costs and zero unpriced tokens.
 */
export function emptyCostBreakdown(): CostBreakdown {
  return {
    inputCostUsd: 0,
    cacheReadCostUsd: 0,
    cacheWriteCostUsd: 0,
    outputCostUsd: 0,
    totalCostUsd: 0,
    cacheSavingsUsd: 0,
    unpricedTokens: 0,
  }
}

/**
 * Sum two cost breakdowns.
 * @param left - first cost breakdown.
 * @param right - second cost breakdown.
 * @returns the component-wise sum with `totalCostUsd` equal to the sum of the four cost parts.
 */
export function mergeCostBreakdowns(left: CostBreakdown, right: CostBreakdown): CostBreakdown {
  const inputCostUsd = left.inputCostUsd + right.inputCostUsd
  const cacheReadCostUsd = left.cacheReadCostUsd + right.cacheReadCostUsd
  const cacheWriteCostUsd = left.cacheWriteCostUsd + right.cacheWriteCostUsd
  const outputCostUsd = left.outputCostUsd + right.outputCostUsd
  return {
    inputCostUsd,
    cacheReadCostUsd,
    cacheWriteCostUsd,
    outputCostUsd,
    totalCostUsd: inputCostUsd + cacheReadCostUsd + cacheWriteCostUsd + outputCostUsd,
    cacheSavingsUsd: left.cacheSavingsUsd + right.cacheSavingsUsd,
    unpricedTokens: left.unpricedTokens + right.unpricedTokens,
  }
}

/**
 * Compute prompt cache hit rate as cache-read tokens divided by all prompt-side
 * tokens (uncached input + cache read + cache write).
 * @param tokens - token buckets to measure.
 * @returns a ratio from 0 through 1, or null when prompt tokens are zero.
 */
export function computeCacheHitRate(tokens: TokenBuckets): number | null {
  const promptTokens = tokens.uncachedInputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens
  if (promptTokens <= 0) return null
  return tokens.cacheReadTokens / promptTokens
}

/**
 * Calculate the USD cost breakdown for one token sample.
 * @param tokens - disjoint token buckets.
 * @param price - resolved price entry, or undefined when unpriced.
 * @returns the USD cost breakdown; an unpriced sample reports all zero costs and counts its total tokens as unpriced.
 */
export function calculateCost(tokens: TokenBuckets, price: ModelPriceEntry | undefined): CostBreakdown {
  if (price === undefined) {
    return {
      inputCostUsd: 0,
      cacheReadCostUsd: 0,
      cacheWriteCostUsd: 0,
      outputCostUsd: 0,
      totalCostUsd: 0,
      cacheSavingsUsd: 0,
      unpricedTokens: tokens.totalTokens,
    }
  }
  const inputCostUsd = (tokens.uncachedInputTokens * price.inputPerMillion) / 1_000_000
  const cacheReadCostUsd = (tokens.cacheReadTokens * price.cacheReadPerMillion) / 1_000_000
  const cacheWriteCostUsd = (tokens.cacheWriteTokens * price.cacheWritePerMillion) / 1_000_000
  const outputCostUsd = (tokens.outputTokens * price.outputPerMillion) / 1_000_000
  const cacheSavingsUsd = (tokens.cacheReadTokens * Math.max(0, price.inputPerMillion - price.cacheReadPerMillion)) / 1_000_000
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
 * Format a USD amount in the selected currency with a leading symbol.
 * @param amountUsd - amount in USD.
 * @param currency - target display currency.
 * @param usdToCnyRate - CNY per USD exchange rate used when converting to CNY.
 * @returns a currency-prefixed string with two decimals, or four decimals for tiny non-zero amounts.
 */
export function formatCurrency(
  amountUsd: number,
  currency: UsageCurrency,
  usdToCnyRate: number = DEFAULT_USD_TO_CNY_RATE,
): string {
  const symbol = currency === 'CNY' ? '¥' : '$'
  if (!Number.isFinite(amountUsd)) return `${symbol}0.00`
  const value = currency === 'CNY' ? amountUsd * usdToCnyRate : amountUsd
  if (!Number.isFinite(value)) return `${symbol}0.00`
  const absolute = Math.abs(value)
  const digits = absolute !== 0 && absolute < 0.01 ? 4 : 2
  return `${value < 0 ? '-' : ''}${symbol}${absolute.toFixed(digits)}`
}
