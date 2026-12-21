/**
 * External harness turn driver: resolves the `harness:<id>` route, computes
 * the Portable Context Handoff when needed, runs the adapter, bridges events
 * into the Session, and settles every terminal path plus session disposal.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, AgentTurnDriver, TurnDriverContext, TurnDriverOutcome } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {
  HarnessId, HarnessPermissionMode, HarnessStateProjection,
} from '@deepseek-ai/dsh-harness-registry'
import { HarnessEventBridge } from './event-bridge.ts'
import {
  buildPortableHandoff, collectHandoffEntries, readWorkspaceFacts, type PortableHandoff,
} from './handoff.ts'
import { HarnessInteractionRelay } from './interaction-relay.ts'
import { prepareCollabMcpInjection, type CollabMcpInjection } from './mcp-injection.ts'
import { signalAborted } from './adapters/shared.ts'
import type {
  HarnessAdapterConfig, HarnessRuntimeAdapter, HarnessRuntimeSession, HarnessTurnResult,
} from './types.ts'

/** Constructor options of {@link ExternalHarnessDriver}. */
export interface ExternalHarnessDriverOptions {
  /** Host context used for interactions, subprocess access, and session event listeners. */
  readonly ctx: Context
  /** Registered runtime adapters keyed by harness id. */
  readonly adapters: ReadonlyMap<string, HarnessRuntimeAdapter>
  /** The `harnessState` projection handle registered by the service. */
  readonly projection: ProjectionHandle<HarnessStateProjection>
  /** Portable handoff token budget. */
  readonly handoffBudgetTokens: number
  /** Per-command deadline in milliseconds for git workspace inspection. */
  readonly requestTimeoutMs: number
  /** Per-harness deployment overrides. */
  readonly adapterConfigs: Readonly<Record<string, HarnessAdapterConfig>>
  /** Platform used by workspace inspection. */
  readonly platform: NodeJS.Platform
  /** Home directory used by workspace inspection. */
  readonly homeDir: string
  /** Optional executable resolver consulted when no adapter config names a path. */
  readonly resolveBinary?: (harnessId: string, signal: AbortSignal) => Promise<string | undefined>
}

/** One live runtime session tracked for `disposeSession`. */
interface LiveRuntime {
  readonly harnessId: string
  readonly runtime: HarnessRuntimeSession
}

/** Active turn state used by live steering. */
interface ActiveTurn {
  readonly harnessId: string
  runtime: HarnessRuntimeSession | undefined
}

const PERMISSION_MODES: readonly HarnessPermissionMode[] = [
  'supervised', 'accept-edits', 'plan', 'full-auto', 'read-only',
]

/** Whether a raw projection string names a supported permission mode. */
function isPermissionMode(value: string): value is HarnessPermissionMode {
  return (PERMISSION_MODES as readonly string[]).includes(value)
}

/** Normalize a projected permission mode to the closed harness mode union. */
function permissionModeOf(value: string): HarnessPermissionMode {
  return isPermissionMode(value) ? value : 'supervised'
}

/** Extract plain text blocks from one user message. */
function messageText(message: UserMessage): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim() !== '') parts.push(block.text.trim())
  }
  return parts.join('\n')
}

/** Extract plain prompt text from the claimed user messages of one turn. */
function promptText(messages: readonly UserMessage[]): string {
  return messages
    .map(message => messageText(message))
    .filter(text => text !== '')
    .join('\n\n')
}

/** Find the sequence number of the latest committed `turn/end` event. */
function lastTurnEndSeq(events: readonly SessionEvent[]): SessionSeq | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'turn/end') return event.seq
  }
  return undefined
}

/** Translate an adapter turn result to the agent loop outcome, settling the bridge. */
function outcomeOf(result: HarnessTurnResult, bridge: HarnessEventBridge, aborted: boolean): TurnDriverOutcome {
  if (aborted || result.outcome === 'aborted') {
    bridge.finish('aborted')
    return { stopReason: 'aborted' }
  }
  if (result.outcome === 'completed') {
    bridge.finish('completed')
    return { stopReason: 'completed' }
  }
  const error = new Error(result.error ?? 'External harness turn failed')
  bridge.finish('error', error)
  if (result.outcome === 'quota_exhausted') {
    return {
      stopReason: 'quota_exhausted',
      error,
      ...(result.quotaResetsAt === undefined ? {} : { quotaResetsAt: result.quotaResetsAt }),
    }
  }
  return { stopReason: 'error', error }
}

/** Turn driver serving `provider: 'harness:<id>'` routes. */
export class ExternalHarnessDriver implements AgentTurnDriver {
  /** Stable driver identity used by duplicate rejection and cleanup tracking. */
  readonly id = 'external-harness'

  /** Live runtime sessions grouped by Session identity for teardown. */
  private readonly live = new Map<SessionId, Set<LiveRuntime>>()
  /** Collaboration MCP cleanup callbacks owned by each live Session. */
  private readonly injectionCleanups = new Map<SessionId, Set<() => Promise<void>>>()
  /** Turns currently executing, for live steering lookups. */
  private readonly activeTurns = new Map<SessionId, ActiveTurn>()

  /** @param options - host context, adapters, projection handle, and deployment config. */
  constructor(private readonly options: ExternalHarnessDriverOptions) {}

  /**
   * Whether this driver handles a provider route.
   * @param provider - model-selection provider string.
   * @returns true for any `harness:<id>` route.
   */
  matches(provider: string): boolean {
    return provider.startsWith('harness:') && provider.length > 'harness:'.length
  }

  /**
   * Run one external harness turn.
   * @param ctx - loop-owned turn context.
   * @returns the terminal outcome the loop records on `turn/end`.
   */
  async executeTurn(ctx: TurnDriverContext): Promise<TurnDriverOutcome> {
    if (signalAborted(ctx.signal)) return { stopReason: 'aborted' }
    const harnessId = ctx.selection.provider.slice('harness:'.length)
    const adapter = this.options.adapters.get(harnessId)
    if (adapter === undefined) {
      return { stopReason: 'error', error: new Error(`Unknown external harness: ${harnessId}`) }
    }
    const config = this.options.adapterConfigs[harnessId]
    const state = this.options.projection.stateOf(ctx.session)
    const events = await ctx.session.readEvents()
    const lastSeq = lastTurnEndSeq(events)
    const binding = state.bindings[harnessId]
    const currentPrompt = promptText(ctx.messages)
    const permissionMode = config?.permissionMode ?? permissionModeOf(state.permissionMode)
    const cwd = ctx.cwd ?? this.options.homeDir

    let resumeNativeSessionId: string | undefined
    let handoff: PortableHandoff | undefined
    if (binding !== undefined) {
      resumeNativeSessionId = binding.nativeSessionId
      if (lastSeq !== undefined && Number(binding.syncedThroughSeq) < Number(lastSeq)) {
        handoff = await this.prepareHandoff(ctx, events, {
          fromHarnessId: String(state.activeHarnessId),
          toHarnessId: harnessId,
          coveredFromSeq: SessionSeq(Number(binding.syncedThroughSeq) + 1),
          coveredThroughSeq: lastSeq,
          currentPrompt,
          cwd,
        })
      }
    } else if (lastSeq !== undefined) {
      handoff = await this.prepareHandoff(ctx, events, {
        fromHarnessId: String(state.activeHarnessId),
        toHarnessId: harnessId,
        coveredFromSeq: SessionSeq(0),
        coveredThroughSeq: lastSeq,
        currentPrompt,
        cwd,
      })
    }
    if (handoff !== undefined) {
      ctx.session.append('harness/context-handoff', {
        fromHarnessId: brandString<HarnessId>(String(state.activeHarnessId)),
        toHarnessId: brandString<HarnessId>(harnessId),
        coveredFromSeq: handoff.coveredFromSeq,
        coveredThroughSeq: handoff.coveredThroughSeq,
        estimatedTokens: handoff.estimatedTokens,
        summaryDigest: handoff.summaryDigest,
        changedFiles: handoff.changedFiles,
      })
    }
    const prompt = handoff?.prompt ?? currentPrompt

    const binaryPath = config?.binaryPath ?? await this.resolveBinary(harnessId, ctx.signal)
    const wireModel = await this.resolveWireModel(harnessId, ctx.selection.model, ctx.selection.reasoningEffort)
    const mcpInjection = await this.prepareMcpInjection(harnessId, ctx.session.id)
    const injectionCleanup = mcpInjection?.cleanup
    if (injectionCleanup !== undefined) this.trackInjectionCleanup(ctx.session.id, injectionCleanup)
    const bridge = new HarnessEventBridge({
      session: ctx.session,
      turn: ctx.turn,
      harnessId,
      model: wireModel,
      emitAssistantStream: (frame) => { ctx.emitAssistantStream(frame) },
      relay: new HarnessInteractionRelay({ ctx: this.options.ctx, agent: ctx.agent, signal: ctx.signal }),
      signal: ctx.signal,
    })

    let runtime: HarnessRuntimeSession
    try {
      runtime = await adapter.openSession({
        cwd,
        permissionMode,
        model: wireModel,
        ...(ctx.selection.reasoningEffort === undefined ? {} : { reasoningEffort: ctx.selection.reasoningEffort }),
        ...(binaryPath === undefined || binaryPath === '' ? {} : { binaryPath }),
        ...(config?.env === undefined ? {} : { env: config.env }),
        ...(mcpInjection === undefined ? {} : { mcpInjection }),
        signal: ctx.signal,
        ...(resumeNativeSessionId === undefined ? {} : { resume: { nativeSessionId: resumeNativeSessionId } }),
      })
    } catch (error) {
      await this.releaseInjectionCleanup(ctx.session.id, injectionCleanup)
      if (signalAborted(ctx.signal)) return { stopReason: 'aborted' }
      return { stopReason: 'error', error }
    }

    const syncedBeforeTurn = lastSeq ?? SessionSeq(0)
    if (binding === undefined
      || binding.nativeSessionId !== runtime.nativeSessionId
      || Number(binding.syncedThroughSeq) !== Number(syncedBeforeTurn)) {
      ctx.session.append('harness/session-bound', {
        harnessId: brandString<HarnessId>(harnessId),
        nativeSessionId: runtime.nativeSessionId,
        cwd,
        permissionMode,
        syncedThroughSeq: syncedBeforeTurn,
      })
    }

    const liveRecord: LiveRuntime = { harnessId, runtime }
    const liveSet = this.live.get(ctx.session.id) ?? new Set<LiveRuntime>()
    liveSet.add(liveRecord)
    this.live.set(ctx.session.id, liveSet)
    const active: ActiveTurn = { harnessId, runtime }
    this.activeTurns.set(ctx.session.id, active)
    let outcome: TurnDriverOutcome
    try {
      const result = await runtime.runTurn({
        prompt,
        model: wireModel,
        ...(ctx.selection.reasoningEffort === undefined ? {} : { reasoningEffort: ctx.selection.reasoningEffort }),
        signal: ctx.signal,
        emit: (event) => { bridge.push(event) },
      })
      outcome = outcomeOf(result, bridge, signalAborted(ctx.signal))
    } catch (error) {
      if (signalAborted(ctx.signal)) {
        bridge.finish('aborted')
        outcome = { stopReason: 'aborted' }
      } else {
        bridge.finish('error', error)
        outcome = { stopReason: 'error', error }
      }
    } finally {
      this.activeTurns.delete(ctx.session.id)
      liveSet.delete(liveRecord)
      if (liveSet.size === 0) this.live.delete(ctx.session.id)
      try {
        await runtime.dispose()
      } catch (disposeError: unknown) {
        this.options.ctx.logger.warn(`harness-driver: disposing ${harnessId} runtime failed: ${String(disposeError)}`)
      }
      await this.releaseInjectionCleanup(ctx.session.id, injectionCleanup)
    }
    if (outcome.stopReason === 'completed' || outcome.stopReason === 'aborted') {
      this.scheduleSessionBound(ctx, harnessId, runtime.nativeSessionId, cwd, permissionMode)
    }
    return outcome
  }

  /**
   * Attempt to steer the active external turn live.
   * @param agent - agent receiving the steering message.
   * @param message - steering message content.
   * @returns whether the runtime accepted the steer; when accepted the message is logged to the Session.
   */
  async tryLiveSteer(agent: Agent, message: UserMessage): Promise<boolean> {
    const active = this.activeTurns.get(agent.id)
    const runtime = active?.runtime
    if (runtime?.steer === undefined) return false
    const text = messageText(message)
    if (text === '') return false
    let accepted = false
    try {
      accepted = await runtime.steer(text)
    } catch (_steerFailure: unknown) {
      return false
    }
    if (!accepted) return false
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    return true
  }

  /**
   * Dispose every live runtime session owned by one Session.
   * @param sessionId - Session being disposed.
   * @returns completion after all runtime processes are released.
   */
  async disposeSession(sessionId: SessionId): Promise<void> {
    this.activeTurns.delete(sessionId)
    const records = this.live.get(sessionId)
    this.live.delete(sessionId)
    const cleanups = this.injectionCleanups.get(sessionId)
    this.injectionCleanups.delete(sessionId)
    const tasks: (() => Promise<void>)[] = []
    if (records !== undefined) {
      for (const record of records) tasks.push(() => record.runtime.dispose())
    }
    if (cleanups !== undefined) {
      for (const cleanup of cleanups) tasks.push(cleanup)
    }
    if (tasks.length === 0) return
    const results = await Promise.allSettled(tasks.map(task => task()))
    const failures: unknown[] = []
    for (const result of results) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, `harness-driver session ${sessionId} disposal failed`)
  }

  /**
   * Dispose every live runtime session across all Sessions.
   * @returns completion after all runtime processes are released.
   */
  async disposeAll(): Promise<void> {
    const ids = new Set([...this.live.keys(), ...this.injectionCleanups.keys()])
    const results = await Promise.allSettled([...ids].map(id => this.disposeSession(id)))
    const failures: unknown[] = []
    for (const result of results) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'harness-driver disposal failed')
  }

  /** Build workspace facts and a portable handoff digest for one target harness. */
  private async prepareHandoff(
    ctx: TurnDriverContext,
    events: readonly SessionEvent[],
    input: {
      readonly fromHarnessId: string
      readonly toHarnessId: string
      readonly coveredFromSeq: SessionSeq
      readonly coveredThroughSeq: SessionSeq
      readonly currentPrompt: string
      readonly cwd: string
    },
  ): Promise<PortableHandoff> {
    const workspaceFacts = await readWorkspaceFacts({
      cwd: ctx.cwd,
      subprocess: this.options.ctx.subprocess,
      platform: this.options.platform,
      homeDir: this.options.homeDir,
      timeoutMs: Math.min(this.options.requestTimeoutMs, 5_000),
    })
    const entries = collectHandoffEntries(events, input.coveredFromSeq, input.coveredThroughSeq)
    return buildPortableHandoff({
      fromHarnessId: input.fromHarnessId,
      toHarnessId: input.toHarnessId,
      entries,
      currentPrompt: input.currentPrompt,
      workspaceFacts,
      budgetTokens: this.options.handoffBudgetTokens,
      coveredFromSeq: input.coveredFromSeq,
      coveredThroughSeq: input.coveredThroughSeq,
    })
  }

  /** Prepare optional collaboration MCP injection, containing capability failures. */
  private async prepareMcpInjection(
    harnessId: string,
    sessionId: SessionId,
  ): Promise<CollabMcpInjection | undefined> {
    try {
      return await prepareCollabMcpInjection(this.options.ctx, harnessId, String(sessionId))
    } catch (error: unknown) {
      this.options.ctx.logger.warn(
        `harness-driver: preparing ${harnessId} MCP injection failed: ${String(error)}`,
      )
      return undefined
    }
  }

  /** Register one collaboration MCP cleanup callback for Session-level teardown. */
  private trackInjectionCleanup(sessionId: SessionId, cleanup: () => Promise<void>): void {
    const existing = this.injectionCleanups.get(sessionId)
    if (existing === undefined) {
      this.injectionCleanups.set(sessionId, new Set([cleanup]))
      return
    }
    existing.add(cleanup)
  }

  /** Run and forget one turn-owned collaboration MCP cleanup callback. */
  private async releaseInjectionCleanup(
    sessionId: SessionId,
    cleanup: (() => Promise<void>) | undefined,
  ): Promise<void> {
    if (cleanup === undefined) return
    const existing = this.injectionCleanups.get(sessionId)
    if (existing !== undefined) {
      existing.delete(cleanup)
      if (existing.size === 0) this.injectionCleanups.delete(sessionId)
    }
    try {
      await cleanup()
    } catch (error: unknown) {
      this.options.ctx.logger.warn(`harness-driver: MCP injection cleanup failed: ${String(error)}`)
    }
  }

  /** Resolve a collapsed base model + reasoning effort back to the harness wire model id when mapped. */
  private async resolveWireModel(
    harnessId: string,
    model: string,
    reasoningEffort: string | undefined,
  ): Promise<string> {
    if (model === '@default') return model
    const harnesses = this.options.ctx.get('harnesses')
    if (harnesses === undefined) return model
    try {
      const descriptors = await harnesses.list()
      const descriptor = descriptors.find(item => String(item.id) === harnessId)
      const entry = descriptor?.models.find(candidate => candidate.id === model)
      const map = entry?.effortModelIds
      if (map === undefined) return model
      const key = reasoningEffort?.toLowerCase()
      if (key !== undefined && map[key] !== undefined) return map[key]
      const fallbackKey = entry?.defaultEffort?.toLowerCase()
      if (fallbackKey !== undefined && map[fallbackKey] !== undefined) return map[fallbackKey]
      const first = Object.values(map)[0]
      return first ?? model
    } catch {
      return model
    }
  }

  /** Resolve the harness executable via the service's configured resolver, if any. */
  private async resolveBinary(harnessId: string, signal: AbortSignal): Promise<string | undefined> {
    if (this.options.resolveBinary === undefined) return undefined
    try {
      return await this.options.resolveBinary(harnessId, signal)
    } catch (_binaryResolutionError: unknown) {
      return undefined
    }
  }

  /** Queue the post-turn `harness/session-bound` update after `turn/end` commits. */
  private scheduleSessionBound(
    ctx: TurnDriverContext,
    harnessId: string,
    nativeSessionId: string,
    cwd: string,
    permissionMode: HarnessPermissionMode,
  ): void {
    const disposeListener = this.options.ctx.on('session/event', (session, event) => {
      if (session !== ctx.session || event.type !== 'turn/end' || event.data.turn !== ctx.turn) return
      disposeListener()
      const syncedThroughSeq = event.seq
      queueMicrotask(() => {
        try {
          ctx.session.append('harness/session-bound', {
            harnessId: brandString<HarnessId>(harnessId),
            nativeSessionId,
            cwd,
            permissionMode,
            syncedThroughSeq,
          })
        } catch (_lateBindingError: unknown) {
          // The Session may have been disposed before this microtask ran; the binding is advisory then.
        }
      })
    }, { global: true })
  }
}
