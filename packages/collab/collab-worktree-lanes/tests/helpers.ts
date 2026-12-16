import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)

const CLEARED_GIT_ENV = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
])

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !CLEARED_GIT_ENV.has(key)),
  )
  const result = await execute('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, windowsHide: true })
  return result.stdout.trim()
}

export async function createRepository(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'dsh-collab-lane-')))
  try {
    await git(path, 'init', '-b', 'main')
    await git(path, 'config', 'core.autocrlf', 'false')
    await git(path, 'config', 'user.name', 'Lane fixture')
    await git(path, 'config', 'user.email', 'lane@example.invalid')
    await git(path, 'config', 'commit.gpgSign', 'false')
    await writeFile(join(path, '.gitignore'), 'node_modules\n')
    await writeFile(join(path, 'tracked.txt'), 'initial\n')
    await git(path, 'add', '.gitignore', 'tracked.txt')
    await git(path, 'commit', '-m', 'initial')
    return path
  } catch (error) {
    await rm(path, { recursive: true, force: true })
    throw error
  }
}

export async function removeTree(path: string | undefined): Promise<void> {
  if (path === undefined) return
  await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
