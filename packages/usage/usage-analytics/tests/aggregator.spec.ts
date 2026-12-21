import { describe, expect, it } from 'vitest'
import { aggregateUsageDashboard } from '../src/aggregator.ts'
import type { ResolvedPricingContext } from '../src/aggregator.ts'
import { calculateCost, makeTokenBuckets } from '../src/pricing.ts'
import type { CollectedSession, CollectedUsageEvent } from '../src/collectors/types.ts'

function at(month: number, day: number, hour: number, minute = 0): number {
  return new Date(2026, month - 1, day, hour, minute, 0, 0).getTime()
}

const NOW = at(1, 15, 12, 0)

function usageEvent(
  timestampMs: number,
  model: string,
  provider: string,
  tokens: CollectedUsageEvent['tokens'],
  turn: number,
  step: number,
  durationMs?: number,
): CollectedUsageEvent {
  return {
    timestampMs,
    model,
    provider,
    tokens,
    turn,
    step,
    ...(durationMs === undefined ? {} : { durationMs }),
  }
}

function makeSessions(): CollectedSession[] {
  return [
    {
      sessionId: 'dsh-1',
      source: 'dsh',
      title: 'DSH one',
      workspace: '/repo/a',
      createdAt: at(1, 13, 8),
      updatedAt: at(1, 15, 11, 5),
      canOpenInDsh: true,
      events: [
        usageEvent(at(1, 15, 10, 15), 'deepseek-chat', 'deepseek', makeTokenBuckets(1000, 2000, 500, 300, 100), 1, 1, 2000),
        usageEvent(at(1, 15, 11, 5), 'deepseek-chat', 'deepseek', makeTokenBuckets(100, 0, 0, 50, 0), 1, 2, 1000),
        usageEvent(at(1, 14, 9, 0), 'claude-sonnet-4-5', 'anthropic', makeTokenBuckets(500, 1000, 0, 200, 0), 2, 1),
      ],
    },
    {
      sessionId: 'claude-1',
      source: 'claude-cli',
      title: 'Claude one',
      workspace: '/repo/b',
      createdAt: at(1, 15, 10, 40),
      updatedAt: at(1, 15, 10, 45),
      canOpenInDsh: false,
      events: [
        usageEvent(at(1, 15, 10, 45), 'claude-sonnet-4-5', 'anthropic', makeTokenBuckets(200, 300, 0, 100, 0), 1, 1),
        usageEvent(at(1, 15, 10, 45), 'mystery-model', 'anthropic', makeTokenBuckets(10, 0, 0, 5, 0), 1, 2),
      ],
    },
    {
      sessionId: 'codex-1',
      source: 'codex-cli',
      title: 'Codex one',
      workspace: '/repo/a',
      createdAt: at(1, 12, 7, 30),
      updatedAt: at(1, 15, 9, 0),
      canOpenInDsh: false,
      events: [
        usageEvent(at(1, 12, 8, 0), 'gpt-5.2-codex', 'openai', makeTokenBuckets(400, 100, 0, 200, 50), 1, 1),
        usageEvent(at(1, 15, 9, 0), 'gpt-5.2-codex', 'openai', makeTokenBuckets(100, 50, 0, 20, 0), 2, 1),
      ],
    },
  ]
}

const DEFAULT_PRICING: ResolvedPricingContext = {}

describe('aggregateUsageDashboard time ranges and series', () => {
  it('builds 24 zero-filled hourly buckets for today and computes KPI and breakdowns', () => {
    const response = aggregateUsageDashboard(makeSessions(), { range: 'today' }, DEFAULT_PRICING, NOW)
    expect(response.generatedAt).toBe(NOW)
    expect(response.range).toBe('today')
    expect(response.granularity).toBe('hour')
    expect(response.currency).toBe('USD')
    expect(response.usdToCnyRate).toBe(7.25)
    expect(response.series).toHaveLength(24)
    expect(response.series[0]).toMatchObject({
      bucketKey: '2026-01-15 00:00',
      label: '00:00',
      timestampMs: at(1, 15, 0),
      turns: 0,
      cacheHitRate: null,
    })
    expect(response.series[0]?.tokens.totalTokens).toBe(0)
    expect(response.series[0]?.cost.totalCostUsd).toBe(0)
    expect(response.series.at(-1)?.bucketKey).toBe('2026-01-15 23:00')

    const morning = response.series.find(bucket => bucket.bucketKey === '2026-01-15 10:00')
    expect(morning?.tokens.totalTokens).toBe(4415)
    expect(morning?.turns).toBe(2)
    expect(response.series.find(bucket => bucket.bucketKey === '2026-01-15 11:00')?.tokens.totalTokens).toBe(150)
    expect(response.series.find(bucket => bucket.bucketKey === '2026-01-15 09:00')?.tokens.totalTokens).toBe(170)

    expect(response.kpi.sessionCount).toBe(3)
    expect(response.kpi.turnCount).toBe(3)
    expect(response.kpi.stepCount).toBe(5)
    expect(response.kpi.tokens.totalTokens).toBe(4735)
    expect(response.kpi.tokens.uncachedInputTokens).toBe(1410)
    expect(response.kpi.tokens.cacheReadTokens).toBe(2350)
    expect(response.kpi.cost.totalCostUsd).toBeCloseTo(0.00330475, 12)
    expect(response.kpi.cost.unpricedTokens).toBe(15)
    expect(response.kpi.cost.cacheSavingsUsd).toBeCloseTo(0.000504 + 0.00081 + 0.00007875, 12)
    expect(response.kpi.cacheHitRate).toBeCloseTo(2350 / 4260, 12)
    expect(response.kpi.avgTokensPerSecond).toBeCloseTo(350 / 3, 12)
    expect(response.kpi.topModel).toBe('deepseek-chat')

    expect(response.byModel.map(row => row.model)).toEqual([
      'claude-sonnet-4-5', 'deepseek-chat', 'gpt-5.2-codex', 'mystery-model',
    ])
    expect(response.byModel[0]).toMatchObject({
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
      source: 'claude-cli',
      sessionCount: 1,
      stepCount: 1,
      missingPrice: false,
    })
    expect(response.byModel[0]?.priceApplied?.modelPattern).toBe('claude-sonnet-4-5')
    expect(response.byModel[1]).toMatchObject({
      model: 'deepseek-chat',
      provider: 'deepseek',
      source: 'dsh',
      sessionCount: 1,
      stepCount: 2,
      missingPrice: false,
    })
    expect(response.byModel[1]?.tokens.totalTokens).toBe(3950)
    expect(response.byModel[3]).toMatchObject({
      model: 'mystery-model',
      missingPrice: true,
      cacheHitRate: 0,
    })
    expect(response.byModel[3]?.priceApplied).toBeUndefined()
    expect(response.byModel[3]?.cost.unpricedTokens).toBe(15)

    expect(response.byProvider.map(row => [row.provider, row.label, row.source, row.modelCount])).toEqual([
      ['anthropic', 'Anthropic', 'claude-cli', 2],
      ['deepseek', 'DeepSeek', 'dsh', 1],
      ['openai', 'OpenAI', 'codex-cli', 1],
    ])
    expect(response.byProvider[0]?.tokens.totalTokens).toBe(615)
    expect(response.byProvider[0]?.cacheHitRate).toBeCloseTo(300 / 510, 12)

    expect(response.byWorkspace.map(row => [row.workspace, row.label, row.sessionCount])).toEqual([
      ['/repo/b', '/repo/b', 1],
      ['/repo/a', '/repo/a', 2],
    ])
    expect(response.byWorkspace.find(row => row.workspace === '/repo/a')?.tokens.totalTokens).toBe(4120)

    expect(response.sessions.map(row => row.sessionId)).toEqual(['dsh-1', 'claude-1', 'codex-1'])
    expect(response.sessions[0]).toMatchObject({
      title: 'DSH one',
      workspace: '/repo/a',
      source: 'dsh',
      canOpenInDsh: true,
      providers: ['deepseek'],
      models: ['deepseek-chat'],
      turns: 1,
      steps: 2,
    })
    expect(response.sessions[1]).toMatchObject({
      sessionId: 'claude-1',
      providers: ['anthropic'],
      models: ['claude-sonnet-4-5', 'mystery-model'],
      turns: 1,
      steps: 2,
    })
    expect(response.sessions[2]).toMatchObject({
      sessionId: 'codex-1',
      turns: 1,
      steps: 1,
      tokens: { totalTokens: 170 },
    })

    expect(response.availableSources).toEqual([
      { source: 'dsh', sessionCount: 1, available: true },
      { source: 'claude-cli', sessionCount: 1, available: true },
      { source: 'codex-cli', sessionCount: 1, available: true },
    ])
    expect(response.availableProviders).toEqual(['anthropic', 'deepseek', 'openai'])
    expect(response.availableModels).toEqual(['claude-sonnet-4-5', 'deepseek-chat', 'gpt-5.2-codex', 'mystery-model'])
    expect(response.availableWorkspaces).toEqual(['/repo/a', '/repo/b'])
  })

  it('builds 7-day and 30-day contiguous daily series', () => {
    const week = aggregateUsageDashboard(makeSessions(), { range: '7d' }, DEFAULT_PRICING, NOW)
    expect(week.granularity).toBe('day')
    expect(week.series).toHaveLength(7)
    expect(week.series[0]).toMatchObject({ bucketKey: '2026-01-09', label: '2026-01-09', timestampMs: at(1, 9, 0) })
    expect(week.series.at(-1)?.bucketKey).toBe('2026-01-15')
    expect(week.series.find(bucket => bucket.bucketKey === '2026-01-12')?.tokens.totalTokens).toBe(700)
    expect(week.series.find(bucket => bucket.bucketKey === '2026-01-14')?.tokens.totalTokens).toBe(1700)
    expect(week.kpi.tokens.totalTokens).toBe(7135)
    expect(week.kpi.sessionCount).toBe(3)
    expect(week.kpi.turnCount).toBe(5)
    expect(week.kpi.stepCount).toBe(7)
    const todayCost = aggregateUsageDashboard(makeSessions(), { range: 'today' }, DEFAULT_PRICING, NOW).kpi.cost.totalCostUsd
    const yesterdaySonnet = calculateCost(
      makeTokenBuckets(500, 1000, 0, 200, 0),
      { modelPattern: 'claude-sonnet-4-5', inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, source: 'builtin' },
    ).totalCostUsd
    const olderCodex = calculateCost(
      makeTokenBuckets(400, 100, 0, 200, 50),
      { modelPattern: 'gpt-5.2-codex', inputPerMillion: 1.75, outputPerMillion: 14, cacheReadPerMillion: 0.175, cacheWritePerMillion: 1.75, source: 'builtin' },
    ).totalCostUsd
    expect(week.kpi.cost.totalCostUsd).toBeCloseTo(todayCost + yesterdaySonnet + olderCodex, 12)

    const month = aggregateUsageDashboard(makeSessions(), { range: '30d' }, DEFAULT_PRICING, NOW)
    expect(month.granularity).toBe('day')
    expect(month.series).toHaveLength(30)
    expect(month.series[0]?.bucketKey).toBe('2025-12-17')
    expect(month.series.at(-1)?.bucketKey).toBe('2026-01-15')
    expect(month.kpi.tokens.totalTokens).toBe(7135)
  })

  it('supports custom ranges with explicit granularity', () => {
    const response = aggregateUsageDashboard(
      makeSessions(),
      { range: 'custom', fromMs: at(1, 15, 10), toMs: at(1, 15, 11), granularity: 'hour' },
      DEFAULT_PRICING,
      NOW,
    )
    expect(response.range).toBe('custom')
    expect(response.series.map(bucket => bucket.bucketKey)).toEqual(['2026-01-15 10:00', '2026-01-15 11:00'])
    expect(response.series[0]?.tokens.totalTokens).toBe(4415)
    expect(response.series[1]?.tokens.totalTokens).toBe(0)
    expect(response.kpi.sessionCount).toBe(2)
    expect(response.kpi.tokens.totalTokens).toBe(4415)
  })

  it('anchors the all range at the earliest event day', () => {
    const response = aggregateUsageDashboard(makeSessions(), { range: 'all' }, DEFAULT_PRICING, NOW)
    expect(response.granularity).toBe('day')
    expect(response.series.map(bucket => bucket.bucketKey)).toEqual([
      '2026-01-12', '2026-01-13', '2026-01-14', '2026-01-15',
    ])
    expect(response.kpi.tokens.totalTokens).toBe(7135)
  })

  it('returns zero-filled buckets for an empty corpus', () => {
    const response = aggregateUsageDashboard([], { range: 'today' }, DEFAULT_PRICING, NOW)
    expect(response.series).toHaveLength(24)
    expect(response.kpi).toEqual({
      tokens: makeTokenBuckets(0, 0, 0, 0),
      cost: {
        inputCostUsd: 0,
        cacheReadCostUsd: 0,
        cacheWriteCostUsd: 0,
        outputCostUsd: 0,
        totalCostUsd: 0,
        cacheSavingsUsd: 0,
        unpricedTokens: 0,
      },
      cacheHitRate: null,
      sessionCount: 0,
      turnCount: 0,
      stepCount: 0,
      avgTokensPerSecond: null,
    })
    expect(response.byModel).toEqual([])
    expect(response.byProvider).toEqual([])
    expect(response.byWorkspace).toEqual([])
    expect(response.sessions).toEqual([])
    expect(response.availableSources).toEqual([
      { source: 'dsh', sessionCount: 0, available: true },
    ])
    expect(response.kpi.topModel).toBeUndefined()
  })
})

describe('aggregateUsageDashboard filtering and pricing context', () => {
  it('applies source, provider, model, and workspace filters after computing options', () => {
    const sessions = makeSessions()
    const bySource = aggregateUsageDashboard(sessions, { range: 'today', sources: ['claude-cli'] }, DEFAULT_PRICING, NOW)
    expect(bySource.kpi.sessionCount).toBe(1)
    expect(bySource.kpi.tokens.totalTokens).toBe(615)
    expect(bySource.sessions.map(row => row.sessionId)).toEqual(['claude-1'])
    expect(bySource.availableProviders).toEqual(['anthropic', 'deepseek', 'openai'])
    expect(bySource.availableModels).toEqual(['claude-sonnet-4-5', 'deepseek-chat', 'gpt-5.2-codex', 'mystery-model'])
    expect(bySource.availableWorkspaces).toEqual(['/repo/a', '/repo/b'])
    expect(bySource.availableSources[0]?.sessionCount).toBe(1)

    const byProvider = aggregateUsageDashboard(sessions, { range: 'today', provider: 'openai' }, DEFAULT_PRICING, NOW)
    expect(byProvider.kpi.tokens.totalTokens).toBe(170)
    expect(byProvider.kpi.sessionCount).toBe(1)
    expect(byProvider.byModel.map(row => row.model)).toEqual(['gpt-5.2-codex'])

    const byModel = aggregateUsageDashboard(sessions, { range: 'today', model: 'claude-sonnet-4-5' }, DEFAULT_PRICING, NOW)
    expect(byModel.kpi.tokens.totalTokens).toBe(600)
    expect(byModel.kpi.sessionCount).toBe(1)
    expect(byModel.sessions[0]).toMatchObject({ sessionId: 'claude-1', models: ['claude-sonnet-4-5'], turns: 1, steps: 1 })

    const byWorkspace = aggregateUsageDashboard(sessions, { range: 'today', workspace: '/repo/a' }, DEFAULT_PRICING, NOW)
    expect(byWorkspace.kpi.tokens.totalTokens).toBe(4120)
    expect(byWorkspace.kpi.sessionCount).toBe(2)
    expect(byWorkspace.sessions.map(row => row.sessionId)).toEqual(['dsh-1', 'codex-1'])

    const combined = aggregateUsageDashboard(sessions, {
      range: 'today',
      sources: ['dsh'],
      provider: 'deepseek',
      model: 'deepseek-chat',
      workspace: '/repo/a',
    }, DEFAULT_PRICING, NOW)
    expect(combined.kpi.tokens.totalTokens).toBe(3950)
    expect(combined.kpi.sessionCount).toBe(1)
    expect(combined.sessions[0]?.sessionId).toBe('dsh-1')

    const allSources = aggregateUsageDashboard(sessions, { range: 'today', sources: [] }, DEFAULT_PRICING, NOW)
    expect(allSources.kpi.sessionCount).toBe(3)
  })

  it('uses custom pricing overrides, currency settings, and explicit source availability', () => {
    const pricing: ResolvedPricingContext = {
      customOverrides: {
        'deepseek-chat': {
          modelPattern: 'deepseek-chat',
          inputPerMillion: 1,
          outputPerMillion: 2,
          cacheReadPerMillion: 0.1,
          cacheWritePerMillion: 1,
          source: 'custom',
        },
      },
      currency: 'CNY',
      usdToCnyRate: 7.5,
      sourceAvailability: { dsh: true, 'claude-cli': true, 'codex-cli': false },
    }
    const response = aggregateUsageDashboard(makeSessions(), { range: 'today' }, pricing, NOW)
    expect(response.currency).toBe('CNY')
    expect(response.usdToCnyRate).toBe(7.5)
    expect(response.availableSources.find(source => source.source === 'codex-cli')).toEqual({
      source: 'codex-cli',
      sessionCount: 1,
      available: false,
    })
    const deepseekRow = response.byModel.find(row => row.model === 'deepseek-chat')
    expect(deepseekRow?.priceApplied?.source).toBe('custom')
    const expectedCost = calculateCost(
      makeTokenBuckets(1000, 2000, 500, 300, 100),
      pricing.customOverrides?.['deepseek-chat'],
    ).totalCostUsd + calculateCost(
      makeTokenBuckets(100, 0, 0, 50, 0),
      pricing.customOverrides?.['deepseek-chat'],
    ).totalCostUsd
    expect(deepseekRow?.cost.totalCostUsd).toBeCloseTo(expectedCost, 12)
  })
})
