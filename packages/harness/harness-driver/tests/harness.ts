/** Shared harness-driver test fixtures: fake CLI shims, logs, and a mounted AgentLoop composition. */

import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import HarnessDriverService from '../src/index.ts'
import type { HarnessAdapterConfig, HarnessAdapterDependencies } from '../src/types.ts'

/** One temporary directory registered for cleanup with the current test. */
export async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
  return dir
}

/**
 * Install one fake CLI under an npm-style shim (Windows `.cmd`, POSIX shell wrapper) inside `<root>/bin`.
 * @param root - temp root directory.
 * @param name - bare executable name the shim answers to.
 * @param fixture - fixture file name under `tests/fixtures`.
 * @returns the shim path and bin directory.
 */
export async function fixtureCli(
  root: string,
  name: string,
  fixture: string,
): Promise<{ readonly dir: string; readonly path: string }> {
  const dir = join(root, 'bin')
  await mkdir(dir, { recursive: true })
  const target = join(dir, fixture)
  await copyFile(fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url)), target)
  if (process.platform === 'win32') {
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

/** Read one fake CLI's JSON-lines log. */
export function readLog(path: string): Array<Record<string, unknown>> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  const rows: Array<Record<string, unknown>> = []
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === '') continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>)
      }
    } catch {
      // A partially written line is ignored while a child process is still flushing.
    }
  }
  return rows
}

/** Waits until a fake CLI log contains a matching row. */
export async function waitForLog(
  path: string,
  predicate: (row: Record<string, unknown>) => boolean,
  attempts = 200,
): Promise<Record<string, unknown>> {
  for (let index = 0; index < attempts; index += 1) {
    const found = readLog(path).find(predicate)
    if (found !== undefined) return found
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('expected fake CLI log row was not written')
}

/** Wait for one agent's status to return to idle. */
export function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

/** Build a plain user message from text. */
export function sendText(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** One mounted driver composition with all host services AgentLoop needs. */
export interface DriverHarness {
  readonly ctx: Context
  readonly root: string
}

/** Options for mounting the driver composition. */
export interface MountDriverOptions {
  readonly adapters?: Readonly<Record<string, HarnessAdapterConfig>>
  readonly handoffBudgetTokens?: number
  readonly requestTimeoutMs?: number
}

/**
 * Mount LocalSubprocess, the AgentLoop dependency graph, and HarnessDriverService on one fresh context.
 * @param options - driver deployment config overrides.
 * @returns the mounted context and temp root.
 */
export async function mountDriver(options: MountDriverOptions = {}): Promise<DriverHarness> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-harness-driver-'))
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LocalSubprocess)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(HarnessDriverService, {
    ...(options.handoffBudgetTokens === undefined ? {} : { handoffBudgetTokens: options.handoffBudgetTokens }),
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    ...(options.adapters === undefined ? {} : { adapters: options.adapters }),
  })
  return { ctx, root }
}

/** One fake-CLI adapter test environment. */
export interface AdapterFixture {
  readonly ctx: Context
  readonly root: string
  readonly binaryPath: string
  readonly logPath: string
}

/**
 * Mount a local subprocess context plus one fake CLI shim and its log path.
 * @param name - bare executable name for the shim.
 * @param fixture - fixture file under `tests/fixtures`.
 * @returns the fixture details.
 */
export async function mountAdapterFixture(name: string, fixture: string): Promise<AdapterFixture> {
  const root = await mkdtemp(join(tmpdir(), `dsh-harness-adapter-${name}-`))
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LocalSubprocess)
  const cli = await fixtureCli(root, name, fixture)
  return { ctx, root, binaryPath: cli.path, logPath: join(root, 'fixture.log') }
}

/**
 * Build adapter dependencies for one fixture.
 * @param fixture - mounted fixture.
 * @param env - test-specific fixture environment entries.
 * @returns adapter dependencies with logging enabled.
 */
export function adapterDependencies(
  fixture: AdapterFixture,
  env: Readonly<Record<string, string>> = {},
): HarnessAdapterDependencies {
  return {
    subprocess: fixture.ctx.subprocess,
    platform: process.platform,
    homeDir: fixture.root,
    requestTimeoutMs: 5_000,
    binaryPath: fixture.binaryPath,
    env: { FAKE_HARNESS_LOG: fixture.logPath, ...env },
  }
}
