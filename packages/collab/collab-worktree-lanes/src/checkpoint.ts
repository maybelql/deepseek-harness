/**
 * Hidden Git ref turn checkpoints.
 *
 * A checkpoint snapshots the complete worktree working tree into a commit
 * object built with a temporary index, then stores that commit under
 * `refs/dsh/checkpoints/<sessionId>/turn-<N>`. The checked-out branch and
 * `HEAD` never move, so user branches never receive WIP commits.
 */

import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { CheckpointRecord } from './types.ts'

const executeFile = promisify(execFile)

/** Prefix under which every hidden checkpoint ref lives. */
export const CHECKPOINT_REF_PREFIX = 'refs/dsh/checkpoints/'

/** Input options for {@link captureCheckpoint}. */
export interface CaptureCheckpointOptions {
  /** Worktree checkout whose working tree is snapshotted. */
  readonly worktreePath: string
  /** Session id embedded in the hidden ref path. */
  readonly sessionId: string
  /** Turn number embedded in the hidden ref path. */
  readonly turn: number
  /** Lane id recorded in the checkpoint commit message and result. */
  readonly laneId?: string
  /** Baseline commit used for statistics and as the snapshot commit parent; defaults to HEAD. */
  readonly baseCommit?: string
  /** Optional commit message override. */
  readonly message?: string
}

/** Positional options after `(worktreePath, sessionId, turn)`. */
export type CaptureCheckpointExtra = Pick<CaptureCheckpointOptions, 'laneId' | 'baseCommit' | 'message'>

const CLEARED_GIT_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
] as const

function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const cleared = new Set<string>(CLEARED_GIT_ENV)
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !cleared.has(key)),
  )
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? 'DSH Checkpoint',
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? 'dsh-checkpoint@localhost',
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? 'DSH Checkpoint',
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? 'dsh-checkpoint@localhost',
    ...extra,
  }
}

async function git(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Promise<string> {
  const result = await executeFile('git', ['-C', cwd, ...args], {
    env: gitEnv(env),
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  })
  return result.stdout
}

function validateSessionId(sessionId: string): void {
  if (sessionId.length === 0 || sessionId.includes('/') || sessionId.includes('\\')
    || sessionId.includes('..') || !/^[A-Za-z0-9._-]+$/u.test(sessionId)) {
    throw new Error(`invalid checkpoint session id: ${JSON.stringify(sessionId)}`)
  }
}

function validateTurn(turn: number): void {
  if (!Number.isSafeInteger(turn) || turn < 0) {
    throw new Error(`invalid checkpoint turn: ${String(turn)}`)
  }
}

/**
 * Build the hidden ref name for a Session turn.
 * @param sessionId - validated session id.
 * @param turn - non-negative turn number.
 * @returns `refs/dsh/checkpoints/<sessionId>/turn-<turn>`.
 */
export function checkpointRefName(sessionId: string, turn: number): string {
  validateSessionId(sessionId)
  validateTurn(turn)
  return `${CHECKPOINT_REF_PREFIX}${sessionId}/turn-${turn}`
}

/**
 * Dependency directories and nested worktree pools must stay out of hidden
 * snapshots even when a fixture checkout does not ignore them. The temporary
 * exclude file is passed through Git config so `git add -A` skips them without
 * being told to add an ignored path explicitly.
 */
const SNAPSHOT_EXCLUDE_CONTENT = 'node_modules\n.venv\nvenv\n.agents/worktrees\n'

async function withTemporaryIndex<T>(body: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-checkpoint-'))
  const indexFile = join(directory, 'index')
  const excludeFile = join(directory, 'exclude').replaceAll('\\', '/')
  try {
    await writeFile(excludeFile, SNAPSHOT_EXCLUDE_CONTENT)
    return await body({
      GIT_INDEX_FILE: indexFile,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.excludesFile',
      GIT_CONFIG_VALUE_0: excludeFile,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/** Snapshot the worktree working tree into a tree object using a temporary index. */
async function snapshotTree(worktreePath: string): Promise<string> {
  return await withTemporaryIndex(async (env) => {
    await git(worktreePath, ['read-tree', '--empty'], env)
    await git(worktreePath, ['add', '-A', '--', '.'], env)
    return (await git(worktreePath, ['write-tree'], env)).trim()
  })
}

async function readNumstat(
  repoRoot: string,
  from: string,
  to: string,
): Promise<{ filesChanged: number; insertions: number; deletions: number }> {
  const output = await git(repoRoot, ['diff', '--numstat', '--no-renames', from, to])
  let filesChanged = 0
  let insertions = 0
  let deletions = 0
  for (const line of output.split(/\r?\n/u)) {
    if (line.length === 0) continue
    const [added, removed] = line.split('\t')
    filesChanged++
    if (added !== undefined && added !== '-') insertions += Number.parseInt(added, 10)
    if (removed !== undefined && removed !== '-') deletions += Number.parseInt(removed, 10)
  }
  return { filesChanged, insertions, deletions }
}

async function readCommitMessage(repoRoot: string, commitSha: string): Promise<string> {
  try {
    return await git(repoRoot, ['show', '-s', '--format=%B', commitSha])
  } catch {
    return ''
  }
}

function parseLaneId(message: string): string | undefined {
  for (const line of message.split(/\r?\n/u)) {
    if (line.startsWith('Lane: ')) {
      const value = line.slice('Lane: '.length).trim()
      return value.length > 0 ? value : undefined
    }
  }
  return undefined
}

function parseCaptureArguments(
  target: string | CaptureCheckpointOptions,
  sessionIdOrOptions?: string | Omit<CaptureCheckpointOptions, 'worktreePath'>,
  turn?: number,
  extraOrLaneId?: string | CaptureCheckpointExtra,
  baseCommit?: string,
): CaptureCheckpointOptions {
  if (typeof target === 'object') return target
  if (typeof sessionIdOrOptions === 'object') {
    return { worktreePath: target, ...sessionIdOrOptions }
  }
  const sessionId = sessionIdOrOptions
  if (typeof sessionId !== 'string' || turn === undefined) {
    throw new Error('captureCheckpoint requires a worktree path, session id, and turn')
  }
  if (typeof extraOrLaneId === 'object') {
    return { worktreePath: target, sessionId, turn, ...extraOrLaneId }
  }
  if (typeof extraOrLaneId === 'string') {
    // A bare 40-hex argument is more likely the base commit; anything else is a lane id.
    if (/^[0-9a-f]{40}$/iu.test(extraOrLaneId) && baseCommit === undefined) {
      return { worktreePath: target, sessionId, turn, baseCommit: extraOrLaneId }
    }
    const withLane = { worktreePath: target, sessionId, turn, laneId: extraOrLaneId }
    return baseCommit === undefined ? withLane : { ...withLane, baseCommit }
  }
  return baseCommit === undefined
    ? { worktreePath: target, sessionId, turn }
    : { worktreePath: target, sessionId, turn, baseCommit }
}

/**
 * Capture the worktree working tree as a hidden Git ref checkpoint.
 * @param options - worktree, session, turn, and optional lane/baseline details.
 * @returns the created checkpoint record with diff statistics relative to the baseline.
 */
export function captureCheckpoint(options: CaptureCheckpointOptions): Promise<CheckpointRecord>
export function captureCheckpoint(
  worktreePath: string,
  options: Omit<CaptureCheckpointOptions, 'worktreePath'>,
): Promise<CheckpointRecord>
export function captureCheckpoint(
  worktreePath: string,
  sessionId: string,
  turn: number,
  options?: CaptureCheckpointExtra,
): Promise<CheckpointRecord>
export function captureCheckpoint(
  worktreePath: string,
  sessionId: string,
  turn: number,
  laneId: string,
  baseCommit?: string,
): Promise<CheckpointRecord>
export async function captureCheckpoint(
  target: string | CaptureCheckpointOptions,
  sessionIdOrOptions?: string | Omit<CaptureCheckpointOptions, 'worktreePath'>,
  turn?: number,
  extraOrLaneId?: string | CaptureCheckpointExtra,
  baseCommit?: string,
): Promise<CheckpointRecord> {
  const options = parseCaptureArguments(target, sessionIdOrOptions, turn, extraOrLaneId, baseCommit)
  const { worktreePath, sessionId } = options
  validateSessionId(sessionId)
  validateTurn(options.turn)
  const refName = checkpointRefName(sessionId, options.turn)
  const base = options.baseCommit ?? (await git(worktreePath, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'])).trim()
  const treeSha = await snapshotTree(worktreePath)
  const message = options.message
    ?? `dsh checkpoint turn ${options.turn}${options.laneId !== undefined ? ` (${options.laneId})` : ''}\n\nSession: ${sessionId}\nLane: ${options.laneId ?? ''}\nTurn: ${options.turn}\n`
  const commitSha = (await git(worktreePath, ['commit-tree', treeSha, '-p', base, '-m', message])).trim()
  await git(worktreePath, ['update-ref', refName, commitSha])
  const stats = await readNumstat(worktreePath, base, commitSha)
  return {
    ...(options.laneId !== undefined ? { laneId: options.laneId } : {}),
    turn: options.turn,
    refName,
    commitSha,
    filesChanged: stats.filesChanged,
    insertions: stats.insertions,
    deletions: stats.deletions,
  }
}

async function removeFileAndPruneParents(worktreePath: string, relativePath: string): Promise<void> {
  const root = resolve(worktreePath)
  const target = resolve(root, relativePath)
  const rel = relative(root, target)
  if (rel.length === 0 || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return
  await rm(target, { force: true })
  let parent = dirname(target)
  while (parent !== root && parent.startsWith(`${root}${sep}`)) {
    try {
      await rm(parent, { recursive: false })
    } catch {
      break
    }
    parent = dirname(parent)
  }
}

/**
 * Restore a worktree's working tree (and index) to an earlier hidden checkpoint
 * without moving `HEAD` or the checked-out branch. Files created after the
 * checkpoint are removed; ignored directories such as shared `node_modules`
 * remain untouched.
 * @param worktreePath - worktree checkout to restore.
 * @param refName - hidden checkpoint ref or commit to restore from.
 */
export async function restoreCheckpoint(worktreePath: string, refName: string): Promise<void> {
  const commitSha = (await git(worktreePath, ['rev-parse', '--verify', '--end-of-options', `${refName}^{commit}`])).trim()
  const targetTree = (await git(worktreePath, ['rev-parse', '--verify', '--end-of-options', `${commitSha}^{tree}`])).trim()
  const currentTree = await snapshotTree(worktreePath)
  const extraOutput = await git(worktreePath, [
    'diff', '--name-only', '-z', '--no-renames', '--diff-filter=A', targetTree, currentTree,
  ])
  const extraPaths = extraOutput.split('\0').filter(path => path.length > 0)
  await git(worktreePath, ['read-tree', '--reset', '-u', commitSha])
  for (const path of extraPaths) await removeFileAndPruneParents(worktreePath, path)
}

/**
 * List hidden checkpoints stored for one Session, ordered by turn.
 * @param repoRoot - repository root or any worktree of it.
 * @param sessionId - Session id whose checkpoint refs are listed.
 * @returns checkpoint records with stats relative to each checkpoint's baseline.
 */
export async function listCheckpoints(repoRoot: string, sessionId: string): Promise<CheckpointRecord[]> {
  validateSessionId(sessionId)
  const prefix = `${CHECKPOINT_REF_PREFIX}${sessionId}/`
  const output = await git(repoRoot, ['for-each-ref', '--format=%(refname)%00%(objectname)', prefix])
  const records: CheckpointRecord[] = []
  for (const line of output.split(/\r?\n/u)) {
    if (line.length === 0) continue
    const [refName, commitSha] = line.split('\0')
    if (refName === undefined || commitSha === undefined) continue
    const match = /^refs\/dsh\/checkpoints\/[^/]+\/turn-(\d+)$/u.exec(refName)
    if (match === null) continue
    const turn = Number.parseInt(match[1] ?? '', 10)
    if (!Number.isSafeInteger(turn)) continue
    const message = await readCommitMessage(repoRoot, commitSha)
    const laneId = parseLaneId(message)
    let stats = { filesChanged: 0, insertions: 0, deletions: 0 }
    try {
      await git(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${commitSha}^`])
      stats = await readNumstat(repoRoot, `${commitSha}^`, commitSha)
    } catch {
      // A checkpoint commit without a parent has no baseline diff.
    }
    records.push({
      ...(laneId !== undefined ? { laneId } : {}),
      turn,
      refName,
      commitSha,
      filesChanged: stats.filesChanged,
      insertions: stats.insertions,
      deletions: stats.deletions,
    })
  }
  records.sort((left, right) => left.turn - right.turn)
  return records
}

/**
 * Delete every hidden checkpoint ref stored for one Session.
 * @param repoRoot - repository root or any worktree of it.
 * @param sessionId - Session id whose checkpoint refs are deleted.
 * @returns the number of deleted refs.
 */
export async function cleanupCheckpoints(repoRoot: string, sessionId: string): Promise<number> {
  validateSessionId(sessionId)
  const prefix = `${CHECKPOINT_REF_PREFIX}${sessionId}/`
  const output = await git(repoRoot, ['for-each-ref', '--format=%(refname)', prefix])
  let removed = 0
  for (const refName of output.split(/\r?\n/u)) {
    if (refName.length === 0) continue
    await git(repoRoot, ['update-ref', '-d', refName])
    removed++
  }
  return removed
}
