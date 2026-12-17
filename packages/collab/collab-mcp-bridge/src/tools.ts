/**
 * Runtime implementation of the eight `collab_*` MCP tools.
 *
 * Every handler resolves optional Cordis services through `ctx.get(name)` at
 * call time, binds the sender identity to the authenticated caller ticket,
 * and converts service failures or unavailable services into structured
 * `isError: true` tool results instead of crashing the HTTP server.
 * @module @deepseek-ai/dsh-collab-mcp-bridge/tools
 */

import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {
  CollabToolName,
  HarnessPermissionMode,
  LaneInspectView,
  MergeStrategy,
  MessageDeliveryMode,
  PendingDecision,
  ReviewVerdict,
  TaskBoardAction,
  ToolCallContext,
  ToolCallResult,
  WorkerAccess,
  WorkerRecord,
} from './types.ts'

const WORKER_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u
const PERMISSION_MODES: readonly HarnessPermissionMode[] = [
  'supervised', 'accept-edits', 'plan', 'full-auto', 'read-only',
]
const WORKER_ACCESS: readonly WorkerAccess[] = ['write', 'read-only']
const DELIVERY_MODES: readonly MessageDeliveryMode[] = ['auto', 'steer', 'queue', 'interrupt']
const INSPECT_VIEWS: readonly LaneInspectView[] = ['status', 'diff-stat', 'full-diff', 'recent-messages', 'check-runs']
const REVIEW_VERDICTS: readonly ReviewVerdict[] = ['approve', 'request-changes', 'comment']
const MERGE_STRATEGIES: readonly MergeStrategy[] = ['squash', 'merge-no-ff', 'ff-only', 'cherry-pick']
const TASK_ACTIONS: readonly TaskBoardAction[] = ['list', 'create', 'claim', 'complete', 'block', 'reassign']

/** Error converted into a structured MCP tool error result. */
export class ToolError extends Error {
  readonly code: string
  readonly details: Readonly<Record<string, unknown>>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ToolError'
    this.code = code
    this.details = details
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function stringifyId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function errorPayload(error: unknown): Record<string, unknown> {
  if (error instanceof ToolError) {
    return { error: { code: error.code, message: error.message, ...error.details } }
  }
  return { error: { code: 'TOOL_ERROR', message: messageOf(error) } }
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new ToolError('INVALID_ARGUMENT', `"${key}" must be a non-empty string`)
  }
  return value
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ToolError('INVALID_ARGUMENT', `"${key}" must be a string`)
  return value
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new ToolError('INVALID_ARGUMENT', `"${key}" must be a boolean`)
  return value
}

function optionalInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ToolError('INVALID_ARGUMENT', `"${key}" must be a non-negative integer`)
  }
  return value
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new ToolError('INVALID_ARGUMENT', `"${key}" must be an array of strings`)
  }
  return value as string[]
}

function requiredEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T {
  const value = requireString(args, key)
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ToolError('INVALID_ARGUMENT', `"${key}" must be one of: ${allowed.join(', ')}`)
  }
  return value as T
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = optionalString(args, key)
  if (value === undefined) return undefined
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ToolError('INVALID_ARGUMENT', `"${key}" must be one of: ${allowed.join(', ')}`)
  }
  return value as T
}

interface HarnessRegistryLike {
  list?(signal?: AbortSignal): Promise<unknown>
}

interface LaneRecord {
  readonly laneId?: string
  readonly repositoryRoot?: string
  readonly worktreePath?: string
  readonly branch?: string
  readonly baseBranch?: string
  readonly baseCommit?: string
  readonly access?: string
  readonly sessionId?: string
  readonly raw: Record<string, unknown>
}

interface WorktreeLanesLike {
  createLane?(options: Record<string, unknown>): Promise<unknown>
  getLane?(laneId: string): unknown
  listLanes?(): unknown
  removeLane?(laneId: string, options?: Record<string, unknown>): Promise<unknown>
}

interface SessionEventLike {
  readonly type?: unknown
  readonly data?: unknown
}

interface SessionLike {
  readonly id?: unknown
  readonly header?: { readonly cwd?: unknown; readonly id?: unknown }
  snapshotEvents?(): readonly SessionEventLike[]
}

interface AgentLike {
  readonly id: string
  readonly session?: SessionLike
  readonly status?: unknown
  followup?(message: unknown): void
  steer?(message: unknown): void
  send?(message: unknown, target: string, wakeup: boolean): void
  cancel?(cause: unknown): void
}

interface AgentsLike {
  get?(id: string): AgentLike | undefined
  list?(): readonly AgentLike[]
}

interface ActivationLike {
  readonly childId?: unknown
  readonly id?: unknown
  readonly sessionId?: unknown
  readonly name?: unknown
  readonly messageId?: unknown
  readonly result?: PromiseLike<unknown>
  dispose?(): Promise<unknown>
}

interface SubagentsLike {
  startActivation?(spec: Record<string, unknown>): PromiseLike<ActivationLike>
  resolveName?(caller: AgentLike, name: string, signal: AbortSignal): PromiseLike<string>
  sendMessage?(
    sender: AgentLike,
    targetId: string,
    content: readonly { readonly type: 'text'; readonly text: string }[],
    options: { readonly signal: AbortSignal },
  ): PromiseLike<string>
  interrupt?(targetId: string, authority: unknown): void
  rootOf?(caller: AgentLike): AgentLike | undefined
}

interface AgentTeamsLike {
  listTasks?(caller: AgentLike): Promise<unknown>
  createTask?(caller: AgentLike, request: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  updateTask?(caller: AgentLike, request: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  getTask?(caller: AgentLike, id: string): unknown
}

interface WorktreeReviewLike {
  inspectLane?(laneId: string): Promise<unknown>
  readDiff?(laneId: string, options?: Record<string, unknown>): Promise<unknown>
  submitReview?(request: Record<string, unknown>): Promise<unknown>
  mergeLane?(request: Record<string, unknown>): Promise<unknown>
  checkRuns?(laneId: string): Promise<unknown>
}

interface WorkingDirectoryLike {
  get?(session: unknown): unknown
}

interface ServiceMap {
  harnesses: HarnessRegistryLike
  agents: AgentsLike
  subagents: SubagentsLike
  worktreeLanes: WorktreeLanesLike
  worktreeReview: WorktreeReviewLike
  agentTeams: AgentTeamsLike
  workingDirectory: WorkingDirectoryLike
}

type ServiceName = keyof ServiceMap

function asLane(value: unknown): LaneRecord | undefined {
  if (!isRecord(value)) return undefined
  const laneId = typeof value.laneId === 'string' ? value.laneId : undefined
  if (laneId === undefined) return undefined
  return {
    laneId,
    raw: value,
    ...(typeof value.repositoryRoot === 'string' ? { repositoryRoot: value.repositoryRoot } : {}),
    ...(typeof value.worktreePath === 'string' ? { worktreePath: value.worktreePath } : {}),
    ...(typeof value.branch === 'string' ? { branch: value.branch } : {}),
    ...(typeof value.baseBranch === 'string' ? { baseBranch: value.baseBranch } : {}),
    ...(typeof value.baseCommit === 'string' ? { baseCommit: value.baseCommit } : {}),
    ...(typeof value.access === 'string' ? { access: value.access } : {}),
    ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
  }
}

function harnessModels(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return []
  const models: Record<string, unknown>[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = typeof item.id === 'string' ? item.id : undefined
    if (id === undefined) continue
    models.push({
      id,
      displayName: typeof item.displayName === 'string' ? item.displayName : id,
      ...(item.isDefault === true ? { isDefault: true } : {}),
      ...(Array.isArray(item.effortLevels) ? { effortLevels: item.effortLevels } : {}),
      ...(typeof item.contextWindow === 'number' ? { contextWindow: item.contextWindow } : {}),
    })
  }
  return models
}

function harnessReady(descriptor: Record<string, unknown>): boolean {
  if (descriptor.ready === false) return false
  const install = isRecord(descriptor.install) ? descriptor.install : undefined
  if (install !== undefined && install.kind !== 'ready') return false
  const auth = isRecord(descriptor.auth) ? descriptor.auth : undefined
  if (auth !== undefined && auth.kind === 'unauthenticated') return false
  const quota = isRecord(descriptor.quota) ? descriptor.quota : undefined
  if (quota !== undefined && typeof quota.remainingPercent === 'number' && quota.remainingPercent <= 0) return false
  return true
}

function describeHarness(descriptor: Record<string, unknown>): Record<string, unknown> {
  const id = typeof descriptor.id === 'string' ? descriptor.id : ''
  const auth = isRecord(descriptor.auth) ? descriptor.auth : undefined
  const tags = Array.isArray(descriptor.tags)
    ? descriptor.tags.filter((tag): tag is string => typeof tag === 'string')
    : []
  return {
    id,
    displayName: typeof descriptor.displayName === 'string' ? descriptor.displayName : id,
    models: harnessModels(descriptor.models),
    ...(descriptor.capabilities !== undefined ? { capabilities: descriptor.capabilities } : {}),
    ...(auth?.kind !== undefined ? { auth: auth.kind } : {}),
    tags,
  }
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** Tool dispatch and per-bridge worker/decision state. */
export class CollabMcpToolRuntime {
  private readonly workers = new Map<string, WorkerRecord>()
  private readonly decisions = new Map<string, PendingDecision>()

  constructor(private readonly ctx: Context) {}

  /** Recorded delegated workers keyed by bound Session id. */
  listWorkers(): readonly WorkerRecord[] {
    return [...this.workers.values()]
  }

  /** Pending design decisions created by `collab_ask_decision`. */
  listDecisions(): readonly PendingDecision[] {
    return [...this.decisions.values()]
  }

  /** Drop worker and decision state held for the bridge lifetime. */
  clear(): void {
    this.workers.clear()
    this.decisions.clear()
  }

  /**
   * Execute one collaboration tool call and wrap its result or error in an MCP
   * `tools/call` result envelope.
   * @param name - one of the eight collaboration tool names.
   * @param rawArgs - decoded arguments object from JSON-RPC `params.arguments`.
   * @param context - caller identity derived from the authenticated ticket.
   * @returns an MCP tool result; domain and service failures set `isError: true`.
   */
  async call(name: CollabToolName, rawArgs: unknown, context: ToolCallContext): Promise<ToolCallResult> {
    const args = isRecord(rawArgs) ? rawArgs : {}
    try {
      const value = await this.execute(name, args, context)
      return { content: [{ type: 'text', text: JSON.stringify(value ?? null) }] }
    } catch (error: unknown) {
      return { content: [{ type: 'text', text: JSON.stringify(errorPayload(error)) }], isError: true }
    }
  }

  private execute(name: CollabToolName, args: Record<string, unknown>, context: ToolCallContext): Promise<unknown> {
    switch (name) {
      case 'collab_capabilities':
        return this.capabilities(args)
      case 'collab_delegate_worker':
        return this.delegateWorker(args, context)
      case 'collab_send_message':
        return this.sendMessage(args, context)
      case 'collab_ask_decision':
        return this.askDecision(args, context)
      case 'collab_task_board':
        return this.taskBoard(args, context)
      case 'collab_inspect_lane':
        return this.inspectLane(args, context)
      case 'collab_submit_review':
        return this.submitReview(args, context)
      case 'collab_merge_lane':
        return this.mergeLane(args, context)
    }
  }

  private service<K extends ServiceName>(name: K): ServiceMap[K] | undefined {
    const value: unknown = this.ctx.get(name)
    if (value === undefined || value === null) return undefined
    return value
  }

  private requireService<K extends ServiceName>(name: K): ServiceMap[K] {
    const service = this.service(name)
    if (service === undefined) {
      throw new ToolError('SERVICE_UNAVAILABLE', `collaboration bridge requires the "${name}" service`, { service: name })
    }
    return service
  }

  private requireCallerAgent(context: ToolCallContext): { readonly agents: AgentsLike; readonly agent: AgentLike } {
    const agents = this.requireService('agents')
    if (typeof agents.get !== 'function') {
      throw new ToolError('SERVICE_UNAVAILABLE', 'agents service does not expose get()', { service: 'agents' })
    }
    const agent = agents.get(context.callerSessionId)
    if (agent === undefined) {
      throw new ToolError('AGENT_NOT_FOUND', `caller session "${context.callerSessionId}" has no live agent`)
    }
    return { agents, agent }
  }

  private teamIdOf(context: ToolCallContext): string {
    return context.ticket.teamId ?? context.callerSessionId
  }

  private teamWorkers(context: ToolCallContext): WorkerRecord[] {
    const teamId = this.teamIdOf(context)
    return [...this.workers.values()].filter(worker => worker.teamId === teamId)
  }

  private cwdOf(agent: AgentLike): string | undefined {
    const fromSession = agent.session?.header?.cwd
    if (typeof fromSession === 'string' && fromSession.length > 0) return fromSession
    const workingDirectory = this.service('workingDirectory')
    if (workingDirectory?.get !== undefined && agent.session !== undefined) {
      const value = workingDirectory.get(agent.session)
      if (typeof value === 'string' && value.length > 0) return value
    }
    return undefined
  }

  private async capabilities(args: Record<string, unknown>): Promise<unknown> {
    const taskKind = optionalString(args, 'taskKind')
    const registry = this.requireService('harnesses')
    if (typeof registry.list !== 'function') {
      throw new ToolError('SERVICE_UNAVAILABLE', 'harnesses service does not expose list()', { service: 'harnesses' })
    }
    const raw: unknown = await registry.list()
    const descriptors = Array.isArray(raw) ? raw : []
    const harnesses = descriptors.filter(isRecord).filter(harnessReady).map(describeHarness)
    return { ...(taskKind !== undefined ? { taskKind } : {}), harnesses }
  }

  private findLane(target: string, context: ToolCallContext): LaneRecord | undefined {
    const lanes = this.service('worktreeLanes')
    if (lanes?.getLane !== undefined) {
      const lane = asLane(lanes.getLane(target))
      if (lane !== undefined) return lane
    }
    const teamWorkers = this.teamWorkers(context)
    const workerByName = teamWorkers.find(worker => worker.name === target)
    const workerBySession = this.workers.get(target)
    const directWorker = workerByName ?? (
      workerBySession !== undefined && workerBySession.teamId === this.teamIdOf(context) ? workerBySession : undefined
    )
    if (directWorker?.laneId !== undefined && lanes?.getLane !== undefined) {
      const lane = asLane(lanes.getLane(directWorker.laneId))
      if (lane !== undefined) return lane
    }
    if (typeof lanes?.listLanes === 'function') {
      const raw: unknown = lanes.listLanes()
      if (Array.isArray(raw)) {
        for (const item of raw) {
          const lane = asLane(item)
          if (lane === undefined) continue
          if (lane.laneId === target || lane.branch === target || lane.worktreePath === target || lane.sessionId === target) {
            return lane
          }
        }
      }
    }
    if (directWorker?.laneId !== undefined) {
      return {
        laneId: directWorker.laneId,
        raw: { laneId: directWorker.laneId },
        ...(directWorker.worktreeBranch !== undefined ? { branch: directWorker.worktreeBranch } : {}),
        ...(directWorker.worktreePath !== undefined ? { worktreePath: directWorker.worktreePath } : {}),
        sessionId: directWorker.sessionId,
      }
    }
    return undefined
  }

  private async delegateWorker(args: Record<string, unknown>, context: ToolCallContext): Promise<unknown> {
    const name = requireString(args, 'name')
    if (!WORKER_NAME_PATTERN.test(name) || name === 'lead') {
      throw new ToolError('INVALID_ARGUMENT', '"name" must match ^[a-z][a-z0-9-]{0,31}$ and must not be "lead"')
    }
    const harness = requireString(args, 'harness')
    const task = requireString(args, 'task')
    const model = optionalString(args, 'model')
    const access = optionalEnum(args, 'access', WORKER_ACCESS) ?? 'write'
    const baseRef = optionalString(args, 'baseRef')
    const taskId = optionalString(args, 'taskId')
    const reviewTargetLaneId = optionalString(args, 'reviewTargetLaneId')
    const teamId = this.teamIdOf(context)
    if (this.teamWorkers(context).some(worker => worker.name === name)) {
      throw new ToolError('DUPLICATE_WORKER_NAME', `worker "${name}" already exists in this team`)
    }
    const ceiling = context.ticket.maxPermissionCeiling
    if (access === 'write' && ceiling === 'read-only') {
      throw new ToolError('PERMISSION_DENIED', 'a read-only permission ceiling forbids spawning write workers')
    }
    const { agent } = this.requireCallerAgent(context)
    const subagents = this.requireService('subagents')
    if (typeof subagents.startActivation !== 'function') {
      throw new ToolError('SERVICE_UNAVAILABLE', 'subagents service does not expose startActivation()', { service: 'subagents' })
    }
    let cwd = this.cwdOf(agent)
    let lane: LaneRecord | undefined
    if (access === 'write') {
      const lanes = this.requireService('worktreeLanes')
      if (typeof lanes.createLane !== 'function') {
        throw new ToolError('SERVICE_UNAVAILABLE', 'worktreeLanes service does not expose createLane()', {
          service: 'worktreeLanes',
        })
      }
      if (cwd === undefined) {
        throw new ToolError('INVALID_ARGUMENT', 'cannot resolve the repository root from the caller session')
      }
      let created: unknown
      try {
        created = await lanes.createLane({
          repoRoot: cwd,
          slug: name,
          mode: 'team',
          access: 'write',
          ...(baseRef !== undefined ? { baseRef } : {}),
        })
      } catch (error: unknown) {
        throw new ToolError('WORKTREE_LANE_FAILED', messageOf(error))
      }
      lane = asLane(created)
      if (lane === undefined) throw new ToolError('WORKTREE_LANE_FAILED', 'worktreeLanes.createLane returned no lane')
      cwd = lane.worktreePath
    } else if (reviewTargetLaneId !== undefined) {
      const lanes = this.requireService('worktreeLanes')
      if (typeof lanes.getLane !== 'function') {
        throw new ToolError('SERVICE_UNAVAILABLE', 'worktreeLanes service does not expose getLane()', {
          service: 'worktreeLanes',
        })
      }
      lane = asLane(lanes.getLane(reviewTargetLaneId))
      if (lane === undefined) {
        throw new ToolError('LANE_NOT_FOUND', `review target lane "${reviewTargetLaneId}" was not found`)
      }
      cwd = lane.worktreePath ?? cwd
    }
    let activation: ActivationLike
    try {
      activation = await subagents.startActivation({
        provider: harness,
        parent: agent,
        label: name,
        name,
        prompt: [{ type: 'text', text: task }],
        delivery: 'parent',
        signal: context.signal,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(model !== undefined ? { agentOptions: { model } } : {}),
      })
    } catch (error: unknown) {
      if (lane?.laneId !== undefined) {
        const lanes = this.service('worktreeLanes')
        try {
          await lanes?.removeLane?.(lane.laneId, { force: true })
        } catch {
          // Best-effort rollback of the freshly created lane.
        }
      }
      throw new ToolError('WORKER_START_FAILED', messageOf(error))
    }
    const sessionId = stringifyId(activation.childId)
      ?? stringifyId(activation.id)
      ?? stringifyId(activation.sessionId)
    if (sessionId === undefined) {
      throw new ToolError('WORKER_START_FAILED', 'subagent activation returned no child session id')
    }
    if (activation.result !== undefined) {
      void Promise.resolve(activation.result).catch(() => undefined)
    }
    const record: WorkerRecord = {
      name,
      sessionId,
      harness,
      access,
      callerSessionId: context.callerSessionId,
      teamId,
      createdAt: Date.now(),
      ...(lane?.laneId !== undefined ? { laneId: lane.laneId } : {}),
      ...(lane?.branch !== undefined ? { worktreeBranch: lane.branch } : {}),
      ...(cwd !== undefined ? { worktreePath: cwd } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
    }
    this.workers.set(sessionId, record)
    const messageId = stringifyId(activation.messageId)
    return {
      sessionId,
      name,
      harness,
      access,
      status: 'started',
      ...(messageId !== undefined ? { messageId } : {}),
      ...(lane?.laneId !== undefined ? { laneId: lane.laneId } : {}),
      worktreeBranch: lane?.branch ?? null,
      worktreePath: cwd ?? null,
      ...(ceiling !== undefined ? { permissionCeiling: ceiling } : {}),
    }
  }

  private async resolveTargets(
    to: string,
    sender: AgentLike,
    context: ToolCallContext,
    subagents: SubagentsLike | undefined,
  ): Promise<string[]> {
    if (to.startsWith('@')) {
      const workers = this.teamWorkers(context)
      const leadId = context.ticket.teamId ?? (subagents?.rootOf !== undefined ? stringifyId(subagents.rootOf(sender)?.id) : undefined)
      if (to === '@all') {
        const ids = new Set<string>()
        for (const worker of workers) ids.add(worker.sessionId)
        if (leadId !== undefined && leadId !== context.callerSessionId) ids.add(leadId)
        ids.delete(sender.id)
        return [...ids]
      }
      if (to === '@reviewers') {
        return workers
          .filter(worker => worker.access === 'read-only' || worker.name.includes('review'))
          .map(worker => worker.sessionId)
          .filter(id => id !== sender.id)
      }
      throw new ToolError('INVALID_ARGUMENT', `unknown group target "${to}"`)
    }
    if (to === 'lead') {
      if (context.ticket.teamId !== undefined) return [context.ticket.teamId]
      if (subagents?.rootOf !== undefined) {
        const root = subagents.rootOf(sender)
        if (root !== undefined) return [root.id]
      }
      return []
    }
    const teamWorkers = this.teamWorkers(context)
    const byName = teamWorkers.find(worker => worker.name === to)
    if (byName !== undefined) return [byName.sessionId]
    const directWorker = this.workers.get(to)
    if (directWorker !== undefined && directWorker.teamId === this.teamIdOf(context)) return [directWorker.sessionId]
    if (subagents?.resolveName !== undefined) {
      try {
        const resolved = await subagents.resolveName(sender, to, context.signal)
        if (resolved.length > 0) return [resolved]
      } catch (error: unknown) {
        if (to.includes('/')) throw error
      }
    }
    const agents = this.service('agents')
    if (agents?.get !== undefined && agents.get(to) !== undefined) return [to]
    return [to]
  }

  private async sendMessage(args: Record<string, unknown>, context: ToolCallContext): Promise<unknown> {
    const to = requireString(args, 'to')
    const body = requireString(args, 'body')
    const mode = optionalEnum(args, 'mode', DELIVERY_MODES) ?? 'auto'
    const { agents, agent } = this.requireCallerAgent(context)
    const subagents = this.service('subagents')
    let targets: string[]
    try {
      targets = await this.resolveTargets(to, agent, context, subagents)
    } catch (error: unknown) {
      if (error instanceof ToolError) throw error
      throw new ToolError('TARGET_NOT_FOUND', messageOf(error))
    }
    if (targets.length === 0) throw new ToolError('TARGET_NOT_FOUND', `no agent matches target "${to}"`)
    const content = [{ type: 'text' as const, text: body }]
    const deliveries: Record<string, unknown>[] = []
    for (const targetId of targets) {
      if (targetId === context.callerSessionId) {
        throw new ToolError('INVALID_ARGUMENT', 'cannot send a message to the caller session itself')
      }
      const targetWorker = this.workers.get(targetId)
      if (targetWorker !== undefined && targetWorker.teamId !== this.teamIdOf(context)) {
        throw new ToolError('PERMISSION_DENIED', `target "${to}" belongs to another team`)
      }
      if (subagents?.sendMessage !== undefined) {
        let messageId: string | undefined
        try {
          if (mode === 'interrupt') {
            subagents.interrupt?.(targetId, { kind: 'ancestor', agent })
          }
          messageId = stringifyId(await subagents.sendMessage(agent, targetId, content, { signal: context.signal }))
        } catch (error: unknown) {
          throw new ToolError('DELIVERY_FAILED', messageOf(error))
        }
        deliveries.push({ target: targetId, ...(messageId !== undefined ? { messageId } : {}) })
        continue
      }
      const targetAgent = agents.get?.(targetId)
      if (targetAgent === undefined) {
        throw new ToolError('TARGET_NOT_FOUND', `target "${to}" (${targetId}) is not a live agent`)
      }
      if (mode === 'interrupt') targetAgent.cancel?.({ kind: 'user' })
      const message = createUserMessage({ content, source: { kind: 'user' } })
      const running = targetAgent.status === 'running'
      if (mode === 'steer' || (mode === 'auto' && running)) {
        if (targetAgent.steer !== undefined) targetAgent.steer(message)
        else targetAgent.followup?.(message)
      } else if (targetAgent.followup !== undefined) {
        targetAgent.followup(message)
      } else if (targetAgent.send !== undefined) {
        targetAgent.send(message, 'next-turn', true)
      } else {
        throw new ToolError('DELIVERY_FAILED', `target "${to}" does not accept inbox messages`)
      }
      deliveries.push({ target: targetId, mode })
    }
    const firstMessageId = deliveries[0]?.messageId
    const messageIds = deliveries
      .map(entry => entry.messageId)
      .filter((id): id is string => typeof id === 'string')
    return {
      delivered: true,
      senderSessionId: context.callerSessionId,
      mode,
      deliveries,
      ...(typeof firstMessageId === 'string' ? { messageId: firstMessageId } : {}),
      ...(messageIds.length > 0 ? { messageIds } : {}),
    }
  }

  private async askDecision(args: Record<string, unknown>, context: ToolCallContext): Promise<unknown> {
    const question = requireString(args, 'question')
    const options = optionalStringArray(args, 'options')
    const blocking = optionalBoolean(args, 'blocking') ?? true
    const decisionId = `decision-${randomBytes(8).toString('hex')}`
    const decision: PendingDecision = {
      decisionId,
      callerSessionId: context.callerSessionId,
      ...(context.ticket.teamId !== undefined ? { teamId: context.ticket.teamId } : {}),
      question,
      ...(options !== undefined ? { options } : {}),
      blocking,
      createdAt: Date.now(),
      status: 'pending',
    }
    this.decisions.set(decisionId, decision)
    let notified = false
    if (blocking) {
      notified = await this.notifyLead(question, options, context)
    }
    return {
      decisionId,
      status: 'pending',
      blocking,
      callerSessionId: context.callerSessionId,
      notified,
      question,
      ...(options !== undefined ? { options } : {}),
    }
  }

  private async notifyLead(
    question: string,
    options: readonly string[] | undefined,
    context: ToolCallContext,
  ): Promise<boolean> {
    const subagents = this.service('subagents')
    if (subagents?.sendMessage === undefined) return false
    const caller = this.service('agents')?.get?.(context.callerSessionId)
    if (caller === undefined) return false
    const leadId = context.ticket.teamId ?? (subagents.rootOf !== undefined ? stringifyId(subagents.rootOf(caller)?.id) : undefined)
    if (leadId === undefined || leadId === context.callerSessionId) return false
    const lines = [`[Decision requested] ${question}`]
    if (options !== undefined && options.length > 0) lines.push(`Options: ${options.join(' | ')}`)
    try {
      await subagents.sendMessage(caller, leadId, [{ type: 'text', text: lines.join('\n') }], { signal: context.signal })
      return true
    } catch {
      return false
    }
  }

  private async taskBoard(args: Record<string, unknown>, context: ToolCallContext): Promise<unknown> {
    const action = requiredEnum(args, 'action', TASK_ACTIONS)
    const { agent } = this.requireCallerAgent(context)
    const teams = this.requireService('agentTeams')
    if (action === 'list') {
      if (typeof teams.listTasks !== 'function') {
        throw new ToolError('SERVICE_UNAVAILABLE', 'agentTeams service does not expose listTasks()', { service: 'agentTeams' })
      }
      const tasks: unknown = await teams.listTasks(agent)
      return { tasks: Array.isArray(tasks) ? tasks : [] }
    }
    if (action === 'create') {
      if (typeof teams.createTask !== 'function') {
        throw new ToolError('SERVICE_UNAVAILABLE', 'agentTeams service does not expose createTask()', { service: 'agentTeams' })
      }
      const subject = requireString(args, 'subject')
      const description = requireString(args, 'description')
      const blockedBy = optionalStringArray(args, 'blockedBy')
      const writeScopes = optionalStringArray(args, 'writeScopes')
      const task: unknown = await teams.createTask(agent, {
        subject,
        description,
        ...(blockedBy !== undefined ? { blockedBy } : {}),
        ...(writeScopes !== undefined ? { writeScopes } : {}),
      }, context.signal)
      return { task }
    }
    if (typeof teams.updateTask !== 'function') {
      throw new ToolError('SERVICE_UNAVAILABLE', 'agentTeams service does not expose updateTask()', { service: 'agentTeams' })
    }
    const taskId = requireString(args, 'taskId')
    let expectedRevision = optionalInteger(args, 'expectedRevision')
    if (expectedRevision === undefined) {
      const current = await this.currentTaskRevision(teams, agent, taskId)
      if (current === undefined) throw new ToolError('TASK_NOT_FOUND', `task "${taskId}" was not found`)
      expectedRevision = current
    }
    if (action === 'reassign') {
      const owner = requireString(args, 'owner')
      const ownerId = await this.resolveAgentId(owner, agent, context)
      const task: unknown = await teams.updateTask(agent, {
        taskId,
        expectedRevision,
        action: 'reassign',
        owner: ownerId,
      }, context.signal)
      return { task }
    }
    const teamAction = action === 'block' ? 'release' : action
    const task: unknown = await teams.updateTask(agent, {
      taskId,
      expectedRevision,
      action: teamAction,
    }, context.signal)
    return { task }
  }

  private async currentTaskRevision(
    teams: AgentTeamsLike,
    caller: AgentLike,
    taskId: string,
  ): Promise<number | undefined> {
    if (typeof teams.getTask === 'function') {
      const task: unknown = teams.getTask(caller, taskId)
      const revision = isRecord(task) ? task.revision : undefined
      if (typeof revision === 'number') return revision
    }
    if (typeof teams.listTasks === 'function') {
      const tasks: unknown = await teams.listTasks(caller)
      if (!Array.isArray(tasks)) return undefined
      for (const task of tasks) {
        if (!isRecord(task)) continue
        if (task.id === taskId && typeof task.revision === 'number') return task.revision
      }
    }
    return undefined
  }

  private async resolveAgentId(nameOrId: string, caller: AgentLike, context: ToolCallContext): Promise<string> {
    const worker = this.teamWorkers(context).find(candidate => candidate.name === nameOrId)
    if (worker !== undefined) return worker.sessionId
    if (nameOrId === 'lead') {
      if (context.ticket.teamId !== undefined) return context.ticket.teamId
      const subagents = this.service('subagents')
      if (subagents?.rootOf !== undefined) {
        const root = subagents.rootOf(caller)
        if (root !== undefined) return root.id
      }
    }
    const agents = this.service('agents')
    if (agents?.get !== undefined && agents.get(nameOrId) !== undefined) return nameOrId
    const subagents = this.service('subagents')
    if (subagents?.resolveName !== undefined) {
      try {
        return await subagents.resolveName(caller, nameOrId, context.signal)
      } catch {
        // Fall through to treating the value as a raw Session id.
      }
    }
    return nameOrId
  }

  private async inspectLane(args: Record<string, unknown>, context: ToolCallContext): Promise<unknown> {
    const target = requireString(args, 'target')
    const view = optionalEnum(args, 'view', INSPECT_VIEWS) ?? 'status'
    const limit = optionalInteger(args, 'limit') ?? 20
    if (limit < 1 || limit > 200) throw new ToolError('INVALID_ARGUMENT', '"limit" must be between 1 and 200')
    if (view === 'recent-messages') {
      return this.recentMessages(target, limit, context)
    }
    const review = this.service('worktreeReview')
    if (view === 'status') {
      const lane = this.findLane(target, context)
      if (lane !== undefined) {
        let summary: unknown
        if (typeof review?.inspectLane === 'function') {
          summary = await review.inspectLane(lane.laneId ?? target)
        }
        return { target, lane: lane.raw, ...(summary !== undefined ? { summary } : {}) }
      }
      if (typeof review?.inspectLane === 'function') {
        return { target, summary: await review.inspectLane(target) }
      }
      const lanes = this.service('worktreeLanes')
      if (lanes === undefined) {
        throw new ToolError('SERVICE_UNAVAILABLE', 'collaboration bridge requires the "worktreeLanes" service', {
          service: 'worktreeLanes',
        })
      }
      throw new ToolError('LANE_NOT_FOUND', `lane "${target}" was not found`)
    }
    if (view === 'diff-stat') {
      if (typeof review?.inspectLane !== 'function') {
        throw new ToolError('SERVICE_UNAVAILABLE', 'collaboration bridge requires the "worktreeReview" service', {
          service: 'worktreeReview',
        })
      }
      const lane = this.findLane(target, context)
      const laneId = lane?.laneId ?? target
      return { laneId, summary: await review.inspectLane(laneId) }
    }
    if (view === 'full-diff') {
      if (typeof review?.readDiff !== 'function') {
        throw new ToolError('SERVICE_UNAVAILABLE', 'collaboration bridge requires the "worktreeReview" service', {
          service: 'worktreeReview',
        })
      }
      const lane = this.findLane(target, context)
      const laneId = lane?.laneId ?? target
      return { laneId, diff: await review.readDiff(laneId) }
    }
    if (typeof review?.checkRuns !== 'function') {
      const lanes = this.service('worktreeLanes')
      const lane = lanes !== undefined ? this.findLane(target, context) : undefined
      if (review === undefined && lanes === undefined) {
        throw new ToolError('SERVICE_UNAVAILABLE', 'collaboration bridge requires the "worktreeReview" service', {
          service: 'worktreeReview',
        })
      }
      return { target, laneId: lane?.laneId ?? target, checks: [] }
    }
    const lane = this.findLane(target, context)
    const laneId = lane?.laneId ?? target
    return { laneId, checks: await review.checkRuns(laneId) }
  }

  private recentMessages(target: string, limit: number, context: ToolCallContext): Promise<unknown> {
    const agents = this.requireService('agents')
    if (typeof agents.get !== 'function') {
      throw new ToolError('SERVICE_UNAVAILABLE', 'agents service does not expose get()', { service: 'agents' })
    }
    const lane = this.findLane(target, context)
    const worker = this.teamWorkers(context).find(candidate => candidate.name === target)
    const sessionId = worker?.sessionId
      ?? (lane?.sessionId !== undefined ? lane.sessionId : undefined)
      ?? (agents.get(target) !== undefined ? target : undefined)
      ?? target
    const agent = agents.get(sessionId)
    if (agent === undefined) {
      throw new ToolError('TARGET_NOT_FOUND', `no live agent found for "${target}"`)
    }
    const events = agent.session?.snapshotEvents?.() ?? []
    const messages: Record<string, unknown>[] = []
    for (const event of events) {
      if (event.type === 'user/message' && isRecord(event.data)) {
        messages.push({ role: 'user', text: messageText(event.data.content) })
      } else if (event.type === 'assistant/message' && isRecord(event.data) && isRecord(event.data.message)) {
        messages.push({ role: 'assistant', text: messageText(event.data.message.content) })
      }
    }
    return Promise.resolve({ target, sessionId, messages: messages.slice(-limit) })
  }

  private async submitReview(args: Record<string, unknown>, context: ToolCallContext): Promise<unknown> {
    const laneId = requireString(args, 'laneId')
    const verdict = requiredEnum(args, 'verdict', REVIEW_VERDICTS)
    const summary = requireString(args, 'summary')
    const autoDispatchFix = optionalBoolean(args, 'autoDispatchFix')
    const rawComments = args.comments
    let comments: Record<string, unknown>[] | undefined
    if (rawComments !== undefined) {
      if (!Array.isArray(rawComments)) throw new ToolError('INVALID_ARGUMENT', '"comments" must be an array')
      comments = rawComments.map((item, index) => {
        if (!isRecord(item)) throw new ToolError('INVALID_ARGUMENT', `comments[${String(index)}] must be an object`)
        const file = requireString(item, 'file')
        const body = requireString(item, 'body')
        const line = optionalInteger(item, 'line')
        const startLine = optionalInteger(item, 'startLine')
        const endLine = optionalInteger(item, 'endLine')
        const start = startLine ?? line ?? 1
        const end = endLine ?? line ?? start
        return {
          file,
          startLine: start,
          endLine: end,
          body,
          ...(line !== undefined ? { line } : {}),
        }
      })
    }
    const review = this.requireService('worktreeReview')
    if (typeof review.submitReview !== 'function') {
      throw new ToolError('SERVICE_UNAVAILABLE', 'worktreeReview service does not expose submitReview()', {
        service: 'worktreeReview',
      })
    }
    return await review.submitReview({
      laneId,
      verdict,
      summary,
      ...(comments !== undefined && comments.length > 0 ? { comments } : {}),
      ...(autoDispatchFix !== undefined ? { autoDispatchFix } : {}),
      reviewerSessionId: context.callerSessionId,
    })
  }

  private async mergeLane(args: Record<string, unknown>, context: ToolCallContext): Promise<unknown> {
    const laneId = requireString(args, 'laneId')
    const strategy = requiredEnum(args, 'strategy', MERGE_STRATEGIES)
    const commitMessage = optionalString(args, 'commitMessage')
    const targetBranch = optionalString(args, 'targetBranch')
    const cleanupWorktree = optionalBoolean(args, 'cleanupWorktree')
    if (context.ticket.maxPermissionCeiling === 'read-only') {
      throw new ToolError('PERMISSION_DENIED', 'a read-only permission ceiling forbids merging lanes')
    }
    const review = this.requireService('worktreeReview')
    if (typeof review.mergeLane !== 'function') {
      throw new ToolError('SERVICE_UNAVAILABLE', 'worktreeReview service does not expose mergeLane()', {
        service: 'worktreeReview',
      })
    }
    return await review.mergeLane({
      laneId,
      strategy,
      callerSessionId: context.callerSessionId,
      ...(commitMessage !== undefined ? { commitMessage } : {}),
      ...(targetBranch !== undefined ? { targetBranch } : {}),
      ...(cleanupWorktree !== undefined ? { cleanupWorktree } : {}),
    })
  }
}

export { PERMISSION_MODES }
