/**
 * Hidden-ref Git turn checkpoints and safe working-tree rewind.
 *
 * Checkpoints are built from a temporary index and a temporary excludes file,
 * then stored as commit objects under `refs/dsh/checkpoints/<sessionId>/`.
 * `HEAD`, user branches, and the repository index are never modified.
 */

import { execFile } from 'node:child_process'
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { RewindResult, TurnCheckpointInfo } from './types.ts'

/** Directory names excluded from every checkpoint snapshot. */
export const CHECKPOINT_EXCLUDE_PATTERNS = [
  'node_modules/',
  '.venv/',
  'venv/',
  '.dsh/worktrees/',
  '.agents/worktrees/',
] as const

const CHECKPOINT_EXCLUDES_CONTENT = `${CHECKPOINT_EXCLUDE_PATTERNS.join('\n')}\n`

const CHECKPOINT_IDENTITY_NAME = 'DSH Session Rewind'
const CHECKPOINT_IDENTITY_EMAIL = 'dsh-session-rewind@localhost'

/** Environment selectors that must not leak from an enclosing Git process. */
const GIT_SCRUBBED_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_ATTR_SOURCE',
])

/** Arguments placed before every Git subcommand: no pager, no optional locks, no hooks or fsmonitor. */
const GIT_BASE_ARGS = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
] as const

/** Settled output and exit status of one Git command. */
export interface GitCommandResult {
  /** Standard output decoded as UTF-8. */
  stdout: string
  /** Standard error decoded as UTF-8. */
  stderr: string
  /** Process exit status. */
  exitCode: number
}

/** Options for {@link runGit}. */
export interface GitRunOptions {
  /** Command-local environment merged after Git selectors are scrubbed. */
  env?: NodeJS.ProcessEnv
  /** Exit codes returned to the caller; any other status throws. Defaults to `[0]`. */
  allowedExitCodes?: readonly number[]
  /** Maximum captured output bytes per stream. */
  maxBuffer?: number
  /** Additional `-c key=value` configuration arguments. */
  config?: Readonly<Record<string, string>>
}

/** A Git command exited with a status the caller did not allow. */
export class GitCommandError extends Error {
  /** Exit status reported by Git. */
  readonly exitCode: number
  /** Captured standard error. */
  readonly stderr: string
  /** Captured standard output. */
  readonly stdout: string

  /**
   * @param args - Git arguments after the shared prefix.
   * @param exitCode - nonzero exit status.
   * @param stderr - captured standard error.
   * @param stdout - captured standard output.
   */
  constructor(args: readonly string[], exitCode: number, stderr: string, stdout: string) {
    const detail = stderr.trim() || stdout.trim() || 'no output'
    super(`git ${args.join(' ')} failed (exit ${exitCode}): ${detail}`)
    this.name = 'GitCommandError'
    this.exitCode = exitCode
    this.stderr = stderr
    this.stdout = stdout
  }
}

/** Build a Git environment with inherited repository and configuration selectors removed. */
function buildGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (GIT_SCRUBBED_ENV_KEYS.has(key) || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) continue
    env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  env.LC_ALL = 'C'
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

/** Run an argv without a shell and resolve nonzero exits as data. */
function execGit(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  maxBuffer: number,
): Promise<GitCommandResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('git', [...args], { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer }, (error, stdout, stderr) => {
      const out = typeof stdout === 'string' ? stdout : String(stdout)
      const err = typeof stderr === 'string' ? stderr : String(stderr)
      if (error === null) {
        resolvePromise({ stdout: out, stderr: err, exitCode: 0 })
        return
      }
      const code = (error as { code?: unknown }).code
      if (typeof code === 'number') {
        resolvePromise({ stdout: out, stderr: err, exitCode: code })
        return
      }
      rejectPromise(error)
    })
  })
}

/**
 * Run one Git command in `cwd` with inherited repository selectors scrubbed.
 * @param cwd - working directory for the command.
 * @param args - Git subcommand and its arguments.
 * @param options - environment, configuration, allowed statuses, and output bound.
 * @returns stdout, stderr, and exit status.
 * @throws {GitCommandError} when the exit status is not allowed.
 */
export async function runGit(cwd: string, args: readonly string[], options: GitRunOptions = {}): Promise<GitCommandResult> {
  const configArgs: string[] = []
  if (options.config !== undefined) {
    for (const [key, value] of Object.entries(options.config)) configArgs.push('-c', `${key}=${value}`)
  }
  const fullArgs = [...GIT_BASE_ARGS, ...configArgs, ...args]
  const env = buildGitEnv(options.env)
  let result: GitCommandResult
  try {
    result = await execGit(fullArgs, cwd, env, options.maxBuffer ?? 64 * 1024 * 1024)
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`git ${args.join(' ')} could not run in ${cwd}: ${message}`, { cause: error })
  }
  const allowed = options.allowedExitCodes ?? [0]
  if (!allowed.includes(result.exitCode)) throw new GitCommandError(args, result.exitCode, result.stderr, result.stdout)
  return result
}

/** Resolve the top-level working tree directory enclosing `cwd`. */
export async function gitRepoRoot(cwd: string): Promise<string> {
  const result = await runGit(cwd, ['rev-parse', '--show-toplevel'])
  const root = result.stdout.trim()
  if (root.length === 0) throw new Error(`No Git repository root found for ${cwd}.`)
  return root
}

/** Restrict a session id to a safe single Git ref component. */
function safeRefSegment(sessionId: string): string {
  const sanitized = sessionId.trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '')
  if (sanitized.length === 0 || sanitized.endsWith('.lock')) return 'session'
  return sanitized
}

/** Hidden ref prefix that owns a session's checkpoints. */
export function checkpointRefPrefix(sessionId: string): string {
  return `refs/dsh/checkpoints/${safeRefSegment(sessionId)}`
}

/** Validate a non-negative integer turn number. */
function validateTurn(turn: number): void {
  if (!Number.isSafeInteger(turn) || turn < 0) throw new RangeError(`turn must be a non-negative integer, got ${String(turn)}`)
}

/** Hidden ref name of a session's turn checkpoint. */
export function turnCheckpointRef(sessionId: string, turn: number): string {
  validateTurn(turn)
  return `${checkpointRefPrefix(sessionId)}/turn-${turn}`
}

/** Convert a host path to the forward-slash spelling Git configuration expects. */
function toGitPath(path: string): string {
  return path.replace(/\\/g, '/')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Format a timestamp at Git's one-second commit resolution. */
function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

interface WorktreeIndexContext {
  readonly excludesFile: string
  readonly env: NodeJS.ProcessEnv
}

/** Create a scratch excludes file and temporary index for one snapshot operation. */
async function withWorktreeIndex<T>(work: (context: WorktreeIndexContext) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-session-rewind-'))
  try {
    const indexFile = join(scratch, 'index')
    const excludesFile = join(scratch, 'excludes')
    await writeFile(excludesFile, CHECKPOINT_EXCLUDES_CONTENT, 'utf8')
    return await work({ excludesFile, env: { GIT_INDEX_FILE: indexFile } })
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
  }
}

/** Stage the non-excluded working tree into a private index and write its tree object. */
async function snapshotWorktreeTree(root: string): Promise<string> {
  return await withWorktreeIndex(async ({ excludesFile, env }) => {
    await runGit(root, ['add', '--all', '--ignore-errors'], {
      env,
      config: { 'core.excludesFile': toGitPath(excludesFile) },
      allowedExitCodes: [0, 1],
    })
    const tree = await runGit(root, ['write-tree'], { env })
    const treeSha = tree.stdout.trim()
    if (treeSha.length === 0) throw new Error('git write-tree returned no tree.')
    return treeSha
  })
}

/** Create a commit object for `treeSha` with deterministic checkpoint identity. */
async function commitTree(root: string, treeSha: string, message: string, timestamp: string): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    GIT_AUTHOR_NAME: CHECKPOINT_IDENTITY_NAME,
    GIT_AUTHOR_EMAIL: CHECKPOINT_IDENTITY_EMAIL,
    GIT_COMMITTER_NAME: CHECKPOINT_IDENTITY_NAME,
    GIT_COMMITTER_EMAIL: CHECKPOINT_IDENTITY_EMAIL,
    GIT_AUTHOR_DATE: timestamp,
    GIT_COMMITTER_DATE: timestamp,
  }
  const result = await runGit(root, ['commit-tree', treeSha, '-m', message], { env })
  const commitSha = result.stdout.trim()
  if (commitSha.length === 0) throw new Error('git commit-tree returned no commit.')
  return commitSha
}

/** Snapshot the working tree and wrap it in a parentless commit object. */
async function createWorktreeCommit(
  root: string,
  message: string,
  timestamp: string,
): Promise<{ commitSha: string; treeSha: string }> {
  const treeSha = await snapshotWorktreeTree(root)
  const commitSha = await commitTree(root, treeSha, message, timestamp)
  return { commitSha, treeSha }
}

interface CheckpointRefEntry {
  readonly refName: string
  readonly turn: number
  readonly commitSha: string
  readonly createdAt: string
  readonly message: string
}

/** Read and parse a session's turn checkpoint refs in ascending turn order. */
async function listCheckpointRefs(root: string, sessionId: string): Promise<CheckpointRefEntry[]> {
  const prefix = checkpointRefPrefix(sessionId)
  const result = await runGit(root, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(creatordate:raw)%00%(subject)',
    prefix,
  ])
  const pattern = new RegExp(`^${escapeRegExp(prefix)}/turn-(\\d+)$`)
  const entries: CheckpointRefEntry[] = []
  for (const rawLine of result.stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.length === 0) continue
    const fields = line.split('\0')
    const refName = fields[0]
    const commitSha = fields[1]
    const rawDate = fields[2]
    if (refName === undefined || commitSha === undefined || rawDate === undefined) continue
    const match = pattern.exec(refName)
    if (match === null) continue
    const turnText = match[1]
    if (turnText === undefined) continue
    const turn = Number.parseInt(turnText, 10)
    if (!Number.isSafeInteger(turn)) continue
    const rawSeconds = rawDate.trim().split(/\s+/)[0]
    const seconds = rawSeconds === undefined ? Number.NaN : Number.parseInt(rawSeconds, 10)
    const createdAt = Number.isSafeInteger(seconds) && seconds >= 0
      ? isoSeconds(new Date(seconds * 1000))
      : rawDate
    entries.push({
      refName,
      turn,
      commitSha,
      createdAt,
      message: fields.slice(3).join('\0'),
    })
  }
  entries.sort((left, right) => left.turn - right.turn || left.refName.localeCompare(right.refName))
  return entries
}

/** Count paths that differ between two snapshot trees, or list a root commit's paths. */
async function countChangedFiles(
  root: string,
  previousCommitSha: string | undefined,
  commitSha: string,
): Promise<number> {
  if (previousCommitSha === undefined) {
    const result = await runGit(root, ['ls-tree', '-r', '-z', '--name-only', commitSha], {
      maxBuffer: 128 * 1024 * 1024,
    })
    return result.stdout.split('\0').filter(path => path.length > 0).length
  }
  const result = await runGit(root, [
    'diff-tree',
    '--no-commit-id',
    '--name-only',
    '-r',
    '-z',
    previousCommitSha,
    commitSha,
  ], { maxBuffer: 128 * 1024 * 1024 })
  return result.stdout.split('\0').filter(path => path.length > 0).length
}

/** Assemble checkpoint metadata in ascending turn order. */
async function listCheckpointsRaw(root: string, sessionId: string): Promise<TurnCheckpointInfo[]> {
  const entries = await listCheckpointRefs(root, sessionId)
  const checkpoints: TurnCheckpointInfo[] = []
  let previousCommitSha: string | undefined
  for (const entry of entries) {
    const filesChanged = await countChangedFiles(root, previousCommitSha, entry.commitSha)
    checkpoints.push({
      sessionId,
      turn: entry.turn,
      refName: entry.refName,
      commitSha: entry.commitSha,
      createdAt: entry.createdAt,
      message: entry.message,
      filesChanged,
    })
    previousCommitSha = entry.commitSha
  }
  return checkpoints
}

/** Options for {@link captureTurnCheckpoint}. */
export interface CaptureTurnCheckpointOptions {
  /** When set, prune the oldest turn checkpoints so at most this many remain. */
  maxCheckpointsPerSession?: number
}

/**
 * Capture the current working tree as a turn checkpoint without touching `HEAD`,
 * user branches, the repository index, or excluded directories.
 * @param cwd - working directory inside the target repository.
 * @param sessionId - session that owns the hidden checkpoint namespace.
 * @param turn - non-negative turn number.
 * @param message - optional commit message; defaults to `Turn <turn> checkpoint`.
 * @param options - optional per-session retention limit.
 * @returns metadata of the stored checkpoint.
 */
export async function captureTurnCheckpoint(
  cwd: string,
  sessionId: string,
  turn: number,
  message?: string,
  options: CaptureTurnCheckpointOptions = {},
): Promise<TurnCheckpointInfo> {
  validateTurn(turn)
  const max = options.maxCheckpointsPerSession
  if (max !== undefined && (!Number.isSafeInteger(max) || max < 1)) {
    throw new RangeError(`maxCheckpointsPerSession must be a positive integer, got ${String(max)}`)
  }
  const root = await gitRepoRoot(cwd)
  const refName = turnCheckpointRef(sessionId, turn)
  const timestamp = isoSeconds(new Date())
  const trimmed = message?.trim() ?? ''
  const commitMessage = trimmed.length > 0 ? trimmed : `Turn ${turn} checkpoint`
  const { commitSha } = await createWorktreeCommit(root, commitMessage, timestamp)
  const existing = await listCheckpointRefs(root, sessionId)
  const previous = [...existing].reverse().find(entry => entry.turn < turn)
  const filesChanged = await countChangedFiles(root, previous?.commitSha, commitSha)
  await runGit(root, ['update-ref', refName, commitSha])
  if (max !== undefined) {
    const all = await listCheckpointRefs(root, sessionId)
    const excess = all.length - max
    if (excess > 0) {
      for (const entry of all.slice(0, excess)) {
        await runGit(root, ['update-ref', '-d', entry.refName])
      }
    }
  }
  return {
    sessionId,
    turn,
    refName,
    commitSha,
    createdAt: timestamp,
    message: commitMessage,
    filesChanged,
  }
}

/**
 * List all turn checkpoints of a session in ascending turn order.
 * @param cwd - working directory inside the target repository.
 * @param sessionId - session whose hidden checkpoint refs are listed.
 * @returns checkpoint metadata sorted by turn ascending.
 */
export async function listTurnCheckpoints(cwd: string, sessionId: string): Promise<TurnCheckpointInfo[]> {
  const root = await gitRepoRoot(cwd)
  return await listCheckpointsRaw(root, sessionId)
}

async function resolveCommit(root: string, revision: string): Promise<string | undefined> {
  const result = await runGit(root, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`], {
    allowedExitCodes: [0, 1, 128],
  })
  if (result.exitCode !== 0) return undefined
  const sha = result.stdout.trim()
  return sha.length > 0 ? sha : undefined
}

async function resolveTree(root: string, revision: string): Promise<string> {
  const result = await runGit(root, ['rev-parse', '--verify', `${revision}^{tree}`])
  const treeSha = result.stdout.trim()
  if (treeSha.length === 0) throw new Error(`Could not resolve tree for ${revision}.`)
  return treeSha
}

async function listTreePaths(root: string, treeSha: string): Promise<string[]> {
  const result = await runGit(root, ['ls-tree', '-r', '-z', '--name-only', treeSha], {
    maxBuffer: 128 * 1024 * 1024,
  })
  return result.stdout.split('\0').filter(path => path.length > 0)
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function removeEmptyParents(start: string, root: string): Promise<void> {
  let current = start
  while (isWithinRoot(root, current)) {
    try {
      await rmdir(current)
    } catch {
      return
    }
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

async function removeWorkingTreePath(root: string, relativePath: string): Promise<void> {
  const rootResolved = resolve(root)
  const absolute = resolve(rootResolved, relativePath)
  if (!isWithinRoot(rootResolved, absolute)) {
    throw new Error(`Refusing to remove path outside repository root: ${relativePath}`)
  }
  await rm(absolute, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
  await removeEmptyParents(dirname(absolute), rootResolved)
}

/** Write every entry of `treeSha` into the working tree, forcing existing files to be replaced. */
async function restoreTreeToWorkingTree(root: string, treeSha: string): Promise<void> {
  await withWorktreeIndex(async ({ env }) => {
    await runGit(root, ['read-tree', treeSha], { env })
    await runGit(root, ['checkout-index', '--all', '--force'], { env })
  })
}

/** Options for {@link rewindWorkingTreeToTurn}. */
export interface RewindWorkingTreeOptions {
  /** Snapshot the current working tree to a pre-rewind backup ref first; defaults to true. */
  createSafetyBackup?: boolean
}

/**
 * Restore the working tree to a previously captured turn checkpoint while
 * leaving `HEAD`, user branches, the repository index, ignored files, and
 * excluded directories untouched.
 * @param cwd - working directory inside the target repository.
 * @param sessionId - session that owns the checkpoint refs.
 * @param turn - turn checkpoint to restore.
 * @param options - whether to snapshot the pre-rewind state first.
 * @returns structured rewind outcome, including the safety-backup ref when created.
 */
export async function rewindWorkingTreeToTurn(
  cwd: string,
  sessionId: string,
  turn: number,
  options: RewindWorkingTreeOptions = {},
): Promise<RewindResult> {
  const failure = (error: unknown): RewindResult => ({
    ok: false,
    sessionId,
    restoredTurn: turn,
    restoredCommitSha: '',
    error: error instanceof Error ? error.message : String(error),
  })
  try {
    validateTurn(turn)
    const root = await gitRepoRoot(cwd)
    const refName = turnCheckpointRef(sessionId, turn)
    const targetCommitSha = await resolveCommit(root, refName)
    if (targetCommitSha === undefined) {
      return {
        ok: false,
        sessionId,
        restoredTurn: turn,
        restoredCommitSha: '',
        error: `Checkpoint ${refName} does not exist.`,
      }
    }
    const targetTreeSha = await resolveTree(root, targetCommitSha)
    let currentTreeSha: string
    let backupRefName: string | undefined
    if (options.createSafetyBackup !== false) {
      const now = new Date()
      const timestamp = now.toISOString().replace(/[:.]/g, '-')
      backupRefName = `${checkpointRefPrefix(sessionId)}/pre-rewind-${timestamp}`
      const backup = await createWorktreeCommit(
        root,
        `Pre-rewind snapshot before restoring turn ${turn}`,
        isoSeconds(now),
      )
      await runGit(root, ['update-ref', backupRefName, backup.commitSha])
      currentTreeSha = backup.treeSha
    } else {
      currentTreeSha = await snapshotWorktreeTree(root)
    }
    const [currentPaths, targetPaths] = await Promise.all([
      listTreePaths(root, currentTreeSha),
      listTreePaths(root, targetTreeSha),
    ])
    const targetPathSet = new Set(targetPaths)
    const pathsToRemove = currentPaths.filter(path => !targetPathSet.has(path))
    for (const path of pathsToRemove) {
      await removeWorkingTreePath(root, path)
    }
    await restoreTreeToWorkingTree(root, targetTreeSha)
    return {
      ok: true,
      sessionId,
      restoredTurn: turn,
      restoredCommitSha: targetCommitSha,
      ...(backupRefName === undefined ? {} : { backupRefName }),
    }
  } catch (error: unknown) {
    return failure(error)
  }
}
