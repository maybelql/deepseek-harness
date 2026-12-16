/**
 * Helpers shared by the built-in harness probes: executable location, version
 * reads, ANSI-free diagnostics, and this package's own version.
 * @module
 */

import { readFileSync } from 'node:fs'
import { SubprocessExecutableNotFoundError } from '@deepseek-ai/dsh-subprocess'
import { HarnessCliError, HarnessCliRpcError } from '../cli.ts'
import type { HarnessBinarySource, HarnessCliRunOptions, HarnessProbeEnvironment } from '../types.ts'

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
