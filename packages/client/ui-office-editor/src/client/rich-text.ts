/** Safe HTML rendering of OOXML text runs for contenteditable surfaces. */
import type { DocxRun, PptxTextRun } from './ooxml/index.ts'

/** Escape text for HTML element content. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeColor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return /^(?:#[\da-f]{3,8}|[a-z]+)$/iu.test(value) ? value : undefined
}

function decoration(underline: boolean | undefined, strike: boolean | undefined): string | undefined {
  const parts: string[] = []
  if (underline === true) parts.push('underline')
  if (strike === true) parts.push('line-through')
  return parts.length === 0 ? undefined : parts.join(' ')
}

function span(text: string, opts: {
  readonly bold?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
  readonly strike?: boolean
  readonly color?: string
  readonly fontSizePt?: number
}): string {
  const styles: string[] = []
  if (opts.bold === true) styles.push('font-weight:600')
  if (opts.italic === true) styles.push('font-style:italic')
  const textDecoration = decoration(opts.underline, opts.strike)
  if (textDecoration !== undefined) styles.push(`text-decoration:${textDecoration}`)
  const color = safeColor(opts.color)
  if (color !== undefined) styles.push(`color:${color}`)
  if (opts.fontSizePt !== undefined && Number.isFinite(opts.fontSizePt) && opts.fontSizePt > 0) {
    styles.push(`font-size:${Math.min(opts.fontSizePt, 200)}pt`)
  }
  const content = escapeHtml(text)
  return styles.length === 0 ? content : `<span style="${styles.join(';')}">${content}</span>`
}

/**
 * Render Word runs as safe inline HTML, falling back to the block text.
 * @param runs - source runs with optional formatting.
 * @param text - paragraph text used when there are no runs.
 * @returns HTML for an editable content element.
 */
export function docxRunsHtml(runs: readonly DocxRun[], text: string): string {
  if (runs.length === 0) return escapeHtml(text)
  return runs.map(run => span(run.text, run)).join('')
}

/**
 * Render PowerPoint runs as safe inline HTML, falling back to the shape text.
 * @param runs - source runs with optional formatting.
 * @param text - shape text used when there are no runs.
 * @returns HTML for an editable content element.
 */
export function pptxRunsHtml(runs: readonly PptxTextRun[], text: string): string {
  if (runs.length === 0) return escapeHtml(text)
  return runs.map(run => span(run.text, run)).join('')
}
