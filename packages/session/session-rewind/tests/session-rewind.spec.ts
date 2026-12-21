import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { captureTurnCheckpoint, listTurnCheckpoints, rewindWorkingTreeToTurn } from '../src/git-checkpoint.ts'
import { enterManagedWorktree, exitManagedWorktree } from '../src/worktree.ts'

const TEST_GIT_ENV: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
    'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
    'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
  ]) delete env[key]
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) delete env[key]
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = ''
  env.GIT_AUTHOR_NAME = 'Test User'
  env.GIT_AUTHOR_EMAIL = 'test@example.com'
  env.GIT_COMMITTER_NAME = 'Test User'
  env.GIT_COMMITTER_EMAIL = 'test@example.com'
  env.GIT_AUTHOR_DATE = '2026-01-01T00:00:00Z'
  env.GIT_COMMITTER_DATE = '2026-01-01T00:00:00Z'
  return env
})()

function runTestGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('git', [...args], {
      cwd,
      env: TEST_GIT_ENV,
      encoding: 'utf8',
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error === null) {
        resolvePromise(String(stdout).trim())
        return
      }
      rejectPromise(new Error(`git ${args.join(' ')} failed in ${cwd}: ${String(stderr).trim() || error.message}`))
    })
  })
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function normalizePathForCompare(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase()
}

async function createRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-rewind-'))
  onTestFinished(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await runTestGit(root, ['init'])
  await runTestGit(root, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  await runTestGit(root, ['config', 'core.autocrlf', 'false'])
  await runTestGit(root, ['config', 'commit.gpgsign', 'false'])
  await writeFile(join(root, 'app.txt'), 'v0', 'utf8')
  await runTestGit(root, ['add', '--', 'app.txt'])
  await runTestGit(root, ['commit', '-m', 'initial'])
  return root
}

it('captures and lists turn checkpoints without moving HEAD', async () => {
  const root = await createRepo()
  const headBefore = await runTestGit(root, ['rev-parse', 'HEAD'])

  const turn0 = await captureTurnCheckpoint(root, 'session-1', 0, 'turn zero')
  expect(turn0.sessionId).toBe('session-1')
  expect(turn0.turn).toBe(0)
  expect(turn0.refName).toBe('refs/dsh/checkpoints/session-1/turn-0')
  expect(turn0.message).toBe('turn zero')
  expect(Number.isNaN(Date.parse(turn0.createdAt))).toBe(false)
  expect(turn0.filesChanged).toBe(1)
  expect(await runTestGit(root, ['rev-parse', turn0.refName])).toBe(turn0.commitSha)
  expect(await runTestGit(root, ['rev-parse', 'HEAD'])).toBe(headBefore)
  expect(await runTestGit(root, ['branch', '--show-current'])).toBe('main')

  await writeFile(join(root, 'app.txt'), 'v1', 'utf8')
  await writeFile(join(root, 'turn1.txt'), 'added', 'utf8')
  const turn1 = await captureTurnCheckpoint(root, 'session-1', 1)
  expect(turn1.message).toBe('Turn 1 checkpoint')
  expect(turn1.filesChanged).toBe(2)
  expect(await runTestGit(root, ['rev-parse', turn1.refName])).toBe(turn1.commitSha)
  expect(await runTestGit(root, ['rev-parse', 'HEAD'])).toBe(headBefore)
  expect(await runTestGit(root, ['branch', '--show-current'])).toBe('main')

  const listed = await listTurnCheckpoints(root, 'session-1')
  expect(listed.map(entry => entry.turn)).toEqual([0, 1])
  expect(listed.map(entry => entry.refName)).toEqual([turn0.refName, turn1.refName])
  expect(listed.map(entry => entry.commitSha)).toEqual([turn0.commitSha, turn1.commitSha])
  expect(listed.map(entry => entry.message)).toEqual(['turn zero', 'Turn 1 checkpoint'])
  expect(listed.map(entry => entry.filesChanged)).toEqual([1, 2])
})

it('prunes the oldest turn checkpoints beyond the requested retention limit', async () => {
  const root = await createRepo()
  await captureTurnCheckpoint(root, 'session-prune', 0)
  await captureTurnCheckpoint(root, 'session-prune', 1)
  await captureTurnCheckpoint(root, 'session-prune', 2, undefined, { maxCheckpointsPerSession: 2 })

  const listed = await listTurnCheckpoints(root, 'session-prune')
  expect(listed.map(entry => entry.turn)).toEqual([1, 2])
  await expect(runTestGit(root, ['rev-parse', '--verify', 'refs/dsh/checkpoints/session-prune/turn-0'])).rejects.toThrow()
})

it('rewinds the working tree to an earlier turn while preserving HEAD and excluded directories', async () => {
  const root = await createRepo()
  await writeFile(join(root, 'keep.md'), 'keep v0', 'utf8')
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(root, 'node_modules', 'pkg', 'old.js'), 'old', 'utf8')
  const headBefore = await runTestGit(root, ['rev-parse', 'HEAD'])

  const turn0 = await captureTurnCheckpoint(root, 'session-rewind', 0, 'start')
  await writeFile(join(root, 'app.txt'), 'v1', 'utf8')
  await writeFile(join(root, 'turn1-extra.txt'), 'one', 'utf8')
  await captureTurnCheckpoint(root, 'session-rewind', 1, 'middle')

  await writeFile(join(root, 'app.txt'), 'v2', 'utf8')
  await writeFile(join(root, 'new-file.txt'), 'added later', 'utf8')
  await unlink(join(root, 'keep.md'))
  await writeFile(join(root, 'node_modules', 'pkg', 'new.js'), 'new', 'utf8')
  await mkdir(join(root, '.venv', 'bin'), { recursive: true })
  await writeFile(join(root, '.venv', 'pyvenv.cfg'), 'venv', 'utf8')
  await mkdir(join(root, 'venv', 'bin'), { recursive: true })
  await writeFile(join(root, 'venv', 'bin', 'activate'), 'venv', 'utf8')
  await mkdir(join(root, '.dsh', 'worktrees', 'lane'), { recursive: true })
  await writeFile(join(root, '.dsh', 'worktrees', 'lane', 'sentinel.txt'), 'sentinel', 'utf8')
  await mkdir(join(root, '.agents', 'worktrees', 'lane'), { recursive: true })
  await writeFile(join(root, '.agents', 'worktrees', 'lane', 'sentinel.txt'), 'sentinel', 'utf8')

  const result = await rewindWorkingTreeToTurn(root, 'session-rewind', 0)
  expect(result.ok).toBe(true)
  expect(result.restoredTurn).toBe(0)
  expect(result.restoredCommitSha).toBe(turn0.commitSha)
  expect(result.backupRefName).toBeDefined()
  expect(result.backupRefName).toMatch(/^refs\/dsh\/checkpoints\/session-rewind\/pre-rewind-/)

  expect(await readFile(join(root, 'app.txt'), 'utf8')).toBe('v0')
  expect(await readFile(join(root, 'keep.md'), 'utf8')).toBe('keep v0')
  expect(await pathExists(join(root, 'new-file.txt'))).toBe(false)
  expect(await pathExists(join(root, 'turn1-extra.txt'))).toBe(false)
  expect(await readFile(join(root, 'node_modules', 'pkg', 'old.js'), 'utf8')).toBe('old')
  expect(await readFile(join(root, 'node_modules', 'pkg', 'new.js'), 'utf8')).toBe('new')
  expect(await pathExists(join(root, '.venv', 'pyvenv.cfg'))).toBe(true)
  expect(await pathExists(join(root, 'venv', 'bin', 'activate'))).toBe(true)
  expect(await pathExists(join(root, '.dsh', 'worktrees', 'lane', 'sentinel.txt'))).toBe(true)
  expect(await pathExists(join(root, '.agents', 'worktrees', 'lane', 'sentinel.txt'))).toBe(true)
  expect(await runTestGit(root, ['rev-parse', 'HEAD'])).toBe(headBefore)
  expect(await runTestGit(root, ['branch', '--show-current'])).toBe('main')

  const backupRef = result.backupRefName as string
  expect(await runTestGit(root, ['rev-parse', backupRef])).toMatch(/^[0-9a-f]{40,64}$/)
  expect(await runTestGit(root, ['show', `${backupRef}:app.txt`])).toBe('v2')
  expect(await runTestGit(root, ['show', `${backupRef}:new-file.txt`])).toBe('added later')
  const backupPaths = (await runTestGit(root, ['ls-tree', '-r', '--name-only', backupRef]))
    .split(/\r?\n/)
    .filter(Boolean)
  expect(backupPaths).not.toContain('node_modules/pkg/old.js')
  expect(backupPaths).not.toContain('.dsh/worktrees/lane/sentinel.txt')
  expect(backupPaths).not.toContain('.agents/worktrees/lane/sentinel.txt')

  const listed = await listTurnCheckpoints(root, 'session-rewind')
  expect(listed.map(entry => entry.turn)).toEqual([0, 1])

  await writeFile(join(root, 'app.txt'), 'v3', 'utf8')
  await writeFile(join(root, 'another.txt'), 'another', 'utf8')
  const noBackup = await rewindWorkingTreeToTurn(root, 'session-rewind', 1, { createSafetyBackup: false })
  expect(noBackup.ok).toBe(true)
  expect(noBackup.backupRefName).toBeUndefined()
  expect(await readFile(join(root, 'app.txt'), 'utf8')).toBe('v1')
  expect(await readFile(join(root, 'turn1-extra.txt'), 'utf8')).toBe('one')
  expect(await pathExists(join(root, 'another.txt'))).toBe(false)

  const backupRefs = (await runTestGit(root, ['for-each-ref', '--format=%(refname)', 'refs/dsh/checkpoints/session-rewind/']))
    .split(/\r?\n/)
    .filter(ref => ref.includes('/pre-rewind-'))
  expect(backupRefs).toHaveLength(1)

  const missing = await rewindWorkingTreeToTurn(root, 'session-rewind', 99)
  expect(missing.ok).toBe(false)
  expect(missing.error).toBeTruthy()
})

it('enters a managed worktree and guards dirty removal', async () => {
  const root = await createRepo()
  const entered = await enterManagedWorktree(root, { name: 'feature-one' })
  expect(entered.ok).toBe(true)
  if (entered.worktree === undefined) throw new Error(entered.error ?? 'missing worktree')
  const worktree = entered.worktree
  expect(worktree.name).toBe('feature-one')
  expect(worktree.branch).toBe('dsh/wt/feature-one')
  expect(worktree.baseBranch).toBe('main')
  const expectedPath = join(await realpath(root), '.dsh', 'worktrees', 'feature-one')
  expect(normalizePathForCompare(worktree.path)).toBe(normalizePathForCompare(expectedPath))
  expect(await pathExists(join(worktree.path, 'app.txt'))).toBe(true)
  expect(await runTestGit(worktree.path, ['branch', '--show-current'])).toBe('dsh/wt/feature-one')

  await writeFile(join(worktree.path, 'dirty.txt'), 'uncommitted', 'utf8')
  const refused = await exitManagedWorktree(root, worktree.path, { action: 'remove', discardChanges: false })
  expect(refused.ok).toBe(false)
  expect(refused.removed).toBe(false)
  expect(refused.hasUncommittedChanges).toBe(true)
  expect(refused.error).toBeTruthy()
  expect(await pathExists(worktree.path)).toBe(true)

  const removed = await exitManagedWorktree(root, worktree.path, { action: 'remove', discardChanges: true })
  expect(removed.ok).toBe(true)
  expect(removed.action).toBe('remove')
  expect(removed.removed).toBe(true)
  expect(removed.hasUncommittedChanges).toBe(true)
  expect(await pathExists(worktree.path)).toBe(false)
  const listedPaths = (await runTestGit(root, ['worktree', 'list', '--porcelain']))
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .map(line => normalizePathForCompare(line.slice('worktree '.length).trim()))
  expect(listedPaths).not.toContain(normalizePathForCompare(worktree.path))

  const second = await enterManagedWorktree(root, { name: 'feature-two' })
  expect(second.ok).toBe(true)
  if (second.worktree === undefined) throw new Error(second.error ?? 'missing worktree')
  const kept = await exitManagedWorktree(root, second.worktree.path, { action: 'keep' })
  expect(kept.ok).toBe(true)
  expect(kept.action).toBe('keep')
  expect(kept.removed).toBe(false)
  expect(kept.hasUncommittedChanges).toBe(false)
  expect(await pathExists(second.worktree.path)).toBe(true)

  const cleanRemove = await exitManagedWorktree(root, second.worktree.path, { action: 'remove', discardChanges: false })
  expect(cleanRemove.ok).toBe(true)
  expect(cleanRemove.removed).toBe(true)
  expect(cleanRemove.hasUncommittedChanges).toBe(false)
  expect(await pathExists(second.worktree.path)).toBe(false)
})

it('rejects entering a worktree outside a Git repository', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-rewind-not-git-'))
  onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const result = await enterManagedWorktree(directory, { name: 'nope' })
  expect(result.ok).toBe(false)
  expect(result.error).toBeTruthy()
})
