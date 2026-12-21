import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_BUILTIN_PRICING,
  DEFAULT_USD_TO_CNY_RATE,
  calculateCost,
  computeCacheHitRate,
  emptyCostBreakdown,
  emptyTokenBuckets,
  formatCurrency,
  makeTokenBuckets,
  mergeCostBreakdowns,
  mergeTokenBuckets,
  normalizeModelId,
  resolveModelPrice,
} from '../src/pricing.ts'
import type { ModelPriceEntry } from '../src/types.ts'
import { fetchLiteLlmPricing, parseLiteLlmPricingJson } from '../src/litellm-sync.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

const customEntry = (modelPattern: string, inputPerMillion: number): ModelPriceEntry => ({
  modelPattern,
  inputPerMillion,
  outputPerMillion: inputPerMillion * 2,
  cacheReadPerMillion: inputPerMillion / 10,
  cacheWritePerMillion: inputPerMillion,
  source: 'custom',
})

describe('built-in pricing catalog', () => {
  it('covers the documented models with per-million USD prices', () => {
    expect(DEFAULT_BUILTIN_PRICING.length).toBeGreaterThanOrEqual(37)
    const byPattern = new Map(DEFAULT_BUILTIN_PRICING.map(entry => [entry.modelPattern, entry]))
    expect(byPattern.get('deepseek-chat')).toMatchObject({
      inputPerMillion: 0.28, outputPerMillion: 0.42, cacheReadPerMillion: 0.028, cacheWritePerMillion: 0.28, source: 'builtin',
    })
    expect(byPattern.get('claude-opus-4-6')).toMatchObject({
      inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75,
    })
    expect(byPattern.get('claude-sonnet-4-5')).toMatchObject({
      inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75,
    })
    expect(byPattern.get('claude-3-7-sonnet')).toMatchObject({
      inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75,
    })
    expect(byPattern.get('gpt-5.2-codex')).toMatchObject({
      inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheWritePerMillion: 1.75,
    })
    expect(byPattern.get('gemini-2.5-flash-lite')).toMatchObject({
      inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.01, cacheWritePerMillion: 0.1,
    })
    expect(byPattern.get('glm-4.7')).toMatchObject({
      inputPerMillion: 0.5, outputPerMillion: 2, cacheReadPerMillion: 0.1, cacheWritePerMillion: 0.5,
    })
  })
})

describe('normalizeModelId', () => {
  it('strips provider prefixes, routing tags, dates, and :latest', () => {
    expect(normalizeModelId('  Anthropic/Claude-Sonnet-4-5-20250929  ')).toBe('claude-sonnet-4-5')
    expect(normalizeModelId('openai/gpt-4o-2024-08-06')).toBe('gpt-4o')
    expect(normalizeModelId('google/gemini-2.5-pro')).toBe('gemini-2.5-pro')
    expect(normalizeModelId('deepseek/deepseek-chat')).toBe('deepseek-chat')
    expect(normalizeModelId('harness:claude/claude-opus-4-6')).toBe('claude-opus-4-6')
    expect(normalizeModelId('openrouter/anthropic/claude-3-5-sonnet')).toBe('claude-3-5-sonnet')
    expect(normalizeModelId('gpt-5.2-codex:latest')).toBe('gpt-5.2-codex')
    expect(normalizeModelId('models/gemini-3-flash@vertex')).toBe('gemini-3-flash')
    expect(normalizeModelId('claude-opus-4-20250514')).toBe('claude-opus-4')
  })
})

describe('resolveModelPrice', () => {
  it('resolves built-in entries via exact, normalized, and longest-prefix matching', () => {
    expect(resolveModelPrice('claude-sonnet-4-5', {})?.modelPattern).toBe('claude-sonnet-4-5')
    expect(resolveModelPrice('anthropic/claude-sonnet-4-5-20250929', {})?.modelPattern).toBe('claude-sonnet-4-5')
    expect(resolveModelPrice('deepseek-chat', {})?.modelPattern).toBe('deepseek-chat')
    expect(resolveModelPrice('gpt-5.2-codex', {})?.modelPattern).toBe('gpt-5.2-codex')
    expect(resolveModelPrice('claude-3-5-sonnet', {})?.modelPattern).toBe('claude-3-5-sonnet')
    expect(resolveModelPrice('unknown-model-xyz', {})).toBeUndefined()
    expect(resolveModelPrice('', {})).toBeUndefined()
  })

  it('uses longest prefix precedence for derived model names', () => {
    const resolved = resolveModelPrice('claude-sonnet-4-5-thinking', {})
    expect(resolved?.modelPattern).toBe('claude-sonnet-4-5')
  })

  it('prioritizes custom overrides over LiteLLM and built-in entries', () => {
    const litellm: Record<string, ModelPriceEntry> = {
      'deepseek-chat': {
        modelPattern: 'deepseek-chat',
        inputPerMillion: 9,
        outputPerMillion: 9,
        cacheReadPerMillion: 9,
        cacheWritePerMillion: 9,
        source: 'litellm',
      },
    }
    const custom = { 'deepseek-chat': customEntry('deepseek-chat', 20) }
    expect(resolveModelPrice('deepseek-chat', { customOverrides: custom, litellmEntries: litellm })?.inputPerMillion).toBe(20)
    expect(resolveModelPrice('deepseek-chat', { litellmEntries: litellm })?.source).toBe('litellm')
    const normalizedCustom = { 'deepseek/DeepSeek-Chat': customEntry('deepseek/DeepSeek-Chat', 30) }
    expect(resolveModelPrice('deepseek-chat', { customOverrides: normalizedCustom })?.inputPerMillion).toBe(30)
  })

  it('matches custom overrides by longest normalized prefix', () => {
    const custom = {
      'claude-sonnet': customEntry('claude-sonnet', 5),
      'claude-sonnet-4': customEntry('claude-sonnet-4', 7),
    }
    expect(resolveModelPrice('claude-sonnet-4-5', { customOverrides: custom })?.inputPerMillion).toBe(7)
    expect(resolveModelPrice('claude-sonnet-3-7', { customOverrides: custom })?.inputPerMillion).toBe(5)
  })
})

describe('token and cost arithmetic', () => {
  it('merges token buckets and derives totalTokens from disjoint parts', () => {
    const left = makeTokenBuckets(100, 20, 10, 50, 5)
    const right = makeTokenBuckets(200, 30, 0, 40, 3)
    expect(mergeTokenBuckets(left, right)).toEqual({
      uncachedInputTokens: 300,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      outputTokens: 90,
      reasoningTokens: 8,
      totalTokens: 450,
    })
  })

  it('computes cache hit rate and handles zero prompt tokens', () => {
    expect(computeCacheHitRate(makeTokenBuckets(100, 300, 0, 10))).toBe(0.75)
    expect(computeCacheHitRate(makeTokenBuckets(0, 0, 0, 10))).toBeNull()
    expect(computeCacheHitRate(emptyTokenBuckets())).toBeNull()
  })

  it('calculates per-bucket costs and cache savings in USD', () => {
    const tokens = makeTokenBuckets(1_000_000, 2_000_000, 500_000, 1_000_000, 200_000)
    const price = customEntry('demo', 3)
    const cost = calculateCost(tokens, price)
    expect(cost.inputCostUsd).toBeCloseTo(3, 9)
    expect(cost.cacheReadCostUsd).toBeCloseTo(0.6, 9)
    expect(cost.cacheWriteCostUsd).toBeCloseTo(1.5, 9)
    expect(cost.outputCostUsd).toBeCloseTo(6, 9)
    expect(cost.totalCostUsd).toBeCloseTo(11.1, 9)
    expect(cost.cacheSavingsUsd).toBeCloseTo(5.4, 9)
    expect(cost.unpricedTokens).toBe(0)
  })

  it('reports zero costs and all tokens as unpriced when no price matches', () => {
    const tokens = makeTokenBuckets(10, 20, 5, 7, 2)
    expect(calculateCost(tokens, undefined)).toEqual({
      inputCostUsd: 0,
      cacheReadCostUsd: 0,
      cacheWriteCostUsd: 0,
      outputCostUsd: 0,
      totalCostUsd: 0,
      cacheSavingsUsd: 0,
      unpricedTokens: 42,
    })
  })

  it('merges cost breakdowns component-wise', () => {
    const left = calculateCost(makeTokenBuckets(1_000, 2_000, 0, 3_000), customEntry('a', 1))
    const right = calculateCost(makeTokenBuckets(4_000, 0, 1_000, 5_000), customEntry('b', 2))
    const merged = mergeCostBreakdowns(left, right)
    expect(merged.inputCostUsd).toBeCloseTo(left.inputCostUsd + right.inputCostUsd, 12)
    expect(merged.cacheReadCostUsd).toBeCloseTo(left.cacheReadCostUsd + right.cacheReadCostUsd, 12)
    expect(merged.cacheWriteCostUsd).toBeCloseTo(left.cacheWriteCostUsd + right.cacheWriteCostUsd, 12)
    expect(merged.outputCostUsd).toBeCloseTo(left.outputCostUsd + right.outputCostUsd, 12)
    expect(merged.totalCostUsd).toBeCloseTo(left.totalCostUsd + right.totalCostUsd, 12)
    expect(merged.cacheSavingsUsd).toBeCloseTo(left.cacheSavingsUsd + right.cacheSavingsUsd, 12)
    expect(merged.unpricedTokens).toBe(left.unpricedTokens + right.unpricedTokens)
    expect(emptyCostBreakdown().totalCostUsd).toBe(0)
    expect(mergeCostBreakdowns(emptyCostBreakdown(), emptyCostBreakdown()).unpricedTokens).toBe(0)
  })

  it('formats USD and CNY values', () => {
    expect(DEFAULT_USD_TO_CNY_RATE).toBe(7.25)
    expect(formatCurrency(1.2345, 'USD')).toBe('$1.23')
    expect(formatCurrency(0.0012, 'USD')).toBe('$0.0012')
    expect(formatCurrency(2, 'CNY', 7.25)).toBe('¥14.50')
    expect(formatCurrency(Number.NaN, 'USD')).toBe('$0.00')
  })
})

describe('LiteLLM pricing parsing and download', () => {
  it('parses chat and responses entries and ignores invalid or unsupported ones', () => {
    const parsed = parseLiteLlmPricingJson({
      sample_spec: {
        input_cost_per_token: 0.01,
        output_cost_per_token: 0.02,
        mode: 'chat',
      },
      'gpt-demo': {
        input_cost_per_token: 0.000003,
        output_cost_per_token: 0.000015,
        cache_read_input_token_cost: 0.0000003,
        cache_creation_input_token_cost: 0.00000375,
        max_input_tokens: 200_000,
        mode: 'chat',
      },
      'gpt-responses': {
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        mode: 'responses',
      },
      'gpt-implicit-chat': {
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
      },
      'embedding-model': {
        input_cost_per_token: 0.0000001,
        output_cost_per_token: 0,
        mode: 'embedding',
      },
      'negative-price': {
        input_cost_per_token: -1,
        output_cost_per_token: 0.1,
        mode: 'chat',
      },
      'nonfinite-price': {
        input_cost_per_token: Number.NaN,
        output_cost_per_token: 0.1,
        mode: 'chat',
      },
      'bad-cache': {
        input_cost_per_token: 0.1,
        output_cost_per_token: 0.1,
        cache_read_input_token_cost: -0.1,
        mode: 'chat',
      },
      'missing-output': {
        input_cost_per_token: 0.1,
        mode: 'chat',
      },
    }, 1_700_000_000_000)

    expect(Object.keys(parsed).sort()).toEqual(['gpt-demo', 'gpt-implicit-chat', 'gpt-responses'])
    expect(parsed['gpt-demo']).toEqual({
      modelPattern: 'gpt-demo',
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
      contextWindow: 200_000,
      source: 'litellm',
      updatedAt: 1_700_000_000_000,
    })
    expect(parsed['gpt-responses']).toMatchObject({
      inputPerMillion: 1,
      outputPerMillion: 2,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
      source: 'litellm',
    })
    expect(parsed['gpt-implicit-chat']?.contextWindow).toBeUndefined()
    expect(parseLiteLlmPricingJson(null, 1)).toEqual({})
    expect(parseLiteLlmPricingJson([], 1)).toEqual({})
  })

  it('downloads a snapshot and surfaces HTTP failures', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        'gpt-fetched': {
          input_cost_per_token: 0.000002,
          output_cost_per_token: 0.000004,
          mode: 'chat',
        },
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const entries = await fetchLiteLlmPricing('https://pricing.example/feed.json', 5_000)
    expect(fetchMock).toHaveBeenCalledWith('https://pricing.example/feed.json', expect.any(Object))
    expect(entries['gpt-fetched']?.inputPerMillion).toBe(2)
    expect(entries['gpt-fetched']?.source).toBe('litellm')
    expect(entries['gpt-fetched']?.updatedAt).toBeTypeOf('number')

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, statusText: 'Unavailable' })))
    await expect(fetchLiteLlmPricing('https://pricing.example/feed.json', 5_000)).rejects.toThrow(/HTTP 503/)
  })
})
