/**
 * Harness driver service (`ctx.harnessDriver`): registers the external harness
 * `AgentTurnDriver`, mounts the built-in Antigravity, Codex, and Claude Code
 * adapters, and owns their Session teardown.
 * @module @deepseek-ai/dsh-harness-driver
 */

import { homedir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  harnessStateProjectionDefinition,
  type HarnessStateProjection,
} from '@deepseek-ai/dsh-harness-registry'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import { createAntigravityAdapter } from './adapters/antigravity.ts'
import { createClaudeAdapter } from './adapters/claude.ts'
import { createCodexAdapter } from './adapters/codex.ts'
import { ExternalHarnessDriver } from './driver.ts'
import type { HarnessAdapterConfig, HarnessAdapterDependencies, HarnessRuntimeAdapter } from './types.ts'

export type * from './types.ts'
export { ExternalHarnessDriver } from './driver.ts'
export type { ExternalHarnessDriverOptions } from './driver.ts'
export { HarnessEventBridge } from './event-bridge.ts'
export type { HarnessEventBridgeOptions } from './event-bridge.ts'
export {
  buildPortableHandoff, collectHandoffEntries, EMPTY_WORKSPACE_FACTS, estimateTokens, parseStatusFiles,
  readWorkspaceFacts,
} from './handoff.ts'
export type {
  BuildHandoffInput, HandoffEntry, PortableHandoff, WorkspaceFacts, WorkspaceFactsOptions,
} from './handoff.ts'
export { HarnessInteractionRelay } from './interaction-relay.ts'
export type {
  HarnessApprovalQuery, HarnessInteractionRelayOptions, HarnessQuestionQuery,
} from './interaction-relay.ts'
export { createAntigravityAdapter } from './adapters/antigravity.ts'
export { createClaudeAdapter } from './adapters/claude.ts'
export { createCodexAdapter } from './adapters/codex.ts'
export {
  CANCEL_GRACE_MS, createTurnAbort, detectQuotaExhaustion, inputArguments, modelArgument,
} from './adapters/shared.ts'
export { scrubAntigravityAcpEnvironment } from './adapters/env-sanitizer.ts'
export type {
  AntigravityAcpAuthMethod, ScrubAntigravityAcpEnvironmentOptions,
} from './adapters/env-sanitizer.ts'
export {
  getCollabBridgeScriptPath, prepareCollabMcpInjection, scopeMcpServerName,
} from './mcp-injection.ts'
export type {
  AcpStdioMcpServer, CodexHttpMcpServer, CollabMcpBridgeLike, CollabMcpInjection,
  CollabMcpInjectionContext, CollabMcpSessionTicket,
} from './mcp-injection.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    harnessDriver: HarnessDriverService
  }
}

/** Deployment config for the harness driver. */
export interface Config {
  /** Portable handoff token budget (default 20000). */
  readonly handoffBudgetTokens?: number
  /** Per-command and per-request deadline in milliseconds (default 30000). */
  readonly requestTimeoutMs?: number
  /** Per-harness overrides keyed by harness id. */
  readonly adapters?: Readonly<Record<string, HarnessAdapterConfig>>
}

const permissionModeSchema = z.union(['supervised', 'accept-edits', 'plan', 'full-auto', 'read-only'] as const)

const adapterConfigSchema = z.object({
  binaryPath: z.string(),
  permissionMode: permissionModeSchema,
  env: z.dict(z.string()),
})

/** Cordis service registering the external harness turn driver. */
export class HarnessDriverService extends Service {
  /** Required services: the loop driver registry, Session projections, and the subprocess seam. */
  static inject = ['agentLoop', 'sessionProjections', 'subprocess']

  /** Validated deployment config; schemastery fills the defaulted fields. */
  static Config: z<Config> = z.object({
    handoffBudgetTokens: z.number().step(1).min(500).max(64_000).default(20_000),
    requestTimeoutMs: z.number().step(1).min(100).max(MAX_TIMER_DELAY_MS).default(30_000),
    adapters: z.dict(adapterConfigSchema).default({}),
  })

  private readonly handoffBudgetTokens: number
  private readonly requestTimeoutMs: number
  private readonly adapterConfigs: Readonly<Record<string, HarnessAdapterConfig>>
  private projection: ProjectionHandle<HarnessStateProjection> | undefined

  /**
   * @param ctx - Host context carrying the loop, projections, and subprocess services.
   * @param config - validated deploy config.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'harnessDriver')
    const resolved = config as Required<Config>
    this.handoffBudgetTokens = resolved.handoffBudgetTokens
    this.requestTimeoutMs = resolved.requestTimeoutMs
    this.adapterConfigs = resolved.adapters
  }

  protected async [Service.init](): Promise<void> {
    this.projection = await this.ctx.sessionProjections.register(harnessStateProjectionDefinition)
    const adapters = new Map<string, HarnessRuntimeAdapter>()
    adapters.set('antigravity', createAntigravityAdapter(this.adapterDependencies('antigravity')))
    adapters.set('codex', createCodexAdapter(this.adapterDependencies('codex')))
    adapters.set('claude', createClaudeAdapter(this.adapterDependencies('claude')))
    const driver = new ExternalHarnessDriver({
      ctx: this.ctx,
      adapters,
      projection: this.projection,
      handoffBudgetTokens: this.handoffBudgetTokens,
      requestTimeoutMs: this.requestTimeoutMs,
      adapterConfigs: this.adapterConfigs,
      platform: process.platform,
      homeDir: homedir(),
      resolveBinary: (harnessId, signal) => this.resolveBinary(harnessId, signal),
    })
    const disposeDriver = this.ctx.agentLoop.registerDriver(driver)
    this.ctx.effect(() => () => { disposeDriver() }, 'harnessDriver.register()')
    this.ctx.effect(() => () => driver.disposeAll(), 'harnessDriver.runtime-sessions')
  }

  /** Build adapter dependencies for one configured harness id. */
  private adapterDependencies(harnessId: string): HarnessAdapterDependencies {
    const config = this.adapterConfigs[harnessId]
    return {
      subprocess: this.ctx.subprocess,
      platform: process.platform,
      homeDir: homedir(),
      requestTimeoutMs: this.requestTimeoutMs,
      ...(config?.binaryPath === undefined || config.binaryPath === '' ? {} : { binaryPath: config.binaryPath }),
      ...(config?.env === undefined ? {} : { env: config.env }),
    }
  }

  /** Resolve one harness executable: configured path, ready registry install, else undefined for PATH lookup. */
  private async resolveBinary(harnessId: string, signal: AbortSignal): Promise<string | undefined> {
    const configured = this.adapterConfigs[harnessId]?.binaryPath
    if (configured !== undefined && configured !== '') return configured
    const registry = this.ctx.get('harnesses')
    if (registry === undefined) return undefined
    try {
      const rows = await registry.list(signal)
      const row = rows.find(entry => entry.id === harnessId)
      if (row?.install.kind === 'ready') return row.install.binaryPath
    } catch (_registryFailure: unknown) {
      // Registry discovery is advisory here; adapters still resolve bare names on PATH.
    }
    return undefined
  }
}

export default HarnessDriverService
