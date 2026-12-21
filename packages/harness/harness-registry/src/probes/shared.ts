/**
 * Helpers shared by the built-in harness probes: executable location, version
 * reads, ANSI-free diagnostics, and this package's own version.
 * @module
 */

import { readFileSync } from 'node:fs'
import { SubprocessExecutableNotFoundError } from '@deepseek-ai/dsh-subprocess'
import { HarnessCliError, HarnessCliRpcError } from '../cli.ts'
import type { HarnessBinarySource, HarnessCliRunOptions, HarnessModelInfo, HarnessProbeEnvironment } from '../types.ts'

/** The first semantic version in a CLI's output, pre-release suffix included. */
const VERSION_PATTERN = /\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?/u
/** ANSI SGR escapes: the parameterless two-character `ESC [ m` form and its parameterized `ESC[…m` shapes. */
const ANSI_SGR_PATTERN = /\u001B\[[0-9;]*m/gu

/** Where a probe found its executable, or why it did not. */
export type LocateResult =
  | { readonly kind: 'found'; readonly path: string; readonly source: HarnessBinarySource }
  | { readonly kind: 'missing' }
  | { readonly kind: 'bad-override'; readonly path: string; readonly cause: string }

/** One absolute location a probe checks when PATH has no entry; `source` is what the install state reports. */
export interface WellKnown {
  readonly path: string
  readonly source: HarnessBinarySource
}

/**
 * Find a harness executable: the user's override first, then the bare PATH name, then the well-known locations.
 * @param environment - the per-call probe environment.
 * @param name - the bare PATH name of the harness executable.
 * @param wellKnown - the absolute locations checked in order when PATH has no entry.
 * @returns where the executable was found, or why it was not.
 * @throws the environment's abort reason and any lookup failure that is not the seam's not-found error.
 */
export async function locate(
  environment: HarnessProbeEnvironment,
  name: string,
  wellKnown: readonly WellKnown[] = [],
): Promise<LocateResult> {
  // A pre-aborted probe call fails here instead of mistaking the abort for a lookup answer.
  environment.signal.throwIfAborted()
  const override = environment.overrides.binaryPath
  if (override !== undefined) {
    try {
      const path = await environment.subprocess.resolveExecutable(override, undefined, environment.signal)
      return { kind: 'found', path, source: 'custom' }
    } catch (error) {
      if (!(error instanceof SubprocessExecutableNotFoundError)) throw error
      return { kind: 'bad-override', path: override, cause: error.message }
    }
  }
  const candidates: readonly WellKnown[] = [{ path: name, source: 'path' }, ...wellKnown]
  for (const candidate of candidates) {
    try {
      const path = await environment.subprocess.resolveExecutable(candidate.path, undefined, environment.signal)
      return { kind: 'found', path, source: candidate.source }
    } catch (error) {
      if (!(error instanceof SubprocessExecutableNotFoundError)) throw error
    }
  }
  return { kind: 'missing' }
}

/**
 * Run `<path> <args>` and return the first semantic version it prints.
 * @param environment - the per-call probe environment.
 * @param path - the executable to run.
 * @param args - the arguments after the program; `--version` when absent.
 * @param options - the working directory, environment entries, and deadline choices.
 * @returns the version the command printed.
 * @throws when the command fails or prints no semantic version.
 */
export async function runVersion(
  environment: HarnessProbeEnvironment,
  path: string,
  args: readonly string[] = ['--version'],
  options?: HarnessCliRunOptions,
): Promise<string> {
  const result = await environment.run([path, ...args], options)
  if (result.exitCode !== 0) {
    const stderr = stripAnsi(result.stderr).trim()
    const tail = stderr === '' ? '' : `: ${stderr.slice(-300)}`
    throw new Error(`${path} ${args.join(' ')} exited with code ${String(result.exitCode)}${tail}`)
  }
  const match = VERSION_PATTERN.exec(result.stdout) ?? VERSION_PATTERN.exec(result.stderr)
  if (match === null) throw new Error(`${path} ${args.join(' ')} printed no version`)
  return match[0] as string
}

/**
 * Remove ANSI SGR escape sequences (CSI … m and the two-character ESC [ forms) so CLI logs read as plain text.
 * @param text - output that may carry ANSI coloring.
 * @returns the text without SGR escapes.
 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_SGR_PATTERN, '')
}

/**
 * One readable line for any thrown value, with a CLI failure's bounded diagnostic tail.
 * @param error - the thrown value.
 * @returns the message a probe report carries.
 */
export function failureMessage(error: unknown): string {
  if (error instanceof HarnessCliError) {
    const detail = error.detail === undefined ? '' : stripAnsi(error.detail).trim()
    return detail === '' ? error.message : `${error.message} — ${detail.slice(-300)}`
  }
  if (error instanceof HarnessCliRpcError) return `${error.message} (code ${String(error.code)})`
  if (error instanceof Error) return error.message
  return String(error)
}

/** Whether a value is a string. */
export function isString(value: unknown): value is string {
  return typeof value === 'string'
}

const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const EFFORT_ORDER_INDEX = new Map<string, number>(EFFORT_ORDER.map((level, index) => [level, index]))
const DISPLAY_EFFORT_SUFFIX_RE = /^(.+?)\s*\((minimal|low|medium|high|xhigh|max)\)\s*$/iu
const ID_EFFORT_SUFFIX_RE = /^(.+?)[-_](minimal|low|medium|high|xhigh|max)$/iu

interface EffortVariantMatch {
  readonly baseId: string
  readonly baseDisplayName: string
  readonly effort: string
  readonly model: HarnessModelInfo
}

function matchEffortVariant(model: HarnessModelInfo): EffortVariantMatch | undefined {
  if (model.effortLevels !== undefined && model.effortLevels.length > 0) return undefined
  const displayMatch = DISPLAY_EFFORT_SUFFIX_RE.exec(model.displayName.trim())
  if (displayMatch === null) return undefined
  const baseDisplayName = (displayMatch[1] as string).trim()
  const effort = (displayMatch[2] as string).toLowerCase()
  const idMatch = ID_EFFORT_SUFFIX_RE.exec(model.id.trim())
  const baseId = idMatch !== null && (idMatch[2] as string).toLowerCase() === effort
    ? (idMatch[1] as string)
    : baseDisplayName.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
  if (baseId === '' || baseDisplayName === '') return undefined
  return { baseId, baseDisplayName, effort, model }
}

function sortEfforts(efforts: readonly string[]): string[] {
  return [...efforts].sort((a, b) => (EFFORT_ORDER_INDEX.get(a) ?? 99) - (EFFORT_ORDER_INDEX.get(b) ?? 99))
}

function pickDefaultEffort(efforts: readonly string[]): string | undefined {
  if (efforts.includes('medium')) return 'medium'
  if (efforts.includes('high')) return 'high'
  return efforts[0]
}

/**
 * Collapse duplicate harness model entries that differ only by a reasoning-effort
 * suffix (for example `Gemini Neon (Low/Medium/High/XHigh)` with ids
 * `gemini-4-neon-low/...`) into one base model carrying `effortLevels`,
 * `defaultEffort`, and `effortModelIds` for wire-level resolution.
 *
 * Non-effort parenthetical suffixes (such as `Orchestrator (Neon)` or
 * `Orchestrator (Carbon)`) and singletons without sibling effort variants stay untouched.
 * @param models - raw model list returned by a harness probe.
 * @returns deduplicated model list in first-appearance order.
 */
export function collapseEffortVariantModels(models: readonly HarnessModelInfo[]): readonly HarnessModelInfo[] {
  const groups = new Map<string, EffortVariantMatch[]>()
  const parsed: Array<{ readonly model: HarnessModelInfo; readonly match: EffortVariantMatch | undefined }> = []
  for (const model of models) {
    const match = matchEffortVariant(model)
    parsed.push({ model, match })
    if (match === undefined) continue
    const key = `${match.baseId}\u0000${match.baseDisplayName.toLowerCase()}`
    const bucket = groups.get(key)
    if (bucket === undefined) groups.set(key, [match])
    else bucket.push(match)
  }

  const emitted = new Set<string>()
  const result: HarnessModelInfo[] = []
  for (const { model, match } of parsed) {
    if (match === undefined) {
      result.push(model)
      continue
    }
    const key = `${match.baseId}\u0000${match.baseDisplayName.toLowerCase()}`
    const bucket = groups.get(key)
    if (bucket === undefined || bucket.length < 2) {
      result.push(model)
      continue
    }
    if (emitted.has(key)) continue
    emitted.add(key)

    const effortModelIds: Record<string, string> = {}
    let isDefault = false
    let contextWindow: number | undefined
    for (const variant of bucket) {
      if (effortModelIds[variant.effort] === undefined) {
        effortModelIds[variant.effort] = variant.model.id
      }
      if (variant.model.isDefault === true) isDefault = true
      if (contextWindow === undefined && variant.model.contextWindow !== undefined) {
        contextWindow = variant.model.contextWindow
      }
    }
    const effortLevels = sortEfforts(Object.keys(effortModelIds))
    const defaultEffort = pickDefaultEffort(effortLevels)
    result.push({
      id: match.baseId,
      displayName: match.baseDisplayName,
      ...(isDefault ? { isDefault: true } : {}),
      effortLevels,
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      effortModelIds,
      ...(contextWindow === undefined ? {} : { contextWindow }),
    })
  }
  return result
}

/**
 * Version of this package, read from the manifest beside the source file or the built entry.
 * @returns the manifest version, or undefined when no manifest is readable.
 */
export function harnessVersion(): string | undefined {
  for (const candidate of ['../package.json', '../../package.json']) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(new URL(candidate, import.meta.url), 'utf8'))
      const version = typeof parsed === 'object' && parsed !== null ? (parsed as { readonly version?: unknown }).version : undefined
      if (typeof version === 'string' && version !== '') return version
    } catch {
      continue
    }
  }
  /* v8 ignore next -- the package manifest ships beside both entries this reads it from. */
  return undefined
}
