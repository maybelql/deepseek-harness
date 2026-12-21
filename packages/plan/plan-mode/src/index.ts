/**
 * Plan mode is logged per-agent collaboration state: while active, a
 * deployment-owned guidance section is included in each model request, and
 * `exit_plan_mode` presents the completed plan for user review, while the
 * `/plan off` command lets a user leave directly. Sandbox mode and approval
 * policy enforce restrictions independently and do not read or write plan
 * state.
 *
 * The `plan` projection folds the session log, so resume and fork restore the
 * state. User selections remain pending until the next accepted in-turn
 * pre-step. The service includes the selected state in the proposed step
 * assembly, then appends `plan/mode` from `agent/pre-step` only when the step
 * is accepted. Same-step request retries reuse their assembly.
 *
 * The exit tool is disclosed progressively: the service adds it for an Agent
 * when that Agent's selected state first becomes active and keeps it for the
 * rest of the Session, so leaving plan mode changes only the guidance section.
 * Resume, fork, and a blank Session's preset change add it again from the
 * logged state. A step that has already captured its tools sees the change
 * from its next step.
 *
 * See packages/plan/plan-mode/README.md.
 *
 * @module @deepseek-ai/dsh-plan-mode
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { z as zod } from 'zod'
import type { ZodType } from 'zod'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { UserQuestionError, type AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import type { CommandDefinitionId, CommandId } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { PlanProjection, PlanUnitState } from './types.ts'
import { PlanModeError } from './error.ts'
import { ENTER_PLAN_MODE, EXIT_PLAN_MODE } from './tool-names.ts'
import { DEFAULT_MUTATING_TOOLS, isBlockedInPlanMode } from './gate.ts'
import { DEFAULT_PLAN_DIRECTORY, persistPlanArtifact, resolvePlanFilePath } from './plan-file.ts'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plan-mode': { kind: 'plan-mode' } & ContextFormed
  }
}
export type * from './types.ts'
export { PlanModeError, type PlanModeErrorCode } from './error.ts'
export { ENTER_PLAN_MODE, EXIT_PLAN_MODE }
export {
  DEFAULT_MUTATING_TOOLS,
  isBlockedInPlanMode,
  type PlanGateDecision,
  type PlanGateOptions,
} from './gate.ts'
export {
  DEFAULT_PLAN_DIRECTORY,
  persistPlanArtifact,
  resolvePlanFilePath,
  type PlanArtifactResult,
} from './plan-file.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Whether plan mode is in force from this point on: log-only, non-surface,
     * whole-value replace. The last `plan/mode` wins; a log with none folds to
     * inactive through the projection unit's fold.
     */
    'plan/mode': { active: boolean }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    planMode: PlanModeController
  }
}

/** Deployment-owned plan guidance. */
export interface PlanModeConfig {
  /** Guidance rendered as the `plan:policy` prompt section while plan mode is active. */
  section: string
  /**
   * Enforce Plan Mode on the `tools/pre-execute` waterfall by denying mutating
   * tools. Defaults to `false` for backwards compatibility: without this flag
   * plan mode restrains through guidance alone, as before.
   */
  enforceToolGate?: boolean
  /** Tool names considered mutating when `enforceToolGate` is enabled. Defaults to {@link DEFAULT_MUTATING_TOOLS}. */
  mutatingTools?: readonly string[]
  /** Plan artifact directory relative to the session workspace. Defaults to `.dsh/plans`. */
  planDirectory?: string
}

/** The review question's id, echoed in the answer this tool reads. */
const REVIEW_ID = 'plan-review'

/** The review question's approve option label. */
const APPROVE_LABEL = 'Approve'

/** The review question's keep-planning option label. */
const KEEP_PLANNING_LABEL = 'Keep planning'

const EXIT_DESCRIPTION
  = 'Use only in plan mode. Present your plan for the user\'s review and, on approval, leave plan mode. '
  + 'The user may approve (carry out the plan from your next step) or keep '
  + 'planning — their feedback comes back in the tool result; revise and present again.'

const ENTER_DESCRIPTION
  = 'Enter plan mode when a task needs multi-step exploration and a reviewed plan before execution. '
  + 'While plan mode is active you may inspect the workspace and refine the plan file, but mutating '
  + `tools are blocked until you present the plan with ${EXIT_PLAN_MODE} and the user approves it.`

/** The plan's first markdown heading (any level), or `undefined` when it has none. */
function firstHeading(plan: string): string | undefined {
  for (const line of plan.split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line)
    if (match) return match[1]
  }
  return undefined
}

/**
 * Validate deployment-owned plan guidance. Missing, blank, non-string, or
 * unknown fields fail at plugin load rather than being ignored.
 *
 * @param config Raw plugin config.
 * @returns A detached validated config.
 */
export function resolveConfig(config: PlanModeConfig): PlanModeConfig {
  const section = (config as Partial<PlanModeConfig>).section
  if (typeof section !== 'string') {
    throw new Error('PlanModeConfig needs a string `section`')
  }
  if (section.trim() === '') {
    throw new Error('PlanModeConfig needs a non-empty `section`')
  }
  const known = new Set(['section', 'enforceToolGate', 'mutatingTools', 'planDirectory'])
  const unknown = Object.keys(config).filter(key => !known.has(key))
  if (unknown.length > 0) {
    throw new Error(`PlanModeConfig has unknown key(s) ${unknown.join(', ')} — config is { section }`)
  }
  const enforceToolGate = (config as Partial<PlanModeConfig>).enforceToolGate
  if (enforceToolGate !== undefined && typeof enforceToolGate !== 'boolean') {
    throw new Error('PlanModeConfig `enforceToolGate` must be a boolean')
  }
  const mutatingTools = (config as Partial<PlanModeConfig>).mutatingTools
  if (mutatingTools !== undefined) {
    if (!Array.isArray(mutatingTools) || mutatingTools.some(name => typeof name !== 'string' || name.trim() === '')) {
      throw new Error('PlanModeConfig `mutatingTools` must be an array of non-empty tool names')
    }
  }
  const planDirectory = (config as Partial<PlanModeConfig>).planDirectory
  if (planDirectory !== undefined && (typeof planDirectory !== 'string' || planDirectory.trim() === '')) {
    throw new Error('PlanModeConfig `planDirectory` must be a non-empty string')
  }
  // Preserve the caller's exact shape so `{ section }` stays `{ section }`.
  return {
    section,
    ...(enforceToolGate === undefined ? {} : { enforceToolGate }),
    ...(mutatingTools === undefined ? {} : { mutatingTools: [...mutatingTools] }),
    ...(planDirectory === undefined ? {} : { planDirectory }),
  }
}

const planUnitStateSchema: ZodType<PlanUnitState> = zod.object({
  active: zod.boolean(),
  wanted: zod.boolean().nullable(),
  running: zod.object({
    commandId: zod.string() as unknown as ZodType<CommandId>,
    wanted: zod.boolean(),
  }).strict().nullable(),
  entered: zod.boolean(),
}).strict()

/** Wire payload schema of the `plan` projection. */
const planProjectionSchema: ZodType<PlanProjection> = zod.object({
  active: zod.boolean(),
  pending: zod.boolean(),
})

/** Projection of logged plan selections and committed mode. */
export const planProjectionDefinition = {
  key: 'plan',
  stateVersion: 5,
  stateSchema: planUnitStateSchema,
  init: () => ({ active: false, wanted: null, running: null, entered: false }),
  apply: (state, event) => {
    if (event.type === 'command/run' && event.data.name === 'plan') {
      if (event.data.args === undefined) return state
      const wanted = event.data.args.trim() !== 'off'
      return { ...state, running: { commandId: event.data.commandId, wanted } }
    }
    if (event.type === 'command/done' && event.data.commandId === state.running?.commandId) {
      const wanted = event.data.kind === 'success' && state.running.wanted !== state.active
        ? state.running.wanted
        : null
      return { ...state, wanted, running: null }
    }
    if (event.type === 'plan/mode') {
      return { ...state, active: event.data.active, wanted: null, entered: state.entered || event.data.active }
    }
    return state
  },
  wire: {
    viewSchema: planProjectionSchema,
    view: (state) => {
      const wanted = state.running?.wanted ?? state.wanted
      return { active: state.active, pending: wanted !== null && wanted !== state.active }
    },
  },
} satisfies ProjectionDefinition<'plan', PlanUnitState>

/**
 * `ctx.planMode`: owns logged plan state, applies and narrates selected state at step start,
 * the `plan:policy` section, the `/plan` command, and the exit tool it adds per Agent.
 * Client carriers expose the projection's cropped `{ active, pending }` view.
 * Agent prompt assembly fails while the projection reader is not ready;
 * callers must await plugin activation before running an agent.
 */
export class PlanModeController extends Service {
  static inject = ['tools', 'systemPrompt', 'sessionProjections', 'agents']

  /** Validated deployment-owned guidance. */
  private readonly section: string
  private readonly enforceToolGate: boolean
  private readonly mutatingTools: ReadonlySet<string>
  private readonly planDirectory: string
  private planProjectionHandle: ProjectionHandle<PlanUnitState> | undefined
  /** The exit tool, added for each Agent whose plan mode has been selected or entered. */
  private readonly exitTool: AgentToolRegistry
  /** The enter tool, admitted for inactive Agents only when hard gating is enabled. */
  private enterTool: AgentToolRegistry | undefined

  /**
   * Latest selection per session awaiting the next accepted in-turn pre-step.
   * `narrate` is true for user selections and false for the exit tool, whose
   * result already narrates the transition.
   */
  private readonly pendingIntents = new WeakMap<Session, { active: boolean; narrate: boolean }>()

  constructor(ctx: Context, config: PlanModeConfig = { section: '' }) {
    super(ctx, 'planMode')
    const resolved = resolveConfig(config)
    this.section = resolved.section
    this.enforceToolGate = resolved.enforceToolGate ?? false
    this.mutatingTools = new Set(resolved.mutatingTools ?? DEFAULT_MUTATING_TOOLS)
    this.planDirectory = resolved.planDirectory ?? DEFAULT_PLAN_DIRECTORY
    this.exitTool = new AgentToolRegistry()
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.systemPrompt.section({
      name: 'plan:policy',
      retirement: 'Plan mode is no longer available. Its instructions no longer apply.',
      order: ctx.systemPrompt.getSectionOrder('PLAN_POLICY'),
      text: (context) => {
        if (context.agent === undefined) return ''
        const pending = this.pendingIntents.get(context.agent.session)
        const state = this.planState(context.agent.session)
        return state.entered || pending?.active === true
          ? `The following instructions apply only while plan mode is active.\n\n${this.section}`
          : ''
      },
    })
    ctx.systemPrompt.section({
      name: 'plan:status',
      retirement: 'Plan mode is inactive.',
      order: ctx.systemPrompt.getSectionOrder('PLAN_POLICY') + 1,
      replacement: '',
      text: (context) => {
        if (context.agent === undefined) return ''
        const state = this.planState(context.agent.session)
        const active = this.pendingIntents.get(context.agent.session)?.active ?? state.active
        if (!state.entered && !active) return ''
        return active
          ? 'Plan mode is active. Follow the plan-mode instructions.'
          : 'Plan mode is inactive. The plan-mode instructions no longer apply.'
      },
    })
    this.planProjectionHandle = await ctx.sessionProjections.register(planProjectionDefinition)
    if (this.enforceToolGate) {
      ctx.on('tools/pre-execute', async (exec, next) => {
        const agent = exec.agent
        if (agent === undefined) return next()
        const active = this.loggedActive(agent.session)
          || this.pendingIntents.get(agent.session)?.active === true
        if (!active) return next()
        const cwd = this.sessionCwd(agent.session)
        const allowedPlanFilePath = cwd === undefined
          ? undefined
          : resolvePlanFilePath(cwd, agent.session.id, this.planDirectory)
        const decision = isBlockedInPlanMode(exec.name, exec.arguments, {
          mutatingTools: this.mutatingTools,
          ...allowedPlanFilePath === undefined ? {} : { allowedPlanFilePath },
          ...cwd === undefined ? {} : { cwd },
        })
        if (!decision.blocked) return next()
        return {
          kind: 'deny' as const,
          reason: decision.reason ?? `${exec.name} is blocked in Plan Mode; call ${EXIT_PLAN_MODE} for user approval first.`,
        }
      })
    }
    let disposed = false
    // Pre-step is outside Session.append publication, so it can append the
    // log-only mode event inside an open turn without re-entering the session.
    // A failed append remains pending for a later accepted in-turn pre-step,
    // and policy cannot block the step.
    ctx.on('agent/pre-step', async (
      { agent, signal },
      next,
    ): Promise<PreStepDecision> => {
      const decision = await next()
      if (decision.kind === 'reject' || signal.aborted) return decision
      let narration: UserMessage | undefined
      try {
        narration = this.onBoundary(agent.session)
      } catch (error) {
        ctx.logger.warn('dsh-plan-mode: failed to append selected plan mode at step start: %o', error)
        return decision
      }
      this.offerExit(agent)
      return narration === undefined
        ? decision
        : { ...decision, messages: [...decision.messages, narration] }
    })
    ctx.effect(() => () => { disposed = true }, 'dsh-plan-mode: close service lifetime')
    ctx.on('agent/created', ({ agent }) => { this.offerExit(agent) })
    // A blank Session's preset change moves its live Agent into this service's scope without a creation event.
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'agent-preset/selected') return
      const agent = ctx.agents.get(session.id)
      if (agent !== undefined) this.offerExit(agent)
    })

    // The command child activates only when a command registry is composed.
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-plan-mode'),
        name: 'plan',
        description: 'Enter or leave plan mode',
        input: { hint: '[off|message]', attachments: true },
        handler: ({ agent, rawInput, attachments }) => {
          const message = rawInput.trim()
          if (message === 'off' && attachments.length > 0) {
            return { kind: 'error', text: 'Attachments cannot accompany /plan off.' }
          }
          if (message === 'off') {
            switch (this.set(agent, false)) {
              case 'committed':
                return { kind: 'success', text: 'Plan mode off.' }
              case 'queued':
                return { kind: 'success', text: 'Leaving plan mode (applies from the next step).' }
              case 'cancelled':
                return { kind: 'success', text: 'Plan mode entry cancelled.' }
              case 'noop':
                // Repeat the queued wording while an exit still awaits the
                // next accepted pre-step; only a truly inactive session reads
                // idempotent.
                return this.loggedActive(agent.session)
                  ? { kind: 'success', text: 'Leaving plan mode (applies from the next step).' }
                  : { kind: 'success', text: 'Plan mode is already inactive.' }
            }
          }
          const outcome = this.set(agent, true)
          if (message !== '' || attachments.length > 0) {
            agent.steer(createUserMessage({
              content: [
                ...attachments,
                ...(message === '' ? [] : [{ type: 'text' as const, text: message }]),
              ],
              source: { kind: 'user' },
            }))
          }
          return {
            kind: 'success',
            text: outcome === 'committed'
              ? 'Plan mode on. Use /plan off to leave.'
              : 'Entering plan mode (applies from the next step). Use /plan off to leave.',
          }
        },
      })
    })

    ctx.effect(() => this.exitTool.register(defineTool({
      name: EXIT_PLAN_MODE,
      environment: 'independent',
      description: EXIT_DESCRIPTION,
      parameters: {
        plan: { type: 'string', required: true, description: 'The complete plan, as markdown, starting with a # heading that names it.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            approved: { type: 'boolean', required: true },
          },
        },
        render: (_args, { approved }) => [{
          type: 'text',
          text: approved
            ? 'Plan approved — plan mode exited; carry out the plan starting with your next step.'
            : 'The user dismissed the plan review to reply in their own words; plan mode remains active.',
        }],
      },
      execute: async (args, exec) => {
        const agent = exec.agent
        // Admission outlives plan mode and follows the selected state, so check the committed state.
        if (agent === undefined) {
          throw new ToolContextUnavailableError(`${EXIT_PLAN_MODE} requires a calling agent`)
        }
        if (!this.loggedActive(agent.session)) {
          throw new PlanModeError(`${EXIT_PLAN_MODE} is only available in plan mode`, 'PLAN_NOT_ACTIVE')
        }
        if (!/^#\s+\S/.test(args.plan.trim())) {
          throw new ToolArgsError([`${EXIT_PLAN_MODE} requires a non-empty markdown plan starting with a # heading`])
        }
        const cwd = this.sessionCwd(agent.session)
        if (cwd !== undefined) {
          try {
            await persistPlanArtifact(resolvePlanFilePath(cwd, agent.session.id, this.planDirectory), args.plan)
          } catch (error) {
            ctx.logger.warn('dsh-plan-mode: failed to persist plan artifact: %o', error)
          }
        }
        const interaction = ctx.get('userQuestions')
        if (interaction === undefined) {
          throw new ToolContextUnavailableError(
            'no user-questions channel is available to review the plan; ask the user to switch the session mode instead',
          )
        }
        let answer: AskUserQuestionAnswer
        try {
          answer = await interaction.ask({
            questions: [{
              id: REVIEW_ID,
              header: 'Plan review',
              question: 'Approve this plan and leave plan mode?',
              detail: args.plan,
              options: [
                { label: APPROVE_LABEL, description: 'Leave plan mode; the plan is carried out from the next step.' },
                { label: KEEP_PLANNING_LABEL, description: 'Stay in plan mode; feedback goes back to the model.' },
              ],
              // Presentation only: a capable UI renders the plan as a review
              // decision instead of a generic question, and answers with one of
              // the labels above either way.
              intent: { kind: 'plan-review', approve: APPROVE_LABEL, callId: exec.callId },
            }],
            agent,
            signal: exec.signal,
          })
        } catch (cause: unknown) {
          // A dismissed review is not a failed one: the user took the turn back
          // to say something the two options do not cover, so the turn ends
          // here instead of spending a model request on waiting. An abort (turn
          // cancel, provider teardown) keeps its own failure.
          if (cause instanceof UserQuestionError && cause.code === 'ASK_CANCELLED') {
            exec.concludeTurn()
            return { approved: false }
          }
          throw cause
        }
        // A review may outlive this plugin fiber. Without its pre-step listener,
        // an approved selection could never be appended, so fail and keep planning.
        if (disposed) {
          throw new PlanModeError(
            'the plan-mode service was reloaded while the plan was under review; present the plan again',
            'PLAN_REVIEW_INTERRUPTED',
          )
        }
        const reviewItems = answer.answers.filter(entry => entry.id === REVIEW_ID)
        const item = reviewItems.length === 1 ? reviewItems[0] : undefined
        if (item?.selected.length !== 1 || item.selected[0] !== APPROVE_LABEL || item.custom !== undefined) {
          const feedback = item?.custom ?? ''
          throw new PlanModeError(feedback === ''
            ? 'The user chose to keep planning; revise the plan and present it again.'
            : `The user chose to keep planning; their feedback: ${feedback}`, 'PLAN_REVISION_REQUESTED')
        }
        // Keep plan guidance for the rest of this assistant tool batch. The
        // silent selection is appended at the next accepted in-turn pre-step,
        // before its request assembly.
        this.pendingIntents.set(agent.session, { active: false, narrate: false })
        this.offerExit(agent)
        return { approved: true }
      },
      presentCall: args => ({
        card: 'generic',
        title: firstHeading(args.plan) ?? 'Plan',
        kind: 'other',
        content: [{ type: 'text', text: args.plan }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: 'Plan review',
        content: result.content,
      }),
    })), 'dsh-plan-mode: exit tool')
    // Including after registration lets a name conflict fail this service at load.
    ctx.tools.include(this.exitTool)
    if (this.enforceToolGate) {
      const enterTool = new AgentToolRegistry()
      this.enterTool = enterTool
      ctx.effect(() => enterTool.register(defineTool({
        name: ENTER_PLAN_MODE,
        environment: 'independent',
        description: ENTER_DESCRIPTION,
        parameters: {
          reason: { type: 'string', description: 'Optional short reason for entering plan mode.' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              entered: { type: 'boolean', required: true },
              reason: { type: 'string' },
            },
          },
          render: (_args, { entered }) => [{
            type: 'text',
            text: entered
              ? `Plan mode is active. Explore read-only, refine the plan file if needed, and call ${EXIT_PLAN_MODE} for user approval before changing project files.`
              : 'Plan mode is already active.',
          }],
        },
        execute: async (args, exec) => {
          const agent = exec.agent
          if (agent === undefined) {
            throw new ToolContextUnavailableError(`${ENTER_PLAN_MODE} requires a calling agent`)
          }
          const outcome = this.set(agent, true)
          const trimmedReason = args.reason?.trim()
          if (outcome === 'noop' || outcome === 'cancelled') return { entered: false }
          return {
            entered: true,
            ...(trimmedReason === undefined || trimmedReason === '' ? {} : { reason: trimmedReason }),
          }
        },
        presentCall: (args) => ({
          card: 'generic',
          title: args.reason === undefined || args.reason.trim() === ''
            ? 'Enter plan mode'
            : `Enter plan mode: ${args.reason.trim()}`,
          kind: 'other',
          content: [{ type: 'text', text: 'Enter plan mode' }],
        }),
      })), 'dsh-plan-mode: enter tool')
      ctx.tools.include(enterTool)
    }
    // Agents created before this service loaded receive no creation event.
    for (const agent of ctx.agents.list()) this.offerExit(agent)
  }

  /** Add the exit tool for an Agent once its plan mode is selected or has been entered; withdraw a cancelled first entry. */
  private offerExit(agent: Agent): void {
    const offered = this.selectedActive(agent.session) || this.planState(agent.session).entered
    this.exitTool.set(agent, offered ? [EXIT_PLAN_MODE] : [])
    if (this.enterTool !== undefined) {
      const active = this.loggedActive(agent.session)
        || this.pendingIntents.get(agent.session)?.active === true
      this.enterTool.set(agent, active ? [] : [ENTER_PLAN_MODE])
    }
  }

  /** The Session workspace directory when the Session records a valid one. */
  private sessionCwd(session: Session): string | undefined {
    const cwd = session.header.cwd
    return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : undefined
  }

  private loggedActive(session: Session): boolean {
    return this.planState(session).active
  }

  /** The state a proposed step presents: a pending selection, else the logged state. */
  private selectedActive(session: Session): boolean {
    return this.pendingIntents.get(session)?.active ?? this.loggedActive(session)
  }

  private hasOpenTurn(session: Session): boolean {
    return this.ctx.agents.turnBoundaryOf(session).openTurnStartSeq !== null
  }

  private planState(session: Session): PlanUnitState {
    if (this.planProjectionHandle === undefined) {
      throw new PlanModeError('plan mode is not ready; await plugin activation before running an agent', 'PLAN_STATE_UNAVAILABLE')
    }
    return this.planProjectionHandle.stateOf(session)
  }

  /**
   * Read the logged plan state and any selected state awaiting the next
   * accepted in-turn pre-step.
   *
   * @param agent The agent to read.
   * @returns Current logged state plus a pending selection, when present.
   */
  get(agent: Agent): { active: boolean; pending?: boolean } {
    const active = this.loggedActive(agent.session)
    const pending = this.pendingIntents.get(agent.session)
    return pending === undefined ? { active } : { active, pending: pending.active }
  }

  /**
   * Select whether plan mode should be active. Between turns the method
   * appends the change immediately because no in-turn pre-step will run until
   * another prompt starts a turn. The open-turn fold is the idle signal:
   * agent status stays `running` through post-turn checkpointing, when no
   * further in-turn pre-step runs. During an open turn the selection remains
   * pending until the next accepted in-turn pre-step. Repeated selection of
   * the current or already-pending state is a no-op.
   * Each committed user selection contributes a user-switch notice.
   *
   * @param agent The agent to switch.
   * @param active Whether plan mode should be active.
   * @returns what happened: `committed` (logged now), `queued` (awaiting the
   * next accepted in-turn pre-step), `cancelled` (an opposite pending selection
   * was cleared; the logged state already matches), or `noop` (already in that
   * state).
   */
  set(agent: Agent, active: boolean): 'committed' | 'queued' | 'cancelled' | 'noop' {
    const session = agent.session
    const pending = this.pendingIntents.get(session)
    const target = pending?.active ?? this.loggedActive(session)
    if (active === target) return 'noop'
    if (this.hasOpenTurn(session)) {
      this.pendingIntents.set(session, { active, narrate: true })
      this.offerExit(agent)
      return this.loggedActive(session) === active ? 'cancelled' : 'queued'
    }
    // No open turn: commit now. Delete only after append succeeds so a
    // failed durable write leaves the selection retryable, not dropped.
    if (active === this.loggedActive(session)) {
      this.pendingIntents.delete(session)
      this.offerExit(agent)
      return 'cancelled'
    }
    session.append('plan/mode', { active })
    this.pendingIntents.delete(session)
    this.offerExit(agent)
    agent.inject(this.narration(active))
    return 'committed'
  }

  /** Commit a pending transition and return its notice for user selections. */
  private onBoundary(session: Session): UserMessage | undefined {
    const pending = this.pendingIntents.get(session)
    if (pending === undefined) return
    const target = pending.active
    if (target === this.loggedActive(session)) {
      this.pendingIntents.delete(session)
      return
    }
    session.append('plan/mode', { active: target })
    // Delete only after append succeeds so a later accepted in-turn pre-step
    // can retry a failed durable write.
    this.pendingIntents.delete(session)
    if (pending.narrate) return this.narration(target)
  }

  /** Build the notice accompanying a committed user-selected transition. */
  private narration(target: boolean): UserMessage {
    const text = target
      ? 'The user switched this session to plan mode.'
      : 'The user switched this session back to the default mode.'
    return createUserMessage({
      content: [{ type: 'text', text }],
      // The narration is already one sentence, so it is its own summary.
      source: { kind: 'plan-mode', form: 'notice', summary: text },
    })
  }
}

export default PlanModeController
