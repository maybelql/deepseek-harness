/**
 * Pricing settings dialog: display currency, exchange rate, LiteLLM sync,
 * custom model price editing, and a searchable effective price table.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SubmitEvent } from 'react'
import clsx from 'clsx'
import {
  Button, IconEditOutlineRegular, IconRefreshOutlineRegular, IconTrashOutlineRegular,
  IconWarningTriangleOutlineRegular, Modal,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { formatCompactTokens, formatLocalizedDurationAgo, formatPricePerMillion } from './format.ts'
import type { UsageTranslate } from './locales.ts'
import type { UsageStoreState } from './usage-store.ts'
import type {
  ModelPriceEntry, PriceSourceKind, UpdatePricingSettingsRequest, UpsertCustomPriceRequest, UsageCurrency,
  UsagePricePrefill,
} from './types.ts'
import css from './PricingModal.module.css'

/** Props supplied by the dashboard page to the pricing dialog. */
export interface PricingModalProps {
  /** Whether the dialog is open. */
  readonly open: boolean
  /** Close command from the close button, Escape, or mask click. */
  readonly onClose: () => void
  /** Current store snapshot. */
  readonly state: UsageStoreState
  /** Optional model prefill from a "Set price" row action. */
  readonly prefill: UsagePricePrefill | null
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
  /** Dashboard translate function. */
  readonly t: UsageTranslate
}

/** Local validation failure shown above the custom price form. */
type FormError = 'required' | 'invalid'

/** Catalog source filter values. */
type SourceFilter = 'all' | PriceSourceKind

/** Parse a required non-negative price field. */
function parsePrice(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const value = Number(trimmed)
  return Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Render the accessible pricing settings dialog.
 * @param props - open state, store, snapshot, optional prefill, and copy.
 * @returns the portaled modal dialog while open.
 */
export function PricingModal({
  open, onClose, state, prefill, updatePricingSettings, upsertCustomPrice, deleteCustomPrice,
  syncLiteLlm, loadPricing, t,
}: PricingModalProps) {
  const settings = state.pricing?.settings
  const settingsCurrency = settings?.currency
  const settingsRate = settings?.usdToCnyRate

  const [selectedCurrency, setSelectedCurrency] = useState<UsageCurrency>(settingsCurrency ?? 'USD')
  const [rateInput, setRateInput] = useState(String(settingsRate ?? 7.25))

  const [pattern, setPattern] = useState('')
  const [provider, setProvider] = useState('')
  const [inputPrice, setInputPrice] = useState('')
  const [outputPrice, setOutputPrice] = useState('')
  const [cacheReadPrice, setCacheReadPrice] = useState('')
  const [cacheWritePrice, setCacheWritePrice] = useState('')
  const [contextWindow, setContextWindow] = useState('')
  const [editing, setEditing] = useState(false)
  const [formError, setFormError] = useState<FormError | null>(null)

  const [priceSearch, setPriceSearch] = useState('')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')

  const patternRef = useRef<HTMLInputElement>(null)
  const pricingRef = useRef(state.pricing)
  pricingRef.current = state.pricing

  useEffect(() => {
    if (!open) return
    if (settingsCurrency !== undefined) setSelectedCurrency(settingsCurrency)
    if (settingsRate !== undefined) setRateInput(String(settingsRate))
  }, [open, settingsCurrency, settingsRate])

  useEffect(() => {
    if (!open) return
    setFormError(null)
    if (prefill !== null) {
      const entries = pricingRef.current?.entries ?? []
      const entry = entries.find(item => item.modelPattern === prefill.modelPattern
        && (prefill.provider === undefined || item.provider === prefill.provider))
        ?? entries.find(item => item.modelPattern === prefill.modelPattern)
      setPattern(prefill.modelPattern)
      setProvider(entry?.provider ?? prefill.provider ?? '')
      setInputPrice(entry === undefined ? '' : String(entry.inputPerMillion))
      setOutputPrice(entry === undefined ? '' : String(entry.outputPerMillion))
      setCacheReadPrice(entry === undefined ? '' : String(entry.cacheReadPerMillion))
      setCacheWritePrice(entry === undefined ? '' : String(entry.cacheWritePerMillion))
      setContextWindow(entry?.contextWindow === undefined ? '' : String(entry.contextWindow))
      setEditing(entry !== undefined)
    } else {
      setPattern('')
      setProvider('')
      setInputPrice('')
      setOutputPrice('')
      setCacheReadPrice('')
      setCacheWritePrice('')
      setContextWindow('')
      setEditing(false)
    }
  }, [open, prefill])

  const entries = state.pricing?.entries ?? []
  const filteredEntries = useMemo(() => {
    const query = priceSearch.trim().toLowerCase()
    return entries.filter((entry) => {
      if (sourceFilter !== 'all' && entry.source !== sourceFilter) return false
      if (query === '') return true
      return entry.modelPattern.toLowerCase().includes(query)
        || (entry.provider ?? '').toLowerCase().includes(query)
    })
  }, [entries, priceSearch, sourceFilter])

  const parsedRate = Number(rateInput)
  const rateValid = rateInput.trim() !== '' && Number.isFinite(parsedRate) && parsedRate > 0
  const now = Date.now()
  const litellmSyncedAt = settings?.litellmSyncedAt
  const litellmCount = settings?.litellmModelCount

  const fillFromEntry = (entry: ModelPriceEntry): void => {
    setPattern(entry.modelPattern)
    setProvider(entry.provider ?? '')
    setInputPrice(String(entry.inputPerMillion))
    setOutputPrice(String(entry.outputPerMillion))
    setCacheReadPrice(String(entry.cacheReadPerMillion))
    setCacheWritePrice(String(entry.cacheWritePerMillion))
    setContextWindow(entry.contextWindow === undefined ? '' : String(entry.contextWindow))
    setEditing(true)
    setFormError(null)
    patternRef.current?.focus()
  }

  const resetForm = useCallback((): void => {
    setPattern('')
    setProvider('')
    setInputPrice('')
    setOutputPrice('')
    setCacheReadPrice('')
    setCacheWritePrice('')
    setContextWindow('')
    setEditing(false)
    setFormError(null)
  }, [])

  const saveSettings = useCallback((): void => {
    if (!rateValid || state.pricingBusy) return
    void updatePricingSettings({ currency: selectedCurrency, usdToCnyRate: parsedRate })
  }, [rateValid, state.pricingBusy, updatePricingSettings, selectedCurrency, parsedRate])

  const syncClick = useCallback((): void => { void syncLiteLlm() }, [syncLiteLlm])
  const retryPricing = useCallback((): void => { void loadPricing() }, [loadPricing])

  const submitPrice = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const modelPattern = pattern.trim()
    if (modelPattern === '') {
      setFormError('required')
      return
    }
    const rawPrices = [inputPrice, outputPrice, cacheReadPrice, cacheWritePrice]
    if (rawPrices.some(raw => raw.trim() === '')) {
      setFormError('required')
      return
    }
    const input = parsePrice(inputPrice)
    const output = parsePrice(outputPrice)
    const cacheRead = parsePrice(cacheReadPrice)
    const cacheWrite = parsePrice(cacheWritePrice)
    if (input === null || output === null || cacheRead === null || cacheWrite === null) {
      setFormError('invalid')
      return
    }
    let parsedContext: number | undefined
    if (contextWindow.trim() !== '') {
      const value = Number(contextWindow.trim())
      if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
        setFormError('invalid')
        return
      }
      parsedContext = value
    }
    const providerValue = provider.trim()
    const request: UpsertCustomPriceRequest = {
      modelPattern,
      inputPerMillion: input,
      outputPerMillion: output,
      cacheReadPerMillion: cacheRead,
      cacheWritePerMillion: cacheWrite,
      ...(providerValue !== '' ? { provider: providerValue } : {}),
      ...(parsedContext !== undefined ? { contextWindow: parsedContext } : {}),
    }
    setFormError(null)
    void upsertCustomPrice(request)
  }

  const sourceLabel = (source: PriceSourceKind): string => {
    switch (source) {
      case 'custom': return t('pricing.source.custom')
      case 'litellm': return t('pricing.source.litellm')
      case 'builtin': return t('pricing.source.builtin')
    }
  }

  const syncErrorMessage = state.syncOutcome?.result?.error
  const loadingCatalog = state.pricingStatus === 'loading' && state.pricing === null
  const failedCatalog = state.pricingStatus === 'error' && state.pricing === null

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('pricing.title')}
      closeLabel={t('pricing.close')}
      description={t('pricing.description')}
      className={clsx(css.modal)}
      contentClassName={clsx(css.modalContent)}
    >
      <div className={css.layout}>
        <div className={css.topGrid}>
          <section className={css.panel} aria-labelledby="usage-pricing-settings-title">
            <h3 id="usage-pricing-settings-title" className={css.panelTitle}>{t('pricing.title')}</h3>
            <div className={css.settingsGrid}>
              <fieldset className={css.fieldset}>
                <legend className={css.legend}>{t('pricing.currency.label')}</legend>
                <div className={css.radioGroup}>
                  <label className={css.radioOption}>
                    <input
                      type="radio"
                      name="usage-pricing-currency"
                      value="USD"
                      checked={selectedCurrency === 'USD'}
                      onChange={() => { setSelectedCurrency('USD') }}
                    />
                    <span>{t('pricing.currency.usd')}</span>
                  </label>
                  <label className={css.radioOption}>
                    <input
                      type="radio"
                      name="usage-pricing-currency"
                      value="CNY"
                      checked={selectedCurrency === 'CNY'}
                      onChange={() => { setSelectedCurrency('CNY') }}
                    />
                    <span>{t('pricing.currency.cny')}</span>
                  </label>
                </div>
              </fieldset>
              <label className={css.field}>
                <span className={css.fieldLabel}>{t('pricing.rate.label')}</span>
                <input
                  type="number"
                  className={css.input}
                  min="0"
                  step="0.01"
                  value={rateInput}
                  aria-label={t('pricing.rate.inputLabel')}
                  onChange={(event) => { setRateInput(event.currentTarget.value) }}
                />
                <span className={css.fieldHint}>
                  {t('pricing.rate.hint', { rate: rateValid ? parsedRate : '—' })}
                </span>
              </label>
            </div>
            <div className={css.panelActions}>
              <Button
                variant="primary"
                size="sm"
                className={css.actionButton}
                disabled={!rateValid || state.pricingBusy}
                onClick={saveSettings}
              >
                {t('pricing.settings.save')}
              </Button>
              {state.pricingNotice === 'settingsSaved' && (
                <span className={css.successText} role="status">{t('pricing.settings.saved')}</span>
              )}
              {state.pricingError === 'settings' && (
                <span className={css.errorText} role="alert">{t('pricing.settings.error')}</span>
              )}
            </div>
          </section>

          <section className={css.panel} aria-labelledby="usage-pricing-litellm-title">
            <h3 id="usage-pricing-litellm-title" className={css.panelTitle}>{t('pricing.litellm.title')}</h3>
            <p className={css.panelDescription}>{t('pricing.litellm.description')}</p>
            <p className={css.syncMeta}>
              {litellmSyncedAt === undefined
                ? t('pricing.litellm.never')
                : t('pricing.litellm.lastSync', { time: formatLocalizedDurationAgo(litellmSyncedAt, now, t) })}
              {litellmCount !== undefined && ` · ${t('count.models', { count: litellmCount })}`}
            </p>
            <div className={css.panelActions}>
              <Button
                variant="outline"
                size="sm"
                className={css.actionButton}
                icon={<IconRefreshOutlineRegular size={14} className={clsx(state.syncing && css.spinning)} />}
                disabled={state.syncing}
                aria-busy={state.syncing}
                onClick={syncClick}
              >
                {state.syncing ? t('pricing.litellm.syncing') : t('pricing.litellm.sync')}
              </Button>
            </div>
            {state.syncOutcome !== null && (state.syncOutcome.ok
              ? (
                <p className={css.successText} role="status">
                  {t('pricing.litellm.success', { count: state.syncOutcome.result?.modelCount ?? 0 })}
                </p>
              )
              : (
                <p className={css.errorText} role="alert">
                  <IconWarningTriangleOutlineRegular size={12} />
                  {syncErrorMessage !== undefined && syncErrorMessage !== ''
                    ? t('pricing.litellm.error', { message: syncErrorMessage })
                    : t('pricing.litellm.errorGeneric')}
                </p>
              ))}
          </section>
        </div>

        <section className={css.panel} aria-labelledby="usage-pricing-custom-title">
          <div className={css.panelHeader}>
            <h3 id="usage-pricing-custom-title" className={css.panelTitle}>
              {editing ? t('pricing.custom.editTitle') : t('pricing.custom.title')}
            </h3>
            <span className={css.panelHint}>{t('pricing.custom.unit')}</span>
          </div>
          <form className={css.customForm} onSubmit={submitPrice} noValidate>
            <label className={clsx(css.field, css.fieldWide)}>
              <span className={css.fieldLabel}>{t('pricing.custom.pattern')}</span>
              <input
                ref={patternRef}
                type="text"
                className={css.input}
                value={pattern}
                placeholder={t('pricing.custom.patternPlaceholder')}
                onChange={(event) => { setPattern(event.currentTarget.value) }}
              />
            </label>
            <label className={clsx(css.field, css.fieldWide)}>
              <span className={css.fieldLabel}>{t('pricing.custom.provider')}</span>
              <input
                type="text"
                className={css.input}
                value={provider}
                placeholder={t('pricing.custom.providerPlaceholder')}
                onChange={(event) => { setProvider(event.currentTarget.value) }}
              />
            </label>
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('pricing.pricePerMillion', { label: t('col.input') })}</span>
              <input
                type="number"
                className={css.input}
                min="0"
                step="any"
                value={inputPrice}
                onChange={(event) => { setInputPrice(event.currentTarget.value) }}
              />
            </label>
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('pricing.pricePerMillion', { label: t('col.output') })}</span>
              <input
                type="number"
                className={css.input}
                min="0"
                step="any"
                value={outputPrice}
                onChange={(event) => { setOutputPrice(event.currentTarget.value) }}
              />
            </label>
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('pricing.pricePerMillion', { label: t('col.cacheRead') })}</span>
              <input
                type="number"
                className={css.input}
                min="0"
                step="any"
                value={cacheReadPrice}
                onChange={(event) => { setCacheReadPrice(event.currentTarget.value) }}
              />
            </label>
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('pricing.pricePerMillion', { label: t('col.cacheWrite') })}</span>
              <input
                type="number"
                className={css.input}
                min="0"
                step="any"
                value={cacheWritePrice}
                onChange={(event) => { setCacheWritePrice(event.currentTarget.value) }}
              />
            </label>
            <label className={clsx(css.field, css.fieldWide)}>
              <span className={css.fieldLabel}>{t('pricing.custom.context')}</span>
              <input
                type="number"
                className={css.input}
                min="0"
                step="1"
                value={contextWindow}
                onChange={(event) => { setContextWindow(event.currentTarget.value) }}
              />
            </label>
            <div className={clsx(css.formActions, css.fieldWide)}>
              <Button type="submit" variant="primary" size="sm" className={css.actionButton} disabled={state.pricingBusy}>
                {editing ? t('pricing.custom.update') : t('pricing.custom.save')}
              </Button>
              <Button type="button" variant="ghost" size="sm" className={css.actionButton} onClick={resetForm}>
                {t('pricing.custom.reset')}
              </Button>
              {formError !== null && (
                <span className={css.errorText} role="alert">
                  {formError === 'required' ? t('pricing.custom.required') : t('pricing.custom.invalid')}
                </span>
              )}
              {formError === null && state.pricingNotice === 'priceSaved' && (
                <span className={css.successText} role="status">{t('pricing.custom.saved')}</span>
              )}
              {formError === null && state.pricingError === 'priceSave' && (
                <span className={css.errorText} role="alert">{t('pricing.custom.saveError')}</span>
              )}
            </div>
          </form>
        </section>

        <section className={css.panel} aria-labelledby="usage-pricing-table-title">
          <div className={css.catalogHeader}>
            <h3 id="usage-pricing-table-title" className={css.panelTitle}>
              {t('pricing.table.title')}
              <span className={css.countBadge}>{t('count.models', { count: filteredEntries.length })}</span>
            </h3>
            <div className={css.catalogTools}>
              <input
                type="search"
                className={clsx(css.input, css.searchInput)}
                value={priceSearch}
                placeholder={t('pricing.table.searchPlaceholder')}
                aria-label={t('pricing.table.searchLabel')}
                onChange={(event) => { setPriceSearch(event.currentTarget.value) }}
              />
              <div className={css.filterChips} role="group" aria-label={t('pricing.table.filterLabel')}>
                {(['all', 'custom', 'litellm', 'builtin'] as const).map(filter => (
                  <button
                    key={filter}
                    type="button"
                    className={clsx(css.chip, sourceFilter === filter && css.chipActive)}
                    aria-pressed={sourceFilter === filter}
                    onClick={() => { setSourceFilter(filter) }}
                  >
                    {filter === 'all' ? t('pricing.filter.all') : sourceLabel(filter)}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {loadingCatalog && (
            <div className={css.catalogState} role="status">
              <span className={css.spinner} aria-hidden="true" />
              {t('pricing.loading')}
            </div>
          )}
          {failedCatalog && (
            <div className={css.catalogState} role="alert">
              <span>{t('pricing.loadError')}</span>
              <Button variant="outline" size="sm" onClick={retryPricing}>
                {t('pricing.retry')}
              </Button>
            </div>
          )}
          {!loadingCatalog && !failedCatalog && (
            <>
              {state.pricingError === 'priceDelete' && (
                <p className={css.errorText} role="alert">{t('pricing.table.deleteError')}</p>
              )}
              {filteredEntries.length === 0
                ? <p className={css.catalogState}>{t('pricing.table.empty')}</p>
                : (
                  <div className={css.tableWrap}>
                    <table className={css.table}>
                      <caption className={css.srOnly}>{t('pricing.table.title')}</caption>
                      <thead>
                        <tr>
                          <th scope="col">{t('col.model')}</th>
                          <th scope="col">{t('col.source')}</th>
                          <th scope="col" className={css.numericCell}>{t('col.input')}</th>
                          <th scope="col" className={css.numericCell}>{t('col.output')}</th>
                          <th scope="col" className={css.numericCell}>{t('col.cacheRead')}</th>
                          <th scope="col" className={css.numericCell}>{t('col.cacheWrite')}</th>
                          <th scope="col" className={css.numericCell}>{t('pricing.table.context')}</th>
                          <th scope="col">{t('col.action')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredEntries.map(entry => (
                          <tr key={`${entry.source}:${entry.provider ?? ''}:${entry.modelPattern}`}>
                            <td>
                              <div className={css.modelCell}>
                                <span className={css.modelPattern}>{entry.modelPattern}</span>
                                {entry.provider !== undefined && entry.provider !== '' && (
                                  <span className={css.modelProvider}>{entry.provider}</span>
                                )}
                              </div>
                            </td>
                            <td>
                              <span className={clsx(css.sourceBadge, css[`source_${entry.source}`])}>
                                {sourceLabel(entry.source)}
                              </span>
                            </td>
                            <td className={css.numericCell}>{formatPricePerMillion(entry.inputPerMillion)}</td>
                            <td className={css.numericCell}>{formatPricePerMillion(entry.outputPerMillion)}</td>
                            <td className={css.numericCell}>{formatPricePerMillion(entry.cacheReadPerMillion)}</td>
                            <td className={css.numericCell}>{formatPricePerMillion(entry.cacheWritePerMillion)}</td>
                            <td
                              className={css.numericCell}
                              title={entry.contextWindow === undefined ? undefined : formatCompactTokens(entry.contextWindow)}
                            >
                              {entry.contextWindow === undefined ? '—' : formatCompactTokens(entry.contextWindow)}
                            </td>
                            <td>
                              <div className={css.rowActions}>
                                <button
                                  type="button"
                                  className={css.rowAction}
                                  aria-label={t('pricing.table.editAria', { model: entry.modelPattern })}
                                  onClick={() => { fillFromEntry(entry) }}
                                >
                                  <IconEditOutlineRegular size={12} />
                                  <span>{t('pricing.table.edit')}</span>
                                </button>
                                {entry.source === 'custom' && (
                                  <button
                                    type="button"
                                    className={clsx(css.rowAction, css.rowActionDanger)}
                                    aria-label={t('pricing.table.deleteAria', { model: entry.modelPattern })}
                                    disabled={state.pricingBusy}
                                    onClick={() => { void deleteCustomPrice(entry.modelPattern) }}
                                  >
                                    <IconTrashOutlineRegular size={12} />
                                    <span>{t('pricing.table.delete')}</span>
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
            </>
          )}
        </section>
      </div>
    </Modal>
  )
}
