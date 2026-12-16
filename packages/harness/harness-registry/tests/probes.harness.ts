/**
 * Shared built-in-probe suite harness: one real context with the local
 * subprocess runtime, probe environments shaped exactly as the registry
 * builds them, fake CLIs installed under bare names the way npm installs
 * them, and temporary PATH/environment switches restored on test finish.
 * @module
 */

import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import { createProbeCli } from '../src/cli.ts'
import type { HarnessOverrides, HarnessProbeEnvironment } from '../src/types.ts'

/** Options a test may pin on one environment: the platform, deadline, and abort signal. */
export interface EnvironmentOptions {
  readonly platform?: NodeJS.Platform
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** One mounted probe-suite context: the context, the temp root, and an environment builder. */
export interface ProbesHarness {
  readonly ctx: Context
  /** The temp root holding the fake home (`home`) and fake CLI bin directories. */
  readonly root: string
  /**
   * Build one probe environment over the mount's temp home.
   * @param overrides - the stored user choices the environment carries.
   * @param options - the platform, deadline, and abort signal the environment pins.
   * @returns the environment, shaped exactly as the registry builds it.
   */
  environment(overrides?: HarnessOverrides, options?: EnvironmentOptions): HarnessProbeEnvironment
}

/**
 * Mount one fresh context with the local subprocess runtime and a temp root removed on test finish. The context
 * is disposed first, so its child processes release the directory before the removal runs.
 * @returns the context, the temp root, and the environment builder.
 */
export async function mountProbes(): Promise<ProbesHarness> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-harness-probes-'))
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LocalSubprocess)
  const home = join(root, 'home')
  await mkdir(home)
  const environment = (overrides: HarnessOverrides = {}, options: EnvironmentOptions = {}): HarnessProbeEnvironment => {
    const signal = options.signal ?? new AbortController().signal
    const timeoutMs = options.timeoutMs ?? 5_000
    const platform = options.platform ?? process.platform
    const cli = createProbeCli({ subprocess: ctx.subprocess, signal, timeoutMs, homeDir: home, platform })
    return {
      subprocess: ctx.subprocess,
      signal,
      timeoutMs,
      homeDir: home,
      platform,
      overrides,
      run: cli.run,
      openSession: cli.openSession,
    }
  }
  return { ctx, root, environment }
}

/**
 * Install one fake CLI under a bare name, the way npm installs it on Windows: the fixture script sits beside a
 * `.cmd` shim whose last line the npm-shim decoder understands; elsewhere a `#!/bin/sh` wrapper execs Node on
 * the fixture.
 * @param root - the mount's temp root; the CLI lands in `<root>/bin`.
 * @param name - the bare command name the CLI answers to.
 * @param fixture - the fixture file name under `tests/fixtures`.
 * @returns the bin directory and the shim's absolute path.
 */
export async function fixtureCli(root: string, name: string, fixture: string): Promise<{ readonly dir: string; readonly path: string }> {
  const dir = join(root, 'bin')
  await mkdir(dir, { recursive: true })
  const target = join(dir, fixture)
  await copyFile(fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url)), target)
  if (process.platform === 'win32') {
    // The subprocess seam builds Windows PATH candidates from PATHEXT, preserving its casing.
    const extension = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')
      .find(candidate => candidate.toLowerCase() === '.cmd') ?? '.CMD'
    const path = join(dir, `${name}${extension}`)
    await writeFile(path, [
      '@ECHO off',
      'SET "NODE_EXE=%~dp0\\node.exe"',
      'IF NOT EXIST "%NODE_EXE%" SET "NODE_EXE=node"',
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${fixture}" %*`,
    ].join('\r\n'))
    return { dir, path }
  }
  const path = join(dir, name)
  await writeFile(path, ['#!/bin/sh', `exec node "${target}" "$@"`].join('\n'), { mode: 0o755 })
  return { dir, path }
}

/**
 * Replace `process.env.PATH` for the current test and restore the previous value on test finish.
 * @param dirs - the directories the PATH keeps, joined with the platform delimiter.
 */
export function usePath(dirs: readonly string[]): void {
  const previous = process.env.PATH
  process.env.PATH = dirs.join(delimiter)
  onTestFinished(() => {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
  })
}

/**
 * Set one environment entry for the current test and restore the previous value on test finish.
 * @param name - the entry name.
 * @param value - the value to set, or undefined to remove the entry.
 */
export function useEnv(name: string, value: string | undefined): void {
  const previous = process.env[name]
  if (value === undefined) Reflect.deleteProperty(process.env, name)
  else process.env[name] = value
  onTestFinished(() => {
    if (previous === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = previous
  })
}

/**
 * A temporary directory registered for cleanup with the current test.
 * @param prefix - the temp directory name prefix.
 * @returns the directory path.
 */
export async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
  return dir
}
