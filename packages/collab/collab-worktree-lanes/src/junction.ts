/**
 * Dependency directory sharing between a source checkout and a worktree.
 *
 * On Windows, creating a directory junction needs no administrator privilege or
 * Developer Mode, unlike a file symlink. The link lives in the worktree and
 * points at the source checkout's dependency directory; removing it never
 * touches the target's contents.
 */

import { lstat, mkdir, readFile, readlink, rmdir, symlink, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DependencyShareResult } from './types.ts'

/** Dependency directories shared by default when the project config declares none. */
export const DEFAULT_SHARED_DEPS = ['node_modules', '.venv', 'venv'] as const

/** Lockfiles whose content must agree before dependencies are shared. */
export const DEPENDENCY_LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'uv.lock'] as const

/** Project-level dependency-sharing settings read from `.dsh-collab.json`. */
export interface CollabConfig {
  readonly sharedDeps?: readonly string[]
  readonly postCreateCommand?: string
}

const DEP_NAME = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+/-]*$/u

/**
 * Reject dependency names that could escape the worktree or repository.
 * @param depName - caller-supplied dependency directory name.
 * @returns the validated relative path.
 * @throws when the name is absolute, contains `..`, or contains a NUL byte.
 */
export function validateDepName(depName: string): string {
  if (depName.length === 0 || isAbsolute(depName) || depName.includes('\0')
    || !DEP_NAME.test(depName)
    || depName.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw new Error(`invalid shared dependency name: ${JSON.stringify(depName)}`)
  }
  return depName
}

/**
 * Resolve a dependency path inside a containing directory, rejecting traversal.
 * @param root - worktree or repository root.
 * @param depName - validated dependency directory name.
 * @returns the absolute path inside `root`.
 */
export function dependencyPath(root: string, depName: string): string {
  validateDepName(depName)
  const base = resolve(root)
  const candidate = resolve(base, depName)
  const rel = relative(base, candidate)
  if (rel.length === 0 || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`shared dependency escapes its root: ${JSON.stringify(depName)}`)
  }
  return candidate
}

/**
 * Read `.dsh-collab.json` from a repository root when it exists.
 * @param repositoryRoot - directory expected to contain the optional config file.
 * @returns the parsed settings, or an empty object when absent or malformed.
 */
export async function readCollabConfig(repositoryRoot: string): Promise<CollabConfig> {
  let text: string
  try {
    text = await readFile(join(repositoryRoot, '.dsh-collab.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null) return {}
  const record = parsed as Record<string, unknown>
  const sharedDepsRaw = record.sharedDeps
  const sharedDeps = Array.isArray(sharedDepsRaw)
    ? dedupe(sharedDepsRaw.filter((value): value is string => typeof value === 'string' && value.length > 0))
    : undefined
  const postCreateCommand = typeof record.postCreateCommand === 'string' && record.postCreateCommand.length > 0
    ? record.postCreateCommand
    : undefined
  return {
    ...(sharedDeps !== undefined ? { sharedDeps } : {}),
    ...(postCreateCommand !== undefined ? { postCreateCommand } : {}),
  }
}

/**
 * Resolve the dependency list to consider for a worktree: explicit options,
 * then `.dsh-collab.json`, then the built-in default list.
 * @param repositoryRoot - repository root holding the optional config.
 * @param explicit - caller-provided dependency list.
 * @returns the ordered, de-duplicated dependency names.
 */
export async function resolveSharedDeps(repositoryRoot: string, explicit?: readonly string[]): Promise<string[]> {
  if (explicit !== undefined) return dedupe(explicit)
  const config = await readCollabConfig(repositoryRoot)
  return [...(config.sharedDeps ?? DEFAULT_SHARED_DEPS)]
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

async function readOptionalFile(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Compare the repository's lockfiles with the worktree's checked-out lockfiles.
 * Sharing is safe only when every present lockfile agrees byte-for-byte.
 * @param repositoryRoot - source checkout root.
 * @param worktreePath - worktree checkout root.
 * @returns true when all lockfiles match or are absent on both sides.
 */
export async function lockfilesMatch(repositoryRoot: string, worktreePath: string): Promise<boolean> {
  for (const name of DEPENDENCY_LOCKFILES) {
    const [source, worktree] = await Promise.all([
      readOptionalFile(join(repositoryRoot, name)),
      readOptionalFile(join(worktreePath, name)),
    ])
    if (source === undefined && worktree === undefined) continue
    if (source === undefined || worktree === undefined) return false
    if (!source.equals(worktree)) return false
  }
  return true
}

function normalizeLinkTarget(target: string): string {
  if (process.platform !== 'win32') return target
  if (target.startsWith('\\\\?\\UNC\\')) return `\\\\${target.slice('\\\\?\\UNC\\'.length)}`
  if (target.startsWith('\\\\?\\')) return target.slice('\\\\?\\'.length)
  return target
}

function linkKind(): 'junction' | 'symlink' {
  return process.platform === 'win32' ? 'junction' : 'symlink'
}

async function lstatOptional(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Create a directory link from a worktree dependency path to the source checkout.
 * @param worktreePath - worktree root.
 * @param repositoryRoot - source checkout root owning the dependency.
 * @param depName - dependency directory name relative to both roots.
 * @returns the sharing result; missing source dependencies are skipped.
 */
export async function shareDependency(
  worktreePath: string,
  repositoryRoot: string,
  depName: string,
): Promise<DependencyShareResult> {
  validateDepName(depName)
  const linkPath = dependencyPath(worktreePath, depName)
  const sourcePath = dependencyPath(repositoryRoot, depName)
  const base = { depName, worktreePath, linkPath }
  const sourceStat = await lstatOptional(sourcePath)
  if (sourceStat === undefined) {
    return { ...base, shared: false, kind: 'missing', reason: 'source dependency does not exist' }
  }
  if (!sourceStat.isDirectory() && !sourceStat.isSymbolicLink()) {
    return { ...base, shared: false, kind: 'skipped', reason: 'source dependency is not a directory' }
  }
  const existing = await lstatOptional(linkPath)
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      const target = normalizeLinkTarget(await readlink(linkPath))
      return { ...base, sourcePath: target, shared: true, kind: linkKind() }
    }
    return { ...base, shared: false, kind: 'directory', reason: 'worktree dependency already exists' }
  }
  await mkdir(dirname(linkPath), { recursive: true })
  // Windows junction targets must be absolute and are accepted without elevation.
  await symlink(resolve(sourcePath), linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  return { ...base, sourcePath: resolve(sourcePath), shared: true, kind: linkKind() }
}

/**
 * Share every eligible dependency directory of a source checkout into a worktree.
 * When lockfiles differ, all dependencies are skipped so the worktree cannot
 * silently run against a mismatched dependency tree.
 * @param worktreePath - worktree root.
 * @param repositoryRoot - source checkout root.
 * @param deps - explicit dependency list; omission reads `.dsh-collab.json` or defaults.
 * @returns one result per requested dependency.
 */
export async function shareDependencies(
  worktreePath: string,
  repositoryRoot: string,
  deps?: readonly string[],
): Promise<DependencyShareResult[]> {
  const wanted = await resolveSharedDeps(repositoryRoot, deps)
  if (!await lockfilesMatch(repositoryRoot, worktreePath)) {
    return wanted.map(depName => ({
      depName,
      worktreePath,
      linkPath: dependencyPath(worktreePath, depName),
      shared: false,
      kind: 'skipped' as const,
      reason: 'lockfiles differ between repository and worktree',
    }))
  }
  const results: DependencyShareResult[] = []
  for (const depName of wanted) results.push(await shareDependency(worktreePath, repositoryRoot, depName))
  return results
}

async function removeLinkOnly(linkPath: string, isDirectoryLink: boolean): Promise<void> {
  if (!isDirectoryLink) {
    await unlink(linkPath)
    return
  }
  if (process.platform === 'win32') {
    try {
      await rmdir(linkPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOTDIR' && code !== 'EINVAL') throw error
      await unlink(linkPath)
    }
    return
  }
  await unlink(linkPath)
}

async function detachDependency(
  worktreePath: string,
  depName: string,
  recreateDirectory: boolean,
): Promise<DependencyShareResult> {
  validateDepName(depName)
  const linkPath = dependencyPath(worktreePath, depName)
  const base = { depName, worktreePath, linkPath }
  const stat = await lstatOptional(linkPath)
  if (stat === undefined) {
    return { ...base, shared: false, kind: 'missing', reason: 'dependency is not present in the worktree' }
  }
  if (!stat.isSymbolicLink()) {
    return { ...base, shared: false, kind: 'directory', reason: 'dependency is already an independent directory' }
  }
  const target = normalizeLinkTarget(await readlink(linkPath))
  // Dependency links always point at directories: on Windows rmdir removes the
  // reparse point without traversing the target, while POSIX uses unlink.
  await removeLinkOnly(linkPath, true)
  if (recreateDirectory) {
    await mkdir(linkPath, { recursive: true })
    return { ...base, sourcePath: target, shared: false, kind: 'directory' }
  }
  return { ...base, sourcePath: target, shared: false, kind: 'missing' }
}

/**
 * Remove a shared junction/symlink and replace it with an independent empty
 * directory, leaving the source dependency's contents untouched.
 * @param worktreePath - worktree root.
 * @param depName - dependency directory name, for example `node_modules`.
 * @returns the resulting unshared state; an already-independent directory is left intact.
 */
export async function unshareDependency(
  worktreePath: string,
  depName: string,
): Promise<DependencyShareResult> {
  return await detachDependency(worktreePath, depName, true)
}

/**
 * Remove a shared junction/symlink before deleting a worktree, without creating
 * an empty replacement directory. Real dependency directories are left alone.
 * @param worktreePath - worktree root.
 * @param depName - dependency directory name.
 * @returns the resulting state.
 */
export async function removeDependencyLink(
  worktreePath: string,
  depName: string,
): Promise<DependencyShareResult> {
  return await detachDependency(worktreePath, depName, false)
}
