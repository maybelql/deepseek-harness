/**
 * Public contracts of the worktree review and merge service, including the
 * `collab/review-submitted` and `collab/lane-merged` Session events it records.
 * @module @deepseek-ai/dsh-collab-review-merge/types
 */

import type { HarnessId } from '@deepseek-ai/dsh-harness-registry/types'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Merge strategies supported by `WorktreeReviewService.mergeLane`. */
export type MergeStrategy = 'squash' | 'merge-no-ff' | 'ff-only' | 'cherry-pick' | 'apply-staged'

/** Outcome a reviewer submits for a lane. */
export type ReviewVerdict = 'approve' | 'request-changes' | 'comment'

/** One file changed on a lane, with its line statistics. */
export interface LaneDiffFile {
  /** Repository-relative path of the changed file. */
  readonly path: string
  /** Change classification derived from Git's name-status output. */
  readonly status: 'added' | 'modified' | 'deleted' | 'renamed'
  /** Lines inserted by the change. */
  readonly insertions: number
  /** Lines deleted by the change. */
  readonly deletions: number
}

/** Diff statistics and lossless mergeability summary for a worktree lane. */
export interface LaneDiffSummary {
  /** Lane identifier. */
  readonly laneId: string
  /** Branch checked out by the lane. */
  readonly branch: string
  /** Branch the lane is measured against and merged into by default. */
  readonly baseBranch: string
  /** Result of the zero-side-effect merge-tree precheck. */
  readonly mergeability: 'clean' | 'conflicts' | 'no-changes'
  /** Paths Git reported as conflicting when `mergeability` is `conflicts`. */
  readonly conflictFiles: readonly string[]
  /** Changed files with line statistics relative to the lane baseline. */
  readonly files: ReadonlyArray<LaneDiffFile>
}

/** Options accepted when reading a lane's unified diff. */
export interface ReadDiffOptions {
  /** Restrict the diff to one repository-relative path. */
  readonly file?: string
  /** Starting hidden checkpoint turn; omitted starts from the lane baseline. */
  readonly fromTurn?: number
  /** Ending hidden checkpoint turn; omitted ends at the lane head. */
  readonly toTurn?: number
}

/** One review comment anchored to a changed file line or range. */
export interface LineComment {
  /** Repository-relative file path. */
  readonly file: string
  /** One-based line number the comment starts at. */
  readonly startLine: number
  /** Optional one-based inclusive end line for a multi-line comment. */
  readonly endLine?: number
  /** Review comment text. */
  readonly body: string
}

/** Request submitted by a human reviewer or an agent through the review tool. */
export interface SubmitReviewRequest {
  /** Lane under review. */
  readonly laneId: string
  /** Reviewer verdict. */
  readonly verdict: ReviewVerdict
  /** Human-readable review summary. */
  readonly summary: string
  /** Optional line-level comments. */
  readonly comments?: LineComment[]
  /** Whether `request-changes` should dispatch the review to the bound worker; defaults to true. */
  readonly autoDispatchFix?: boolean
}

/** Result returned after a review is recorded. */
export interface SubmitReviewResult {
  /** Generated review identifier recorded in the Session event. */
  readonly reviewId: string
  /** Message id queued on the bound worker when a fix turn was dispatched. */
  readonly dispatchedMessageId?: MessageId
}

/** Request to start a read-only reviewer harness session for a lane. */
export interface RequestModelReviewRequest {
  /** Lane to review. */
  readonly laneId: string
  /** Harness that drives the reviewer session. */
  readonly reviewerHarness: HarnessId
  /** Optional model id for the reviewer; harness default when omitted. */
  readonly reviewerModel?: string
  /** Optional review focus passed to the reviewer prompt. */
  readonly focus?: string
}

/** Result returned after starting a reviewer session. */
export interface RequestModelReviewResult {
  /** Session id of the reviewer session. */
  readonly reviewerSessionId: SessionId
}

/** Request to merge a lane into its target branch. */
export interface MergeLaneRequest {
  /** Lane to merge. */
  readonly laneId: string
  /** Target branch; defaults to the lane's `baseBranch`. */
  readonly targetBranch?: string
  /** Merge strategy to execute after the conflict precheck. */
  readonly strategy: MergeStrategy
  /** Commit message used by commit-producing strategies. */
  readonly commitMessage?: string
  /** Remove the lane worktree and branch after a successful merge. */
  readonly cleanupWorktree?: boolean
}

/** Result of a merge attempt; conflicts and dirty targets leave the working tree untouched. */
export type MergeLaneResult =
  | { readonly ok: true; readonly commitSha?: string }
  | { readonly ok: false; readonly reason: 'conflicts' | 'dirty-target'; readonly conflictFiles?: string[] }

/** Result returned after dispatching conflict resolution to a lane's worker. */
export interface DispatchConflictResolutionResult {
  /** Message id queued on the bound worker agent. */
  readonly messageId: MessageId
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** A human reviewer or reviewer agent submitted a verdict for a worktree lane. */
    'collab/review-submitted': {
      reviewId: string
      laneId: string
      reviewerKind: 'human' | 'agent'
      reviewerId: string
      reviewerHarness?: HarnessId
      verdict: 'approve' | 'request-changes' | 'comment'
      summary: string
      comments: Array<{
        file: string
        startLine: number
        endLine?: number
        body: string
      }>
    }
    /** A worktree lane was merged or applied to its target branch. */
    'collab/lane-merged': {
      laneId: string
      targetBranch: string
      strategy: 'squash' | 'merge-no-ff' | 'ff-only' | 'cherry-pick' | 'apply-staged'
      mergeCommitSha?: string
      mergedBy: { kind: 'human' } | { kind: 'agent'; sessionId: SessionId; harnessId: HarnessId }
      worktreeCleaned: boolean
    }
  }
}
