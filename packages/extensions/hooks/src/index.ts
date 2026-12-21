/**
 * External lifecycle hooks service. Loads command hooks from the global
 * configuration and trusted workspace `.dsh/hooks.json` files, bridges the
 * Cordis tool waterfalls, exposes `dispatch()` for other lifecycle events, and
 * provides Remote inspection and workspace trust methods.
 * @module @deepseek-ai/dsh-hooks
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { matchesHook, runCommandHook } from './runner.ts'
import {
  computeHookFingerprint,
  isWorkspaceTrusted,
  normalizeWorkspaceRoot,
  trustWorkspace,
  untrustWorkspace,
} from './trust.ts'
import {
  HOOK_EVENTS,
  type HookDefinition,
  type HookEventName,
  type HookExecutionRecord,
  type HookPayload,
  type HooksConfig,
  type ListHooksRequest,
  type ListHooksResponse,
  type ListHookRunsRequest,
  type ListHookRunsResponse,
  type SetWorkspaceTrustRequest,
  type SetWorkspaceTrustResponse,
} from './types.ts'

export * from './types.ts'
export * from './runner.ts'
export * from './trust.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** External lifecycle hooks service for global and trusted workspace command hooks. */
    hooks: HooksService
  }
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_RECORDED_RUNS = 500
const WORKSPACE_HOOK_FILE = join('.dsh', 'hooks.json')

function defaultHooksRoot(): string {
  const override = process.env['DSH_HOME']
  return override !== undefined && override.trim().length > 0 ? resolve(override) : join(homedir(), '.dsh')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Service configuration validated by Schemastery and resolved before construction. */
export const Config: z<Partial<HooksConfig>, HooksConfig> = z.object({
  enabled: z.boolean().default(true),
  globalConfigPath: z.string().min(1).default(join(defaultHooksRoot(), 'hooks.json')),
  trustStorePath: z.string().min(1).default(join(defaultHooksRoot(), 'hooks-trust.json')),
  defaultTimeoutMs: z.natural().min(1).max(2_147_483_647).default(DEFAULT_TIMEOUT_MS),
  maxOutputBytes: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_OUTPUT_BYTES),
  trustAllWorkspaces: z.boolean().default(false),
})

const hookEntrySchema = zod.object({
  id: zod.string().min(1),
  event: zod.enum([...HOOK_EVENTS] as [HookEventName, ...HookEventName[]]),
  matcher: zod.string().optional(),
  command: zod.string().min(1),
  args: zod.array(zod.string()).optional(),
  timeoutMs: zod.number().int().positive().max(2_147_483_647).optional(),
  failPolicy: zod.enum(['open', 'closed']).optional(),
  enabled: zod.boolean().optional(),
  scope: zod.enum(['global', 'project']).optional(),
})

function parseHookDocument(contents: string, scope: 'global' | 'project', source: string): HookDefinition[] {
  let raw: unknown
  try {
    raw = JSON.parse(contents)
  } catch (error: unknown) {
    throw new Error(`hooks: invalid JSON in ${source}: ${errorMessage(error)}`)
  }
  const candidate = typeof raw === 'object' && raw !== null && !Array.isArray(raw) && 'hooks' in raw
    ? Reflect.get(raw, 'hooks')
    : raw
  const parsed = zod.array(hookEntrySchema).safeParse(candidate)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(issue => `${issue.path.length === 0 ? '(root)' : issue.path.map(String).join('.')}: ${issue.message}`)
      .join('; ')
    throw new Error(`hooks: invalid hook configuration in ${source}: ${issues}`)
  }
  const entries = parsed.data
  const seen = new Set<string>()
  const hooks: HookDefinition[] = []
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new Error(`hooks: duplicate hook id "${entry.id}" in ${source}`)
    seen.add(entry.id)
    hooks.push({
      id: entry.id,
      event: entry.event,
      command: entry.command,
      scope,
      ...(entry.matcher === undefined ? {} : { matcher: entry.matcher }),
      ...(entry.args === undefined ? {} : { args: [...entry.args] }),
      ...(entry.timeoutMs === undefined ? {} : { timeoutMs: entry.timeoutMs }),
      ...(entry.failPolicy === undefined ? {} : { failPolicy: entry.failPolicy }),
      ...(entry.enabled === undefined ? {} : { enabled: entry.enabled }),
    })
  }
  return hooks
}

function loadGlobalHooks(configPath: string): HookDefinition[] {
  if (!existsSync(configPath)) return []
  let contents: string
  try {
    contents = readFileSync(configPath, 'utf8')
  } catch (error: unknown) {
    throw new Error(`hooks: could not read global hook configuration ${configPath}: ${errorMessage(error)}`)
  }
  return parseHookDocument(contents, 'global', configPath)
}

interface LoadedHooks {
  hooks: HookDefinition[]
  workspaceRoot?: string
  workspaceTrusted: boolean
  fingerprint?: string
}

/** External lifecycle hooks service registered as `ctx.hooks`. */
export class HooksService extends TypertRemoteService {
  static Config = Config
  private readonly config: HooksConfig
  private readonly globalHooks: HookDefinition[]
  private readonly runs: HookExecutionRecord[] = []
  private readonly warnedUntrusted = new Set<string>()
  private readonly lifetime = new AbortController()
  private readonly active = new Set<Promise<unknown>>()

  /**
   * Load the global hook configuration and register tool waterfall listeners.
   * @param ctx - Owning Host context.
   * @param config - Resolved hook loading, execution limit, and trust settings.
   */
  constructor(ctx: Context, config: Partial<HooksConfig> = {}) {
    super(ctx, 'hooks')
    this.config = Config(config)
    this.globalHooks = loadGlobalHooks(this.config.globalConfigPath)
    ctx.on('tools/pre-execute', (exec, next) => this.preToolUse(exec, next))
    ctx.on('tools/post-execute', (exec, result, next) => this.postToolUse(exec, result, next))
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await Promise.allSettled([...this.active])
    }, 'hooks: drain active hook runs')
  }

  private async preToolUse(exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> {
    if (!this.config.enabled) return next()
    const cwd = exec.agent?.session.header.cwd
    const payload = this.toolPayload('PreToolUse', exec, cwd)
    const records = await this.runHooks('PreToolUse', exec.name, payload, cwd, exec.signal)
    for (const record of records) {
      const decision = record.decision
      if (decision?.decision === 'deny' || decision?.decision === 'block') {
        return {
          kind: 'deny',
          reason: decision.reason ?? decision.feedback ?? `Tool "${exec.name}" was denied by hook "${record.hookId}"`,
        }
      }
    }
    return next()
  }

  private async postToolUse(
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> {
    if (!this.config.enabled) return next()
    const cwd = exec.agent?.session.header.cwd
    const payload: HookPayload = { ...this.toolPayload('PostToolUse', exec, cwd), result }
    const records = await this.runHooks('PostToolUse', exec.name, payload, cwd, exec.signal)
    for (const record of records) {
      const decision = record.decision
      if (decision?.decision === 'block' || decision?.decision === 'deny') {
        const text = decision.feedback ?? decision.reason ?? `Tool "${exec.name}" was blocked by hook "${record.hookId}"`
        return { kind: 'block', feedback: [{ type: 'text', text }] }
      }
    }
    return next()
  }

  private toolPayload(event: 'PreToolUse' | 'PostToolUse', exec: ToolExecution, cwd: string | undefined): HookPayload {
    const sessionId = exec.agent?.session.header.id
    return {
      event,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(cwd === undefined ? {} : { cwd }),
      toolName: exec.name,
      args: exec.arguments,
      metadata: { callId: exec.callId },
    }
  }

  /**
   * Run every matching enabled hook for one lifecycle event in configuration
   * order and record each resolution for `listHookRuns`.
   * @param event - Lifecycle event to dispatch.
   * @param payload - Event fields excluding the event name; `cwd` also selects the workspace project hook file.
   * @param signal - Optional caller cancellation forwarded to running hook processes.
   * @returns Execution records in hook order.
   */
  async dispatch(
    event: HookEventName,
    payload: Omit<HookPayload, 'event'>,
    signal?: AbortSignal,
  ): Promise<HookExecutionRecord[]> {
    if (!this.config.enabled) return []
    const full: HookPayload = { ...payload, event }
    return this.runHooks(event, full.toolName, full, full.cwd, signal)
  }

  private async runHooks(
    event: HookEventName,
    target: string | undefined,
    payload: HookPayload,
    cwd: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<HookExecutionRecord[]> {
    if (!this.config.enabled) return []
    const loaded = this.loadHooks(cwd)
    const records: HookExecutionRecord[] = []
    for (const hook of loaded.hooks) {
      if (hook.event !== event || hook.enabled === false || !matchesHook(hook.matcher, target)) continue
      if (this.lifetime.signal.aborted || signal?.aborted === true) break
      const combined = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
      const record = await this.track(runCommandHook(hook, payload, {
        ...(cwd === undefined ? {} : { cwd }),
        timeoutMs: this.config.defaultTimeoutMs,
        maxOutputBytes: this.config.maxOutputBytes,
        signal: combined,
      }))
      records.push(record)
      this.recordRun(record)
      if (record.error !== undefined) {
        this.ctx.logger.warn(`hooks: hook "${hook.id}" (${event}) failed: ${record.error}`)
      }
    }
    return records
  }

  private loadHooks(cwd: string | undefined, explicitRoot?: string): LoadedHooks {
    const rawRoot = explicitRoot ?? cwd
    if (rawRoot === undefined) return { hooks: [...this.globalHooks], workspaceTrusted: false }
    const workspaceRoot = normalizeWorkspaceRoot(rawRoot)
    const filePath = join(workspaceRoot, WORKSPACE_HOOK_FILE)
    if (!existsSync(filePath)) {
      return { hooks: [...this.globalHooks], workspaceRoot, workspaceTrusted: false }
    }
    let content: Buffer
    try {
      content = readFileSync(filePath)
    } catch (error: unknown) {
      this.ctx.logger.warn(`hooks: could not read project hook config ${filePath}: ${errorMessage(error)}`)
      return { hooks: [...this.globalHooks], workspaceRoot, workspaceTrusted: false }
    }
    const fingerprint = computeHookFingerprint(content)
    const trusted = this.config.trustAllWorkspaces
      || isWorkspaceTrusted(this.config.trustStorePath, workspaceRoot, fingerprint)
    if (!trusted) {
      const warningKey = `${workspaceRoot}\u0000${fingerprint}`
      if (!this.warnedUntrusted.has(warningKey)) {
        this.warnedUntrusted.add(warningKey)
        this.ctx.logger.warn(`hooks: skipping untrusted project hooks in ${filePath} (fingerprint ${fingerprint})`)
      }
      return { hooks: [...this.globalHooks], workspaceRoot, workspaceTrusted: false, fingerprint }
    }
    let projectHooks: HookDefinition[]
    try {
      projectHooks = parseHookDocument(content.toString('utf8'), 'project', filePath)
    } catch (error: unknown) {
      this.ctx.logger.warn(`hooks: ignoring invalid project hook config ${filePath}: ${errorMessage(error)}`)
      return { hooks: [...this.globalHooks], workspaceRoot, workspaceTrusted: true, fingerprint }
    }
    return {
      hooks: [...this.globalHooks, ...projectHooks],
      workspaceRoot,
      workspaceTrusted: true,
      fingerprint,
    }
  }

  private recordRun(record: HookExecutionRecord): void {
    this.runs.push(record)
    if (this.runs.length > MAX_RECORDED_RUNS) {
      this.runs.splice(0, this.runs.length - MAX_RECORDED_RUNS)
    }
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    let tracked!: Promise<T>
    tracked = promise.finally(() => { this.active.delete(tracked) })
    this.active.add(tracked)
    return tracked
  }

  /**
   * List global hooks plus trusted workspace project hooks.
   * @param request - Optional workspace root to include project hooks for.
   * @param signal - Optional cancellation signal checked before reading files.
   * @returns Effective hooks, trust state, and the workspace fingerprint when a hook file exists.
   */
  @Remote
  listHooks(request: ListHooksRequest, signal?: AbortSignal): ListHooksResponse {
    signal?.throwIfAborted()
    if (request.workspaceRoot !== undefined && request.workspaceRoot.trim().length === 0) {
      throw new RemoteError('gateway/bad-request', 'workspaceRoot must not be blank', {})
    }
    const loaded = this.loadHooks(undefined, request.workspaceRoot)
    return {
      hooks: loaded.hooks.map(hook => ({
        ...hook,
        ...(hook.args === undefined ? {} : { args: [...hook.args] }),
      })),
      workspaceTrusted: loaded.workspaceTrusted,
      trusted: loaded.workspaceTrusted,
      ...(loaded.workspaceRoot === undefined ? {} : { workspaceRoot: loaded.workspaceRoot }),
      ...(loaded.fingerprint === undefined ? {} : { fingerprint: loaded.fingerprint }),
    }
  }

  /**
   * Approve or revoke project hook execution for one workspace. Approval
   * records the current `.dsh/hooks.json` SHA-256 fingerprint; later edits
   * change the fingerprint and require approval again.
   * @param request - Workspace root and desired trust state.
   * @param signal - Optional cancellation signal checked before reading or writing trust state.
   * @returns Normalized workspace root, trust state, and the recorded fingerprint when trusted.
   */
  @Remote
  setWorkspaceTrust(request: SetWorkspaceTrustRequest, signal?: AbortSignal): SetWorkspaceTrustResponse {
    signal?.throwIfAborted()
    if (request.workspaceRoot.trim().length === 0) {
      throw new RemoteError('gateway/bad-request', 'workspaceRoot must not be blank', {})
    }
    const workspaceRoot = normalizeWorkspaceRoot(request.workspaceRoot)
    if (!request.trusted) {
      untrustWorkspace(this.config.trustStorePath, workspaceRoot)
      return { workspaceRoot, trusted: false }
    }
    const filePath = join(workspaceRoot, WORKSPACE_HOOK_FILE)
    if (!existsSync(filePath)) {
      throw new RemoteError('gateway/bad-request', `workspace hook configuration does not exist: ${filePath}`, {})
    }
    let content: Buffer
    try {
      content = readFileSync(filePath)
    } catch (error: unknown) {
      throw new RemoteError(
        'gateway/bad-request',
        `could not read workspace hook configuration: ${errorMessage(error)}`,
        {},
        { cause: error },
      )
    }
    const fingerprint = computeHookFingerprint(content)
    const record = trustWorkspace(this.config.trustStorePath, workspaceRoot, fingerprint)
    return {
      workspaceRoot,
      trusted: true,
      fingerprint: record.fingerprint,
      trustedAt: record.trustedAt,
    }
  }

  /**
   * List recorded hook executions in chronological order.
   * @param request - Optional hook id, event, and most-recent record limit filters.
   * @param signal - Optional cancellation signal checked before reading records.
   * @returns Matching execution records, up to the requested or internal history limit.
   */
  @Remote
  listHookRuns(request: ListHookRunsRequest, signal?: AbortSignal): ListHookRunsResponse {
    signal?.throwIfAborted()
    const requested = request.limit !== undefined && Number.isFinite(request.limit)
      ? Math.trunc(request.limit)
      : MAX_RECORDED_RUNS
    const limit = Math.max(0, Math.min(MAX_RECORDED_RUNS, requested))
    let runs = this.runs.filter(run =>
      (request.hookId === undefined || run.hookId === request.hookId)
      && (request.event === undefined || run.event === request.event))
    if (runs.length > limit) runs = runs.slice(runs.length - limit)
    return {
      runs: runs.map(run => ({
        ...run,
        ...(run.decision === undefined ? {} : { decision: { ...run.decision } }),
      })),
    }
  }
}

export default HooksService
