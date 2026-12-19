/**
 * Storage inspection and safe reclamation for worktree lanes.
 *
 * Inspection scans `<repoRoot>/.agents/worktrees/*` and hidden checkpoint refs
 * without following dependency junctions or symlinks, so shared directories
 * such as the source checkout's `node_modules` are never double-counted.
 * Reclamation defaults to a dry run, protects active and dirty worktrees,
 * unlinks shared dependency links before deletion, prunes Git worktree
 * metadata, and deletes orphaned checkpoint refs.
 */

import { execFile } from 'node:child_process'
import { lstat, readdir, realpath, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { CHECKPOINT_REF_PREFIX } from './checkpoint.ts'
import { removeDependencyLink } from './junction.ts'
import type {
  ReclaimStorageOptions,
  ReclaimStorageResult,
  WorktreeStorageEntry,
  WorktreeStorageReport,
} from './types.ts'

const executeFile = promisify(execFile)

const CLEARED_GIT_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
] as const

const DAY_MS = 24 * 60 * 60 * 1000

/** Options accepted when inspecting worktree storage. */
export interface InspectWorktreeStorageOptions {
  /** Worktree paths that belong to active lanes and must be reported as active. */
  readonly activeLanePaths?: ReadonlySet<string>
}

interface WorktreeScan {
  readonly path: string
  readonly mtimeMs: number
}

interface CheckpointRefInfo {
  readonly refName: string
  readonly laneId: string | undefined
}

interface StorageInspection {
  readonly repositoryRoot: string
  readonly entries: WorktreeStorageEntry[]
  readonly checkpointRefs: CheckpointRefInfo[]
}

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

async function resolveRepositoryRoot(repoRoot: string): Promise<string> {
  const requested = resolve(repoRoot)
  const topLevel = await tryGit(requested, ['rev-parse', '--show-toplevel'])
  if (topLevel === undefined || topLevel.length === 0) {
    throw new Error(`not a Git repository: ${requested}`)
  }
  try {
    return await realpath(resolve(topLevel))
  } catch {
    return resolve(topLevel)
  }
}

async function canonicalKey(path: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  let resolved = resolve(path)
  try {
    resolved = await realpath(resolved)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function activePathKeys(activeLanePaths: ReadonlySet<string> | undefined): Promise<Set<string>> {
  const keys = new Set<string>()
  if (activeLanePaths === undefined) return keys
  for (const path of activeLanePaths) keys.add(await canonicalKey(path))
  return keys
}

async function lstatOptional(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function listPoolWorktrees(repositoryRoot: string): Promise<WorktreeScan[]> {
  const pool = join(repositoryRoot, '.agents', 'worktrees')
  let names: string[]
  try {
    names = await readdir(pool)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const scans: WorktreeScan[] = []
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue
    const path = join(pool, name)
    const stats = await lstatOptional(path)
    if (stats === undefined || stats.isSymbolicLink() || !stats.isDirectory()) continue
    scans.push({ path, mtimeMs: stats.mtimeMs })
  }
  return scans
}

async function isDirectoryTarget(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return false
    throw error
  }
}

async function detectSharedDeps(worktreePath: string): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(worktreePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const deps: string[] = []
  for (const name of names.sort()) {
    const child = join(worktreePath, name)
    const linkStats = await lstatOptional(child)
    if (linkStats === undefined || !linkStats.isSymbolicLink()) continue
    if (await isDirectoryTarget(child)) deps.push(name)
  }
  return deps
}

async function estimateDirectoryBytes(root: string): Promise<number> {
  let total = 0
  const pending = [root]
  while (pending.length > 0) {
    const current = pending.pop()
    if (current === undefined) continue
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      throw error
    }
    for (const entry of entries) {
      const child = join(current, entry.name)
      const stats = await lstatOptional(child)
      if (stats === undefined || stats.isSymbolicLink()) continue
      if (stats.isDirectory()) pending.push(child)
      else if (stats.isFile()) total += stats.size
    }
  }
  return total
}

function laneIdFromBranch(branch: string | undefined): string | undefined {
  if (branch === undefined) return undefined
  const match = /^dsh\/[^/]+\/(.+)$/u.exec(branch)
  return match?.[1]
}

function parseLaneId(message: string): string | undefined {
  for (const line of message.split(/\r?\n/u)) {
    if (!line.startsWith('Lane: ')) continue
    const value = line.slice('Lane: '.length).trim()
    return value.length > 0 ? value : undefined
  }
  return undefined
}

function parseSessionId(refName: string): string | undefined {
  const match = /^refs\/dsh\/checkpoints\/([^/]+)\/turn-\d+$/u.exec(refName)
  return match?.[1]
}

async function listCheckpointRefs(repositoryRoot: string): Promise<CheckpointRefInfo[]> {
  const output = await tryGit(repositoryRoot, [
    'for-each-ref', '--format=%(refname)%00%(objectname)', CHECKPOINT_REF_PREFIX,
  ])
  if (output === undefined || output.length === 0) return []
  const refs: CheckpointRefInfo[] = []
  for (const line of output.split(/\r?\n/u)) {
    if (line.length === 0) continue
    const [refName, commitSha] = line.split('\0')
    if (refName === undefined || commitSha === undefined) continue
    const message = await tryGit(repositoryRoot, ['show', '-s', '--format=%B', commitSha]) ?? ''
    refs.push({ refName, laneId: parseLaneId(message) ?? parseSessionId(refName) })
  }
  return refs
}

function orphanCheckpointRefs(
  checkpointRefs: readonly CheckpointRefInfo[],
  entries: readonly WorktreeStorageEntry[],
): string[] {
  const laneIds = new Set<string>()
  for (const entry of entries) {
    if (entry.laneId !== undefined) laneIds.add(entry.laneId)
  }
  return checkpointRefs
    .filter(ref => ref.laneId === undefined || !laneIds.has(ref.laneId))
    .map(ref => ref.refName)
}

async function inspectStorage(
  repoRoot: string,
  activeLanePaths: ReadonlySet<string> | undefined,
): Promise<StorageInspection> {
  const repositoryRoot = await resolveRepositoryRoot(repoRoot)
  const activeKeys = await activePathKeys(activeLanePaths)
  const scans = await listPoolWorktrees(repositoryRoot)
  const entries: WorktreeStorageEntry[] = []
  for (const scan of scans) {
    const branchOutput = await tryGit(scan.path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const branch = branchOutput !== undefined && branchOutput.length > 0 ? branchOutput : undefined
    const laneId = laneIdFromBranch(branch)
    const status = await tryGit(scan.path, ['status', '--porcelain', '--untracked-files=normal'])
    const entry: WorktreeStorageEntry = {
      path: scan.path,
      ...(laneId !== undefined ? { laneId } : {}),
      ...(branch !== undefined ? { branch } : {}),
      isActive: activeKeys.has(await canonicalKey(scan.path)),
      isClean: status !== undefined && status.length === 0,
      mtimeMs: scan.mtimeMs,
      estimatedBytes: await estimateDirectoryBytes(scan.path),
      sharedDeps: await detectSharedDeps(scan.path),
    }
    entries.push(entry)
  }
  const checkpointRefs = await listCheckpointRefs(repositoryRoot)
  return { repositoryRoot, entries, checkpointRefs }
}

/**
 * Inspect worktree pool storage and hidden checkpoint refs for a repository.
 * Symlinks and NTFS junctions inside worktrees are never traversed, so shared
 * dependency directories such as the source checkout's `node_modules` are not
 * counted in any worktree's estimated size.
 * @param repoRoot - repository root or checkout inside the repository.
 * @param options - active lane paths to mark in the report.
 * @returns the storage report with per-worktree entries and orphan checkpoint refs.
 */
export async function inspectWorktreeStorage(
  repoRoot: string,
  options: InspectWorktreeStorageOptions = {},
): Promise<WorktreeStorageReport> {
  const inspection = await inspectStorage(repoRoot, options.activeLanePaths)
  const totalEstimatedBytes = inspection.entries.reduce((sum, entry) => sum + entry.estimatedBytes, 0)
  return {
    repositoryRoot: inspection.repositoryRoot,
    entries: inspection.entries,
    totalEstimatedBytes,
    orphanCheckpointRefs: orphanCheckpointRefs(inspection.checkpointRefs, inspection.entries),
  }
}

async function removeWorktreeDirectory(entry: WorktreeStorageEntry): Promise<void> {
  for (const depName of entry.sharedDeps) {
    await removeDependencyLink(entry.path, depName)
  }
  await rm(entry.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

/**
 * Reclaim orphaned worktree storage while protecting active and dirty worktrees.
 * When `dryRun` is true (the default) nothing is deleted. A real run unlinks
 * shared dependency junctions and symlinks without touching their targets,
 * removes the worktree directories, prunes Git worktree metadata, and deletes
 * hidden checkpoint refs that no longer belong to a remaining worktree.
 * @param repoRoot - repository root or checkout inside the repository.
 * @param options - dry-run, age threshold, and active path protection.
 * @returns removed and skipped worktree paths, removed checkpoint refs, and reclaimed bytes.
 */
export async function reclaimWorktreeStorage(
  repoRoot: string,
  options: ReclaimStorageOptions = {},
): Promise<ReclaimStorageResult> {
  const dryRun = options.dryRun !== false
  const minAgeDays = options.minAgeDays ?? 0
  const minAgeMs = minAgeDays > 0 ? minAgeDays * DAY_MS : 0
  const inspection = await inspectStorage(repoRoot, options.activeLanePaths)
  const removedWorktrees: string[] = []
  const skippedDirtyWorktrees: string[] = []
  const skippedActiveWorktrees: string[] = []
  const skippedRecentWorktrees: string[] = []
  const removedEntries: WorktreeStorageEntry[] = []
  let reclaimedBytes = 0
  const now = Date.now()
  for (const entry of inspection.entries) {
    if (entry.isActive) {
      skippedActiveWorktrees.push(entry.path)
      continue
    }
    if (!entry.isClean) {
      skippedDirtyWorktrees.push(entry.path)
      continue
    }
    if (minAgeMs > 0 && now - entry.mtimeMs < minAgeMs) {
      skippedRecentWorktrees.push(entry.path)
      continue
    }
    removedWorktrees.push(entry.path)
    removedEntries.push(entry)
    reclaimedBytes += entry.estimatedBytes
  }
  const removedPaths = new Set(removedEntries.map(entry => entry.path))
  const remainingEntries = inspection.entries.filter(entry => !removedPaths.has(entry.path))
  const removedCheckpointRefs = orphanCheckpointRefs(inspection.checkpointRefs, remainingEntries)
  if (!dryRun) {
    for (const entry of removedEntries) await removeWorktreeDirectory(entry)
    await git(inspection.repositoryRoot, ['worktree', 'prune', '--expire', 'now'])
    for (const refName of removedCheckpointRefs) {
      await git(inspection.repositoryRoot, ['update-ref', '-d', refName])
    }
  }
  return {
    dryRun,
    removedWorktrees,
    skippedDirtyWorktrees,
    skippedActiveWorktrees,
    skippedRecentWorktrees,
    removedCheckpointRefs,
    reclaimedBytes,
  }
}
