/**
 * The in-process SPAWN subagent backend: registers a {@link SubagentProvider} on
 * `ctx.subagents` that runs each child as a fresh child {@link Agent} on the same cordis
 * context (its own session, own system prompt, zero parent context). The cheapest transport,
 * reusing the agent factory's quiescent teardown.
 * @module @deepseek-ai/dsh-subagent-spawn-in-process
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { SubagentError } from '@deepseek-ai/dsh-subagent'
import type {
  ContinuableCreateRequest,
  ContinuableCreateSpec,
  SubagentCapabilities,
  SubagentProvider,
} from '@deepseek-ai/dsh-subagent'

export const name = 'subagent-spawn-in-process'
// `tools` is deliberately not injected: the child factory already provides it during setup,
// and adding it here would unnecessarily change this provider's apply timing.
export const inject = ['subagents']

/** Config: the registry name to register the provider under. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `spawn`). */
  providerName: string
}

export const Config: z<Config> = z.object({
  providerName: z.string().default('spawn'),
})

/** Minimal duck-typed view of `ctx.worktreeLanes` used when the collab package is mounted. */
interface WorktreeLaneLike {
  readonly laneId: string
  readonly worktreePath: string
}

/** Duck-typed worktree lane service surface consumed by this provider. */
interface WorktreeLanesLike {
  createLane(options: {
    readonly repositoryRoot: string
    readonly cwd: string
    readonly laneId: string
    readonly slug: string
    readonly mode: string
    readonly sessionId: string
    readonly access: 'write' | 'read-only'
  }): Promise<WorktreeLaneLike>
}

/**
 * The spawn provider. Supports every start-time capability: `depthLimit` (it
 * constructs the child, so it can enforce a recursion cap), `outputSchema`
 * (the scoped structured runtime), `agentOptions` (merged over the parent
 * route). The selected preset owns persona and tool composition.
 */
class SpawnInProcessProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    agentPreset: true,
    outputSchema: true,
    depthLimit: true,
  }
  // Context contract: a spawned child starts fresh — it never sees the parent conversation.
  readonly inheritsParentContext = false

  constructor(readonly name: string, private readonly ctx: Context) {}

  /**
   * Prepare one fresh child, isolating its working directory when the request
   * selects an isolated or auto-write worktree policy and `ctx.worktreeLanes`
   * is available.
   * @param request - reserved child identity, workspace directory, and policies.
   * @returns an empty seed and any provider-selected directory or lane.
   */
  async prepareContinuable(request: ContinuableCreateRequest): Promise<ContinuableCreateSpec> {
    const isolation = await this.prepareWorktree(request)
    return {
      ...isolation.cwd === undefined ? {} : { cwd: isolation.cwd },
      ...isolation.worktreeLaneId === undefined ? {} : { worktreeLaneId: isolation.worktreeLaneId },
    }
  }

  /** Resolve the provider-selected checkout for the requested worktree policy. */
  private async prepareWorktree(
    request: ContinuableCreateRequest,
  ): Promise<{ readonly cwd?: string; readonly worktreeLaneId?: string }> {
    const policy = request.worktreePolicy
    if (policy !== 'isolated' && policy !== 'auto-write') return {}
    const lanes = this.ctx.get('worktreeLanes') as WorktreeLanesLike | undefined
    if (lanes === undefined) {
      if (policy === 'isolated') {
        throw new SubagentError(
          `isolated worktree policy requires the worktreeLanes service for subagent "${request.sessionId}"`,
          'WORKTREE_UNAVAILABLE',
        )
      }
      return {}
    }
    try {
      const lane = await lanes.createLane({
        repositoryRoot: request.cwd,
        cwd: request.cwd,
        laneId: request.sessionId,
        slug: request.sessionId,
        mode: 'subagent',
        sessionId: request.sessionId,
        access: 'write',
      })
      return { cwd: lane.worktreePath, worktreeLaneId: lane.laneId }
    } catch (error: unknown) {
      if (policy === 'auto-write') {
        this.ctx.logger.warn(
          `subagent-spawn-in-process: worktree isolation unavailable for "${request.sessionId}"; using shared directory: ${String(error)}`,
        )
        return {}
      }
      throw error
    }
  }
}

export function apply(ctx: Context, config: Config): void {
  ctx.subagents.registerProvider(new SpawnInProcessProvider(config.providerName, ctx))
}
