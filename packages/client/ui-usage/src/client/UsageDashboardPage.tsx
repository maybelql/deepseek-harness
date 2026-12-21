/**
 * Full-page token usage and cost analytics dashboard.
 * Renders the header actions, filter toolbar, six KPI cards, the trend chart,
 * and the four-tab breakdown over the injected {@link UsageStore}.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button, IconDownloadOutlineRegular, IconRefreshOutlineRegular, IconRightUpOutlineRegular,
  IconSettingsOutlineRegular, IconWarningTriangleOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { UsageCharts } from './UsageCharts.tsx'
import { PricingModal } from './PricingModal.tsx'
import {
  exportUsageCsv, formatCompactTokens, formatCost, formatExactTokens, formatLocalizedDurationAgo, formatPercent,
} from './format.ts'
import type { UsageLocaleKey, UsageTranslate } from './locales.ts'
import type { UsageStoreActions, UsageStoreState } from './usage-store.ts'
import type {
  UsageCurrency, UsageDashboardResponse, UsageModelRow, UsagePricePrefill, UsageSessionRow, UsageSourceKind, UsageTimeRange,
} from './types.ts'
import css from './UsageDashboardPage.module.css'

/** Business face injected by the browser plugin into the main panel entry. */
export interface UsageDashboardInjected extends UsageStoreActions {
  /** Bare observable source the renderer binds as `useUsage`. */
  readonly hooks: {
    readonly usage: HostObservable<UsageStoreState>
  }
  /**
   * Navigate to a session's conversation in the main DSH workspace.
   * @param sessionId - session identifier from a usage row.
   */
  readonly onOpenSession: (sessionId: string) => void
}

/** Root-scoped page props derived from the runtime, injected face, and locale seat. */
export type UsageDashboardPageProps =
  PropsRuntime<'main'>
  & InjectFace<UsageDashboardInjected>
  & PropsLocale<'usage.dashboard'>

/** Identity selector over the usage store snapshot. */
const selectUsageState = (state: UsageStoreState): UsageStoreState => state

/** Breakdown tab identifiers. */
type BreakdownTab = 'models' | 'providers' | 'workspaces' | 'sessions'

/** Sort direction for sortable breakdown tables. */
type SortDir = 'asc' | 'desc'

/** Sort state for one table. */
interface SortState<K extends string> {
  readonly key: K
  readonly dir: SortDir
}

/** Sortable model columns. */
type ModelSortKey = 'model' | 'provider' | 'input' | 'cacheRead' | 'cacheWrite' | 'output' | 'cacheHit' | 'cost' | 'savings'

/** Sortable session columns. */
type SessionSortKey = 'title' | 'updatedAt' | 'tokens' | 'cacheHit' | 'cost' | 'turns'

/** All known usage sources in display order. */
const ALL_SOURCES: readonly UsageSourceKind[] = [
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

const SOURCE_ORDER_INDEX: ReadonlyMap<UsageSourceKind, number> = new Map(
  ALL_SOURCES.map((source, index): [UsageSourceKind, number] => [source, index]),
)

/** Stable empty rows so memoized selectors keep identity before data arrives. */
const EMPTY_MODELS: readonly UsageModelRow[] = []
const EMPTY_SESSIONS: readonly UsageSessionRow[] = []

/** Breakdown tab labels. */
const BREAKDOWN_TABS: readonly { readonly key: BreakdownTab; readonly labelKey: UsageLocaleKey }[] = [
  { key: 'models', labelKey: 'tab.models' },
  { key: 'providers', labelKey: 'tab.providers' },
  { key: 'workspaces', labelKey: 'tab.workspaces' },
  { key: 'sessions', labelKey: 'tab.sessions' },
]

/** Filter chip label keys per source. */
const SOURCE_LABEL_KEYS: Record<UsageSourceKind, UsageLocaleKey> = {
  'dsh': 'source.dsh',
  'claude-cli': 'source.claude-cli',
  'codex-cli': 'source.codex-cli',
  'agy': 'source.agy',
  'gemini-cli': 'source.gemini-cli',
  'opencode': 'source.opencode',
  'openclaw': 'source.openclaw',
  'workbuddy': 'source.workbuddy',
  'zcode': 'source.zcode',
  'codebuddy': 'source.codebuddy',
  'qoder': 'source.qoder',
  'kimi': 'source.kimi',
  'minimax': 'source.minimax',
  'grok': 'source.grok',
  'copilot': 'source.copilot',
  'hermes': 'source.hermes',
  'pi': 'source.pi',
}

/** Source badge label keys per source. */
const SOURCE_BADGE_KEYS: Record<UsageSourceKind, UsageLocaleKey> = {
  'dsh': 'source.badge.dsh',
  'claude-cli': 'source.badge.claude-cli',
  'codex-cli': 'source.badge.codex-cli',
  'agy': 'source.badge.agy',
  'gemini-cli': 'source.badge.gemini-cli',
  'opencode': 'source.badge.opencode',
  'openclaw': 'source.badge.openclaw',
  'workbuddy': 'source.badge.workbuddy',
  'zcode': 'source.badge.zcode',
  'codebuddy': 'source.badge.codebuddy',
  'qoder': 'source.badge.qoder',
  'kimi': 'source.badge.kimi',
  'minimax': 'source.badge.minimax',
  'grok': 'source.badge.grok',
  'copilot': 'source.badge.copilot',
  'hermes': 'source.badge.hermes',
  'pi': 'source.badge.pi',
}

/** One local calendar day in milliseconds. */
const DAY_MS = 86_400_000

/**
 * Translate a time-range preset key.
 * @param range - active range.
 * @param t - dashboard translate function.
 * @returns localized range label.
 */
function rangeLabel(range: UsageTimeRange, t: UsageTranslate): string {
  switch (range) {
    case 'today': return t('range.today')
    case '7d': return t('range.7d')
    case '30d': return t('range.30d')
    case 'all': return t('range.all')
    case 'custom': return t('range.custom')
  }
}

/**
 * Format epoch milliseconds as a `YYYY-MM-DD` local date input value.
 * @param ms - epoch milliseconds.
 * @returns local calendar date.
 */
function dateInputValue(ms: number): string {
  const date = new Date(ms)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * Parse a `YYYY-MM-DD` input into local start-of-day milliseconds.
 * @param value - date input value.
 * @returns epoch milliseconds, or null when invalid.
 */
function parseDateStart(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day, 0, 0, 0, 0)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null
  return date.getTime()
}

/**
 * Parse a `YYYY-MM-DD` input into local end-of-day milliseconds.
 * @param value - date input value.
 * @returns epoch milliseconds, or null when invalid.
 */
function parseDateEnd(value: string): number | null {
  const start = parseDateStart(value)
  return start === null ? null : start + DAY_MS - 1
}

/**
 * Clamp a ratio into 0–1 for bar widths and progress meters.
 * @param ratio - raw ratio.
 * @returns clamped ratio.
 */
function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0
  return Math.min(1, Math.max(0, ratio))
}

/**
 * Compute a non-negative share of a total.
 * @param part - numerator.
 * @param total - denominator.
 * @returns ratio from 0 to 1.
 */
function shareOf(part: number, total: number): number {
  return total > 0 && Number.isFinite(part) && Number.isFinite(total) ? clampRatio(part / total) : 0
}

/**
 * Advance a table's sort state when a header is activated.
 * @param current - current sort state.
 * @param key - clicked column.
 * @returns the toggled or reset sort state.
 */
function nextSort<K extends string>(current: SortState<K>, key: K): SortState<K> {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
  return { key, dir: key === 'model' || key === 'provider' || key === 'title' ? 'asc' : 'desc' }
}

/**
 * Compare two nullable table values.
 * @param left - left value.
 * @param right - right value.
 * @returns signed comparison result.
 */
function compareValues(left: number | string | null, right: number | string | null): number {
  if (left === null && right === null) return 0
  if (left === null) return -1
  if (right === null) return 1
  if (typeof left === 'number' && typeof right === 'number') return left - right
  return String(left).localeCompare(String(right))
}

/**
 * Select the sortable value for one model row.
 * @param row - model row.
 * @param key - sort column.
 * @returns comparable value.
 */
function modelSortValue(row: UsageModelRow, key: ModelSortKey): number | string | null {
  switch (key) {
    case 'model': return row.model
    case 'provider': return row.provider
    case 'input': return row.tokens.uncachedInputTokens
    case 'cacheRead': return row.tokens.cacheReadTokens
    case 'cacheWrite': return row.tokens.cacheWriteTokens
    case 'output': return row.tokens.outputTokens
    case 'cacheHit': return row.cacheHitRate
    case 'cost': return row.cost.totalCostUsd
    case 'savings': return row.cost.cacheSavingsUsd
  }
}

/**
 * Select the sortable value for one session row.
 * @param row - session row.
 * @param key - sort column.
 * @returns comparable value.
 */
function sessionSortValue(row: UsageSessionRow, key: SessionSortKey): number | string | null {
  switch (key) {
    case 'title': return row.title
    case 'updatedAt': return row.updatedAt
    case 'tokens': return row.tokens.totalTokens
    case 'cacheHit': return row.cacheHitRate
    case 'cost': return row.cost.totalCostUsd
    case 'turns': return row.turns
  }
}

/**
 * Shorten a list of model names for a compact table cell.
 * @param items - model or provider names.
 * @param limit - names shown before the overflow count.
 * @returns joined summary or an em dash.
 */
function summarizeList(items: readonly string[], limit = 2): string {
  const unique = [...new Set(items.filter(item => item.trim() !== ''))]
  if (unique.length === 0) return '—'
  if (unique.length <= limit) return unique.join(', ')
  return `${unique.slice(0, limit).join(', ')} +${unique.length - limit}`
}

/** Small source badge used by model, provider, and session rows. */
function SourceBadge({ source, t }: { readonly source: UsageSourceKind; readonly t: UsageTranslate }) {
  return <span className={css.sourceBadge} data-source={source}>{t(SOURCE_BADGE_KEYS[source])}</span>
}

/** Slim share-proportion bar with a percentage label. */
function ShareBar({ ratio, label }: { readonly ratio: number; readonly label: string }) {
  const width = clampRatio(ratio) * 100
  return (
    <div className={css.shareCell}>
      <div className={css.shareTrack} aria-hidden="true">
        <span className={css.shareFill} style={{ width: `${width}%` }} />
      </div>
      <span className={css.shareValue}>{label}</span>
    </div>
  )
}

/** Sortable column header rendered inside a table header cell. */
function SortHeader<K extends string>({ label, column, sort, numeric, t, onSort }: {
  readonly label: string
  readonly column: K
  readonly sort: SortState<K>
  readonly numeric: boolean
  readonly t: UsageTranslate
  readonly onSort: (key: K) => void
}) {
  const active = sort.key === column
  const handleClick = useCallback((): void => { onSort(column) }, [onSort, column])
  return (
    <button
      type="button"
      className={clsx(css.sortButton, active && css.sortButtonActive, numeric && css.sortButtonNumeric)}
      onClick={handleClick}
      title={t('table.sortBy', { column: label })}
      aria-label={t('table.sortBy', { column: label })}
    >
      <span>{label}</span>
      <span className={css.sortIndicator} aria-hidden="true">{active ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}</span>
    </button>
  )
}

/** Compact token table cell with the exact count in its tooltip. */
function TokenCell({ value }: { readonly value: number }) {
  return (
    <td className={css.numericCell} title={formatExactTokens(value)}>
      {formatCompactTokens(value)}
    </td>
  )
}

/** KPI tile shell with a consistent label/value rhythm. */
function KpiCard({ testId, label, children }: {
  readonly testId: string
  readonly label: string
  readonly children: ReactNode
}) {
  return (
    <article className={css.kpiCard} data-kpi={testId} aria-label={label}>
      <div className={css.kpiLabel}>{label}</div>
      {children}
    </article>
  )
}

/**
 * Render the full usage dashboard page.
 * @param props - injected store, session navigation, and localized copy.
 * @returns the dashboard page.
 */
export function UsageDashboardPage(props: UsageDashboardPageProps) {
  const {
    useUsage, onOpenSession, ensureLoaded, refresh, setRange, setSources, setProvider, setWorkspace,
    updatePricingSettings, upsertCustomPrice, deleteCustomPrice, syncLiteLlm, loadPricing, clearPricingFeedback, t,
  } = props
  const state = useUsage(selectUsageState)
  const { dashboard } = state
  const [customFrom, setCustomFrom] = useState(() => dateInputValue(Date.now() - 6 * DAY_MS))
  const [customTo, setCustomTo] = useState(() => dateInputValue(Date.now()))
  const [activeTab, setActiveTab] = useState<BreakdownTab>('models')
  const [modelSort, setModelSort] = useState<SortState<ModelSortKey>>({ key: 'cost', dir: 'desc' })
  const [sessionSort, setSessionSort] = useState<SortState<SessionSortKey>>({ key: 'updatedAt', dir: 'desc' })
  const [sessionSearch, setSessionSearch] = useState('')
  const [pricingOpen, setPricingOpen] = useState(false)
  const [pricingPrefill, setPricingPrefill] = useState<UsagePricePrefill | null>(null)

  useEffect(() => {
    void ensureLoaded()
  }, [ensureLoaded])

  const currency: UsageCurrency = state.pricing?.settings.currency ?? dashboard?.currency ?? 'USD'
  const rate = state.pricing?.settings.usdToCnyRate ?? dashboard?.usdToCnyRate ?? 7.25
  const now = Date.now()
  const initialLoading = dashboard === null
    && (state.dashboardStatus === 'idle' || state.dashboardStatus === 'loading')
  const refreshSpinning = state.refreshing || initialLoading
  const customFromMs = parseDateStart(customFrom)
  const customToMs = parseDateEnd(customTo)
  const customInvalid = customFromMs === null || customToMs === null || customFromMs > customToMs

  const modelRows = dashboard?.byModel ?? EMPTY_MODELS
  const sessionRows = dashboard?.sessions ?? EMPTY_SESSIONS

  const sortedModels = useMemo(() => {
    const factor = modelSort.dir === 'asc' ? 1 : -1
    return [...modelRows].sort((left, right) => {
      const compared = compareValues(modelSortValue(left, modelSort.key), modelSortValue(right, modelSort.key))
      return compared !== 0 ? compared * factor : left.model.localeCompare(right.model)
    })
  }, [modelRows, modelSort])

  const sortedSessions = useMemo(() => {
    const query = sessionSearch.trim().toLowerCase()
    const filtered = query === ''
      ? sessionRows
      : sessionRows.filter((row) => {
        const haystack = [
          row.title, row.sessionId, row.workspace ?? '', row.source, ...row.providers, ...row.models,
        ].join(' ').toLowerCase()
        return haystack.includes(query)
      })
    const factor = sessionSort.dir === 'asc' ? 1 : -1
    return [...filtered].sort((left, right) => {
      const compared = compareValues(sessionSortValue(left, sessionSort.key), sessionSortValue(right, sessionSort.key))
      return compared !== 0 ? compared * factor : right.updatedAt - left.updatedAt
    })
  }, [sessionRows, sessionSearch, sessionSort])

  const loading = refreshSpinning

  const openPricing = useCallback((): void => {
    clearPricingFeedback()
    setPricingPrefill(null)
    setPricingOpen(true)
  }, [clearPricingFeedback])
  const openPricingFor = useCallback((prefill: UsagePricePrefill): void => {
    clearPricingFeedback()
    setPricingPrefill(prefill)
    setPricingOpen(true)
  }, [clearPricingFeedback])
  const closePricing = useCallback((): void => {
    setPricingOpen(false)
    setPricingPrefill(null)
  }, [])
  const refreshClick = useCallback((): void => { void refresh() }, [refresh])
  const sortModels = useCallback((key: ModelSortKey): void => {
    setModelSort(current => nextSort(current, key))
  }, [])
  const sortSessions = useCallback((key: SessionSortKey): void => {
    setSessionSort(current => nextSort(current, key))
  }, [])

  const applyCustomRange = (fromValue: string, toValue: string): void => {
    const fromMs = parseDateStart(fromValue)
    const toMs = parseDateEnd(toValue)
    if (fromMs === null || toMs === null || fromMs > toMs) {
      void setRange('custom')
      return
    }
    void setRange('custom', fromMs, toMs)
  }

  const selectRange = (range: UsageTimeRange): void => {
    if (range === 'custom') {
      applyCustomRange(customFrom, customTo)
      return
    }
    void setRange(range)
  }

  const changeCurrency = (next: UsageCurrency): void => {
    if (next === currency || state.pricingBusy) return
    void updatePricingSettings({ currency: next })
  }

  const handleExport = useCallback((): void => {
    if (dashboard === null) return
    const csv = exportUsageCsv(dashboard)
    if (typeof URL.createObjectURL !== 'function') return
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `usage-${dashboard.range}-${new Date(dashboard.generatedAt).toISOString().slice(0, 10)}.csv`
    document.body.append(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
  }, [dashboard])

  const toggleSource = (source: UsageSourceKind): void => {
    const current = state.request.sources ?? []
    const next = current.includes(source) ? current.filter(item => item !== source) : [...current, source]
    void setSources(next)
  }

  const sourceEntries = dashboard === null
    ? []
    : dashboard.availableSources
      .filter(entry => entry.available || entry.sessionCount > 0)
      .slice()
      .sort((left, right) => (
        (SOURCE_ORDER_INDEX.get(left.source) ?? ALL_SOURCES.length)
        - (SOURCE_ORDER_INDEX.get(right.source) ?? ALL_SOURCES.length)
      ))
  const selectedSources = state.request.sources ?? []
  const workspaceOptions = dashboard?.availableWorkspaces ?? []

  const renderHeader = () => (
    <header className={css.header}>
      <div className={css.titleBlock}>
        <h1 className={css.pageTitle}>{t('title')}</h1>
        <p className={css.subtitle}>
          {dashboard === null
            ? ''
            : t('subtitle', {
              time: formatLocalizedDurationAgo(dashboard.generatedAt, now, t),
              range: rangeLabel(state.request.range, t),
              sessions: dashboard.kpi.sessionCount,
            })}
        </p>
      </div>
      <div className={css.headerActions}>
        <div className={css.currencyToggle} role="group" aria-label={t('currency.toggle')}>
          <button
            type="button"
            className={clsx(css.currencyOption, currency === 'USD' && css.currencyOptionActive)}
            aria-pressed={currency === 'USD'}
            disabled={state.pricingBusy}
            onClick={() => { changeCurrency('USD') }}
          >
            {t('currency.option.usd')}
          </button>
          <button
            type="button"
            className={clsx(css.currencyOption, currency === 'CNY' && css.currencyOptionActive)}
            aria-pressed={currency === 'CNY'}
            disabled={state.pricingBusy}
            onClick={() => { changeCurrency('CNY') }}
          >
            {t('currency.option.cny')}
          </button>
        </div>
        <Button
          variant="outline"
          size="sm"
          className={css.actionButton}
          icon={<IconSettingsOutlineRegular size={14} />}
          onClick={openPricing}
        >
          {t('action.pricing')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          className={css.actionButton}
          icon={<IconDownloadOutlineRegular size={14} />}
          onClick={handleExport}
          disabled={dashboard === null}
        >
          {t('action.export')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          className={css.actionButton}
          icon={<IconRefreshOutlineRegular size={14} className={clsx(loading && css.spinning)} />}
          onClick={refreshClick}
          disabled={loading}
          aria-busy={loading}
        >
          {loading ? t('action.refreshing') : t('action.refresh')}
        </Button>
      </div>
    </header>
  )

  const renderState = () => {
    if (initialLoading) {
      return (
        <div className={css.stateCard} role="status">
          <span className={css.spinner} aria-hidden="true" />
          <p>{t('state.loading')}</p>
        </div>
      )
    }
    return (
      <div className={css.stateCard} role="alert">
        <p>{t('state.error')}</p>
        <Button variant="outline" size="sm" onClick={refreshClick}>
          {t('state.retry')}
        </Button>
      </div>
    )
  }

  const renderFilters = (data: UsageDashboardResponse) => (
    <section className={css.toolbar}>
      <div className={css.toolbarRow}>
        <div className={css.rangeGroup} role="group" aria-label={t('filter.range')}>
          {(['today', '7d', '30d', 'all', 'custom'] as const).map(range => (
            <button
              key={range}
              type="button"
              className={clsx(css.pill, state.request.range === range && css.pillActive)}
              aria-pressed={state.request.range === range}
              onClick={() => { selectRange(range) }}
            >
              {rangeLabel(range, t)}
            </button>
          ))}
        </div>

        {state.request.range === 'custom' && (
          <div className={css.customRange}>
            <label className={css.dateField}>
              <span>{t('range.from')}</span>
              <input
                type="date"
                value={customFrom}
                aria-label={t('range.from')}
                onChange={(event) => {
                  const value = event.currentTarget.value
                  setCustomFrom(value)
                  applyCustomRange(value, customTo)
                }}
              />
            </label>
            <label className={css.dateField}>
              <span>{t('range.to')}</span>
              <input
                type="date"
                value={customTo}
                aria-label={t('range.to')}
                onChange={(event) => {
                  const value = event.currentTarget.value
                  setCustomTo(value)
                  applyCustomRange(customFrom, value)
                }}
              />
            </label>
          </div>
        )}

        {data.availableProviders.length > 1 && (
          <label className={css.selectField}>
            <span>{t('filter.provider')}</span>
            <select
              value={state.request.provider ?? ''}
              aria-label={t('filter.provider')}
              onChange={(event) => {
                const value = event.currentTarget.value
                void setProvider(value === '' ? undefined : value)
              }}
            >
              <option value="">{t('filter.provider.all')}</option>
              {data.availableProviders.map(provider => (
                <option key={provider} value={provider}>{provider}</option>
              ))}
            </select>
          </label>
        )}

        {workspaceOptions.length > 1 && (
          <label className={css.selectField}>
            <span>{t('filter.workspace')}</span>
            <select
              value={state.request.workspace ?? ''}
              aria-label={t('filter.workspace')}
              onChange={(event) => {
                const value = event.currentTarget.value
                void setWorkspace(value === '' ? undefined : value)
              }}
            >
              <option value="">{t('filter.workspace.all')}</option>
              {workspaceOptions.map((workspace) => {
                const label = data.byWorkspace.find(row => row.workspace === workspace)?.label
                return <option key={workspace} value={workspace}>{label ?? workspace}</option>
              })}
            </select>
          </label>
        )}
      </div>

      <div className={css.sourceChips} role="group" aria-label={t('filter.sources')}>
        <button
          type="button"
          className={clsx(css.pill, selectedSources.length === 0 && css.pillActive)}
          aria-pressed={selectedSources.length === 0}
          onClick={() => { void setSources(undefined) }}
        >
          {t('source.all')}
        </button>
        {sourceEntries.map((entry) => {
          const active = selectedSources.includes(entry.source)
          return (
            <button
              key={entry.source}
              type="button"
              className={clsx(css.pill, css.sourcePill, active && css.pillActive)}
              aria-pressed={active}
              onClick={() => { toggleSource(entry.source) }}
            >
              {t(SOURCE_LABEL_KEYS[entry.source])}
              <span className={css.sourceCount}>({entry.sessionCount})</span>
            </button>
          )
        })}
      </div>

      {state.request.range === 'custom' && customInvalid && (
        <p className={css.rangeError} role="alert">{t('range.invalid')}</p>
      )}
    </section>
  )

  const renderKpis = (data: UsageDashboardResponse) => {
    const { kpi } = data
    const { tokens, cost } = kpi
    const cacheCost = cost.cacheReadCostUsd + cost.cacheWriteCostUsd
    const grossCost = cost.totalCostUsd + cost.cacheSavingsUsd
    const savedRatio = grossCost > 0 ? cost.cacheSavingsUsd / grossCost : 0
    const promptTokens = tokens.cacheReadTokens + tokens.uncachedInputTokens + tokens.cacheWriteTokens
    const hitRatio = kpi.cacheHitRate === null ? null : clampRatio(kpi.cacheHitRate)
    const tokenParts = [
      { key: 'uncached', label: t('token.uncachedInput'), value: tokens.uncachedInputTokens, color: 'var(--usage-series-1)' },
      { key: 'cacheRead', label: t('token.cacheRead'), value: tokens.cacheReadTokens, color: 'var(--usage-series-2)' },
      { key: 'cacheWrite', label: t('token.cacheWrite'), value: tokens.cacheWriteTokens, color: 'var(--usage-series-3)' },
      { key: 'output', label: t('token.output'), value: tokens.outputTokens, color: 'var(--usage-series-4)' },
    ]
    const tokenSum = tokenParts.reduce((sum, part) => sum + Math.max(0, part.value), 0)
    return (
      <div className={css.kpiGrid}>
        <KpiCard testId="cost" label={t('kpi.cost.label')}>
          <div className={css.kpiValue}>{formatCost(cost.totalCostUsd, currency, rate)}</div>
          <div className={css.kpiSub}>
            {t('kpi.cost.breakdown', {
              input: formatCost(cost.inputCostUsd, currency, rate),
              output: formatCost(cost.outputCostUsd, currency, rate),
              cache: formatCost(cacheCost, currency, rate),
            })}
          </div>
          {cost.unpricedTokens > 0 && (
            <span className={css.warnBadge}>
              <IconWarningTriangleOutlineRegular size={12} />
              {t('kpi.cost.unpriced', { tokens: formatCompactTokens(cost.unpricedTokens) })}
            </span>
          )}
        </KpiCard>

        <KpiCard testId="savings" label={t('kpi.savings.label')}>
          <div className={clsx(css.kpiValue, css.kpiValueSuccess)}>
            {t('kpi.savings.value', { amount: formatCost(cost.cacheSavingsUsd, currency, rate) })}
          </div>
          <div className={css.kpiSub}>{t('kpi.savings.subtitle', { percent: formatPercent(savedRatio) })}</div>
        </KpiCard>

        <KpiCard testId="cacheHit" label={t('kpi.cacheHit.label')}>
          <div className={css.kpiValue}>
            {kpi.cacheHitRate === null ? t('kpi.cacheHit.none') : formatPercent(kpi.cacheHitRate)}
          </div>
          <div
            className={css.progressTrack}
            role="progressbar"
            aria-label={t('kpi.cacheHit.label')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round((hitRatio ?? 0) * 100)}
          >
            <span className={css.progressFill} style={{ width: `${(hitRatio ?? 0) * 100}%` }} />
          </div>
          <div className={css.kpiSub}>
            {t('kpi.cacheHit.subtitle', {
              cached: formatCompactTokens(tokens.cacheReadTokens),
              total: formatCompactTokens(promptTokens),
            })}
          </div>
        </KpiCard>

        <KpiCard testId="tokens" label={t('kpi.tokens.label')}>
          <div className={css.kpiValue} title={formatExactTokens(tokens.totalTokens)}>
            {formatCompactTokens(tokens.totalTokens)}
          </div>
          <div className={css.stackedBar} aria-hidden="true">
            {tokenSum > 0
              ? tokenParts.filter(part => part.value > 0).map(part => (
                <span
                  key={part.key}
                  className={css.stackedSegment}
                  style={{ flexGrow: part.value, background: part.color }}
                />
              ))
              : <span className={css.stackedEmpty} />}
          </div>
          <ul className={css.tokenLegend}>
            {tokenParts.map(part => (
              <li key={part.key} className={css.tokenLegendItem}>
                <span className={css.legendSwatch} style={{ background: part.color }} aria-hidden="true" />
                <span className={css.tokenLegendLabel}>{part.label}</span>
                <span className={css.tokenLegendValue}>{formatCompactTokens(part.value)}</span>
              </li>
            ))}
          </ul>
          <div className={css.kpiSub}>{t('kpi.tokens.subtitle', { count: kpi.sessionCount })}</div>
        </KpiCard>

        <KpiCard testId="sessions" label={t('kpi.sessions.label')}>
          <div className={css.kpiValue}>{t('kpi.sessions.value', { count: kpi.sessionCount })}</div>
          <div className={css.kpiSub}>
            {t('kpi.sessions.subtitle', { turns: kpi.turnCount, steps: kpi.stepCount })}
          </div>
        </KpiCard>

        <KpiCard testId="model" label={t('kpi.model.label')}>
          {kpi.topModel !== undefined && kpi.topModel !== ''
            ? <span className={css.modelPill} title={kpi.topModel}>{kpi.topModel}</span>
            : <div className={css.kpiMuted}>{t('kpi.model.none')}</div>}
          <div className={css.kpiSub}>
            {kpi.avgTokensPerSecond !== null && Number.isFinite(kpi.avgTokensPerSecond)
              ? t('kpi.model.speed', { speed: kpi.avgTokensPerSecond.toFixed(1) })
              : t('kpi.model.speedNone')}
          </div>
        </KpiCard>
      </div>
    )
  }

  const renderModelsTab = (data: UsageDashboardResponse) => {
    const totalCost = data.kpi.cost.totalCostUsd
    const totalTokens = data.kpi.tokens.totalTokens
    if (sortedModels.length === 0) return <p className={css.tableEmpty}>{t('empty.models')}</p>
    return (
      <div className={css.tableWrap}>
        <table className={css.table}>
          <caption className={css.srOnly}>{t('tab.models')}</caption>
          <thead>
            <tr>
              <th scope="col" aria-sort={modelSort.key === 'model' ? (modelSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <SortHeader label={t('col.model')} column="model" sort={modelSort} numeric={false} t={t} onSort={sortModels} />
              </th>
              <th scope="col" aria-sort={modelSort.key === 'provider' ? (modelSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <SortHeader label={t('col.provider')} column="provider" sort={modelSort} numeric={false} t={t} onSort={sortModels} />
              </th>
              <th scope="col" className={css.numericCell} aria-sort={modelSort.key === 'input' ? (modelSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <SortHeader label={t('col.input')} column="input" sort={modelSort} numeric t={t} onSort={sortModels} />
              </th>
              <th scope="col" className={css.numericCell} aria-sort={modelSort.key === 'cacheRead' ? (modelSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <SortHeader label={t('col.cacheRead')} column="cacheRead" sort={modelSort} numeric t={t} onSort={sortModels} />
              </th>
              <th scope="col" className={css.numericCell} aria-sort={modelSort.key === 'cacheWrite' ? (modelSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <SortHeader label={t('col.cacheWrite')} column="cacheWrite" sort={modelSort} numeric t={t} onSort={sortModels} />
              </th>
              <th scope="col" className={css.numericCell} aria-sort={modelSort.key === 'output' ? (modelSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <SortHeader label={t('col.output')} column="output" sort={modelSort} numeric t={t} onSort={sortModels} />
              </th>
              <th scope="col" className={css.numericCell} aria-sort={modelSort.key === 'cacheHit' ? (modelSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <SortHeader label={t('col.cacheHit')} column="cacheHit" sort={modelSort} numeric t={t} onSort={sortModels} />
              </th>
              <th scope="col" className={css.numericCell} aria-sort={modelSort.key === 'cost' ? (modelSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <SortHeader label={t('col.cost')} column="cost" sort={modelSort} numeric t={t} onSort={sortModels} />
              </th>
              <th scope="col" className={css.numericCell} aria-sort={modelSort.key === 'savings' ? (modelSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <SortHeader label={t('col.savings')} column="savings" sort={modelSort} numeric t={t} onSort={sortModels} />
              </th>
              <th scope="col" className={css.shareHeader}>{t('col.share')}</th>
            </tr>
          </thead>
          <tbody>
            {sortedModels.map((row) => {
              const share = totalCost > 0
                ? shareOf(row.cost.totalCostUsd, totalCost)
                : shareOf(row.tokens.totalTokens, totalTokens)
              return (
                <tr key={`${row.source}:${row.provider}:${row.model}`}>
                  <td>
                    <div className={css.modelCell}>
                      <span className={css.modelName}>{row.model}</span>
                      <div className={css.modelActions}>
                        {row.missingPrice && (
                          <span className={css.unpricedBadge}>
                            <IconWarningTriangleOutlineRegular size={12} />
                            {t('model.missingPrice')}
                          </span>
                        )}
                        {row.missingPrice
                          ? (
                            <button
                              type="button"
                              className={clsx(css.priceAction, css.priceActionWarn)}
                              onClick={() => { openPricingFor({ modelPattern: row.model, provider: row.provider }) }}
                            >
                              {t('model.setPrice')}
                            </button>
                          )
                          : (
                            <button
                              type="button"
                              className={css.priceAction}
                              aria-label={t('model.setPriceAria', { model: row.model })}
                              title={t('model.setPriceAria', { model: row.model })}
                              onClick={() => { openPricingFor({ modelPattern: row.model, provider: row.provider }) }}
                            >
                              <IconSettingsOutlineRegular size={12} />
                            </button>
                          )}
                      </div>
                    </div>
                  </td>
                  <td>
                    <div className={css.providerCell}>
                      <span className={css.providerName}>{row.provider}</span>
                      <SourceBadge source={row.source} t={t} />
                    </div>
                  </td>
                  <TokenCell value={row.tokens.uncachedInputTokens} />
                  <TokenCell value={row.tokens.cacheReadTokens} />
                  <TokenCell value={row.tokens.cacheWriteTokens} />
                  <TokenCell value={row.tokens.outputTokens} />
                  <td className={css.numericCell}>{formatPercent(row.cacheHitRate)}</td>
                  <td className={css.numericCell}>{formatCost(row.cost.totalCostUsd, currency, rate)}</td>
                  <td className={clsx(css.numericCell, css.savingsCell)}>{formatCost(row.cost.cacheSavingsUsd, currency, rate)}</td>
                  <td>
                    <ShareBar ratio={share} label={formatPercent(share, 0)} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }

  const renderProvidersTab = (data: UsageDashboardResponse) => {
    if (data.byProvider.length === 0) return <p className={css.tableEmpty}>{t('empty.providers')}</p>
    const totalCost = data.kpi.cost.totalCostUsd
    const totalTokens = data.kpi.tokens.totalTokens
    return (
      <div className={css.providerGrid}>
        {data.byProvider.map((row) => {
          const share = totalCost > 0
            ? shareOf(row.cost.totalCostUsd, totalCost)
            : shareOf(row.tokens.totalTokens, totalTokens)
          return (
            <article key={`${row.source}:${row.provider}`} className={css.providerCard}>
              <div className={css.providerCardHead}>
                <div className={css.providerCardTitle}>
                  <h3>{row.label || row.provider}</h3>
                  <SourceBadge source={row.source} t={t} />
                </div>
                <span className={css.providerCardCost}>{formatCost(row.cost.totalCostUsd, currency, rate)}</span>
              </div>
              <div className={css.providerMeta}>
                <span>{t('count.models', { count: row.modelCount })}</span>
                <span>{t('col.tokens')}: {formatCompactTokens(row.tokens.totalTokens)}</span>
                <span>{t('col.cacheHit')}: {formatPercent(row.cacheHitRate)}</span>
                <span>{t('col.sessions')}: {row.sessionCount}</span>
              </div>
              <div className={css.proportionBlock}>
                <div className={css.proportionHead}>
                  <span>{t('provider.share')}</span>
                  <span>{formatPercent(share)}</span>
                </div>
                <div className={css.shareTrack} aria-hidden="true">
                  <span className={css.shareFill} style={{ width: `${clampRatio(share) * 100}%` }} />
                </div>
              </div>
              <div className={css.providerSavings}>
                {t('col.savings')}: {formatCost(row.cost.cacheSavingsUsd, currency, rate)}
              </div>
            </article>
          )
        })}
      </div>
    )
  }

  const renderWorkspacesTab = (data: UsageDashboardResponse) => {
    if (data.byWorkspace.length === 0) return <p className={css.tableEmpty}>{t('empty.workspaces')}</p>
    const totalCost = data.kpi.cost.totalCostUsd
    const totalTokens = data.kpi.tokens.totalTokens
    return (
      <div className={css.tableWrap}>
        <table className={css.table}>
          <caption className={css.srOnly}>{t('tab.workspaces')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('col.workspace')}</th>
              <th scope="col" className={css.numericCell}>{t('col.sessions')}</th>
              <th scope="col" className={css.numericCell}>{t('col.tokens')}</th>
              <th scope="col" className={css.numericCell}>{t('col.cacheHit')}</th>
              <th scope="col" className={css.numericCell}>{t('col.cost')}</th>
              <th scope="col" className={css.shareHeader}>{t('col.share')}</th>
            </tr>
          </thead>
          <tbody>
            {data.byWorkspace.map((row) => {
              const share = totalCost > 0
                ? shareOf(row.cost.totalCostUsd, totalCost)
                : shareOf(row.tokens.totalTokens, totalTokens)
              return (
                <tr key={row.workspace}>
                  <td>
                    <div className={css.workspaceCell}>
                      <span className={css.workspaceLabel}>{row.label || row.workspace || t('workspace.ungrouped')}</span>
                      {row.workspace !== '' && row.workspace !== row.label && (
                        <span className={css.workspacePath} title={row.workspace}>{row.workspace}</span>
                      )}
                    </div>
                  </td>
                  <td className={css.numericCell}>{row.sessionCount}</td>
                  <TokenCell value={row.tokens.totalTokens} />
                  <td className={css.numericCell}>{formatPercent(row.cacheHitRate)}</td>
                  <td className={css.numericCell}>{formatCost(row.cost.totalCostUsd, currency, rate)}</td>
                  <td>
                    <ShareBar ratio={share} label={formatPercent(share, 0)} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }

  const renderSessionsTab = () => {
    if (sessionRows.length === 0) return <p className={css.tableEmpty}>{t('empty.sessions')}</p>
    return (
      <>
        <div className={css.sessionToolbar}>
          <input
            type="search"
            className={css.searchInput}
            value={sessionSearch}
            placeholder={t('sessions.searchPlaceholder')}
            aria-label={t('sessions.searchLabel')}
            onChange={(event) => { setSessionSearch(event.currentTarget.value) }}
          />
        </div>
        {sortedSessions.length === 0
          ? <p className={css.tableEmpty}>{t('sessions.noMatches')}</p>
          : (
            <div className={css.tableWrap}>
              <table className={css.table}>
                <caption className={css.srOnly}>{t('tab.sessions')}</caption>
                <thead>
                  <tr>
                    <th scope="col" aria-sort={sessionSort.key === 'title' ? (sessionSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                      <SortHeader label={t('col.session')} column="title" sort={sessionSort} numeric={false} t={t} onSort={sortSessions} />
                    </th>
                    <th scope="col">{t('col.source')}</th>
                    <th scope="col">{t('col.models')}</th>
                    <th scope="col" className={css.numericCell} aria-sort={sessionSort.key === 'turns' ? (sessionSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                      <SortHeader label={t('col.turns')} column="turns" sort={sessionSort} numeric t={t} onSort={sortSessions} />
                    </th>
                    <th scope="col" className={css.numericCell} aria-sort={sessionSort.key === 'tokens' ? (sessionSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                      <SortHeader label={t('col.tokens')} column="tokens" sort={sessionSort} numeric t={t} onSort={sortSessions} />
                    </th>
                    <th scope="col" className={css.numericCell} aria-sort={sessionSort.key === 'cacheHit' ? (sessionSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                      <SortHeader label={t('col.cacheHit')} column="cacheHit" sort={sessionSort} numeric t={t} onSort={sortSessions} />
                    </th>
                    <th scope="col" className={css.numericCell} aria-sort={sessionSort.key === 'cost' ? (sessionSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                      <SortHeader label={t('col.cost')} column="cost" sort={sessionSort} numeric t={t} onSort={sortSessions} />
                    </th>
                    <th scope="col" className={css.numericCell} aria-sort={sessionSort.key === 'updatedAt' ? (sessionSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                      <SortHeader label={t('col.updated')} column="updatedAt" sort={sessionSort} numeric t={t} onSort={sortSessions} />
                    </th>
                    <th scope="col">{t('col.action')}</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedSessions.map((row) => {
                    const title = row.title.trim() === '' ? t('sessions.untitled') : row.title
                    const modelsSummary = summarizeList(row.models)
                    const modelsTitle = row.models.join(', ')
                    return (
                      <tr key={row.sessionId}>
                        <td>
                          <div className={css.sessionCell}>
                            <span className={css.sessionTitle} title={title}>{title}</span>
                            {row.workspace !== undefined && row.workspace !== '' && (
                              <span className={css.sessionWorkspace} title={row.workspace}>{row.workspace}</span>
                            )}
                          </div>
                        </td>
                        <td><SourceBadge source={row.source} t={t} /></td>
                        <td>
                          <span className={css.modelsCell} title={modelsTitle}>{modelsSummary}</span>
                        </td>
                        <td className={css.numericCell}>{row.turns}</td>
                        <TokenCell value={row.tokens.totalTokens} />
                        <td className={css.numericCell}>{formatPercent(row.cacheHitRate)}</td>
                        <td className={css.numericCell}>{formatCost(row.cost.totalCostUsd, currency, rate)}</td>
                        <td className={css.numericCell}>
                          <time dateTime={new Date(row.updatedAt).toISOString()} title={new Date(row.updatedAt).toLocaleString()}>
                            {formatLocalizedDurationAgo(row.updatedAt, now, t)}
                          </time>
                        </td>
                        <td>
                          {row.canOpenInDsh
                            ? (
                              <button
                                type="button"
                                className={css.openButton}
                                aria-label={t('sessions.openAria', { title })}
                                onClick={() => { onOpenSession(row.sessionId) }}
                              >
                                <span>{t('sessions.open')}</span>
                                <IconRightUpOutlineRegular size={12} />
                              </button>
                            )
                            : <span className={css.mutedDash}>—</span>}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
      </>
    )
  }

  return (
    <div className={css.page}>
      <div className={css.pageScroll}>
        <div className={css.pageContent}>
          {renderHeader()}
          {dashboard === null
            ? renderState()
            : (
              <div className={clsx(css.dashboardBody, state.refreshing && css.dashboardRefreshing)} aria-busy={state.refreshing}>
                {renderFilters(dashboard)}
                {renderKpis(dashboard)}
                <UsageCharts buckets={dashboard.series} currency={currency} rate={rate} t={t} />
                <section className={css.breakdownCard} aria-label={t('tabs.label')}>
                  <div className={css.tabsRow}>
                    <div className={css.tabs} role="tablist" aria-label={t('tabs.label')}>
                      {BREAKDOWN_TABS.map(tab => (
                        <button
                          key={tab.key}
                          id={`usage-tab-${tab.key}`}
                          type="button"
                          role="tab"
                          aria-selected={activeTab === tab.key}
                          aria-controls={`usage-panel-${tab.key}`}
                          className={clsx(css.tab, activeTab === tab.key && css.tabActive)}
                          onClick={() => { setActiveTab(tab.key) }}
                        >
                          {t(tab.labelKey)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div
                    id={`usage-panel-${activeTab}`}
                    role="tabpanel"
                    aria-labelledby={`usage-tab-${activeTab}`}
                    className={css.tabPanel}
                  >
                    {activeTab === 'models' && renderModelsTab(dashboard)}
                    {activeTab === 'providers' && renderProvidersTab(dashboard)}
                    {activeTab === 'workspaces' && renderWorkspacesTab(dashboard)}
                    {activeTab === 'sessions' && renderSessionsTab()}
                  </div>
                </section>
              </div>
            )}
        </div>
      </div>
      <PricingModal
        open={pricingOpen}
        onClose={closePricing}
        state={state}
        prefill={pricingPrefill}
        updatePricingSettings={updatePricingSettings}
        upsertCustomPrice={upsertCustomPrice}
        deleteCustomPrice={deleteCustomPrice}
        syncLiteLlm={syncLiteLlm}
        loadPricing={loadPricing}
        t={t}
      />
    </div>
  )
}
