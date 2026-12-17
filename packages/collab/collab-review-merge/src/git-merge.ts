/**
 * Git operations behind worktree review: lossless `merge-tree` conflict
 * prechecks, diff statistics and unified diff reads (including hidden
 * checkpoint ranges), and the merge strategies applied once a precheck passes.
 */

import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorktreeLane } from '@deepseek-ai/dsh-collab-worktree-lanes'
import type { LaneDiffFile, LaneDiffSummary, MergeLaneResult, MergeStrategy, ReadDiffOptions } from './types.ts'

const CLEARED_GIT_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
] as const

const SNAPSHOT_EXCLUDE_CONTENT = 'node_modules\n.venv\nvenv\n.agents/worktrees\n'

interface GitResult {
  readonly stdout: string
  readonly stderr: string
  readonly code: number
}

function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const cleared = new Set<string>(CLEARED_GIT_ENV)
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !cleared.has(key)),
  )
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  }
}

function runGit(cwd: string, args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<GitResult> {
  return new Promise((resolvePromise, reject) => {
    execFile('git', ['-C', cwd, ...args], {
      env: gitEnv(extraEnv),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const code = (error as { code?: number | string } | null)?.code
      if (error !== null && typeof code !== 'number') {
        reject(error instanceof Error ? error : new Error('git execution failed'))
        return
      }
      const exitCode = typeof code === 'number' ? code : error === null ? 0 : 1
      resolvePromise({ stdout, stderr, code: exitCode })
    })
  })
}

async function git(cwd: string, args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  const result = await runGit(cwd, args, extraEnv)
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    throw new Error(`git ${args.join(' ')} failed (${String(result.code)}): ${detail}`)
  }
  return result.stdout
}

/** One lane's lossless merge-tree precheck result. */
export interface MergeTreePrecheck {
  /** Whether the merge is clean, conflicting, or produces no tree change. */
  readonly mergeability: 'clean' | 'conflicts' | 'no-changes'
  /** Conflicted paths when `mergeability` is `conflicts`. */
  readonly conflictFiles: readonly string[]
  /** Tree object id produced by `git merge-tree --write-tree`, when available. */
  readonly treeSha?: string
}

/** Input for {@link executeMerge}. */
export interface ExecuteMergeOptions {
  /** Lane being merged. */
  readonly lane: WorktreeLane
  /** Resolved source ref or snapshot commit holding the lane's changes. */
  readonly sourceRef: string
  /** Branch to merge into. */
  readonly targetBranch: string
  /** Strategy to execute after the precheck. */
  readonly strategy: MergeStrategy
  /** Optional commit message override for commit-producing strategies. */
  readonly commitMessage?: string
}

function isSafeTurn(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function assertTurn(value: number, label: string): void {
  if (!isSafeTurn(value)) {
    throw new Error(`invalid ${label}: ${String(value)}`)
  }
}

/**
 * Run the zero-side-effect `git merge-tree --write-tree` precheck.
 * @param repoRoot - repository whose object database holds both refs.
 * @param targetRef - target branch or commit.
 * @param sourceRef - lane branch, commit, or snapshot commit.
 * @returns mergeability, conflict paths, and merged tree object id.
 */
export async function precheckMerge(
  repoRoot: string,
  targetRef: string,
  sourceRef: string,
): Promise<MergeTreePrecheck> {
  const result = await runGit(repoRoot, ['merge-tree', '--write-tree', '--name-only', targetRef, sourceRef])
  if (result.code === 0) {
    const treeSha = result.stdout.split(/\r?\n/u)[0]?.trim()
    const targetTree = (await git(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${targetRef}^{tree}`])).trim()
    const mergeability = treeSha !== undefined && treeSha === targetTree ? 'no-changes' : 'clean'
    return typeof treeSha === 'string' && treeSha.length > 0
      ? { mergeability, conflictFiles: [], treeSha }
      : { mergeability, conflictFiles: [] }
  }
  if (result.code === 1) {
    const lines = result.stdout.split(/\r?\n/u)
    const treeSha = lines[0]?.trim()
    const conflictFiles: string[] = []
    for (const line of lines.slice(1)) {
      if (line.length === 0) break
      conflictFiles.push(line)
    }
    return typeof treeSha === 'string' && treeSha.length > 0
      ? { mergeability: 'conflicts', conflictFiles, treeSha }
      : { mergeability: 'conflicts', conflictFiles }
  }
  const detail = result.stderr.trim() || result.stdout.trim()
  throw new Error(`git merge-tree failed for ${targetRef} and ${sourceRef} (${String(result.code)}): ${detail}`)
}

/** Alias spelling out the Git operation for callers that prefer it. */
export const mergeTreePrecheck = precheckMerge

async function snapshotWorktreeCommit(worktreePath: string, branch: string, laneId: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-review-'))
  try {
    const indexFile = join(directory, 'index')
    const excludeFile = join(directory, 'exclude').replaceAll('\\', '/')
    await writeFile(excludeFile, SNAPSHOT_EXCLUDE_CONTENT)
    const env: NodeJS.ProcessEnv = {
      GIT_INDEX_FILE: indexFile,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.excludesFile',
      GIT_CONFIG_VALUE_0: excludeFile,
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? 'DSH Review',
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? 'dsh-review@localhost',
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? 'DSH Review',
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? 'dsh-review@localhost',
    }
    await git(worktreePath, ['read-tree', '--empty'], env)
    await git(worktreePath, ['add', '-A', '--', '.'], env)
    const treeSha = (await git(worktreePath, ['write-tree'], env)).trim()
    const message = `dsh review snapshot (${laneId})`
    return (await git(worktreePath, ['commit-tree', treeSha, '-p', branch, '-m', message], env)).trim()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/**
 * Resolve the lane head used by review and merge: the lane branch when the
 * worktree is clean, otherwise a dangling snapshot commit of the working tree.
 * @param lane - lane whose head to resolve.
 * @returns branch name or snapshot commit id.
 */
export async function resolveLaneHead(lane: WorktreeLane): Promise<string> {
  const status = await git(lane.worktreePath, ['status', '--porcelain'])
  if (status.trim().length === 0) return lane.branch
  return await snapshotWorktreeCommit(lane.worktreePath, lane.branch, lane.laneId)
}

type DiffStatus = LaneDiffFile['status']

function mapStatusLetter(letter: string): DiffStatus {
  if (letter === 'A') return 'added'
  if (letter === 'D') return 'deleted'
  if (letter === 'R') return 'renamed'
  return 'modified'
}

function parseNameStatus(output: string): Map<string, DiffStatus> {
  const statuses = new Map<string, DiffStatus>()
  const tokens = output.split('\0')
  let index = 0
  while (index < tokens.length) {
    const code = tokens[index]
    index += 1
    if (code === undefined || code.length === 0) continue
    const letter = code[0] ?? 'M'
    if (letter === 'R' || letter === 'C') {
      index += 1
      const nextPath = tokens[index]
      index += 1
      if (nextPath !== undefined && nextPath.length > 0) {
        statuses.set(nextPath, letter === 'R' ? 'renamed' : 'added')
      }
      continue
    }
    const path = tokens[index]
    index += 1
    if (path !== undefined && path.length > 0) statuses.set(path, mapStatusLetter(letter))
  }
  return statuses
}

function parseNumstat(output: string): Array<{ path: string; insertions: number; deletions: number }> {
  const entries: Array<{ path: string; insertions: number; deletions: number }> = []
  const tokens = output.split('\0')
  let index = 0
  while (index < tokens.length) {
    const header = tokens[index]
    index += 1
    if (header === undefined || header.length === 0) continue
    const parts = header.split('\t')
    const addedRaw = parts[0] ?? '0'
    const deletedRaw = parts[1] ?? '0'
    let path = parts[2] ?? ''
    if (path.length === 0) {
      index += 1
      path = tokens[index] ?? ''
      index += 1
    }
    if (path.length === 0) continue
    entries.push({
      path,
      insertions: addedRaw === '-' ? 0 : Number.parseInt(addedRaw, 10),
      deletions: deletedRaw === '-' ? 0 : Number.parseInt(deletedRaw, 10),
    })
  }
  return entries
}

function diffRangeArgs(fromRef: string, toRef: string, threeDot: boolean): string[] {
  return threeDot ? [`${fromRef}...${toRef}`] : [fromRef, toRef]
}

async function readDiffFiles(
  repoRoot: string,
  fromRef: string,
  toRef: string,
  threeDot: boolean,
): Promise<LaneDiffFile[]> {
  const range = diffRangeArgs(fromRef, toRef, threeDot)
  const numstat = await git(repoRoot, ['diff', '--numstat', '-z', '--find-renames', ...range])
  const nameStatus = await git(repoRoot, ['diff', '--name-status', '-z', '--find-renames', ...range])
  const statuses = parseNameStatus(nameStatus)
  return parseNumstat(numstat).map(entry => ({
    path: entry.path,
    status: statuses.get(entry.path) ?? 'modified',
    insertions: entry.insertions,
    deletions: entry.deletions,
  }))
}

/**
 * Build the diff statistics and mergeability summary for a lane.
 * @param lane - lane to inspect.
 * @param headRef - optional pre-resolved lane head.
 * @returns the lane summary returned by `inspectLane`.
 */
export async function summarizeLane(
  lane: WorktreeLane,
  headRef?: string,
): Promise<LaneDiffSummary> {
  const head = headRef ?? await resolveLaneHead(lane)
  const precheck = await precheckMerge(lane.repositoryRoot, lane.baseBranch, head)
  const mergeBase = (await git(lane.repositoryRoot, ['merge-base', lane.baseBranch, head])).trim()
  const files = await readDiffFiles(lane.repositoryRoot, mergeBase, head, false)
  return {
    laneId: lane.laneId,
    branch: lane.branch,
    baseBranch: lane.baseBranch,
    mergeability: precheck.mergeability,
    conflictFiles: precheck.conflictFiles,
    files,
  }
}

async function resolveCheckpointRef(
  repoRoot: string,
  lane: WorktreeLane,
  turn: number,
): Promise<string> {
  const sessionIds = new Set<string>()
  if (lane.sessionId !== undefined) sessionIds.add(lane.sessionId)
  sessionIds.add(lane.laneId)
  for (const sessionId of sessionIds) {
    if (!/^[A-Za-z0-9._-]+$/u.test(sessionId)) continue
    const refName = `refs/dsh/checkpoints/${sessionId}/turn-${turn}`
    const result = await runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${refName}^{commit}`])
    if (result.code === 0) return result.stdout.trim()
  }
  const listed = await runGit(repoRoot, ['for-each-ref', '--format=%(refname)', 'refs/dsh/checkpoints/'])
  if (listed.code === 0) {
    const refs = listed.stdout.split(/\r?\n/u).filter(ref => ref.endsWith(`/turn-${turn}`))
    for (const ref of refs) {
      const message = await runGit(repoRoot, ['show', '-s', '--format=%B', ref])
      if (message.code === 0 && message.stdout.split(/\r?\n/u).includes(`Lane: ${lane.laneId}`)) {
        return (await git(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim()
      }
    }
  }
  throw new Error(`checkpoint turn ${String(turn)} not found for lane ${lane.laneId}`)
}

/**
 * Read the unified diff for a lane, optionally restricted to one file or a
 * hidden checkpoint turn range.
 * @param lane - lane to read.
 * @param options - optional file filter and turn checkpoint range.
 * @returns standard unified diff text.
 */
export async function readLaneDiff(
  lane: WorktreeLane,
  options: ReadDiffOptions = {},
): Promise<string> {
  if (options.fromTurn !== undefined) assertTurn(options.fromTurn, 'fromTurn')
  if (options.toTurn !== undefined) assertTurn(options.toTurn, 'toTurn')
  const fileArgs = options.file !== undefined && options.file.length > 0 ? ['--', options.file] : []
  if (options.fromTurn !== undefined || options.toTurn !== undefined) {
    const fromRef = options.fromTurn !== undefined
      ? await resolveCheckpointRef(lane.repositoryRoot, lane, options.fromTurn)
      : lane.baseCommit
    const toRef = options.toTurn !== undefined
      ? await resolveCheckpointRef(lane.repositoryRoot, lane, options.toTurn)
      : await resolveLaneHead(lane)
    return await git(lane.repositoryRoot, [
      'diff', '--no-color', '--no-ext-diff', '--find-renames', fromRef, toRef, ...fileArgs,
    ])
  }
  const head = await resolveLaneHead(lane)
  return await git(lane.repositoryRoot, [
    'diff', '--no-color', '--no-ext-diff', '--find-renames', `${lane.baseBranch}...${head}`, ...fileArgs,
  ])
}

async function unmergedFiles(repoRoot: string): Promise<string[]> {
  const result = await runGit(repoRoot, ['diff', '--name-only', '--diff-filter=U'])
  if (result.code !== 0) return []
  return result.stdout.split(/\r?\n/u).filter(line => line.trim().length > 0)
}

async function abortInProgress(repoRoot: string, kind: 'merge' | 'cherry-pick'): Promise<void> {
  await runGit(repoRoot, [kind, '--abort'])
}

async function executeSquashOrStaged(
  options: ExecuteMergeOptions,
  message: string,
): Promise<MergeLaneResult> {
  const repoRoot = options.lane.repositoryRoot
  const merged = await runGit(repoRoot, ['merge', '--squash', '--no-commit', options.sourceRef])
  if (merged.code !== 0) {
    const files = await unmergedFiles(repoRoot)
    await abortInProgress(repoRoot, 'merge')
    return { ok: false, reason: 'conflicts', conflictFiles: files }
  }
  if (options.strategy === 'apply-staged') return { ok: true }
  const staged = await runGit(repoRoot, ['diff', '--cached', '--quiet'])
  if (staged.code === 0) return { ok: true }
  await git(repoRoot, ['commit', '-m', message])
  return { ok: true, commitSha: (await git(repoRoot, ['rev-parse', 'HEAD'])).trim() }
}

async function executeMergeNoFf(options: ExecuteMergeOptions, message: string): Promise<MergeLaneResult> {
  const repoRoot = options.lane.repositoryRoot
  const merged = await runGit(repoRoot, ['merge', '--no-ff', '-m', message, options.sourceRef])
  if (merged.code !== 0) {
    const files = await unmergedFiles(repoRoot)
    await abortInProgress(repoRoot, 'merge')
    return { ok: false, reason: 'conflicts', conflictFiles: files }
  }
  return { ok: true, commitSha: (await git(repoRoot, ['rev-parse', 'HEAD'])).trim() }
}

async function executeFastForward(options: ExecuteMergeOptions): Promise<MergeLaneResult> {
  const repoRoot = options.lane.repositoryRoot
  const ancestor = await runGit(repoRoot, ['merge-base', '--is-ancestor', options.targetBranch, options.sourceRef])
  if (ancestor.code !== 0) {
    throw new Error(`cannot fast-forward ${options.targetBranch} to ${options.sourceRef}`)
  }
  await git(repoRoot, ['merge', '--ff-only', options.sourceRef])
  return { ok: true, commitSha: (await git(repoRoot, ['rev-parse', 'HEAD'])).trim() }
}

async function executeCherryPick(options: ExecuteMergeOptions): Promise<MergeLaneResult> {
  const repoRoot = options.lane.repositoryRoot
  const mergeBase = (await git(repoRoot, ['merge-base', options.targetBranch, options.sourceRef])).trim()
  const listed = await git(repoRoot, ['rev-list', '--reverse', `${mergeBase}..${options.sourceRef}`])
  const commits = listed.split(/\r?\n/u).filter(commit => commit.length > 0)
  if (commits.length === 0) return { ok: true }
  const picked = await runGit(repoRoot, ['cherry-pick', ...commits])
  if (picked.code !== 0) {
    const files = await unmergedFiles(repoRoot)
    await abortInProgress(repoRoot, 'cherry-pick')
    return { ok: false, reason: 'conflicts', conflictFiles: files }
  }
  return { ok: true, commitSha: (await git(repoRoot, ['rev-parse', 'HEAD'])).trim() }
}

async function ensureTargetCheckedOut(repoRoot: string, targetBranch: string): Promise<void> {
  const current = await runGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const branch = current.code === 0 ? current.stdout.trim() : ''
  if (branch !== targetBranch) await git(repoRoot, ['checkout', targetBranch])
}

/**
 * Execute one merge strategy after prechecking conflicts and target cleanliness.
 * The precheck never touches the target working tree; conflicts and dirty
 * targets return a typed failure without mutating files or refs.
 * @param options - lane, source ref, target branch, strategy, and commit message.
 * @returns merge outcome with the created commit when one was produced.
 */
export async function executeMerge(options: ExecuteMergeOptions): Promise<MergeLaneResult> {
  const repoRoot = options.lane.repositoryRoot
  const precheck = await precheckMerge(repoRoot, options.targetBranch, options.sourceRef)
  if (precheck.mergeability === 'conflicts') {
    return { ok: false, reason: 'conflicts', conflictFiles: [...precheck.conflictFiles] }
  }
  const status = await git(repoRoot, ['status', '--porcelain'])
  if (status.trim().length > 0) return { ok: false, reason: 'dirty-target' }
  await ensureTargetCheckedOut(repoRoot, options.targetBranch)
  if (precheck.mergeability === 'no-changes') return { ok: true }
  const message = options.commitMessage ?? `Merge lane ${options.lane.laneId} into ${options.targetBranch}`
  switch (options.strategy) {
    case 'squash':
    case 'apply-staged':
      return await executeSquashOrStaged(options, message)
    case 'merge-no-ff':
      return await executeMergeNoFf(options, message)
    case 'ff-only':
      return await executeFastForward(options)
    case 'cherry-pick':
      return await executeCherryPick(options)
  }
}
