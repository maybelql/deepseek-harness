/**
 * Shared registry-suite harness: one real Context mounting the production
 * storage composition (hub, JSON backend, domain facility), the local
 * subprocess runtime, and the harness registry service. Fake probes are plain
 * objects recording their stage calls.
 * @module
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as JsonStorage from '@deepseek-ai/dsh-storage-json'
import * as Domains from '@deepseek-ai/dsh-storage-domain'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { brandString } from '@deepseek-ai/dsh-brand'
import HarnessRegistry from '../src/index.ts'
import type { Config } from '../src/index.ts'
import type {
  HarnessAuthState, HarnessCapabilities, HarnessConnectivityResult, HarnessId, HarnessInstallState,
  HarnessModelInfo, HarnessProbe, HarnessProbeEnvironment, HarnessQuota,
} from '../src/types.ts'

/** Mount the production storage composition, the local subprocess runtime, and the registry on one fresh context. */
export async function harness(config?: Config): Promise<{ ctx: Context; registry: Fiber }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-harness-registry-'))
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(Storage)
  await ctx.plugin(JsonStorage, { root: join(root, 'storage') })
  await ctx.plugin(Domains, { backend: 'json' })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(LocalSubprocess)
  const registry = await ctx.plugin(HarnessRegistry, config)
  return { ctx, registry }
}

/** Stage calls and probe environments one fake probe recorded. */
export interface FakeProbeCalls {
  discover: number
  auth: number
  models: number
  quota: number
  connectivity: number
  /** The environment of the most recent discover call, for override assertions. */
  lastEnvironment?: HarnessProbeEnvironment
}

/** Capabilities a fake probe advertises unless the test narrows them. */
export const FULL_CAPABILITIES: HarnessCapabilities = {
  supportsNativeResume: true,
  supportsMidTurnSteer: true,
  supportsWithdrawQueued: true,
  supportsDynamicModelSwitch: true,
  supportsInteractiveApproval: true,
  supportsUserQuestions: true,
  mcpInjection: 'config-overlay',
  permissionModes: ['supervised', 'accept-edits', 'plan'],
}

/** The ready install a fake probe discovers unless the test overrides it. */
export const READY_INSTALL: HarnessInstallState = {
  kind: 'ready', binaryPath: '/bin/fake-harness', version: '1.0.0', source: 'path',
}

/** One fake probe built with every optional probe member present. */
export interface FakeProbeOptions {
  id?: string
  order?: number
  displayName?: string
  capabilities?: HarnessCapabilities
  /** discover resolves with this; default {@link READY_INSTALL}. */
  install?: HarnessInstallState
  /** discover rejects with this when set. */
  discoverError?: unknown
  /** probeAuth resolves with this. */
  auth?: HarnessAuthState
  /** probeAuth rejects with this when set. */
  authError?: unknown
  /** listModels resolves with this. */
  models?: readonly HarnessModelInfo[]
  /** listModels rejects with this when set. */
  modelsError?: unknown
  /** readQuota resolves with this. */
  quota?: HarnessQuota | undefined
  /** readQuota rejects with this when set. */
  quotaError?: unknown
  /** checkConnectivity resolves with this. */
  connectivity?: HarnessConnectivityResult
}

/**
 * Build one fake probe with every optional member present.
 * Tests needing absent members build their plain object inline.
 */
export function fakeProbe(options: FakeProbeOptions = {}): { probe: HarnessProbe; calls: FakeProbeCalls } {
  const calls: FakeProbeCalls = { discover: 0, auth: 0, models: 0, quota: 0, connectivity: 0 }
  const probe: HarnessProbe = {
    id: brandString<HarnessId>(options.id ?? 'fake'),
    order: options.order ?? 1,
    displayName: options.displayName ?? 'Fake harness',
    capabilities: options.capabilities ?? FULL_CAPABILITIES,
    async discover(environment: HarnessProbeEnvironment) {
      calls.discover++
      calls.lastEnvironment = environment
      if (options.discoverError !== undefined) throw options.discoverError
      return options.install ?? READY_INSTALL
    },
    async probeAuth() {
      calls.auth++
      if (options.authError !== undefined) throw options.authError
      return options.auth ?? { kind: 'authenticated', accountLabel: 'fixture@example.com', method: 'cli-login' }
    },
    async listModels() {
      calls.models++
      if (options.modelsError !== undefined) throw options.modelsError
      return options.models ?? [{ id: 'fake-large', displayName: 'Fake Large', isDefault: true }]
    },
    async readQuota() {
      calls.quota++
      if (options.quotaError !== undefined) throw options.quotaError
      // An explicitly undefined `quota` models a probe member that reports no usage.
      return 'quota' in options ? options.quota : { remainingPercent: 42, resetsAt: '2026-01-01T00:00:00Z' }
    },
    async checkConnectivity() {
      calls.connectivity++
      return options.connectivity ?? { ok: true, detail: 'handshake ok', durationMs: 12 }
    },
  }
  return { probe, calls }
}
