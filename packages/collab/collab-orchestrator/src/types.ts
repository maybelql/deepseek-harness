/**
 * Public contracts of the collaboration orchestrator: team roster presets and
 * DAG readiness (mode A), cross-session `@` routing (mode B), and the
 * multi-harness Arena controller (mode C), including the `collab/arena-state`
 * Session event and `arena` projection it contributes.
 * @module @deepseek-ai/dsh-collab-orchestrator/types
 */

import type { HarnessId } from '@deepseek-ai/dsh-harness-registry/types'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Lifecycle status of one Arena contest. */
export type ArenaStatus = 'running' | 'reviewing' | 'completed'

/** Result of the configured verification command for one contestant. */
export type ArenaVerifyStatus = 'pending' | 'pass' | 'fail'

/** Merge strategies accepted when picking an Arena winner. */
export type ArenaMergeStrategy = 'squash' | 'apply-staged' | 'merge-no-ff' | 'ff-only' | 'cherry-pick'

/** Delivery mode for a routed cross-session message. */
export type RouteDeliveryMode = 'followup' | 'steer'

/** One role in a team roster preset bound to a harness. */
export interface RosterRoleAssignment {
  /** Role name, for example `lead`, `backend`, `frontend`, `test`, or `summary`. */
  readonly role: string
  /** Harness that should run tasks assigned to this role. */
  readonly harness?: HarnessId
  /** Alias of {@link harness} for callers that use the explicit id spelling. */
  readonly harnessId?: HarnessId
  /** Optional human-readable scope for the role. */
  readonly description?: string
}

/** A named team roster preset mapping roles to coding harnesses. */
export interface TeamRosterPreset {
  /** Stable preset identifier, for example `all-star`, `dual-code`, or `dsh-native`. */
  readonly id: string
  /** Human-readable preset name. */
  readonly name: string
  /** Optional preset summary. */
  readonly description?: string
  /** Role-to-harness assignments in escalation order. */
  readonly roles: readonly RosterRoleAssignment[]
}

/** Minimal task shape consumed by `pickReadyTasks`; TeamTaskSnapshot satisfies it structurally. */
export interface RosterTaskInput {
  /** Stable task identifier referenced by `blockedBy`. */
  readonly id: string
  /** Task lifecycle status; only `pending` tasks can be ready. */
  readonly status: string
  /** Task ids that must all be `completed` before this task is ready. */
  readonly blockedBy?: readonly string[]
  /** Harness explicitly bound to the task, overriding roster role inference. */
  readonly assignedHarness?: string
  /** Optional role hint used to pick a harness from the roster. */
  readonly role?: string
  /** Alias of {@link role}. */
  readonly assignedRole?: string
  /** Optional subject text used for role inference when no harness is assigned. */
  readonly subject?: string
  /** Optional description text used for role inference when no harness is assigned. */
  readonly description?: string
}

/** A ready task enriched with its resolved harness and matched roster role. */
export type PickedRosterTask<T extends RosterTaskInput = RosterTaskInput> = T & {
  /** Resolved harness for the task. */
  readonly harness: HarnessId
  /** Alias of {@link harness}. */
  readonly harnessId: HarnessId
  /** Resolved harness written into the task's assigned-harness field. */
  readonly assignedHarness: HarnessId
  /** Role matched from the roster, when one matched. */
  readonly resolvedRole?: string
}

/** One parsed `@` mention token. */
export interface ParsedMention {
  /** Original mention token, including the leading `@`. */
  readonly token: string
  /** Mention category: a member name, a harness selector, or `@all`. */
  readonly kind: 'member' | 'harness' | 'all'
  /** Member name, harness id, or `all`. */
  readonly value: string
}

/** One agent that can receive a routed cross-session mention. */
export interface RouteMember {
  /** Member name matched by `@<member>`, for example `codex-api`. */
  readonly name: string
  /** Session bound to the member agent. */
  readonly sessionId: SessionId
  /** Harness running the member, used by `@harness:<id>`. */
  readonly harnessId?: HarnessId
  /** Optional team role of the member. */
  readonly role?: string
}

/** One resolved destination of a cross-session `@` mention. */
export interface CrossSessionRouteTarget {
  /** Mention category that produced this target. */
  readonly kind: 'member' | 'harness' | 'all'
  /** Original mention token. */
  readonly token: string
  /** Member name, harness id, or `all`. */
  readonly value: string
  /** Resolved member name, when the target names one member. */
  readonly name?: string
  /** Session that should receive the routed message; absent when unresolved. */
  readonly sessionId?: SessionId
  /** Harness bound to the resolved member, when known. */
  readonly harnessId?: HarnessId
  /** Delivery mode used for the routed message. */
  readonly delivery: RouteDeliveryMode
}

/** Minimal live-agent surface used for cross-session routing. */
export interface RouteAgentLike {
  /** Agent session identity. */
  readonly id?: SessionId
  /** Whether the agent is currently running a turn. */
  readonly status?: 'idle' | 'running'
  /** Queue an ordinary follow-up turn. */
  followup?(message: UserMessage): void
  /** Steer the active turn or start one when idle. */
  steer?(message: UserMessage): void
  /** Low-level inbox delivery fallback. */
  send?(message: UserMessage, target: 'next-turn' | 'next-step', wakeup: boolean): void
}

/** Agent lookup accepted by routing delivery: a registry, Map, record, or array. */
export type RouteAgentLookup =
  | { readonly get: (sessionId: SessionId) => RouteAgentLike | undefined }
  | ReadonlyMap<SessionId, RouteAgentLike>
  | Readonly<Record<string, RouteAgentLike | undefined>>
  | readonly RouteAgentLike[]

/** Options for resolving `@` mentions to route targets. */
export interface ResolveRouteOptions {
  /** Session that sent the message; excluded from routed targets. */
  readonly senderSessionId?: SessionId
  /** Additional session excluded from routed targets. */
  readonly excludeSessionId?: SessionId
  /** Delivery mode applied to every resolved target. */
  readonly delivery?: RouteDeliveryMode
  /** Throw when a mention matches no member or harness. */
  readonly strict?: boolean
}

/** Request accepted by `routeMention`. */
export interface RouteMentionRequest {
  /** Message text containing one or more `@` mentions. */
  readonly text: string
  /** Members available for name and harness resolution. */
  readonly members: readonly RouteMember[]
  /** Live agents keyed by session id. */
  readonly agents: RouteAgentLookup
  /** Message body to deliver; defaults to the original text. */
  readonly body?: string
  /** Session that sent the message; excluded from routed targets. */
  readonly senderSessionId?: SessionId
  /** Delivery mode override; defaults to `followup`. */
  readonly delivery?: RouteDeliveryMode
  /** Throw when a mention matches no member or harness. */
  readonly strict?: boolean
}

/** Result of delivering one routed message to one agent. */
export interface RouteDeliveryResult {
  /** Resolved route target. */
  readonly target: CrossSessionRouteTarget
  /** Session that received the message. */
  readonly sessionId: SessionId
  /** Delivery method actually used. */
  readonly mode: RouteDeliveryMode
  /** Message id queued on the receiving agent. */
  readonly messageId: string
}

/** One contestant requested for an Arena run. */
export interface ArenaContestantRequest {
  /** Harness that runs the contestant. */
  readonly harnessId: HarnessId
  /** Optional model id; harness default when omitted. */
  readonly model?: string
  /** Optional reasoning effort passed to the agent route. */
  readonly reasoningEffort?: string
}

/** Request to start a multi-harness Arena contest. */
export interface ArenaStartRequest {
  /** Parent Session that owns the Arena state and receives its events. */
  readonly parentSessionId: SessionId
  /** Prompt sent to every contestant. */
  readonly prompt: string
  /** Contestants that race in isolated worktree lanes. */
  readonly contestants: readonly ArenaContestantRequest[]
  /** Optional verification command run in each contestant worktree. */
  readonly verifyCommand?: string
  /** Optional repository root override; defaults to the parent Session cwd. */
  readonly repoRoot?: string
  /** Optional explicit base commit shared by every contestant. */
  readonly baseCommit?: string
  /** Optional base revision resolved to the shared base commit. */
  readonly baseRef?: string
  /** Optional base branch resolved to the shared base commit. */
  readonly baseBranch?: string
}

/** Result returned after starting an Arena contest. */
export interface ArenaStartResult {
  /** Generated Arena identifier. */
  readonly arenaId: string
  /** Session ids of the contestants in request order. */
  readonly contestantSessionIds: SessionId[]
}

/** One contestant's Arena state. */
export interface ArenaContestantState {
  /** Session running the contestant. */
  readonly sessionId: SessionId
  /** Harness running the contestant. */
  readonly harnessId: HarnessId
  /** Model id used by the contestant. */
  readonly model: string
  /** Worktree lane holding the contestant's checkout. */
  readonly laneId: string
  /** Latest verification status when one has been recorded. */
  readonly verifyStatus?: ArenaVerifyStatus
}

/** Result of running the Arena verification command for one contestant. */
export interface ArenaVerifyResult {
  /** Session running the contestant. */
  readonly sessionId: SessionId
  /** Harness running the contestant. */
  readonly harnessId: HarnessId
  /** Model id used by the contestant. */
  readonly model: string
  /** Worktree lane holding the contestant's checkout. */
  readonly laneId: string
  /** Verification result written to the Arena state. */
  readonly verifyStatus: 'pass' | 'fail'
  /** Alias of {@link verifyStatus}. */
  readonly status: 'pass' | 'fail'
  /** Process exit code of the verification command. */
  readonly exitCode: number
  /** Standard output captured from the verification command. */
  readonly stdout: string
  /** Standard error captured from the verification command. */
  readonly stderr: string
}

/** Request to start a judge session for an Arena contest. */
export interface ArenaRunJudgeRequest {
  /** Arena to judge. */
  readonly arenaId: string
  /** Harness that drives the judge session. */
  readonly judgeHarness: HarnessId
  /** Optional model id for the judge; harness default when omitted. */
  readonly judgeModel?: string
  /** Optional judging criteria included in the judge prompt. */
  readonly criteria?: string
}

/** Result returned after starting an Arena judge session. */
export interface ArenaRunJudgeResult {
  /** Session id of the judge session. */
  readonly judgeSessionId: SessionId
}

/** Request to pick an Arena winner and merge its lane. */
export interface ArenaPickWinnerRequest {
  /** Arena whose winner is picked. */
  readonly arenaId: string
  /** Contestant session to adopt as the winner. */
  readonly winnerSessionId: SessionId
  /** Merge strategy applied to the winner lane. */
  readonly mergeStrategy: ArenaMergeStrategy
  /** Optional commit message for commit-producing merge strategies. */
  readonly commitMessage?: string
  /** Remove losing lanes and branches; defaults to true. */
  readonly cleanupLosers?: boolean
}

/** Tracked state of one Arena contest. */
export interface ArenaRecord {
  /** Arena identifier. */
  readonly arenaId: string
  /** Parent Session owning the Arena state. */
  readonly parentSessionId: SessionId
  /** Prompt sent to every contestant. */
  readonly prompt: string
  /** Shared base commit every contestant branched from. */
  readonly baseCommit: string
  /** Verification command configured for the contest, when any. */
  readonly verifyCommand?: string
  /** Contestants in request order. */
  readonly contestants: readonly ArenaContestantState[]
  /** Current Arena lifecycle status. */
  readonly status: ArenaStatus
  /** Winning contestant session after `pickWinner`. */
  readonly winnerSessionId?: SessionId
  /** Judge session started by `runJudge`, when any. */
  readonly judgeSessionId?: SessionId
  /** Repository root that owns the contestant worktrees. */
  readonly repositoryRoot?: string
}

/** Client-visible `arena` projection folded from `collab/arena-state` events. */
export interface ArenaProjection {
  /** Arena identifier. */
  readonly arenaId: string
  /** Current Arena lifecycle status. */
  readonly status: ArenaStatus
  /** Contestants in request order. */
  readonly contestants: ReadonlyArray<{
    /** Session running the contestant. */
    readonly sessionId: SessionId
    /** Harness running the contestant. */
    readonly harnessId: HarnessId
    /** Model id used by the contestant. */
    readonly model: string
    /** Worktree lane holding the contestant's checkout. */
    readonly laneId: string
    /** Latest verification status when one has been recorded. */
    readonly verifyStatus?: ArenaVerifyStatus
  }>
  /** Winning contestant session after `pickWinner`. */
  readonly winnerSessionId?: SessionId
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Arena contest creation, verification progress, judging, and winner record. */
    'collab/arena-state': {
      arenaId: string
      prompt: string
      baseCommit: string
      verifyCommand?: string
      contestants: Array<{
        sessionId: SessionId
        harnessId: HarnessId
        model: string
        laneId: string
        verifyStatus?: 'pending' | 'pass' | 'fail'
      }>
      winnerSessionId?: SessionId
      /** Optional lifecycle status; absence keeps the running/completed default. */
      status?: 'running' | 'reviewing' | 'completed'
    }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Active Arena contest folded from `collab/arena-state` events, or null before one starts. */
    arena: ArenaProjection | null
  }
}
