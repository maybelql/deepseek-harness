/**
 * `WorktreeLaneService`: creates isolated Git worktree lanes, shares
 * dependency directories (NTFS junctions on Windows), captures hidden Git ref
 * turn checkpoints, restores them, and cleans lanes up without polluting user
 * branches.
 */

import { exec, execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import {
  captureCheckpoint as captureHiddenCheckpoint,
  cleanupCheckpoints,
  listCheckpoints,
  checkpointRefName,
  restoreCheckpoint as restoreHiddenCheckpoint,
} from './checkpoint.ts'
import {
  shareDependencies,
  resolveSharedDeps,
  readCollabConfig,
  unshareDependency as unshareWorktreeDependency,
  removeDependencyLink,
} from './junction.ts'
import { inspectWorktreeStorage, reclaimWorktreeStorage } from './maintenance.ts'
import { worktreeLaneProjectionDefinition } from './projection.ts'
import type { WorktreeLaneProjectionState } from './projection.ts'
import type {
  CheckpointRecord,
  CreateLaneOptions,
  DependencyShareResult,
  ReclaimStorageOptions,
  ReclaimStorageResult,
  RemoveLaneOptions,
  WorktreeLane,
  WorktreeStorageReport,
} from './types.ts'

export type * from './types.ts'
export {
  captureCheckpoint,
  checkpointRefName,
  cleanupCheckpoints,
  listCheckpoints,
  restoreCheckpoint,
  CHECKPOINT_REF_PREFIX,
  type CaptureCheckpointOptions,
  type CaptureCheckpointExtra,
} from './checkpoint.ts'
export {
  DEFAULT_SHARED_DEPS,
  DEPENDENCY_LOCKFILES,
  dependencyPath,
  lockfilesMatch,
  readCollabConfig,
  removeDependencyLink,
  resolveSharedDeps,
  shareDependencies,
  shareDependency,
  unshareDependency,
  validateDepName,
  type CollabConfig,
} from './junction.ts'
export { worktreeLaneProjection, worktreeLaneProjectionDefinition, type WorktreeLaneProjectionState } from './projection.ts'
export {
  inspectWorktreeStorage,
  reclaimWorktreeStorage,
  type InspectWorktreeStorageOptions,
} from './maintenance.ts'

const executeFile = promisify(execFile)
const executeShell = promisify(exec)

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Isolated worktree lanes with shared dependencies and hidden checkpoints. */
    worktreeLanes: WorktreeLaneService
  }
}

/** Error thrown for invalid lane operations. */
export class WorktreeLaneError extends Error {
  readonly code: string

  constructor(message: string, code = 'WORKTREE_LANE_ERROR') {
    super(message)
    this.name = 'WorktreeLaneError'
    this.code = code
  }
}

interface StoredLane {
  readonly lane: WorktreeLane
  session?: Session
  sessionId?: string
}

const CLEARED_GIT_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
] as const

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const cleared = new Set<string>(CLEARED_GIT_ENV)
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !cleared.has(key)),
  )
  env.GIT_TERMINAL_PROMPT = '0'
  const result = await executeFile('git', ['-C', cwd, ...args], {
    env,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  })
  return result.stdout
}

async function tryGit(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return (await git(cwd, args)).trim()
  } catch {
    return undefined
  }
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

function validateSlug(value: string, label: string): string {
  if (!SLUG.test(value) || value.includes('..')) {
    throw new WorktreeLaneError(`invalid ${label}: ${JSON.stringify(value)}`, 'WORKTREE_LANE_INVALID_ARGUMENT')
  }
  return value
}

function generatedSlug(): string {
  return `lane-${randomBytes(4).toString('hex')}`
}

/**
 * Cordis service owning worktree lanes. Mount it to provide `ctx.worktreeLanes`.
 * When `sessionProjections` is available it also registers the `worktreeLane`
 * projection unit.
 */
export class WorktreeLaneService extends Service {
  private readonly lanes = new Map<string, StoredLane>()

  constructor(ctx: Context) {
    super(ctx, 'worktreeLanes')
  }

  protected async [Service.init](): Promise<void> {
    const binding = this.ctx.inject(['sessionProjections'], async (scope) => {
      const handle: ProjectionHandle<WorktreeLaneProjectionState> =
        await scope.sessionProjections.register(worktreeLaneProjectionDefinition)
      return () => { void handle.dispose() }
    })
    if (this.ctx.get('sessionProjections') !== undefined) await binding
  }

  /**
   * Create an isolated Git worktree lane under `<repoRoot>/.agents/worktrees/<slug>`,
   * create branch `dsh/<mode>/<slug>`, share eligible dependency directories,
   * bind an optional Session through a `worktree/lane-bound` event, and return
   * the lane.
   * @param options - repository root, lane identity, baseline, dependency sharing, and optional Session.
   * @returns the created lane descriptor.
   */
  async createLane(options: CreateLaneOptions): Promise<WorktreeLane> {
    const rootInput = options.repositoryRoot ?? options.repoRoot ?? options.cwd ?? options.root
    if (rootInput === undefined) {
      throw new WorktreeLaneError('createLane requires repositoryRoot (or repoRoot)', 'WORKTREE_LANE_INVALID_ARGUMENT')
    }
    const requestedRoot = await realpath(resolve(rootInput))
    const topLevel = await tryGit(requestedRoot, ['rev-parse', '--show-toplevel'])
    if (topLevel === undefined) {
      throw new WorktreeLaneError(`not a Git repository: ${requestedRoot}`, 'WORKTREE_LANE_NOT_GIT')
    }
    const repositoryRoot = await realpath(resolve(topLevel))
    const currentBranch = await tryGit(repositoryRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const baseBranch = options.baseBranch ?? currentBranch ?? 'HEAD'
    const baseRevision = options.baseCommit ?? options.baseRef ?? options.baseBranch ?? 'HEAD'
    const resolvedBase = await tryGit(repositoryRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRevision}^{commit}`])
    if (resolvedBase === undefined) {
      throw new WorktreeLaneError(`cannot resolve base revision ${JSON.stringify(baseRevision)}`, 'WORKTREE_LANE_INVALID_ARGUMENT')
    }
    const baseCommit = resolvedBase
    const slug = validateSlug(
      options.slug ?? options.name ?? options.laneSlug ?? options.laneId ?? options.id ?? generatedSlug(),
      'lane slug',
    )
    const laneId = options.laneId ?? options.id ?? slug
    const mode = validateSlug(options.mode ?? 'team', 'lane mode')
    const branch = options.branch ?? `dsh/${mode}/${slug}`
    if (this.lanes.has(laneId)) {
      throw new WorktreeLaneError(`worktree lane already exists: ${laneId}`, 'WORKTREE_LANE_ALREADY_EXISTS')
    }
    const access = options.access ?? 'write'
    const session = options.session
    const sessionId = session?.id ?? options.sessionId
    const pool = join(repositoryRoot, '.agents', 'worktrees')
    await mkdir(pool, { recursive: true })
    try {
      await writeFile(join(pool, '.gitignore'), '*\n', { flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const worktreePath = join(pool, slug)
    await git(repositoryRoot, ['worktree', 'add', '-b', branch, worktreePath, baseCommit])
    const config = await readCollabConfig(repositoryRoot)
    const deps = options.sharedDeps !== undefined
      ? await resolveSharedDeps(repositoryRoot, options.sharedDeps)
      : await resolveSharedDeps(repositoryRoot)
    const shareResults = await shareDependencies(worktreePath, repositoryRoot, deps)
    const sharedDeps = shareResults.filter(result => result.shared).map(result => result.depName)
    const postCreateCommand = options.postCreateCommand ?? config.postCreateCommand
    if (postCreateCommand !== undefined) {
      await executeShell(postCreateCommand, { cwd: worktreePath, windowsHide: true })
    }
    const lane: WorktreeLane = {
      laneId,
      repositoryRoot,
      worktreePath,
      branch,
      baseBranch,
      baseCommit,
      sharedDeps,
      access,
      ...(sessionId !== undefined ? { sessionId } : {}),
    }
    this.lanes.set(laneId, { lane, ...(session !== undefined ? { session } : {}), ...(sessionId !== undefined ? { sessionId } : {}) })
    if (session !== undefined) {
      session.append('worktree/lane-bound', {
        laneId,
        repositoryRoot,
        worktreePath,
        branch,
        baseBranch,
        baseCommit,
        sharedDeps: [...sharedDeps],
        access,
      })
    }
    return lane
  }

  /**
   * Capture the lane worktree as a hidden Git ref checkpoint for one turn and
   * append a `worktree/checkpoint` event when a Session is available.
   * @param laneId - lane to snapshot.
   * @param turn - turn number used in the hidden ref name.
   * @param session - Session receiving the checkpoint event; defaults to the lane's bound Session.
   * @returns the checkpoint record.
   */
  async captureCheckpoint(laneId: string, turn: number, session?: Session): Promise<CheckpointRecord> {
    const stored = this.requireLane(laneId)
    const targetSession = session ?? stored.session
    const sessionId = targetSession?.id ?? stored.sessionId ?? stored.lane.laneId
    if (targetSession !== undefined) {
      stored.session = targetSession
      stored.sessionId = targetSession.id
    } else if (stored.sessionId === undefined) {
      stored.sessionId = sessionId
    }
    const record = await captureHiddenCheckpoint({
      worktreePath: stored.lane.worktreePath,
      sessionId,
      turn,
      laneId,
      baseCommit: stored.lane.baseCommit,
    })
    if (targetSession !== undefined) {
      targetSession.append('worktree/checkpoint', {
        laneId: stored.lane.laneId,
        turn: record.turn,
        refName: record.refName,
        commitSha: record.commitSha,
        filesChanged: record.filesChanged,
        insertions: record.insertions,
        deletions: record.deletions,
      })
    }
    return record
  }

  /**
   * Restore a lane worktree to the hidden checkpoint captured for one turn.
   * @param laneId - lane whose worktree is restored.
   * @param turn - turn number of the checkpoint.
   */
  async restoreCheckpoint(laneId: string, turn: number): Promise<void> {
    const stored = this.requireLane(laneId)
    const sessionId = stored.sessionId ?? stored.session?.id ?? stored.lane.laneId
    const refName = checkpointRefName(sessionId, turn)
    await restoreHiddenCheckpoint(stored.lane.worktreePath, refName)
  }

  /**
   * List hidden checkpoint records stored for a Session.
   * @param repoRoot - repository root or any worktree of it.
   * @param sessionId - Session id whose checkpoints are listed.
   * @returns checkpoint records ordered by turn.
   */
  async listCheckpoints(repoRoot: string, sessionId: string): Promise<CheckpointRecord[]> {
    return await listCheckpoints(repoRoot, sessionId)
  }

  /**
   * Remove a lane: unlink shared dependency junctions, remove the Git worktree,
   * delete its branch by default, and clean its hidden checkpoints.
   * @param laneId - lane to remove.
   * @param options - force and cleanup switches.
   */
  async removeLane(laneId: string, options: RemoveLaneOptions = {}): Promise<void> {
    const stored = this.requireLane(laneId)
    const { lane } = stored
    for (const depName of [...lane.sharedDeps]) {
      await removeDependencyLink(lane.worktreePath, depName)
    }
    try {
      await git(lane.repositoryRoot, ['worktree', 'remove', lane.worktreePath])
    } catch (error) {
      if (options.force === false) throw error
      await git(lane.repositoryRoot, ['worktree', 'remove', '--force', lane.worktreePath])
    }
    const deleteBranch = options.keepBranch === true ? false : options.deleteBranch !== false
    if (deleteBranch) {
      await git(lane.repositoryRoot, ['branch', '-D', lane.branch])
    }
    if (options.cleanupCheckpoints !== false) {
      const sessionId = stored.sessionId ?? stored.session?.id
      if (sessionId !== undefined) await cleanupCheckpoints(lane.repositoryRoot, sessionId)
    }
    this.lanes.delete(laneId)
  }

  /**
   * Look up a lane by id.
   * @param laneId - lane identifier.
   * @returns the lane descriptor, or undefined when not tracked.
   */
  getLane(laneId: string): WorktreeLane | undefined {
    return this.lanes.get(laneId)?.lane
  }

  /**
   * Look up the Session bound to a lane when one was supplied at creation.
   * @param laneId - lane identifier.
   * @returns the bound Session, or undefined when none is stored.
   */
  getLaneSession(laneId: string): Session | undefined {
    return this.lanes.get(laneId)?.session
  }

  /**
   * List all lanes tracked by this service.
   * @returns lane descriptors in insertion order.
   */
  listLanes(): WorktreeLane[] {
    return [...this.lanes.values()].map(stored => stored.lane)
  }

  /**
   * Unshare one dependency directory from a lane's worktree, replacing the
   * junction/symlink with an independent empty directory and leaving the source
   * dependency untouched.
   * @param laneId - lane owning the worktree.
   * @param depName - dependency directory name, for example `node_modules`.
   * @returns the resulting dependency state.
   */
  async unshareDependency(laneId: string, depName: string): Promise<DependencyShareResult> {
    const stored = this.requireLane(laneId)
    const result = await unshareWorktreeDependency(stored.lane.worktreePath, depName)
    if (!result.shared) {
      const index = stored.lane.sharedDeps.indexOf(depName)
      if (index >= 0) stored.lane.sharedDeps.splice(index, 1)
    }
    return result
  }

  /**
   * Inspect worktree storage for a repository. Lanes tracked by this service
   * are reported as active.
   * @param repoRoot - repository root or checkout whose worktree pool is inspected.
   * @returns the worktree storage report.
   */
  async inspectStorage(repoRoot: string): Promise<WorktreeStorageReport> {
    return await inspectWorktreeStorage(repoRoot, { activeLanePaths: this.activeLanePaths() })
  }

  /**
   * Reclaim orphaned worktree storage. Defaults to a dry run and protects lanes
   * tracked by this service in addition to caller-supplied active paths.
   * @param repoRoot - repository root whose worktree storage is reclaimed.
   * @param options - dry-run, age threshold, and additional active path protection.
   * @returns removal and skip details.
   */
  async reclaimStorage(
    repoRoot: string,
    options: ReclaimStorageOptions = {},
  ): Promise<ReclaimStorageResult> {
    const activeLanePaths = new Set<string>(options.activeLanePaths ?? [])
    for (const path of this.activeLanePaths()) activeLanePaths.add(path)
    return await reclaimWorktreeStorage(repoRoot, { ...options, activeLanePaths })
  }

  private activeLanePaths(): Set<string> {
    const paths = new Set<string>()
    for (const stored of this.lanes.values()) paths.add(stored.lane.worktreePath)
    return paths
  }

  private requireLane(laneId: string): StoredLane {
    const stored = this.lanes.get(laneId)
    if (stored === undefined) {
      throw new WorktreeLaneError(`worktree lane not found: ${laneId}`, 'WORKTREE_LANE_NOT_FOUND')
    }
    return stored
  }
}

export default WorktreeLaneService
