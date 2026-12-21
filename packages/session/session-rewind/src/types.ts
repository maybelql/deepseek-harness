/**
 * Public checkpoint, rewind, worktree, configuration, and Remote wire types
 * for {@link @deepseek-ai/dsh-session-rewind}.
 */

/** One hidden-ref Git checkpoint captured for a session turn. */
export interface TurnCheckpointInfo {
  /** Session that owns the checkpoint ref. */
  sessionId: string
  /** Zero-based turn number the checkpoint represents. */
  turn: number
  /** Full hidden ref name, `refs/dsh/checkpoints/<sessionId>/turn-<N>`. */
  refName: string
  /** Commit object id stored at {@link refName}. */
  commitSha: string
  /** ISO-8601 creation timestamp recorded on the checkpoint commit. */
  createdAt: string
  /** Human-readable message recorded on the checkpoint commit. */
  message: string
  /** Number of files that differ from the preceding turn checkpoint. */
  filesChanged: number
}

/** Outcome of rewinding the working tree to a turn checkpoint. */
export interface RewindResult {
  /** Whether the working tree was restored. */
  ok: boolean
  /** Session whose checkpoint was restored. */
  sessionId: string
  /** Requested turn number. */
  restoredTurn: number
  /** Commit object id of the restored checkpoint, or empty on failure. */
  restoredCommitSha: string
  /** Hidden safety-backup ref capturing the pre-rewind state, when created. */
  backupRefName?: string
  /** Failure description when {@link ok} is false. */
  error?: string
}

/** A managed Git worktree created for a session. */
export interface ManagedWorktreeInfo {
  /** Safe short name of the worktree. */
  name: string
  /** Absolute path of the worktree checkout. */
  path: string
  /** Branch checked out by the worktree. */
  branch: string
  /** Branch or revision the worktree branched from. */
  baseBranch: string
  /** ISO-8601 creation timestamp. */
  createdAt: string
}

/** Outcome of creating and entering a managed Git worktree. */
export interface EnterWorktreeResult {
  /** Whether the worktree was created. */
  ok: boolean
  /** Created worktree metadata on success. */
  worktree?: ManagedWorktreeInfo
  /** Failure description when {@link ok} is false. */
  error?: string
}

/** Outcome of leaving a managed Git worktree. */
export interface ExitWorktreeResult {
  /** Whether the requested exit action completed. */
  ok: boolean
  /** Requested exit action. */
  action: 'keep' | 'remove'
  /** Whether the worktree checkout was actually removed. */
  removed: boolean
  /** Whether the worktree had uncommitted changes when inspected. */
  hasUncommittedChanges: boolean
  /** Failure description when {@link ok} is false. */
  error?: string
}

/** Configuration for the session rewind service. */
export interface SessionRewindConfig {
  /** Whether checkpoint capture, rewind, and worktree entry are enabled. */
  enabled: boolean
  /** Repository-relative directory that holds managed worktrees. */
  worktreesSubdir: string
  /** Maximum number of turn checkpoints retained per session. */
  maxCheckpointsPerSession: number
}

/** Request to list turn checkpoints for a session. */
export interface ListCheckpointsRequest {
  /** Working directory inside the target Git repository. */
  cwd: string
  /** Session whose hidden checkpoint refs are listed. */
  sessionId: string
}

/** Response carrying a session's turn checkpoints in ascending turn order. */
export interface ListCheckpointsResponse {
  /** Whether the listing succeeded. */
  ok: boolean
  /** Checkpoints ordered by turn ascending; empty on failure. */
  checkpoints: TurnCheckpointInfo[]
  /** Failure description when {@link ok} is false. */
  error?: string
}

/** Request to capture a turn checkpoint. */
export interface CaptureCheckpointRequest {
  /** Working directory inside the target Git repository. */
  cwd: string
  /** Session that owns the checkpoint ref. */
  sessionId: string
  /** Turn number to capture. */
  turn: number
  /** Optional commit message for the checkpoint. */
  message?: string
}

/** Response for a captured turn checkpoint. */
export interface CaptureCheckpointResponse {
  /** Whether the checkpoint was captured. */
  ok: boolean
  /** Metadata of the captured checkpoint on success. */
  checkpoint?: TurnCheckpointInfo
  /** Failure description when {@link ok} is false. */
  error?: string
}

/** Request to restore the working tree to a turn checkpoint. */
export interface RewindToTurnRequest {
  /** Working directory inside the target Git repository. */
  cwd: string
  /** Session that owns the checkpoint ref. */
  sessionId: string
  /** Turn number to restore. */
  turn: number
  /** Capture the current state to a pre-rewind backup ref first; defaults to true. */
  createSafetyBackup?: boolean
}

/** Response for a working-tree rewind. */
export interface RewindToTurnResponse extends RewindResult {}

/** Request to create and enter a managed Git worktree. */
export interface EnterWorktreeRequest {
  /** Root of the Git repository to branch the worktree from. */
  repoRoot: string
  /** Optional short name; omission generates one. */
  name?: string
  /** Optional branch name; defaults to `dsh/wt/<name>`. */
  branch?: string
  /** Optional repository-relative worktree directory; defaults to the service configuration. */
  worktreesSubdir?: string
}

/** Response for entering a managed Git worktree. */
export interface EnterWorktreeResponse extends EnterWorktreeResult {}

/** Request to leave a managed Git worktree. */
export interface ExitWorktreeRequest {
  /** Root of the Git repository that owns the worktree. */
  repoRoot: string
  /** Path of the managed worktree to leave. */
  worktreePath: string
  /** Leave the worktree in place or remove it. */
  action: 'keep' | 'remove'
  /** Allow removing a worktree that has uncommitted changes. */
  discardChanges?: boolean
}

/** Response for leaving a managed Git worktree. */
export interface ExitWorktreeResponse extends ExitWorktreeResult {}
