/**
 * Observable store and Remote helpers for the usage analytics dashboard.
 * The store owns the selected dashboard request, the latest dashboard and
 * pricing snapshots, and every pricing mutation; the page subscribes through
 * `useSyncExternalStore`.
 */
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  PricingCatalogResponse, SyncLiteLlmResult, UpdatePricingSettingsRequest, UpsertCustomPriceRequest,
  UsageAnalyticsRemoteClient, UsageDashboardRequest, UsageDashboardResponse, UsageSourceKind, UsageTimeRange,
} from './types.ts'

/** Lazily resolves the typed `usageAnalytics` Remote face from the client context. */
export type UsageAnalyticsProvider = () => UsageAnalyticsRemoteClient | undefined

/** Load phase of one asynchronous resource. */
export type UsageLoadStatus = 'idle' | 'loading' | 'ready' | 'error'

/** Non-load feedback from a pricing mutation. */
export type PricingNotice = 'settingsSaved' | 'priceSaved' | 'priceDeleted'

/** Pricing failure bucket shown by the pricing dialog. */
export type PricingErrorKind = 'load' | 'settings' | 'priceSave' | 'priceDelete'

/** Latest LiteLLM sync outcome. */
export interface UsageSyncOutcome {
  /** Whether the sync reported success. */
  readonly ok: boolean
  /** Host result when the call reached the service. */
  readonly result: SyncLiteLlmResult | null
}

/** Plain callback face injected into the dashboard page for store reads and writes. */
export interface UsageStoreActions {
  /** Publish the first dashboard and pricing reads once. */
  readonly ensureLoaded: () => Promise<void>
  /** Re-read the dashboard for the active request. */
  readonly refresh: () => Promise<void>
  /** Select a time range, optionally with custom bounds. */
  readonly setRange: (range: UsageTimeRange, fromMs?: number, toMs?: number) => Promise<void>
  /** Select one or more sources; undefined clears the filter. */
  readonly setSources: (sources?: readonly UsageSourceKind[]) => Promise<void>
  /** Filter to one provider; undefined clears the filter. */
  readonly setProvider: (provider?: string) => Promise<void>
  /** Filter to one workspace; undefined clears the filter. */
  readonly setWorkspace: (workspace?: string) => Promise<void>
  /** Persist currency and exchange-rate settings. */
  readonly updatePricingSettings: (patch: UpdatePricingSettingsRequest) => Promise<void>
  /** Create or replace a custom model price. */
  readonly upsertCustomPrice: (entry: UpsertCustomPriceRequest) => Promise<void>
  /** Delete a custom model price override. */
  readonly deleteCustomPrice: (modelPattern: string) => Promise<void>
  /** Trigger a LiteLLM pricing sync. */
  readonly syncLiteLlm: () => Promise<void>
  /** Re-read the pricing catalog. */
  readonly loadPricing: () => Promise<void>
  /** Clear transient pricing feedback. */
  readonly clearPricingFeedback: () => void
}

/**
 * Build the plain callback face over one store for a slot inject closure.
 * @param store - owning usage store.
 * @returns callbacks bound to the store's methods.
 */
export function createUsageStoreActions(store: UsageStore): UsageStoreActions {
  return {
    ensureLoaded: () => store.ensureLoaded(),
    refresh: () => store.refresh(),
    setRange: (range, fromMs, toMs) => store.setRange(range, fromMs, toMs),
    setSources: sources => store.setSources(sources),
    setProvider: provider => store.setProvider(provider),
    setWorkspace: workspace => store.setWorkspace(workspace),
    updatePricingSettings: patch => store.updatePricingSettings(patch),
    upsertCustomPrice: entry => store.upsertCustomPrice(entry),
    deleteCustomPrice: modelPattern => store.deleteCustomPrice(modelPattern),
    syncLiteLlm: () => store.syncLiteLlm(),
    loadPricing: () => store.loadPricing(),
    clearPricingFeedback: () => { store.clearPricingFeedback() },
  }
}

/** Immutable snapshot rendered by the dashboard page. */
export interface UsageStoreState {
  /** Active dashboard request. */
  readonly request: UsageDashboardRequest
  /** Latest dashboard payload, retained while a newer request is in flight. */
  readonly dashboard: UsageDashboardResponse | null
  /** Load phase of the first dashboard read. */
  readonly dashboardStatus: UsageLoadStatus
  /** Whether a dashboard request is in flight while older data stays visible. */
  readonly refreshing: boolean
  /** Latest pricing catalog. */
  readonly pricing: PricingCatalogResponse | null
  /** Load phase of the pricing catalog. */
  readonly pricingStatus: UsageLoadStatus
  /** Whether a settings or custom-price mutation is in flight. */
  readonly pricingBusy: boolean
  /** Last successful pricing mutation. */
  readonly pricingNotice: PricingNotice | null
  /** Last pricing failure bucket. */
  readonly pricingError: PricingErrorKind | null
  /** Whether a LiteLLM sync is in flight. */
  readonly syncing: boolean
  /** Last LiteLLM sync outcome. */
  readonly syncOutcome: UsageSyncOutcome | null
}

/** Mutable request draft used to build exact-optional requests. */
interface RequestFields {
  range: UsageTimeRange
  fromMs?: number
  toMs?: number
  sources?: readonly UsageSourceKind[]
  provider?: string
  model?: string
  workspace?: string
  granularity?: 'hour' | 'day'
}

/**
 * Extract the typed `usageAnalytics` namespace from a Client Remote service.
 * @param remote - the client's `ctx.remote` service object.
 * @returns the typed namespace, or undefined before the Remote assembly binds it.
 */
export function resolveUsageAnalytics(remote: unknown): UsageAnalyticsRemoteClient | undefined {
  if (typeof remote !== 'object' || remote === null) return undefined
  const candidate = (remote as { readonly usageAnalytics?: unknown }).usageAnalytics
  if (typeof candidate !== 'object' || candidate === null) return undefined
  return candidate as UsageAnalyticsRemoteClient
}

/**
 * Invoke one Remote method, folding a missing binding or rejected promise into
 * an absent result so callers share one failure path.
 * @param provider - lazy Remote face provider.
 * @param call - method invocation over the resolved face.
 * @returns the Remote result, or undefined when unavailable or rejected.
 */
async function invokeRemote<T>(
  provider: UsageAnalyticsProvider,
  call: (client: UsageAnalyticsRemoteClient) => Promise<RemoteResult<T>>,
): Promise<RemoteResult<T> | undefined> {
  try {
    const client = provider()
    if (client === undefined) return undefined
    return await call(client)
  } catch (_rejected) {
    return undefined
  }
}

/**
 * Convert a request into a draft whose absent fields can be cleared with `delete`.
 * @param request - current request.
 * @returns a mutable draft carrying the request's defined fields.
 */
function requestFields(request: UsageDashboardRequest): RequestFields {
  return {
    range: request.range,
    ...(request.fromMs !== undefined ? { fromMs: request.fromMs } : {}),
    ...(request.toMs !== undefined ? { toMs: request.toMs } : {}),
    ...(request.sources !== undefined ? { sources: request.sources } : {}),
    ...(request.provider !== undefined ? { provider: request.provider } : {}),
    ...(request.model !== undefined ? { model: request.model } : {}),
    ...(request.workspace !== undefined ? { workspace: request.workspace } : {}),
    ...(request.granularity !== undefined ? { granularity: request.granularity } : {}),
  }
}

/**
 * Build an exact-optional request from a draft, dropping empty filters.
 * @param fields - draft request fields.
 * @returns a request safe to pass across the Remote boundary.
 */
function buildRequest(fields: RequestFields): UsageDashboardRequest {
  const request: { -readonly [K in keyof UsageDashboardRequest]: UsageDashboardRequest[K] } = { range: fields.range }
  if (fields.fromMs !== undefined) request.fromMs = fields.fromMs
  if (fields.toMs !== undefined) request.toMs = fields.toMs
  if (fields.sources !== undefined && fields.sources.length > 0) request.sources = [...fields.sources]
  if (fields.provider !== undefined && fields.provider !== '') request.provider = fields.provider
  if (fields.model !== undefined && fields.model !== '') request.model = fields.model
  if (fields.workspace !== undefined && fields.workspace !== '') request.workspace = fields.workspace
  if (fields.granularity !== undefined) request.granularity = fields.granularity
  return request
}

/**
 * Whether a request has enough information to be fetched.
 * @param request - request to validate.
 * @returns false for an incomplete or inverted custom date range.
 */
function requestIsFetchable(request: UsageDashboardRequest): boolean {
  if (request.range !== 'custom') return true
  return request.fromMs !== undefined && request.toMs !== undefined && request.fromMs <= request.toMs
}

/**
 * Observable controller for the usage dashboard and pricing dialog.
 */
export class UsageStore {
  private state: UsageStoreState
  private readonly listeners = new Set<() => void>()
  private dashboardSeq = 0
  private pricingSeq = 0
  private mutationSeq = 0
  private ensureStarted = false
  private disposed = false

  /** Check disposal through a helper so TypeScript does not narrow the flag across awaits. */
  private isDisposed(): boolean {
    return this.disposed
  }

  /**
   * @param provider - resolves the typed Remote face for each call.
   * @param initialRange - starting time range, defaulting to the last 30 days.
   */
  constructor(private readonly provider: UsageAnalyticsProvider, initialRange: UsageTimeRange = '30d') {
    this.state = {
      request: { range: initialRange },
      dashboard: null,
      dashboardStatus: 'idle',
      refreshing: false,
      pricing: null,
      pricingStatus: 'idle',
      pricingBusy: false,
      pricingNotice: null,
      pricingError: null,
      syncing: false,
      syncOutcome: null,
    }
  }

  /** Current immutable snapshot. */
  readonly getSnapshot = (): UsageStoreState => this.state

  /**
   * Subscribe to snapshot replacements.
   * @param listener - called after every change.
   * @returns unsubscribe function.
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Stop publishing updates and ignore in-flight responses.
   */
  dispose(): void {
    this.disposed = true
    this.dashboardSeq += 1
    this.pricingSeq += 1
    this.mutationSeq += 1
    this.listeners.clear()
  }

  /**
   * Publish the first dashboard and pricing reads once.
   * @returns resolution after both reads settle.
   */
  ensureLoaded(): Promise<void> {
    if (this.disposed || this.ensureStarted) return Promise.resolve()
    this.ensureStarted = true
    return Promise.all([this.refresh(), this.loadPricing()]).then(() => undefined)
  }

  /**
   * Re-read the dashboard for the active request, keeping stale data visible.
   * @returns resolution after the read settles.
   */
  async refresh(): Promise<void> {
    if (this.disposed) return
    const seq = ++this.dashboardSeq
    const hasDashboard = this.state.dashboard !== null
    this.set(hasDashboard
      ? { refreshing: true }
      : { dashboardStatus: 'loading', refreshing: false })
    const result = await invokeRemote(this.provider, client => client.getDashboard(this.state.request))
    if (this.isDisposed() || seq !== this.dashboardSeq) return
    if (result?.ok === true) {
      this.set({ dashboard: result.value, dashboardStatus: 'ready', refreshing: false })
    } else if (hasDashboard) {
      this.set({ refreshing: false })
    } else {
      this.set({ dashboardStatus: 'error', refreshing: false })
    }
  }

  /**
   * Select a time range, optionally with custom start/end epoch milliseconds.
   * @param range - range preset or `custom`.
   * @param fromMs - inclusive start for custom ranges.
   * @param toMs - inclusive end for custom ranges.
   * @returns resolution after the scoped read settles.
   */
  setRange(range: UsageTimeRange, fromMs?: number, toMs?: number): Promise<void> {
    return this.updateRequest((fields) => {
      fields.range = range
      if (range === 'custom' && fromMs !== undefined && toMs !== undefined) {
        fields.fromMs = fromMs
        fields.toMs = toMs
      } else {
        delete fields.fromMs
        delete fields.toMs
      }
    })
  }

  /**
   * Select one or more sources; an empty selection clears the source filter.
   * @param sources - selected sources or undefined for all sources.
   * @returns resolution after the scoped read settles.
   */
  setSources(sources?: readonly UsageSourceKind[]): Promise<void> {
    return this.updateRequest((fields) => {
      if (sources === undefined || sources.length === 0) delete fields.sources
      else fields.sources = [...sources]
    })
  }

  /**
   * Filter to one provider; undefined clears the filter.
   * @param provider - provider identifier.
   * @returns resolution after the scoped read settles.
   */
  setProvider(provider?: string): Promise<void> {
    return this.updateRequest((fields) => {
      if (provider === undefined || provider === '') delete fields.provider
      else fields.provider = provider
    })
  }

  /**
   * Filter to one model; undefined clears the filter.
   * @param model - model identifier.
   * @returns resolution after the scoped read settles.
   */
  setModel(model?: string): Promise<void> {
    return this.updateRequest((fields) => {
      if (model === undefined || model === '') delete fields.model
      else fields.model = model
    })
  }

  /**
   * Filter to one workspace; undefined clears the filter.
   * @param workspace - workspace identifier.
   * @returns resolution after the scoped read settles.
   */
  setWorkspace(workspace?: string): Promise<void> {
    return this.updateRequest((fields) => {
      if (workspace === undefined || workspace === '') delete fields.workspace
      else fields.workspace = workspace
    })
  }

  /**
   * Read the pricing catalog and settings.
   * @returns resolution after the read settles.
   */
  async loadPricing(): Promise<void> {
    if (this.disposed) return
    const seq = ++this.pricingSeq
    const hasPricing = this.state.pricing !== null
    this.set(hasPricing
      ? { pricingError: this.state.pricingError === 'load' ? null : this.state.pricingError }
      : { pricingStatus: 'loading', pricingError: null })
    const result = await invokeRemote(this.provider, client => client.getPricing())
    if (this.isDisposed() || seq !== this.pricingSeq) return
    if (result?.ok === true) {
      this.set({ pricing: result.value, pricingStatus: 'ready', pricingError: null })
    } else {
      this.set(hasPricing
        ? { pricingStatus: 'ready', pricingError: 'load' }
        : { pricingStatus: 'error', pricingError: 'load' })
    }
  }

  /**
   * Persist currency and exchange-rate settings, then refresh the dashboard.
   * @param patch - fields to persist.
   * @returns resolution after the refresh settles.
   */
  async updatePricingSettings(patch: UpdatePricingSettingsRequest): Promise<void> {
    if (this.disposed) return
    const seq = ++this.mutationSeq
    this.set({ pricingBusy: true, pricingNotice: null, pricingError: null })
    const result = await invokeRemote(this.provider, client => client.updatePricingSettings(patch))
    if (this.isDisposed() || seq !== this.mutationSeq) return
    if (result?.ok !== true) {
      this.set({ pricingBusy: false, pricingError: 'settings' })
      return
    }
    this.set({
      pricing: result.value, pricingStatus: 'ready', pricingBusy: false,
      pricingNotice: 'settingsSaved', pricingError: null,
    })
    await this.refresh()
  }

  /**
   * Create or replace a custom model price, then refresh pricing and the dashboard.
   * @param entry - custom price definition.
   * @returns resolution after both refreshes settle.
   */
  async upsertCustomPrice(entry: UpsertCustomPriceRequest): Promise<void> {
    if (this.disposed) return
    const seq = ++this.mutationSeq
    this.set({ pricingBusy: true, pricingNotice: null, pricingError: null })
    const result = await invokeRemote(this.provider, client => client.upsertCustomPrice(entry))
    if (this.isDisposed() || seq !== this.mutationSeq) return
    if (result?.ok !== true) {
      this.set({ pricingBusy: false, pricingError: 'priceSave' })
      return
    }
    this.set({
      pricing: result.value, pricingStatus: 'ready', pricingBusy: false,
      pricingNotice: 'priceSaved', pricingError: null,
    })
    await this.refresh()
  }

  /**
   * Delete a custom model price override, then refresh pricing and the dashboard.
   * @param modelPattern - pattern of the custom entry to remove.
   * @returns resolution after both refreshes settle.
   */
  async deleteCustomPrice(modelPattern: string): Promise<void> {
    if (this.disposed) return
    const seq = ++this.mutationSeq
    this.set({ pricingBusy: true, pricingNotice: null, pricingError: null })
    const result = await invokeRemote(this.provider, client => client.deleteCustomPrice(modelPattern))
    if (this.isDisposed() || seq !== this.mutationSeq) return
    if (result?.ok !== true) {
      this.set({ pricingBusy: false, pricingError: 'priceDelete' })
      return
    }
    this.set({
      pricing: result.value, pricingStatus: 'ready', pricingBusy: false,
      pricingNotice: 'priceDeleted', pricingError: null,
    })
    await this.refresh()
  }

  /**
   * Trigger a LiteLLM pricing sync, then reload the catalog and dashboard.
   * @returns resolution after the follow-up reads settle.
   */
  async syncLiteLlm(): Promise<void> {
    if (this.disposed) return
    this.set({ syncing: true, syncOutcome: null })
    const result = await invokeRemote(this.provider, client => client.syncLiteLlmPricing())
    if (this.isDisposed()) return
    if (result?.ok !== true) {
      this.set({ syncing: false, syncOutcome: { ok: false, result: null } })
      return
    }
    if (!result.value.ok) {
      this.set({ syncing: false, syncOutcome: { ok: false, result: result.value } })
      return
    }
    this.set({ syncing: false, syncOutcome: { ok: true, result: result.value } })
    await Promise.all([this.loadPricing(), this.refresh()])
  }

  /**
   * Clear transient pricing feedback when the pricing dialog opens.
   */
  clearPricingFeedback(): void {
    const clearActionError = this.state.pricingError === 'settings'
      || this.state.pricingError === 'priceSave'
      || this.state.pricingError === 'priceDelete'
    if (this.state.pricingNotice === null && !clearActionError && this.state.syncOutcome === null) return
    this.set({
      pricingNotice: null,
      ...(clearActionError ? { pricingError: null } : {}),
      syncOutcome: null,
    })
  }

  /**
   * Update the active request and fetch when it is complete.
   * @param mutate - applies the field change to a copy of the current request.
   * @returns resolution after the scoped read settles.
   */
  private updateRequest(mutate: (fields: RequestFields) => void): Promise<void> {
    const fields = requestFields(this.state.request)
    mutate(fields)
    const request = buildRequest(fields)
    if (this.disposed) return Promise.resolve()
    if (!requestIsFetchable(request)) {
      this.dashboardSeq += 1
      this.set({ request, refreshing: false })
      return Promise.resolve()
    }
    this.set({ request })
    return this.refresh()
  }

  /**
   * Replace the snapshot and notify subscribers.
   * @param patch - fields to replace.
   */
  private set(patch: Partial<UsageStoreState>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...patch }
    for (const listener of [...this.listeners]) listener()
  }
}
