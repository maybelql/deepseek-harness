/**
 * Dependency-free SVG trend chart for the usage dashboard.
 * Renders cost & savings stacked bars, four-bucket token stacks, or a cache-hit
 * area line, with an interactive tooltip, keyboard-focusable columns, a color
 * legend, and a collapsible data table twin.
 */
import { useState } from 'react'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import { formatCompactTokens, formatCost, formatExactTokens, formatPercent } from './format.ts'
import type { UsageTranslate } from './locales.ts'
import type { UsageCurrency, UsageTimeBucket } from './types.ts'
import css from './UsageCharts.module.css'

/** Chart display mode. */
type ChartMode = 'cost' | 'tokens' | 'cache'

/** SVG viewBox dimensions. */
const WIDTH = 720
const HEIGHT = 248
const PAD_LEFT = 60
const PAD_RIGHT = 16
const PAD_TOP = 18
const PAD_BOTTOM = 32
const PLOT_WIDTH = WIDTH - PAD_LEFT - PAD_RIGHT
const PLOT_HEIGHT = HEIGHT - PAD_TOP - PAD_BOTTOM
const BASELINE = PAD_TOP + PLOT_HEIGHT
const BAR_BUDGET = PLOT_HEIGHT - 8
const STACK_GAP = 2
const BAR_RADIUS = 4

/** Inputs for the trend chart card. */
export interface UsageChartsProps {
  /** Ordered time buckets for the active scope. */
  readonly buckets: readonly UsageTimeBucket[]
  /** Display currency for cost values. */
  readonly currency: UsageCurrency
  /** CNY per USD exchange rate. */
  readonly rate: number
  /** Dashboard translate function. */
  readonly t: UsageTranslate
}

/** One token bucket series drawn bottom-up in the stacked token bars. */
interface TokenSeries {
  readonly key: string
  readonly label: string
  readonly color: string
  readonly value: (bucket: UsageTimeBucket) => number
}

/**
 * Round a coordinate to two decimals to keep SVG paths compact.
 * @param value - raw coordinate.
 * @returns rounded coordinate.
 */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * Clamp a number into an inclusive range.
 * @param value - candidate.
 * @param min - lower bound.
 * @param max - upper bound.
 * @returns clamped value.
 */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Round a positive maximum up to a clean 1/2/2.5/5/10 step.
 * @param value - observed maximum.
 * @returns a rounded axis ceiling of at least 1.
 */
function niceCeil(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1
  const exponent = Math.floor(Math.log10(value))
  const fraction = value / 10 ** exponent
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10
  return nice * 10 ** exponent
}

/**
 * Build a rectangle path with only its top corners rounded, anchored square at the baseline.
 * @param x - left edge.
 * @param y - top edge.
 * @param width - rectangle width.
 * @param height - rectangle height.
 * @param radius - desired corner radius.
 * @returns SVG path data.
 */
function roundedTopPath(x: number, y: number, width: number, height: number, radius: number) {
  if (height <= 0 || width <= 0) return ''
  const r = Math.min(radius, width / 2, height)
  if (r <= 0) return `M${allow(x)} ${allow(y)}h${allow(width)}v${allow(height)}h${allow(-width)}Z`
  const right = x + width
  return `M${allow(x)} ${allow(y + height)}V${allow(y + r)}Q${allow(x)} ${allow(y)} ${allow(x + r)} ${allow(y)}H${allow(right - r)}Q${allow(right)} ${allow(y)} ${allow(right)} ${allow(y + r)}V${allow(y + height)}Z`
}

/**
 * Format a coordinate for SVG path data.
 * @param value - raw number.
 * @returns rounded number string.
 */
function allow(value: number): number {
  return round2(value)
}

/**
 * Truncate a long axis label so neighboring ticks stay apart.
 * @param label - bucket label.
 * @returns shortened label.
 */
function shortLabel(label: string): string {
  return label.length > 14 ? `${label.slice(0, 13)}…` : label
}

/**
 * Render the interactive usage trend card.
 * @param props - buckets, currency settings, and translated copy.
 * @returns the chart card.
 */
export function UsageCharts({ buckets, currency, rate, t }: UsageChartsProps) {
  const [mode, setMode] = useState<ChartMode>('cost')
  const [hovered, setHovered] = useState<number | null>(null)
  const count = buckets.length
  const activeIndex = hovered !== null && hovered >= 0 && hovered < count ? hovered : null
  const activeBucket = activeIndex === null ? undefined : buckets[activeIndex]

  const tokenSeries: readonly TokenSeries[] = [
    {
      key: 'uncached',
      label: t('token.uncachedInput'),
      color: 'var(--usage-series-1)',
      value: bucket => bucket.tokens.uncachedInputTokens,
    },
    {
      key: 'cacheRead',
      label: t('token.cacheRead'),
      color: 'var(--usage-series-2)',
      value: bucket => bucket.tokens.cacheReadTokens,
    },
    {
      key: 'cacheWrite',
      label: t('token.cacheWrite'),
      color: 'var(--usage-series-3)',
      value: bucket => bucket.tokens.cacheWriteTokens,
    },
    {
      key: 'output',
      label: t('token.output'),
      color: 'var(--usage-series-4)',
      value: bucket => bucket.tokens.outputTokens,
    },
  ]

  const band = count > 0 ? PLOT_WIDTH / count : PLOT_WIDTH
  const xCenter = (index: number): number => PAD_LEFT + (index + 0.5) * band
  const barWidth = Math.max(1.5, Math.min(24, band * 0.56))

  let yMax = 1
  if (mode === 'cost') {
    const peak = buckets.reduce((max, bucket) => Math.max(max, bucket.cost.totalCostUsd + bucket.cost.cacheSavingsUsd), 0)
    yMax = niceCeil(peak)
  } else if (mode === 'tokens') {
    const peak = buckets.reduce((max, bucket) => Math.max(max, bucket.tokens.totalTokens), 0)
    yMax = niceCeil(peak)
  }
  const barScale = mode === 'cache' ? 0 : BAR_BUDGET / yMax
  const ticks = [0, 0.25, 0.5, 0.75, 1]

  const formatTick = (value: number): string => {
    if (mode === 'cache') return formatPercent(value, 0)
    if (mode === 'cost') return formatCost(value, currency, rate)
    return formatCompactTokens(value)
  }

  const tickLabelStep = Math.max(1, Math.ceil(count / Math.max(2, Math.floor(PLOT_WIDTH / 92))))

  const cacheSegments: { x: number; y: number }[][] = []
  if (mode === 'cache') {
    let current: { x: number; y: number }[] = []
    for (let index = 0; index < count; index += 1) {
      const bucket = buckets[index]
      if (bucket === undefined) continue
      const hitRate = bucket.cacheHitRate
      if (hitRate === null || !Number.isFinite(hitRate)) {
        if (current.length > 0) {
          cacheSegments.push(current)
          current = []
        }
        continue
      }
      const clamped = clamp(hitRate, 0, 1)
      current.push({ x: xCenter(index), y: PAD_TOP + (1 - clamped) * PLOT_HEIGHT })
    }
    if (current.length > 0) cacheSegments.push(current)
  }

  const showDots = count <= 60
  const tooltipLeft = activeIndex === null ? 0 : clamp((xCenter(activeIndex) / WIDTH) * 100, 14, 86)

  const modeTab = (value: ChartMode, label: string) => (
    <button
      key={value}
      type="button"
      role="tab"
      aria-selected={mode === value}
      className={clsx(css.modeTab, mode === value && css.modeTabActive)}
      onClick={() => { setMode(value); setHovered(null) }}
    >
      {label}
    </button>
  )

  const renderBars = (index: number, bucket: UsageTimeBucket) => {
    const x = xCenter(index) - barWidth / 2
    if (mode === 'cost') {
      const costHeight = Math.max(0, bucket.cost.totalCostUsd * barScale)
      const savingsHeight = Math.max(0, bucket.cost.cacheSavingsUsd * barScale)
      const gap = costHeight > 0 && savingsHeight > 0 ? STACK_GAP : 0
      const costY = BASELINE - costHeight
      const savingsY = costY - gap - savingsHeight
      const hasSavings = savingsHeight > 0
      return (
        <g key={bucket.bucketKey}>
          {costHeight > 0 && (hasSavings
            ? <rect x={allow(x)} y={allow(costY)} width={allow(barWidth)} height={allow(costHeight)} fill="var(--usage-cost-fill)" />
            : <path d={roundedTopPath(x, costY, barWidth, costHeight, BAR_RADIUS)} fill="var(--usage-cost-fill)" />)}
          {hasSavings && (
            <path
              d={roundedTopPath(x, savingsY, barWidth, savingsHeight, BAR_RADIUS)}
              fill="var(--usage-savings-fill)"
              fillOpacity={0.55}
            />
          )}
        </g>
      )
    }
    const values = tokenSeries.map(series => series.value(bucket))
    const drawn = values.map((value, seriesIndex) => ({ value, seriesIndex })).filter(entry => entry.value > 0)
    const lastDrawn = drawn.at(-1)?.seriesIndex
    let cursor = BASELINE
    const marks: ReactNode[] = []
    for (const { value, seriesIndex } of drawn) {
      const series = tokenSeries[seriesIndex]
      if (series === undefined) continue
      const height = Math.max(0, value * barScale)
      if (height <= 0) continue
      const y = cursor - height
      const gap = cursor < BASELINE ? STACK_GAP : 0
      const topY = y - gap
      const isTop = seriesIndex === lastDrawn
      marks.push(isTop
        ? <path key={series.key} d={roundedTopPath(x, topY, barWidth, height, BAR_RADIUS)} fill={series.color} />
        : <rect key={series.key} x={allow(x)} y={allow(topY)} width={allow(barWidth)} height={allow(height)} fill={series.color} />)
      cursor = topY
    }
    return <g key={bucket.bucketKey}>{marks}</g>
  }

  const legend = mode === 'cost'
    ? (
      <div className={css.legend}>
        <span className={css.legendItem}>
          <span className={css.swatch} style={{ background: 'var(--usage-cost-fill)' }} aria-hidden="true" />
          {t('chart.legend.cost')}
        </span>
        <span className={css.legendItem}>
          <span className={clsx(css.swatch, css.swatchSavings)} style={{ background: 'var(--usage-savings-fill)' }} aria-hidden="true" />
          {t('chart.legend.savings')}
        </span>
      </div>
    )
    : mode === 'tokens'
      ? (
        <div className={css.legend}>
          {tokenSeries.map(series => (
            <span key={series.key} className={css.legendItem}>
              <span className={css.swatch} style={{ background: series.color }} aria-hidden="true" />
              {series.label}
            </span>
          ))}
        </div>
      )
      : null

  return (
    <section className={css.card} aria-labelledby="usage-chart-title">
      <div className={css.header}>
        <h2 id="usage-chart-title" className={css.title}>{t('chart.title')}</h2>
        <div className={css.modeTabs} role="tablist" aria-label={t('chart.title')}>
          {modeTab('cost', t('chart.mode.cost'))}
          {modeTab('tokens', t('chart.mode.tokens'))}
          {modeTab('cache', t('chart.mode.cache'))}
        </div>
      </div>

      {count === 0
        ? <div className={css.empty}>{t('chart.empty')}</div>
        : (
          <>
            <div className={css.plotWrap} onMouseLeave={() => { setHovered(null) }}>
              <svg
                className={css.svg}
                viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
                preserveAspectRatio="xMidYMid meet"
                role="group"
                aria-label={t('chart.aria')}
              >
                {ticks.map((ratio) => {
                  const y = PAD_TOP + (1 - ratio) * PLOT_HEIGHT
                  return (
                    <g key={ratio}>
                      <line
                        className={ratio === 0 ? css.baseline : css.gridLine}
                        x1={PAD_LEFT}
                        x2={WIDTH - PAD_RIGHT}
                        y1={allow(y)}
                        y2={allow(y)}
                      />
                      <text className={css.axisText} x={PAD_LEFT - 8} y={allow(y)} textAnchor="end" dominantBaseline="middle">
                        {formatTick(ratio * yMax)}
                      </text>
                    </g>
                  )
                })}

                {buckets.map((bucket, index) => {
                  if (index % tickLabelStep !== 0) return null
                  return (
                    <text
                      key={`tick-${bucket.bucketKey}`}
                      className={css.axisText}
                      x={allow(xCenter(index))}
                      y={HEIGHT - 10}
                      textAnchor="middle"
                    >
                      {shortLabel(bucket.label)}
                    </text>
                  )
                })}

                {activeIndex !== null && (
                  <rect
                    className={css.hoverBand}
                    x={allow(PAD_LEFT + activeIndex * band)}
                    y={PAD_TOP}
                    width={allow(band)}
                    height={PLOT_HEIGHT}
                  />
                )}

                {mode === 'cache'
                  ? (
                    <>
                      {cacheSegments.map((segment, segmentIndex) => {
                        const first = segment[0]
                        const last = segment.at(-1)
                        if (first === undefined || last === undefined) return null
                        const line = segment
                          .map((point, index) => `${index === 0 ? 'M' : 'L'}${allow(point.x)} ${allow(point.y)}`)
                          .join(' ')
                        const area = segment.length > 1
                          ? `${line} L${allow(last.x)} ${allow(BASELINE)} L${allow(first.x)} ${allow(BASELINE)} Z`
                          : ''
                        return (
                          <g key={`cache-${segmentIndex}`}>
                            {area !== '' && <path d={area} fill="var(--usage-series-1)" fillOpacity={0.1} />}
                            {segment.length > 1 && (
                              <path d={line} fill="none" stroke="var(--usage-series-1)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
                            )}
                          </g>
                        )
                      })}
                      {buckets.map((bucket, index) => {
                        if (!showDots && activeIndex !== index) return null
                        const hitRate = bucket.cacheHitRate
                        if (hitRate === null || !Number.isFinite(hitRate)) return null
                        const clamped = clamp(hitRate, 0, 1)
                        return (
                          <circle
                            key={`dot-${bucket.bucketKey}`}
                            cx={allow(xCenter(index))}
                            cy={allow(PAD_TOP + (1 - clamped) * PLOT_HEIGHT)}
                            r={activeIndex === index ? 4.5 : 3.5}
                            fill="var(--usage-series-1)"
                            stroke="var(--usage-surface)"
                            strokeWidth={2}
                          />
                        )
                      })}
                    </>
                  )
                  : buckets.map((bucket, index) => renderBars(index, bucket))}

                {buckets.map((bucket, index) => (
                  <rect
                    key={`hit-${bucket.bucketKey}`}
                    className={css.hitTarget}
                    x={allow(PAD_LEFT + index * band)}
                    y={PAD_TOP}
                    width={allow(band)}
                    height={PLOT_HEIGHT}
                    tabIndex={0}
                    aria-label={`${bucket.label}: ${t('chart.tooltip.tokens', { value: formatCompactTokens(bucket.tokens.totalTokens) })}, ${t('chart.tooltip.cacheHit', { value: formatPercent(bucket.cacheHitRate) })}, ${t('chart.tooltip.cost', { value: formatCost(bucket.cost.totalCostUsd, currency, rate) })}`}
                    onPointerEnter={() => { setHovered(index) }}
                    onFocus={() => { setHovered(index) }}
                    onBlur={() => { setHovered(previous => (previous === index ? null : previous)) }}
                  />
                ))}
              </svg>

              {activeBucket !== undefined && (
                <div className={css.tooltip} role="status" style={{ left: `${tooltipLeft}%` }}>
                  <div className={css.tooltipLabel}>{activeBucket.label}</div>
                  <div className={css.tooltipTime}>
                    <time dateTime={new Date(activeBucket.timestampMs).toISOString()}>
                      {new Date(activeBucket.timestampMs).toLocaleString()}
                    </time>
                  </div>
                  <dl className={css.tooltipRows}>
                    <div>
                      <dt>{t('token.total')}</dt>
                      <dd>{formatExactTokens(activeBucket.tokens.totalTokens)}</dd>
                    </div>
                    <div>
                      <dt>{t('col.cacheHit')}</dt>
                      <dd>{formatPercent(activeBucket.cacheHitRate)}</dd>
                    </div>
                    <div>
                      <dt>{t('col.cost')}</dt>
                      <dd>{formatCost(activeBucket.cost.totalCostUsd, currency, rate)}</dd>
                    </div>
                    <div>
                      <dt>{t('col.savings')}</dt>
                      <dd>{formatCost(activeBucket.cost.cacheSavingsUsd, currency, rate)}</dd>
                    </div>
                  </dl>
                </div>
              )}
            </div>

            {legend}

            <details className={css.details}>
              <summary>{t('chart.dataTable')}</summary>
              <div className={css.tableWrap}>
                <table className={css.dataTable}>
                  <caption className={css.srOnly}>{t('chart.dataTable')}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{t('chart.title')}</th>
                      <th scope="col" className={css.numeric}>{t('col.tokens')}</th>
                      <th scope="col" className={css.numeric}>{t('col.cacheHit')}</th>
                      <th scope="col" className={css.numeric}>{t('col.cost')}</th>
                      <th scope="col" className={css.numeric}>{t('col.savings')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {buckets.map(bucket => (
                      <tr key={bucket.bucketKey}>
                        <th scope="row">{bucket.label}</th>
                        <td className={css.numeric}>{formatExactTokens(bucket.tokens.totalTokens)}</td>
                        <td className={css.numeric}>{formatPercent(bucket.cacheHitRate)}</td>
                        <td className={css.numeric}>{formatCost(bucket.cost.totalCostUsd, currency, rate)}</td>
                        <td className={css.numeric}>{formatCost(bucket.cost.cacheSavingsUsd, currency, rate)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </>
        )}
    </section>
  )
}
