/**
 * Managed Git worktree entry and exit with a dirty-checkout discard guard.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { runGit } from './git-checkpoint.ts'
import type { EnterWorktreeResult, ExitWorktreeResult, ManagedWorktreeInfo } from './types.ts'

/** Options for {@link enterManagedWorktree}. */
export interface EnterManagedWorktreeOptions {
  /** Optional short name; also the directory name and default branch suffix. Omission generates a name. */
  name?: string
  /** Optional branch name; defaults to `dsh/wt/<name>`. */
  branch?: string
  /** Repository-relative directory for managed worktrees; defaults to `.dsh/worktrees`. */
  worktreesSubdir?: string
}

/** Options for {@link exitManagedWorktree}. */
export interface ExitManagedWorktreeOptions {
  /** Leave the worktree in place or remove it. */
  action: 'keep' | 'remove'
  /** Allow removing a worktree that has uncommitted changes. */
  discardChanges?: boolean
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left)
  const normalizedRight = resolve(right)
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function normalizeWorktreesSubdir(value: string): string | undefined {
  const trimmed = value.trim()
  if (
    trimmed.length === 0
    || isAbsolute(trimmed)
    || /^[A-Za-z]:/.test(trimmed)
    || trimmed.includes('\\')
    || trimmed.includes(':')
  ) return undefined
  const parts = trimmed.split('/')
  if (parts.some(part => part.length === 0 || part === '.' || part === '..')) return undefined
  return parts.join('/')
}

function isValidBranchName(name: string): boolean {
  if (
    name.length === 0
    || name.length > 200
    || name === '@'
    || name.startsWith('-')
    || name.endsWith('/')
    || name.endsWith('.')
    || name.includes('..')
    || name.includes('//')
    || name.includes('@{')
  ) return false
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) return false
  return name.split('/').every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

function safeWorktreeName(raw: string | undefined): string | undefined {
  if (raw === undefined) return `wt-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
  const cleaned = raw.trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '')
  if (
    cleaned.length === 0
    || cleaned.length > 80
    || cleaned === '.'
    || cleaned === '..'
    || cleaned.endsWith('.lock')
  ) return undefined
  return cleaned
}

async function currentBaseBranch(root: string): Promise<string> {
  const symbolic = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowedExitCodes: [0, 1] })
  if (symbolic.exitCode === 0) {
    const branch = symbolic.stdout.trim()
    if (branch.length > 0) return branch
  }
  const detached = await runGit(root, ['rev-parse', '--short', 'HEAD'], { allowedExitCodes: [0, 128] })
  const sha = detached.stdout.trim()
  return sha.length > 0 ? sha : 'HEAD'
}

/**
 * Create an isolated Git worktree inside `<repoRoot>/<worktreesSubdir>/<safeName>`
 * on a new branch, leaving the source checkout untouched.
 * @param repoRoot - path inside the target Git repository.
 * @param options - optional name, branch, and worktree directory override.
 * @returns structured result containing the created worktree metadata.
 */
export async function enterManagedWorktree(
  repoRoot: string,
  options: EnterManagedWorktreeOptions = {},
): Promise<EnterWorktreeResult> {
  try {
    const requestedRoot = resolve(repoRoot)
    const inside = await runGit(requestedRoot, ['rev-parse', '--is-inside-work-tree'], { allowedExitCodes: [0, 128] })
    if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') {
      return { ok: false, error: `${repoRoot} is not a Git working tree.` }
    }
    const top = await runGit(requestedRoot, ['rev-parse', '--show-toplevel'])
    const topPath = top.stdout.trim()
    if (topPath.length === 0) return { ok: false, error: `${repoRoot} is not a Git working tree.` }
    const root = await canonicalPath(topPath)
    const subdirInput = options.worktreesSubdir ?? '.dsh/worktrees'
    const subdir = normalizeWorktreesSubdir(subdirInput)
    if (subdir === undefined) return { ok: false, error: `Invalid worktreesSubdir: ${subdirInput}` }
    const name = safeWorktreeName(options.name)
    if (name === undefined) return { ok: false, error: `Invalid worktree name: ${options.name ?? ''}` }
    const branch = options.branch ?? `dsh/wt/${name}`
    if (!isValidBranchName(branch)) return { ok: false, error: `Invalid worktree branch name: ${branch}` }
    const worktreePath = join(root, ...subdir.split('/'), name)
    const baseBranch = await currentBaseBranch(root)
    await mkdir(dirname(worktreePath), { recursive: true })
    await runGit(root, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'])
    const worktree: ManagedWorktreeInfo = {
      name,
      path: worktreePath,
      branch,
      baseBranch,
      createdAt: new Date().toISOString(),
    }
    return { ok: true, worktree }
  } catch (error: unknown) {
    return { ok: false, error: errorMessage(error) }
  }
}

async function isRegisteredWorktree(root: string, targetPath: string): Promise<boolean> {
  const result = await runGit(root, ['worktree', 'list', '--porcelain'])
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue
    const listed = line.slice('worktree '.length).trim()
    if (listed.length === 0) continue
    const listedPath = await canonicalPath(listed)
    if (samePath(listedPath, targetPath)) return true
  }
  return false
}

/**
 * Leave a managed worktree, either keeping it or removing it. Removal of a
 * dirty worktree is refused unless `discardChanges` is explicitly true.
 * @param repoRoot - root of the Git repository that owns the worktree.
 * @param worktreePath - path of the worktree to leave, absolute or relative to `repoRoot`.
 * @param options - keep/remove action and the discard-changes guard override.
 * @returns structured exit result with dirty-check and removal facts.
 */
export async function exitManagedWorktree(
  repoRoot: string,
  worktreePath: string,
  options: ExitManagedWorktreeOptions,
): Promise<ExitWorktreeResult> {
  const action = options.action
  const failure = (error: unknown, hasUncommittedChanges = false): ExitWorktreeResult => ({
    ok: false,
    action,
    removed: false,
    hasUncommittedChanges,
    error: errorMessage(error),
  })
  try {
    if (action !== 'keep' && action !== 'remove') {
      return { ok: false, action, removed: false, hasUncommittedChanges: false, error: `Invalid exit action: ${String(action)}` }
    }
    const root = await canonicalPath(resolve(repoRoot))
    const requestedTarget = isAbsolute(worktreePath) ? worktreePath : resolve(root, worktreePath)
    const target = await canonicalPath(requestedTarget)
    if (samePath(root, target)) return failure(new Error('Refusing to exit the main repository checkout.'))
    if (!isStrictlyInside(root, target)) return failure(new Error(`${worktreePath} is not inside repository ${repoRoot}.`))
    if (!await isRegisteredWorktree(root, target)) {
      return failure(new Error(`${worktreePath} is not a registered worktree of ${repoRoot}.`))
    }
    const status = await runGit(target, ['status', '--porcelain=v1', '--untracked-files=all'])
    const hasUncommittedChanges = status.stdout.trim().length > 0
    if (action === 'keep') {
      return { ok: true, action, removed: false, hasUncommittedChanges }
    }
    if (hasUncommittedChanges && options.discardChanges !== true) {
      return {
        ok: false,
        action,
        removed: false,
        hasUncommittedChanges: true,
        error: 'Worktree has uncommitted changes; pass discardChanges: true to remove it.',
      }
    }
    await runGit(root, ['worktree', 'remove', '--force', target])
    return { ok: true, action, removed: true, hasUncommittedChanges }
  } catch (error: unknown) {
    return failure(error)
  }
}
