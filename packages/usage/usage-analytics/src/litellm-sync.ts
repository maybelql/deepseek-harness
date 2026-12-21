/**
 * LiteLLM public pricing feed download and pure JSON parser. The parser stays
 * independent of network access so the service and unit tests share one
 * interpretation of the upstream schema.
 * @module @deepseek-ai/dsh-usage-analytics/litellm-sync
 */

import type { ModelPriceEntry } from './types.ts'

/** Upstream LiteLLM pricing snapshot URL. */
export const DEFAULT_LITELLM_PRICING_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Parse the LiteLLM `model_prices_and_context_window.json` payload into price
 * entries in USD per one million tokens.
 * @param raw - parsed JSON payload from the LiteLLM feed.
 * @param syncedAt - synchronization timestamp stamped onto every entry.
 * @returns accepted model entries keyed by upstream model name.
 */
export function parseLiteLlmPricingJson(raw: unknown, syncedAt: number): Record<string, ModelPriceEntry> {
  const entries: Record<string, ModelPriceEntry> = {}
  if (!isRecord(raw)) return entries
  for (const [modelPattern, candidate] of Object.entries(raw)) {
    if (modelPattern === 'sample_spec' || modelPattern.trim().length === 0) continue
    if (!isRecord(candidate)) continue
    const mode = candidate.mode
    if (mode !== undefined && mode !== 'chat' && mode !== 'responses') continue
    const input = finiteNonNegative(candidate.input_cost_per_token)
    const output = finiteNonNegative(candidate.output_cost_per_token)
    if (input === undefined || output === undefined) continue
    let cacheRead = 0
    if (candidate.cache_read_input_token_cost !== undefined) {
      const parsed = finiteNonNegative(candidate.cache_read_input_token_cost)
      if (parsed === undefined) continue
      cacheRead = parsed
    }
    let cacheWrite = 0
    if (candidate.cache_creation_input_token_cost !== undefined) {
      const parsed = finiteNonNegative(candidate.cache_creation_input_token_cost)
      if (parsed === undefined) continue
      cacheWrite = parsed
    }
    let contextWindow: number | undefined
    if (typeof candidate.max_input_tokens === 'number'
      && Number.isFinite(candidate.max_input_tokens)
      && candidate.max_input_tokens > 0) {
      contextWindow = candidate.max_input_tokens
    }
    entries[modelPattern] = {
      modelPattern,
      inputPerMillion: input * 1_000_000,
      outputPerMillion: output * 1_000_000,
      cacheReadPerMillion: cacheRead * 1_000_000,
      cacheWritePerMillion: cacheWrite * 1_000_000,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      source: 'litellm',
      updatedAt: syncedAt,
    }
  }
  return entries
}

/**
 * Download and parse the LiteLLM pricing feed.
 * @param url - pricing JSON URL.
 * @param timeoutMs - abort deadline in milliseconds.
 * @returns parsed entries stamped with the completion time.
 * @throws when the response is not successful or the payload cannot be parsed as JSON.
 */
export async function fetchLiteLlmPricing(url: string, timeoutMs: number): Promise<Record<string, ModelPriceEntry>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) {
    throw new Error(`LiteLLM pricing sync failed: HTTP ${response.status} ${response.statusText}`.trim())
  }
  const raw: unknown = await response.json()
  return parseLiteLlmPricingJson(raw, Date.now())
}
