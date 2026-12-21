/**
 * Pure formatting helpers and CSV export for the usage analytics dashboard.
 */
import type { UsageCurrency, UsageDashboardResponse } from './types.ts'
import type { UsageTranslate } from './locales.ts'

/** Compact time-distance unit used by relative timestamps. */
export interface DurationAgoParts {
  /** Coarsest elapsed unit. */
  readonly unit: 'now' | 'minute' | 'hour' | 'day' | 'week' | 'month'
  /** Whole unit count; always 0 for `now`. */
  readonly count: number
}

/**
 * Normalize a non-finite or negative cost-like number to zero.
 * @param value - raw numeric value.
 * @returns the finite non-negative value.
 */
function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Insert thousands separators into the integer digits of a fixed-point string.
 * @param value - non-negative finite number.
 * @param fractionDigits - digits after the decimal point.
 * @returns grouped fixed-point string.
 */
function groupedFixed(value: number, fractionDigits: number): string {
  const fixed = value.toFixed(fractionDigits)
  const dot = fixed.indexOf('.')
  const integer = dot === -1 ? fixed : fixed.slice(0, dot)
  const fraction = dot === -1 ? '' : fixed.slice(dot)
  return `${integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${fraction}`
}

/**
 * Format a token count with thousands separators and no abbreviation.
 * @param value - token count.
 * @returns exact grouped integer, e.g. `1,234,567`.
 */
export function formatExactTokens(value: number): string {
  const rounded = Math.round(Number.isFinite(value) ? value : 0)
  const sign = rounded < 0 ? '-' : ''
  return `${sign}${Math.abs(rounded).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`
}

/**
 * Format a token count using compact K/M/B suffixes.
 * @param value - token count.
 * @returns compact string, e.g. `1.2K`, `3.4M`, `2B`.
 */
export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value)) return '0'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  if (abs < 1000) return `${sign}${formatExactTokens(Math.round(abs))}`
  let divisor: number
  let suffix: string
  if (abs >= 999_500_000) {
    divisor = 1_000_000_000
    suffix = 'B'
  } else if (abs >= 999_500) {
    divisor = 1_000_000
    suffix = 'M'
  } else {
    divisor = 1_000
    suffix = 'K'
  }
  const scaled = abs / divisor
  const fixed = scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1)
  return `${sign}${fixed.replace(/\.0$/, '')}${suffix}`
}

/**
 * Convert a USD amount into the selected display currency.
 * @param usd - amount in USD.
 * @param currency - target display currency.
 * @param rate - CNY per USD exchange rate.
 * @returns amount in the display currency.
 */
export function convertUsd(usd: number, currency: UsageCurrency, rate: number): number {
  const safeRate = Number.isFinite(rate) && rate > 0 ? rate : 1
  return currency === 'CNY' ? usd * safeRate : usd
}

/**
 * Format a USD amount in the selected currency with smart precision.
 * Tiny sub-cent values keep four decimals, small amounts three, and amounts
 * of one unit or more two grouped decimals.
 * @param usd - amount in USD.
 * @param currency - display currency.
 * @param rate - CNY per USD exchange rate.
 * @returns formatted cost, e.g. `$12.34`, `$0.012`, `$0.0004`, `¥89.65`.
 */
export function formatCost(usd: number, currency: UsageCurrency, rate: number): string {
  const value = convertUsd(Number.isFinite(usd) ? usd : 0, currency, rate)
  const symbol = currency === 'CNY' ? '¥' : '$'
  const negative = value < 0
  const abs = Math.abs(value)
  let body: string
  if (abs === 0) body = '0.00'
  else if (abs >= 1) body = groupedFixed(abs, 2)
  else if (abs >= 0.1) body = abs.toFixed(2)
  else if (abs >= 0.01) body = abs.toFixed(3)
  else body = abs.toFixed(4)
  return `${negative ? '-' : ''}${symbol}${body}`
}

/**
 * Format a per-million-token USD price, trimming insignificant zeros.
 * @param usd - USD per million tokens.
 * @returns formatted unit price, e.g. `$0.27`, `$0.001`.
 */
export function formatPricePerMillion(usd: number): string {
  if (!Number.isFinite(usd) || usd === 0) return '$0'
  const sign = usd < 0 ? '-' : ''
  const abs = Math.abs(usd)
  if (abs >= 1) return `${sign}$${abs.toFixed(2)}`
  if (abs >= 0.01) return `${sign}$${abs.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}`
  return `${sign}$${abs.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`
}

/**
 * Format a 0–1 ratio as a percentage.
 * @param value - ratio or null when no data exists.
 * @param digits - fraction digits, default 1.
 * @returns percentage string, or an em dash for missing data.
 */
export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(digits)}%`
}

/**
 * Split the distance between two instants into a coarse relative-time unit.
 * @param timestampMs - past instant in epoch milliseconds.
 * @param now - reference instant in epoch milliseconds.
 * @returns the unit and whole count; future timestamps and sub-minute gaps yield `now`.
 */
export function durationAgoParts(timestampMs: number, now: number): DurationAgoParts {
  const elapsed = Math.max(0, now - timestampMs)
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return { unit: 'now', count: 0 }
  if (minutes < 60) return { unit: 'minute', count: minutes }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return { unit: 'hour', count: hours }
  const days = Math.floor(hours / 24)
  if (days < 7) return { unit: 'day', count: days }
  if (days < 30) return { unit: 'week', count: Math.floor(days / 7) }
  return { unit: 'month', count: Math.floor(days / 30) }
}

/**
 * Format a timestamp as compact English relative time.
 * The dashboard UI uses {@link formatLocalizedDurationAgo} for translated copy.
 * @param timestampMs - past instant in epoch milliseconds.
 * @param now - reference instant in epoch milliseconds.
 * @returns compact string such as `just now`, `5m ago`, `3h ago`, `2d ago`.
 */
export function formatDurationAgo(timestampMs: number, now: number = Date.now()): string {
  const { unit, count } = durationAgoParts(timestampMs, now)
  switch (unit) {
    case 'now': return 'just now'
    case 'minute': return `${count}m ago`
    case 'hour': return `${count}h ago`
    case 'day': return `${count}d ago`
    case 'week': return `${count}w ago`
    case 'month': return `${count}mo ago`
  }
}

/**
 * Format a timestamp as localized relative time through the dashboard dictionary.
 * @param timestampMs - past instant in epoch milliseconds.
 * @param now - reference instant in epoch milliseconds.
 * @param t - dashboard translate function.
 * @returns localized relative time.
 */
export function formatLocalizedDurationAgo(timestampMs: number, now: number, t: UsageTranslate): string {
  const { unit, count } = durationAgoParts(timestampMs, now)
  switch (unit) {
    case 'now': return t('duration.justNow')
    case 'minute': return t('duration.minute', { count })
    case 'hour': return t('duration.hour', { count })
    case 'day': return t('duration.day', { count })
    case 'week': return t('duration.week', { count })
    case 'month': return t('duration.month', { count })
  }
}

/**
 * Format a cache-hit ratio as a numeric percentage for CSV cells.
 * @param rate - 0–1 ratio or null.
 * @returns two-decimal percentage without the sign, or an empty string.
 */
function csvPercent(rate: number | null): string {
  return rate === null || !Number.isFinite(rate) ? '' : (rate * 100).toFixed(2)
}

/**
 * Escape one CSV cell, quoting fields that contain commas, quotes, or line breaks.
 * @param value - cell value.
 * @returns RFC 4180 field text.
 */
function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return ''
  const text = String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** Header row shared by the model and session CSV sections. */
const CSV_COLUMNS = [
  'kind', 'name', 'provider', 'source', 'workspace', 'sessions', 'turns', 'steps',
  'uncached_input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens', 'total_tokens',
  'cache_hit_percent', 'cost', 'cache_savings', 'currency', 'created_at', 'updated_at',
] as const

/**
 * Serialize a dashboard response into a spreadsheet-friendly CSV containing
 * one row per model and one row per session.
 * Costs use the response's display currency and exchange rate.
 * @param response - dashboard payload to export.
 * @returns CSV text with a header row and one line per record.
 */
export function exportUsageCsv(response: UsageDashboardResponse): string {
  const { currency, usdToCnyRate: rate } = response
  const lines: string[] = [CSV_COLUMNS.join(',')]
  const money = (usd: number): string => convertUsd(nonNegative(usd), currency, rate).toFixed(6)
  for (const row of response.byModel) {
    lines.push([
      'model', row.model, row.provider, row.source, '', row.sessionCount, '', row.stepCount,
      row.tokens.uncachedInputTokens, row.tokens.cacheReadTokens, row.tokens.cacheWriteTokens,
      row.tokens.outputTokens, row.tokens.reasoningTokens, row.tokens.totalTokens,
      csvPercent(row.cacheHitRate), money(row.cost.totalCostUsd), money(row.cost.cacheSavingsUsd), currency, '', '',
    ].map(csvCell).join(','))
  }
  for (const row of response.sessions) {
    const title = row.title.trim() === '' ? row.sessionId : row.title
    lines.push([
      'session', title, row.providers.join('; '), row.source, row.workspace ?? '', 1, row.turns, row.steps,
      row.tokens.uncachedInputTokens, row.tokens.cacheReadTokens, row.tokens.cacheWriteTokens,
      row.tokens.outputTokens, row.tokens.reasoningTokens, row.tokens.totalTokens,
      csvPercent(row.cacheHitRate), money(row.cost.totalCostUsd), money(row.cost.cacheSavingsUsd), currency,
      new Date(row.createdAt).toISOString(), new Date(row.updatedAt).toISOString(),
    ].map(csvCell).join(','))
  }
  return `${lines.join('\n')}\n`
}
