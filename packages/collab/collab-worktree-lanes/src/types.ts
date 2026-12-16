/**
 * Public types for worktree lanes, their dependency-sharing results, and the
 * session events and client projection this package contributes.
 */

import type { Session } from '@deepseek-ai/dsh-session'

/** One isolated Git worktree lane bound to an agent session. */
export interface WorktreeLane {
  /** Stable lane identifier used by the service, session events, and worktree path. */
  readonly laneId: string
  /** Canonical root of the repository that owns the lane's worktree. */
  readonly repositoryRoot: string
  /** Canonical absolute path of the lane's Git worktree checkout. */
  readonly worktreePath: string
  /** Branch checked out in the lane's worktree, for example `dsh/team/<lane-slug>`. */
  readonly branch: string
  /** Branch the lane branched from. */
  readonly baseBranch: string
  /** Commit the lane branched from. */
  readonly baseCommit: string
  /** Dependency directories shared from the source checkout, for example `node_modules`. */
  readonly sharedDeps: string[]
  /** Whether the lane may write changes. */
  readonly access: 'write' | 'read-only'
  /** Session id bound to the lane when one was supplied at creation. */
  readonly sessionId?: string
}

/** Options accepted when creating a new isolated worktree lane. */
export interface CreateLaneOptions {
  /** Repository root (or any checkout inside it) whose Git repository owns the lane. */
  readonly repoRoot?: string
  /** Alias of {@link repoRoot}. */
  readonly repositoryRoot?: string
  /** Alias of {@link repoRoot} for callers that pass a working directory. */
  readonly cwd?: string
  /** Alias of {@link repoRoot}. */
  readonly root?: string
  /** Stable lane identifier; defaults to the slug. */
  readonly laneId?: string
  /** Alias of {@link laneId}. */
  readonly id?: string
  /** Directory and branch slug inside `.agents/worktrees/<slug>`; defaults to laneId or a generated name. */
  readonly slug?: string
  /** Alias of {@link slug}. */
  readonly name?: string
  /** Alias of {@link slug}. */
  readonly laneSlug?: string
  /** Branch mode segment in `dsh/<mode>/<slug>`; defaults to `team`. */
  readonly mode?: string
  /** Explicit branch name; defaults to `dsh/<mode>/<slug>`. */
  readonly branch?: string
  /** Branch reported as the lane baseline; defaults to the repository's current branch. */
  readonly baseBranch?: string
  /** Local revision to branch from; defaults to the resolved base branch or HEAD. */
  readonly baseRef?: string
  /** Explicit base commit; overrides {@link baseRef} when supplied. */
  readonly baseCommit?: string
  /** Dependency directory names to share; defaults to `.dsh-collab.json` sharedDeps or the built-in list. */
  readonly sharedDeps?: readonly string[]
  /** Optional command run in the new worktree after checkout and dependency sharing. */
  readonly postCreateCommand?: string
  /** Whether the lane is writable; defaults to `write`. */
  readonly access?: 'write' | 'read-only'
  /** Session bound to the lane; receives `worktree/lane-bound` when appended. */
  readonly session?: Session
  /** Session id bound to the lane when no Session object is supplied. */
  readonly sessionId?: string
}

/** One hidden Git ref checkpoint captured for a lane turn. */
export interface CheckpointRecord {
  /** Lane the checkpoint belongs to, when known from the capture request. */
  readonly laneId?: string
  /** One-based or non-negative turn number supplied by the caller. */
  readonly turn: number
  /** Hidden Git ref holding the checkpoint commit. */
  readonly refName: string
  /** Commit object stored under {@link refName}. */
  readonly commitSha: string
  /** Number of files changed relative to the lane baseline. */
  readonly filesChanged: number
  /** Total inserted lines relative to the lane baseline. */
  readonly insertions: number
  /** Total deleted lines relative to the lane baseline. */
  readonly deletions: number
  /** Baseline commit the checkpoint diff is measured against, when known. */
  readonly baseCommit?: string
}

/** Outcome of sharing or unsharing one dependency directory for a worktree. */
export interface DependencyShareResult {
  /** Dependency directory name relative to the worktree, for example `node_modules`. */
  readonly depName: string
  /** Worktree root the dependency belongs to. */
  readonly worktreePath: string
  /** Absolute path of the dependency entry inside the worktree. */
  readonly linkPath: string
  /** Absolute source dependency path the link points to, when linked. */
  readonly sourcePath?: string
  /** Whether the worktree dependency is currently shared with the source checkout. */
  readonly shared: boolean
  /** How the dependency is realized after the operation. */
  readonly kind: 'junction' | 'symlink' | 'directory' | 'missing' | 'skipped'
  /** Human-readable explanation when sharing or unsharing was skipped. */
  readonly reason?: string
}

/** Options accepted when removing a lane and its checkout. */
export interface RemoveLaneOptions {
  /** Force removal of a dirty worktree with `git worktree remove --force`. */
  readonly force?: boolean
  /** Delete the lane branch after removing the worktree; defaults to true. */
  readonly deleteBranch?: boolean
  /** Keep the lane branch after removing the worktree; alias of `deleteBranch: false`. */
  readonly keepBranch?: boolean
  /** Delete hidden checkpoint refs bound to the lane's session; defaults to true. */
  readonly cleanupCheckpoints?: boolean
}

/** Client-visible state of the lane bound to a Session. */
export interface WorktreeLaneProjection {
  /** Lane identifier. */
  readonly laneId: string
  /** Lane branch name. */
  readonly branch: string
  /** Branch the lane branched from. */
  readonly baseBranch: string
  /** Absolute worktree checkout directory. */
  readonly worktreePath: string
  /** Whether the lane may write changes. */
  readonly access: 'write' | 'read-only'
  /** Commit of the latest captured hidden checkpoint. */
  readonly latestCheckpointSha?: string
  /** Review workflow status; M2 keeps `coding` until review events arrive in M3. */
  readonly reviewStatus: 'coding' | 'ready' | 'changes-requested' | 'approved' | 'merged'
  /** Latest review verdict when a review has been submitted. */
  readonly latestReview?: {
    readonly verdict: string
    readonly summary: string
    readonly reviewerKind: 'human' | 'agent'
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** A Session was bound to an isolated Git worktree lane. */
    'worktree/lane-bound': {
      laneId: string
      repositoryRoot: string
      worktreePath: string
      branch: string
      baseBranch: string
      baseCommit: string
      sharedDeps: string[]
      access: 'write' | 'read-only'
    }
    /** A hidden Git ref checkpoint captured the lane working tree at the end of a turn. */
    'worktree/checkpoint': {
      laneId: string
      turn: number
      refName: string
      commitSha: string
      filesChanged: number
      insertions: number
      deletions: number
    }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** The Git worktree lane bound to the Session, or null before one is bound. */
    worktreeLane: WorktreeLaneProjection | null
  }
}
