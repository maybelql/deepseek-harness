// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate, responsiveHooks, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import { UsageDashboardPage, type UsageDashboardInjected, type UsageDashboardPageProps } from '../src/client/UsageDashboardPage.tsx'
import { UsageIcon } from '../src/client/UsageIcon.tsx'
import { apply, inject, NS, PANEL_ID } from '../src/client/index.ts'
import { createUsageStoreActions, UsageStore } from '../src/client/usage-store.ts'
import {
  exportUsageCsv, formatCompactTokens, formatCost, formatDurationAgo, formatExactTokens, formatPercent, formatPricePerMillion,
} from '../src/client/format.ts'
import * as locales from '../src/client/locales.ts'
import { en, zh } from '../src/client/locales.ts'
import type {
  CostBreakdown, ModelPriceEntry, PricingCatalogResponse, SyncLiteLlmResult, TokenBuckets,
  UpdatePricingSettingsRequest, UpsertCustomPriceRequest, UsageAnalyticsRemoteClient, UsageDashboardRequest,
  UsageDashboardResponse, UsageModelRow, UsageSourceAvailability, UsageTimeBucket,
} from '../src/client/types.ts'

const FIXTURE_NOW = Date.parse('2026-12-20T10:00:00.000Z')

function tokens(
  uncachedInputTokens: number, cacheReadTokens: number, cacheWriteTokens: number,
  outputTokens: number, reasoningTokens = 0,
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

function cost(
  inputCostUsd: number, cacheReadCostUsd: number, cacheWriteCostUsd: number,
  outputCostUsd: number, cacheSavingsUsd: number, unpricedTokens = 0,
): CostBreakdown {
  return {
    inputCostUsd,
    cacheReadCostUsd,
    cacheWriteCostUsd,
    outputCostUsd,
    totalCostUsd: inputCostUsd + cacheReadCostUsd + cacheWriteCostUsd + outputCostUsd,
    cacheSavingsUsd,
    unpricedTokens,
  }
}

const dashboardTokens = tokens(1_500_000, 6_000_000, 500_000, 1_000_000, 200_000)
const dashboardCost = cost(0.6, 0.48, 0.2, 1.8, 4.32, 120_000)

const series: UsageTimeBucket[] = [
  { bucketKey: 'd1', label: 'Dec 18', timestampMs: Date.parse('2026-12-18T00:00:00Z'), tokens: tokens(400_000, 1_800_000, 100_000, 300_000), cost: cost(0.2, 0.14, 0.04, 0.42, 1.0), cacheHitRate: 0.7, turns: 4 },
  { bucketKey: 'd2', label: 'Dec 19', timestampMs: Date.parse('2026-12-19T00:00:00Z'), tokens: tokens(600_000, 2_400_000, 200_000, 400_000), cost: cost(0.24, 0.2, 0.08, 0.68, 1.8), cacheHitRate: 0.8, turns: 5 },
  { bucketKey: 'd3', label: 'Dec 20', timestampMs: Date.parse('2026-12-20T00:00:00Z'), tokens: tokens(500_000, 1_800_000, 200_000, 300_000), cost: cost(0.16, 0.14, 0.08, 0.7, 1.52), cacheHitRate: 0.75, turns: 5 },
]

const builtInPrice: ModelPriceEntry = {
  modelPattern: 'deepseek-chat', provider: 'deepseek', inputPerMillion: 0.27, outputPerMillion: 1.1,
  cacheReadPerMillion: 0.07, cacheWritePerMillion: 0.27, contextWindow: 128000, source: 'builtin', updatedAt: FIXTURE_NOW,
}
const litellmPrice: ModelPriceEntry = {
  modelPattern: 'claude-sonnet-4', provider: 'anthropic', inputPerMillion: 3, outputPerMillion: 15,
  cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, contextWindow: 200000, source: 'litellm', updatedAt: FIXTURE_NOW,
}

const byModel: UsageModelRow[] = [
  {
    model: 'deepseek-chat', provider: 'deepseek', source: 'dsh',
    tokens: tokens(1_000_000, 5_000_000, 400_000, 600_000), cost: cost(0.4, 0.4, 0.16, 1.44, 3.4, 0),
    cacheHitRate: 0.78, sessionCount: 2, stepCount: 18, priceApplied: builtInPrice, missingPrice: false,
  },
  {
    model: 'claude-sonnet-4', provider: 'anthropic', source: 'claude-cli',
    tokens: tokens(500_000, 1_000_000, 100_000, 400_000), cost: cost(0.2, 0.08, 0.04, 0.36, 0.92, 120_000),
    cacheHitRate: 0.625, sessionCount: 1, stepCount: 9, missingPrice: true,
  },
]

const availableSources: UsageSourceAvailability[] = [
  { source: 'dsh', sessionCount: 2, available: true },
  { source: 'claude-cli', sessionCount: 1, available: true },
  { source: 'codex-cli', sessionCount: 0, available: false },
]

const baseDashboard: UsageDashboardResponse = {
  generatedAt: FIXTURE_NOW,
  range: '30d',
  granularity: 'day',
  currency: 'USD',
  usdToCnyRate: 7.25,
  kpi: {
    tokens: dashboardTokens,
    cost: dashboardCost,
    cacheHitRate: 0.75,
    sessionCount: 3,
    turnCount: 14,
    stepCount: 27,
    avgTokensPerSecond: 42.5,
    topModel: 'deepseek-chat',
  },
  series,
  byModel,
  byProvider: [
    {
      provider: 'deepseek', label: 'DeepSeek', source: 'dsh', tokens: tokens(1_000_000, 5_000_000, 400_000, 600_000),
      cost: cost(0.4, 0.4, 0.16, 1.44, 3.4, 0), cacheHitRate: 0.78, sessionCount: 2, modelCount: 2,
    },
    {
      provider: 'anthropic', label: 'Claude Code', source: 'claude-cli', tokens: tokens(500_000, 1_000_000, 100_000, 400_000),
      cost: cost(0.2, 0.08, 0.04, 0.36, 0.92, 120_000), cacheHitRate: 0.625, sessionCount: 1, modelCount: 1,
    },
  ],
  byWorkspace: [
    {
      workspace: '/repo/dsh', label: 'DSH repo', tokens: tokens(1_000_000, 5_000_000, 400_000, 600_000),
      cost: cost(0.4, 0.4, 0.16, 1.44, 3.4, 0), cacheHitRate: 0.78, sessionCount: 2,
    },
    {
      workspace: '/repo/web', label: 'Web app', tokens: tokens(500_000, 1_000_000, 100_000, 400_000),
      cost: cost(0.2, 0.08, 0.04, 0.36, 0.92, 120_000), cacheHitRate: 0.625, sessionCount: 1,
    },
  ],
  sessions: [
    {
      sessionId: 'session-1', title: 'Refactor dashboard', workspace: '/repo/dsh', source: 'dsh', canOpenInDsh: true,
      providers: ['deepseek'], models: ['deepseek-chat'], createdAt: FIXTURE_NOW - 86_400_000, updatedAt: FIXTURE_NOW - 5 * 60_000,
      turns: 8, steps: 18, tokens: tokens(800_000, 4_000_000, 300_000, 500_000), cost: cost(0.32, 0.32, 0.12, 1.2, 2.8, 0),
      cacheHitRate: 0.78,
    },
    {
      sessionId: 'session-2', title: 'CLI bugfix', workspace: '/repo/web', source: 'claude-cli', canOpenInDsh: false,
      providers: ['anthropic'], models: ['claude-sonnet-4'], createdAt: FIXTURE_NOW - 2 * 86_400_000, updatedAt: FIXTURE_NOW - 2 * 3_600_000,
      turns: 6, steps: 9, tokens: tokens(500_000, 1_000_000, 100_000, 400_000), cost: cost(0.2, 0.08, 0.04, 0.36, 0.92, 120_000),
      cacheHitRate: 0.625,
    },
  ],
  availableSources,
  availableProviders: ['deepseek', 'anthropic'],
  availableModels: ['deepseek-chat', 'claude-sonnet-4'],
  availableWorkspaces: ['/repo/dsh', '/repo/web'],
}

function basePricing(): PricingCatalogResponse {
  return {
    settings: { currency: 'USD', usdToCnyRate: 7.25, customOverrides: {} },
    entries: [builtInPrice, litellmPrice],
    effectiveCount: 2,
  }
}

interface FakeRemote {
  readonly client: UsageAnalyticsRemoteClient
  readonly getDashboard: ReturnType<typeof vi.fn>
  readonly getPricing: ReturnType<typeof vi.fn>
  readonly updatePricingSettings: ReturnType<typeof vi.fn>
  readonly upsertCustomPrice: ReturnType<typeof vi.fn>
  readonly deleteCustomPrice: ReturnType<typeof vi.fn>
  readonly syncLiteLlmPricing: ReturnType<typeof vi.fn>
}

function createFakeRemote(): FakeRemote {
  let catalog = basePricing()
  const syncResult: SyncLiteLlmResult = { ok: true, syncedAt: FIXTURE_NOW, modelCount: 321 }
  const getDashboard = vi.fn(async (request: UsageDashboardRequest): Promise<RemoteResult<UsageDashboardResponse>> => ({
    ok: true,
    value: {
      ...baseDashboard,
      range: request.range,
      currency: catalog.settings.currency,
      usdToCnyRate: catalog.settings.usdToCnyRate,
    },
  }))
  const getPricing = vi.fn(async (): Promise<RemoteResult<PricingCatalogResponse>> => ({ ok: true, value: catalog }))
  const updatePricingSettings = vi.fn(async (patch: UpdatePricingSettingsRequest): Promise<RemoteResult<PricingCatalogResponse>> => {
    catalog = { ...catalog, settings: { ...catalog.settings, ...patch } }
    return { ok: true, value: catalog }
  })
  const upsertCustomPrice = vi.fn(async (entry: UpsertCustomPriceRequest): Promise<RemoteResult<PricingCatalogResponse>> => {
    const next: ModelPriceEntry = { ...entry, source: 'custom', updatedAt: FIXTURE_NOW }
    const entries = catalog.entries.filter(item => !(item.source === 'custom' && item.modelPattern === entry.modelPattern))
    catalog = {
      ...catalog,
      entries: [...entries.filter(item => item.modelPattern !== next.modelPattern), next],
      effectiveCount: catalog.effectiveCount + 1,
    }
    return { ok: true, value: catalog }
  })
  const deleteCustomPrice = vi.fn(async (modelPattern: string): Promise<RemoteResult<PricingCatalogResponse>> => {
    catalog = {
      ...catalog,
      entries: catalog.entries.filter(item => !(item.source === 'custom' && item.modelPattern === modelPattern)),
      effectiveCount: Math.max(0, catalog.effectiveCount - 1),
    }
    return { ok: true, value: catalog }
  })
  const syncLiteLlmPricing = vi.fn(async (): Promise<RemoteResult<SyncLiteLlmResult>> => {
    catalog = {
      ...catalog,
      settings: { ...catalog.settings, litellmSyncedAt: syncResult.syncedAt, litellmModelCount: syncResult.modelCount },
    }
    return { ok: true, value: syncResult }
  })
  const client: UsageAnalyticsRemoteClient = {
    getDashboard, getPricing, updatePricingSettings, upsertCustomPrice, deleteCustomPrice, syncLiteLlmPricing,
  }
  return { client, getDashboard, getPricing, updatePricingSettings, upsertCustomPrice, deleteCustomPrice, syncLiteLlmPricing }
}

function standardRuntimeProps() {
  const sessions = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }
  const workspaces = { items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }
  const unread = (): never => { throw new Error('The usage dashboard does not read this runtime hook') }
  return {
    usePanelInfo: (select: (value: { activePanelId: null }) => unknown) => select({ activePanelId: null }),
    useSessions: (select: (value: typeof sessions) => unknown) => select(sessions),
    useWorkspaces: (select: (value: typeof workspaces) => unknown) => select(workspaces),
    useSessionStatus: (select: (value: Map<unknown, unknown>) => unknown) => select(new Map()),
    useSessionRetainInfo: () => undefined,
    useResource: unread,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(),
    ...themeHooks(),
  }
}

function pageProps(
  store: UsageStore,
  onOpenSession: (sessionId: string) => void = vi.fn(),
  overrides: Partial<UsageDashboardPageProps> = {},
): UsageDashboardPageProps {
  return {
    ...standardRuntimeProps(),
    useUsage: bindSnapshotSelector(store),
    ...createUsageStoreActions(store),
    onOpenSession,
    t: makeTranslate(en),
    ...overrides,
  } as UsageDashboardPageProps
}

async function renderPage(remote: FakeRemote = createFakeRemote(), overrides: Partial<UsageDashboardPageProps> = {}) {
  const store = new UsageStore(() => remote.client)
  const onOpenSession = vi.fn()
  const props = pageProps(store, onOpenSession, overrides)
  const view = render(<UsageDashboardPage {...props} />)
  await screen.findByText('$3.08')
  return { remote, store, onOpenSession, view, props }
}

function kpiCard(container: HTMLElement, id: string): HTMLElement {
  const node = container.querySelector<HTMLElement>(`[data-kpi="${id}"]`)
  if (node === null) throw new Error(`missing KPI card ${id}`)
  return node
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(FIXTURE_NOW)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('usage dashboard page', () => {
  it('renders KPIs, cache savings, chart modes, and model rows', async () => {
    const remote = createFakeRemote()
    const { view } = await renderPage(remote)
    expect(remote.getDashboard).toHaveBeenCalledWith({ range: '30d' })
    expect(remote.getPricing).toHaveBeenCalled()

    const costCard = kpiCard(view.container, 'cost')
    expect(within(costCard).getByText('$3.08')).toBeTruthy()
    expect(within(costCard).getByText(/Input \$0\.60 · Output \$1\.80 · Cache \$0\.68/)).toBeTruthy()
    expect(within(costCard).getByText('120K tokens unpriced')).toBeTruthy()

    const savingsCard = kpiCard(view.container, 'savings')
    expect(within(savingsCard).getByText('$4.32 saved')).toBeTruthy()
    expect(within(savingsCard).getByText('58.4% vs uncached')).toBeTruthy()

    const hitCard = kpiCard(view.container, 'cacheHit')
    expect(within(hitCard).getByText('75.0%')).toBeTruthy()
    expect(within(hitCard).getByText('6M / 8M prompt tokens')).toBeTruthy()
    expect(within(hitCard).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('75')

    const tokensCard = kpiCard(view.container, 'tokens')
    expect(within(tokensCard).getByText('9M')).toBeTruthy()
    expect(within(tokensCard).getByText('Uncached input')).toBeTruthy()
    expect(within(tokensCard).getByText('Cache read')).toBeTruthy()
    expect(within(tokensCard).getByText('Cache write')).toBeTruthy()
    expect(within(tokensCard).getByText('Output')).toBeTruthy()
    expect(within(tokensCard).getByText('Across 3 sessions')).toBeTruthy()

    const sessionsCard = kpiCard(view.container, 'sessions')
    expect(within(sessionsCard).getByText('3 sessions')).toBeTruthy()
    expect(within(sessionsCard).getByText('14 turns · 27 steps')).toBeTruthy()

    const modelCard = kpiCard(view.container, 'model')
    expect(within(modelCard).getByText('deepseek-chat')).toBeTruthy()
    expect(within(modelCard).getByText('42.5 tok/s')).toBeTruthy()

    expect(screen.getByRole('heading', { name: 'Usage trend' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Cost & savings' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getAllByText('Cache savings').length).toBeGreaterThanOrEqual(2)

    fireEvent.click(screen.getByRole('tab', { name: 'Tokens' }))
    expect(screen.getByRole('tab', { name: 'Tokens' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getAllByText('Uncached input').length).toBeGreaterThanOrEqual(2)

    fireEvent.click(screen.getByRole('tab', { name: 'Cache hit %' }))
    expect(screen.getByRole('tab', { name: 'Cache hit %' }).getAttribute('aria-selected')).toBe('true')

    const modelTable = screen.getByRole('table', { name: 'By model' })
    expect(within(modelTable).getByText('deepseek-chat')).toBeTruthy()
    const claudeRow = within(modelTable).getByText('claude-sonnet-4').closest('tr')
    expect(claudeRow).not.toBeNull()
    expect(within(claudeRow as HTMLElement).getByText('Unpriced')).toBeTruthy()
    expect(within(claudeRow as HTMLElement).getByRole('button', { name: 'Set price' })).toBeTruthy()
  })

  it('toggles display currency and persists it through pricing settings', async () => {
    const remote = createFakeRemote()
    const { view } = await renderPage(remote)
    const cnyButton = screen.getByRole('button', { name: /CNY/ })
    fireEvent.click(cnyButton)
    await waitFor(() => {
      expect(remote.updatePricingSettings).toHaveBeenCalledWith({ currency: 'CNY' })
    })
    await waitFor(() => {
      expect(within(kpiCard(view.container, 'cost')).getByText('¥22.33')).toBeTruthy()
    })
    expect(within(kpiCard(view.container, 'savings')).getByText('¥31.32 saved')).toBeTruthy()
    expect(cnyButton.getAttribute('aria-pressed')).toBe('true')
    expect(remote.getDashboard.mock.calls.length).toBeGreaterThanOrEqual(2)

    fireEvent.click(screen.getByRole('button', { name: /USD/ }))
    await waitFor(() => {
      expect(remote.updatePricingSettings).toHaveBeenLastCalledWith({ currency: 'USD' })
    })
    await waitFor(() => {
      expect(within(kpiCard(view.container, 'cost')).getByText('$3.08')).toBeTruthy()
    })
  })

  it('switches time range, source, provider, and workspace filters', async () => {
    const remote = createFakeRemote()
    await renderPage(remote)

    fireEvent.click(screen.getByRole('button', { name: '7 days' }))
    await waitFor(() => {
      expect(remote.getDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ range: '7d' }))
    })
    expect(screen.getByRole('button', { name: '7 days' }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: /Claude CLI/ }))
    await waitFor(() => {
      expect(remote.getDashboard).toHaveBeenLastCalledWith(expect.objectContaining({
        range: '7d', sources: ['claude-cli'],
      }))
    })
    expect(screen.getByRole('button', { name: /Claude CLI/ }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'All sources' }))
    await waitFor(() => {
      const last = remote.getDashboard.mock.calls.at(-1)?.[0] as UsageDashboardRequest | undefined
      expect(last?.sources).toBeUndefined()
    })

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'anthropic' } })
    await waitFor(() => {
      expect(remote.getDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'anthropic' }))
    })

    fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: '/repo/dsh' } })
    await waitFor(() => {
      expect(remote.getDashboard).toHaveBeenLastCalledWith(expect.objectContaining({
        provider: 'anthropic', workspace: '/repo/dsh',
      }))
    })

    fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
    await waitFor(() => {
      const last = remote.getDashboard.mock.calls.at(-1)?.[0] as UsageDashboardRequest | undefined
      expect(last?.range).toBe('custom')
      expect(typeof last?.fromMs).toBe('number')
      expect(typeof last?.toMs).toBe('number')
      expect((last?.fromMs ?? 0) < (last?.toMs ?? 0)).toBe(true)
    })

    const startInput = screen.getByLabelText('Start date')
    const endInput = screen.getByLabelText('End date')
    fireEvent.change(startInput, { target: { value: '2026-12-25' } })
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Choose a valid start and end date')
    expect(screen.getByRole('button', { name: 'Custom' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.change(endInput, { target: { value: '2026-12-26' } })
    await waitFor(() => {
      const last = remote.getDashboard.mock.calls.at(-1)?.[0] as UsageDashboardRequest | undefined
      expect(last?.range).toBe('custom')
      expect(last?.fromMs).toBeDefined()
    })
  })

  it('switches breakdown tabs, sorts, searches sessions, and opens a session', async () => {
    const remote = createFakeRemote()
    const { onOpenSession } = await renderPage(remote)

    const tablist = screen.getByRole('tablist', { name: 'Usage breakdown' })
    const modelsTab = within(tablist).getByRole('tab', { name: 'By model' })
    fireEvent.click(within(tablist).getByRole('tab', { name: 'By provider' }))
    expect(within(tablist).getByRole('tab', { name: 'By provider' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('heading', { name: 'DeepSeek' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Claude Code' })).toBeTruthy()
    expect(screen.getAllByText('Share of cost')).toHaveLength(2)

    fireEvent.click(within(tablist).getByRole('tab', { name: 'By workspace' }))
    const workspaceTable = screen.getByRole('table', { name: 'By workspace' })
    expect(within(workspaceTable).getByText('DSH repo')).toBeTruthy()
    expect(within(workspaceTable).getByText('/repo/dsh')).toBeTruthy()

    fireEvent.click(within(tablist).getByRole('tab', { name: 'Sessions' }))
    expect(screen.getByText('Refactor dashboard')).toBeTruthy()
    expect(screen.getByText('CLI bugfix')).toBeTruthy()

    const search = screen.getByRole('searchbox', { name: 'Search sessions' })
    fireEvent.change(search, { target: { value: 'cli' } })
    expect(screen.queryByText('Refactor dashboard')).toBeNull()
    expect(screen.getByText('CLI bugfix')).toBeTruthy()
    fireEvent.change(search, { target: { value: 'zzz' } })
    expect(screen.getByText('No matching sessions')).toBeTruthy()
    fireEvent.change(search, { target: { value: '' } })

    const openButton = screen.getByRole('button', { name: 'Open session Refactor dashboard' })
    fireEvent.click(openButton)
    expect(onOpenSession).toHaveBeenCalledWith('session-1')
    expect(screen.queryByRole('button', { name: 'Open session CLI bugfix' })).toBeNull()

    fireEvent.click(modelsTab)
    expect(within(screen.getByRole('table', { name: 'By model' })).getByText('deepseek-chat')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Sort by Model/ }))
    const table = screen.getByRole('table', { name: 'By model' })
    const firstRow = within(table).getAllByRole('row')[1]
    expect(firstRow?.textContent).toContain('claude-sonnet-4')
  })

  it('opens the pricing modal prefilled from a missing-price model', async () => {
    const remote = createFakeRemote()
    await renderPage(remote)
    fireEvent.click(screen.getByRole('button', { name: 'Set price' }))

    const dialog = await screen.findByRole('dialog', { name: 'Model pricing' })
    expect(dialog).toBeTruthy()
    expect(within(dialog).getByDisplayValue('claude-sonnet-4')).toBeTruthy()
    expect(within(dialog).getByDisplayValue('anthropic')).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Model pricing' })).toBeNull()
    })
  })

  it('saves settings, upserts and deletes a custom price, and syncs LiteLLM', async () => {
    const remote = createFakeRemote()
    await renderPage(remote)
    fireEvent.click(screen.getByRole('button', { name: 'Pricing' }))
    const dialog = await screen.findByRole('dialog', { name: 'Model pricing' })

    // Settings strip: change rate and save both currency and rate.
    fireEvent.change(within(dialog).getByLabelText('CNY per USD'), { target: { value: '7.3' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }))
    await waitFor(() => {
      expect(remote.updatePricingSettings).toHaveBeenCalledWith({ currency: 'USD', usdToCnyRate: 7.3 })
    })
    expect(await within(dialog).findByText('Pricing settings saved.')).toBeTruthy()

    // Edit button populates the form from an effective catalog entry.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit price for deepseek-chat' }))
    expect(within(dialog).getByDisplayValue('deepseek-chat')).toBeTruthy()
    expect(within(dialog).getAllByDisplayValue('0.27').length).toBeGreaterThanOrEqual(2)

    // Custom price form submits an upsert request.
    fireEvent.change(within(dialog).getByLabelText('Model ID / pattern'), { target: { value: 'my-custom-model' } })
    fireEvent.change(within(dialog).getByLabelText('Provider (optional)'), { target: { value: 'local' } })
    fireEvent.change(within(dialog).getByLabelText('Input ($/1M)'), { target: { value: '1.25' } })
    fireEvent.change(within(dialog).getByLabelText('Output ($/1M)'), { target: { value: '2.5' } })
    fireEvent.change(within(dialog).getByLabelText('Cache read ($/1M)'), { target: { value: '0.25' } })
    fireEvent.change(within(dialog).getByLabelText('Cache write ($/1M)'), { target: { value: '0.5' } })
    fireEvent.change(within(dialog).getByLabelText('Context window (optional)'), { target: { value: '32000' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update price' }))
    await waitFor(() => {
      expect(remote.upsertCustomPrice).toHaveBeenCalledWith({
        modelPattern: 'my-custom-model', provider: 'local',
        inputPerMillion: 1.25, outputPerMillion: 2.5, cacheReadPerMillion: 0.25, cacheWritePerMillion: 0.5,
        contextWindow: 32000,
      })
    })
    expect(await within(dialog).findByText('my-custom-model')).toBeTruthy()
    expect(await within(dialog).findByText('Custom price saved.')).toBeTruthy()
    expect(remote.getDashboard.mock.calls.length).toBeGreaterThanOrEqual(2)

    // Validation keeps invalid custom prices out of the Remote.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset form' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save price' }))
    expect(await within(dialog).findByText('Model pattern and prices are required.')).toBeTruthy()

    // Deleting a custom override calls deleteCustomPrice and refreshes the catalog.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset custom price for my-custom-model' }))
    await waitFor(() => {
      expect(remote.deleteCustomPrice).toHaveBeenCalledWith('my-custom-model')
    })
    await waitFor(() => {
      expect(within(dialog).queryByText('my-custom-model')).toBeNull()
    })

    // LiteLLM sync reports success and reloads pricing.
    const pricingCallsBeforeSync = remote.getPricing.mock.calls.length
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sync LiteLLM pricing' }))
    await waitFor(() => {
      expect(remote.syncLiteLlmPricing).toHaveBeenCalledTimes(1)
    })
    expect(await within(dialog).findByText('Synced 321 models.')).toBeTruthy()
    await waitFor(() => {
      expect(remote.getPricing.mock.calls.length).toBeGreaterThan(pricingCallsBeforeSync)
    })
    expect(within(dialog).getByText(/Last synced just now/)).toBeTruthy()
  })

  it('renders the loading and failure states with retry', async () => {
    const remote = createFakeRemote()
    remote.getDashboard.mockResolvedValueOnce({ ok: false, error: { code: 'gateway/internal', message: 'Unavailable', details: {} } })
    const store = new UsageStore(() => remote.client)
    render(<UsageDashboardPage {...pageProps(store)} />)
    expect(await screen.findByText('Could not load usage data.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('$3.08')).toBeTruthy()
  })
})

describe('usage dashboard registration', () => {
  it('registers the sidebar entry and main page behind the dashboard access gate', () => {
    const registrations: { options: Record<string, unknown>; component: unknown }[] = []
    const registered = vi.fn()
    let capturedAction: unknown
    let capturedCallback: (() => Generator<() => void>) | undefined
    const openSession = vi.fn()
    const registerLocale = vi.fn((_namespace: string, _dicts: Record<string, unknown>) => () => {})
    const bind = vi.fn(() => (key: string) => (key === 'nav' ? 'Usage & Cost' : key))
    const ctx = {
      effect: (factory: () => unknown) => { factory(); return () => {} },
      locale: { register: registerLocale, bind },
      remoteAccess: {
        whenAccess: vi.fn((action: unknown, callback: () => Generator<() => void>) => {
          capturedAction = action
          capturedCallback = callback
          return () => {}
        }),
      },
      slots: {
        inject: vi.fn((_name: string, factory: () => () => void) => { factory(); return () => {} }),
        register: vi.fn((options: Record<string, unknown>, component: unknown) => {
          registered(options)
          registrations.push({ options, component })
          return () => {}
        }),
      },
      remote: {},
      uiWorkspace: { openSession },
    } as unknown as ClientContext

    apply(ctx)
    expect(capturedAction).toBe('usageAnalytics/getDashboard')
    if (capturedCallback === undefined) throw new Error('missing dashboard access callback')
    const generator = capturedCallback()
    for (let step = generator.next(); step.done !== true; step = generator.next()) {
      // Disposers returned by slots.inject are yielded and ignored here.
    }

    const registerCall = registerLocale.mock.calls[0]
    expect(registerCall?.[0]).toBe(NS)
    expect(Object.keys(registerCall?.[1] ?? {}).sort()).toEqual(['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
    expect(registered).toHaveBeenCalledTimes(2)
    const main = registrations.find(entry => entry.options.name === 'main')
    const sidebar = registrations.find(entry => entry.options.name === 'sidebar.panellist')
    expect(main?.options).toMatchObject({ key: PANEL_ID, locale: NS })
    expect(main?.component).toBe(UsageDashboardPage)
    expect(sidebar?.options).toMatchObject({ id: PANEL_ID, order: 15, locale: NS })
    expect(sidebar?.component).toBe(UsageIcon)
    const label = sidebar?.options.label as (() => string) | undefined
    expect(label?.()).toBe('Usage & Cost')

    const face = (main?.options.inject as (() => UsageDashboardInjected))()
    expect(face.hooks.usage).toBeInstanceOf(UsageStore)
    expect(typeof face.refresh).toBe('function')
    expect(typeof face.setRange).toBe('function')
    face.onOpenSession('session-42')
    expect(openSession).toHaveBeenCalledWith('session-42')
    expect(inject).toEqual(['slots', 'locale', 'remote', 'remoteAccess', 'uiWorkspace'])
  })

  it('renders the sidebar glyph at the requested size', () => {
    const iconProps = { size: 20 } as unknown as Parameters<typeof UsageIcon>[0]
    const { container } = render(<UsageIcon {...iconProps} />)
    const svg = container.querySelector('svg')
    expect(svg?.getAttribute('width')).toBe('20')
    expect(svg?.getAttribute('height')).toBe('20')
  })
})

describe('usage formatting and CSV export', () => {
  it('formats tokens, currency, percentages, unit prices, and relative time', () => {
    expect(formatExactTokens(1234567)).toBe('1,234,567')
    expect(formatCompactTokens(999)).toBe('999')
    expect(formatCompactTokens(1200)).toBe('1.2K')
    expect(formatCompactTokens(9_000_000)).toBe('9M')
    expect(formatCompactTokens(2_500_000_000)).toBe('2.5B')
    expect(formatCost(0, 'USD', 7.25)).toBe('$0.00')
    expect(formatCost(0.00004, 'USD', 7.25)).toBe('$0.0000')
    expect(formatCost(0.012, 'USD', 7.25)).toBe('$0.012')
    expect(formatCost(12.34, 'USD', 7.25)).toBe('$12.34')
    expect(formatCost(1234.5, 'USD', 7.25)).toBe('$1,234.50')
    expect(formatCost(2, 'CNY', 7.25)).toBe('¥14.50')
    expect(formatPercent(0.75)).toBe('75.0%')
    expect(formatPercent(null)).toBe('—')
    expect(formatPricePerMillion(0.27)).toBe('$0.27')
    expect(formatPricePerMillion(15)).toBe('$15.00')
    expect(formatPricePerMillion(0.001)).toBe('$0.001')
    expect(formatDurationAgo(FIXTURE_NOW - 20_000, FIXTURE_NOW)).toBe('just now')
    expect(formatDurationAgo(FIXTURE_NOW - 5 * 60_000, FIXTURE_NOW)).toBe('5m ago')
    expect(formatDurationAgo(FIXTURE_NOW - 3 * 3_600_000, FIXTURE_NOW)).toBe('3h ago')
    expect(formatDurationAgo(FIXTURE_NOW - 2 * 86_400_000, FIXTURE_NOW)).toBe('2d ago')
  })

  it('exports model and session rows as escaped CSV in the display currency', () => {
    const response: UsageDashboardResponse = {
      ...baseDashboard,
      currency: 'CNY',
      usdToCnyRate: 7.25,
      sessions: [{ ...baseDashboard.sessions[0]!, title: 'Fix "a", b' }],
    }
    const csv = exportUsageCsv(response)
    const lines = csv.trim().split('\n')
    expect(lines[0]).toContain('kind,name,provider,source,workspace,sessions,turns,steps')
    expect(lines[0]).toContain('cache_hit_percent,cost,cache_savings,currency,created_at,updated_at')
    const modelLine = lines.find(line => line.startsWith('model,deepseek-chat,'))
    expect(modelLine).toBeDefined()
    expect(modelLine).toBe('model,deepseek-chat,deepseek,dsh,,2,,18,1000000,5000000,400000,600000,0,7000000,78.00,17.400000,24.650000,CNY,,')
    const sessionLine = lines.find(line => line.startsWith('session,'))
    expect(sessionLine).toBeDefined()
    expect(sessionLine).toContain('"Fix ""a"", b"')
    expect(sessionLine?.endsWith('CNY,2026-12-19T10:00:00.000Z,2026-12-20T09:55:00.000Z')).toBe(true)
    expect(csv.endsWith('\n')).toBe(true)
  })
})

describe('usage locale dictionaries', () => {
  it('keeps identical key sets and placeholders across all eight locales', () => {
    const dictionaries = {
      zh: locales.zh,
      en: locales.en,
      ja: locales.ja,
      es: locales.es,
      fr: locales.fr,
      de: locales.de,
      ru: locales.ru,
      pt: locales.pt,
    } as const
    const sourceKeys = Object.keys(zh).sort()
    const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1] ?? '').sort()
    for (const [locale, dictionary] of Object.entries(dictionaries)) {
      expect(Object.keys(dictionary).sort(), locale).toEqual(sourceKeys)
      for (const key of sourceKeys as (keyof typeof zh)[]) {
        const value = dictionary[key]
        expect(typeof value, `${locale}:${key}`).toBe('string')
        expect(value.length, `${locale}:${key}`).toBeGreaterThan(0)
        expect(placeholders(value), `${locale}:${key}`).toEqual(placeholders(zh[key]))
      }
    }
    expect(en['nav']).toBe('Usage & Cost')
    expect(NS).toBe('usage.dashboard')
  })
})
