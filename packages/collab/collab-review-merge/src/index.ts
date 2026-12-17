/**
 * `WorktreeReviewService`: inspects worktree lane diffs, submits human or agent
 * reviews, starts read-only reviewer sessions, performs zero-side-effect
 * merge-tree prechecks, executes merge strategies, dispatches conflict
 * resolution to the bound worker, and restores hidden turn checkpoints.
 * @module @deepseek-ai/dsh-collab-review-merge
 */

import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-collab-worktree-lanes'
import type { WorktreeLane } from '@deepseek-ai/dsh-collab-worktree-lanes'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  executeMerge,
  readLaneDiff,
  resolveLaneHead,
  summarizeLane,
} from './git-merge.ts'
import type {
  DispatchConflictResolutionResult,
  LaneDiffSummary,
  MergeLaneRequest,
  MergeLaneResult,
  ReadDiffOptions,
  RequestModelReviewRequest,
  RequestModelReviewResult,
  SubmitReviewRequest,
  SubmitReviewResult,
} from './types.ts'

export type * from './types.ts'
export type { ExecuteMergeOptions, MergeTreePrecheck } from './git-merge.ts'
export {
  executeMerge,
  mergeTreePrecheck,
  precheckMerge,
  readLaneDiff,
  resolveLaneHead,
  summarizeLane,
} from './git-merge.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Worktree lane review, conflict precheck, and merge operations. */
    worktreeReview: WorktreeReviewService
  }
}

/** Error thrown for invalid review or merge operations. */
export class WorktreeReviewError extends Error {
  readonly code: string

  constructor(message: string, code = 'WORKTREE_REVIEW_ERROR') {
    super(message)
    this.name = 'WorktreeReviewError'
    this.code = code
  }
}

function formatLineRange(comment: { startLine: number; endLine?: number }): string {
  if (comment.endLine === undefined || comment.endLine === comment.startLine) {
    return String(comment.startLine)
  }
  return `${String(comment.startLine)}-${String(comment.endLine)}`
}

function buildReviewFixPrompt(
  lane: WorktreeLane,
  request: SubmitReviewRequest,
  comments: readonly { file: string; startLine: number; endLine?: number; body: string }[],
): string {
  const lines = [
    `Review requested changes for worktree lane "${lane.laneId}" (branch ${lane.branch} -> ${lane.baseBranch}).`,
    `Summary: ${request.summary}`,
  ]
  if (comments.length > 0) {
    lines.push('', 'Review comments:')
    for (const comment of comments) {
      lines.push(`- ${comment.file}:${formatLineRange(comment)}: ${comment.body}`)
    }
  }
  lines.push(
    '',
    `Fix the reported issues in the lane worktree at ${lane.worktreePath}, verify the changes, and leave them ready for another review.`,
  )
  return lines.join('\n')
}

function buildReviewerPrompt(lane: WorktreeLane, request: RequestModelReviewRequest): string {
  const lines = [
    `You are a read-only code reviewer for worktree lane "${lane.laneId}".`,
    `Worktree: ${lane.worktreePath}`,
    `Branch: ${lane.branch} (baseline: ${lane.baseBranch})`,
  ]
  if (request.focus !== undefined && request.focus.length > 0) {
    lines.push(`Focus: ${request.focus}`)
  }
  lines.push(
    '',
    `Inspect the lane diff against ${lane.baseBranch}, run read-only checks when useful, and submit a structured review for lane "${lane.laneId}" with a verdict, summary, and line comments. Do not modify files.`,
  )
  return lines.join('\n')
}

function buildConflictPrompt(lane: WorktreeLane): string {
  return [
    `Merge conflicts were detected between worktree lane "${lane.laneId}" (branch ${lane.branch}) and target branch "${lane.baseBranch}".`,
    `In the lane worktree at ${lane.worktreePath}, run \`git rebase ${lane.baseBranch}\`, resolve every conflict, verify the result, and leave the rebased changes ready for merge.`,
  ].join('\n')
}

/**
 * Cordis service owning worktree review and merge state. Mount it to provide
 * `ctx.worktreeReview`.
 */
export class WorktreeReviewService extends TypertRemoteService {
  static inject = ['worktreeLanes']

  private readonly reviewerHandles = new Map<SessionId, AgentHandle>()

  constructor(ctx: Context) {
    super(ctx, 'worktreeReview')
    this.ctx.effect(() => () => { this.disposeReviewers() }, 'worktreeReview.reviewers()')
  }

  /**
   * Inspect a lane's changed files and lossless mergeability.
   * @param laneId - lane identifier.
   * @returns diff statistics and merge-tree precheck result.
   */
  @Remote
  async inspectLane(laneId: string): Promise<LaneDiffSummary> {
    const lane = this.requireLane(laneId)
    return await summarizeLane(lane)
  }

  /**
   * Read a lane's unified diff, optionally filtered to one file or a hidden
   * checkpoint turn range.
   * @param laneId - lane identifier.
   * @param options - optional file filter and checkpoint turn range.
   * @returns standard unified diff text.
   */
  @Remote
  async readDiff(laneId: string, options?: ReadDiffOptions): Promise<string> {
    const lane = this.requireLane(laneId)
    return await readLaneDiff(lane, options)
  }

  /**
   * Record a review verdict in the bound Session and, for `request-changes`,
   * dispatch the review comments to the bound worker agent.
   * @param request - verdict, summary, optional line comments, and dispatch switch.
   * @returns review id and the dispatched worker message id when one was queued.
   */
  @Remote
  async submitReview(request: SubmitReviewRequest): Promise<SubmitReviewResult> {
    await Promise.resolve()
    const lane = this.requireLane(request.laneId)
    const session = this.boundSession(lane)
    if (session === undefined) {
      throw new WorktreeReviewError(`lane ${lane.laneId} has no bound session`, 'WORKTREE_REVIEW_NO_SESSION')
    }
    const reviewId = `review-${randomUUID()}`
    const comments = (request.comments ?? []).map(comment => ({
      file: comment.file,
      startLine: comment.startLine,
      ...(comment.endLine === undefined ? {} : { endLine: comment.endLine }),
      body: comment.body,
    }))
    session.append('collab/review-submitted', {
      reviewId,
      laneId: lane.laneId,
      reviewerKind: 'human',
      reviewerId: 'user',
      verdict: request.verdict,
      summary: request.summary,
      comments,
    })
    if (request.verdict !== 'request-changes' || request.autoDispatchFix === false) {
      return { reviewId }
    }
    const agent = this.boundAgent(lane)
    if (agent === undefined) {
      throw new WorktreeReviewError(
        `lane ${lane.laneId} has no bound worker agent to dispatch review fixes`,
        'WORKTREE_REVIEW_NO_WORKER',
      )
    }
    const message = createUserMessage({
      content: [{ type: 'text', text: buildReviewFixPrompt(lane, request, comments) }],
      source: { kind: 'user' },
    })
    agent.followup(message)
    return { reviewId, dispatchedMessageId: message.id }
  }

  /**
   * Start a read-only reviewer harness session in the lane worktree and send it
   * a review prompt.
   * @param request - lane, reviewer harness/model, and optional focus.
   * @returns the new reviewer Session id.
   */
  @Remote
  async requestModelReview(request: RequestModelReviewRequest): Promise<RequestModelReviewResult> {
    const lane = this.requireLane(request.laneId)
    const agents = this.ctx.get('agents')
    if (agents === undefined) {
      throw new WorktreeReviewError('agent registry is unavailable', 'WORKTREE_REVIEW_NO_AGENTS')
    }
    const reviewerSessionId = SessionId(`review-${randomUUID()}`)
    const handle = await agents.create({
      sessionId: reviewerSessionId,
      meta: { cwd: lane.worktreePath },
      agentOptions: {
        provider: `harness:${String(request.reviewerHarness)}`,
        model: request.reviewerModel ?? '@default',
      },
    })
    this.reviewerHandles.set(reviewerSessionId, handle)
    handle.agent.session.append('harness/permission-mode', { mode: 'read-only' })
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: buildReviewerPrompt(lane, request) }],
      source: { kind: 'user' },
    }))
    return { reviewerSessionId }
  }

  /**
   * Merge a lane into its target branch after the lossless conflict precheck,
   * optionally cleaning the worktree and deleting the lane branch.
   * @param request - lane, target branch, strategy, commit message, and cleanup switch.
   * @returns merge outcome or a typed conflicts/dirty-target refusal.
   */
  @Remote
  async mergeLane(request: MergeLaneRequest): Promise<MergeLaneResult> {
    const lane = this.requireLane(request.laneId)
    const session = this.boundSession(lane)
    const targetBranch = request.targetBranch ?? lane.baseBranch
    const sourceRef = await resolveLaneHead(lane)
    const result = await executeMerge({
      lane,
      sourceRef,
      targetBranch,
      strategy: request.strategy,
      ...(request.commitMessage === undefined ? {} : { commitMessage: request.commitMessage }),
    })
    if (!result.ok) return result
    let worktreeCleaned = false
    if (request.cleanupWorktree === true) {
      await this.ctx.worktreeLanes.removeLane(lane.laneId, { deleteBranch: true })
      worktreeCleaned = true
    }
    session?.append('collab/lane-merged', {
      laneId: lane.laneId,
      targetBranch,
      strategy: request.strategy,
      ...(result.commitSha === undefined ? {} : { mergeCommitSha: result.commitSha }),
      mergedBy: { kind: 'human' },
      worktreeCleaned,
    })
    return result
  }

  /**
   * Ask the lane's bound worker agent to rebase the worktree and resolve merge
   * conflicts against the target branch.
   * @param laneId - lane with conflicts.
   * @returns the dispatched worker message id.
   */
  @Remote
  async dispatchConflictResolution(laneId: string): Promise<DispatchConflictResolutionResult> {
    await Promise.resolve()
    const lane = this.requireLane(laneId)
    const agent = this.boundAgent(lane)
    if (agent === undefined) {
      throw new WorktreeReviewError(
        `lane ${lane.laneId} has no bound worker agent to resolve conflicts`,
        'WORKTREE_REVIEW_NO_WORKER',
      )
    }
    const message = createUserMessage({
      content: [{ type: 'text', text: buildConflictPrompt(lane) }],
      source: { kind: 'user' },
    })
    agent.followup(message)
    return { messageId: message.id }
  }

  /**
   * Restore a lane worktree to the hidden checkpoint captured for one turn.
   * @param laneId - lane whose worktree is restored.
   * @param turn - checkpoint turn number.
   */
  @Remote
  async restoreCheckpoint(laneId: string, turn: number): Promise<void> {
    await this.ctx.worktreeLanes.restoreCheckpoint(laneId, turn)
  }

  private requireLane(laneId: string): WorktreeLane {
    const lane = this.ctx.worktreeLanes.getLane(laneId)
    if (lane === undefined) {
      throw new WorktreeReviewError(`worktree lane not found: ${laneId}`, 'WORKTREE_LANE_NOT_FOUND')
    }
    return lane
  }

  private boundSession(lane: WorktreeLane): Session | undefined {
    const stored = this.ctx.worktreeLanes.getLaneSession(lane.laneId)
    if (stored !== undefined) return stored
    if (lane.sessionId === undefined) return undefined
    const sessionId = SessionId(lane.sessionId)
    const agent = this.ctx.get('agents')?.get(sessionId)
    if (agent !== undefined) return agent.session
    return this.ctx.get('sessions')?.get(sessionId)
  }

  private boundAgent(lane: WorktreeLane): Agent | undefined {
    const sessionId = lane.sessionId ?? this.boundSession(lane)?.id
    if (sessionId === undefined) return undefined
    return this.ctx.get('agents')?.get(SessionId(sessionId))
  }

  private disposeReviewers(): void {
    for (const handle of this.reviewerHandles.values()) {
      void handle.dispose().catch(() => undefined)
    }
    this.reviewerHandles.clear()
  }
}

export default WorktreeReviewService
