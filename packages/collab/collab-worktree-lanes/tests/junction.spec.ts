import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { shareDependencies, unshareDependency } from '../src/junction.ts'
import { createRepository, removeTree } from './helpers.ts'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await removeTree(root)
})

describe('dependency sharing with Windows NTFS junctions', () => {
  it('shares node_modules through a directory link, then unshares without deleting source contents', async () => {
    const repository = await createRepository()
    roots.push(repository)
    const worktree = join(repository, '.agents', 'worktrees', 'lane-a')
    await mkdir(worktree, { recursive: true })
    const sourceDep = join(repository, 'node_modules')
    await mkdir(join(sourceDep, 'left-pad'), { recursive: true })
    await writeFile(join(sourceDep, 'left-pad', 'index.js'), 'module.exports = 42\n')

    const results = await shareDependencies(worktree, repository, ['node_modules'])
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      depName: 'node_modules',
      worktreePath: worktree,
      linkPath: join(worktree, 'node_modules'),
      shared: true,
      kind: process.platform === 'win32' ? 'junction' : 'symlink',
    })
    const linkStat = await lstat(join(worktree, 'node_modules'))
    expect(linkStat.isSymbolicLink()).toBe(true)
    expect(await readFile(join(worktree, 'node_modules', 'left-pad', 'index.js'), 'utf8')).toBe('module.exports = 42\n')

    const unshared = await unshareDependency(worktree, 'node_modules')
    expect(unshared).toMatchObject({ depName: 'node_modules', shared: false, kind: 'directory' })
    const replacedStat = await lstat(join(worktree, 'node_modules'))
    expect(replacedStat.isSymbolicLink()).toBe(false)
    expect(replacedStat.isDirectory()).toBe(true)
    expect(await readdir(join(worktree, 'node_modules'))).toEqual([])
    expect(await readFile(join(sourceDep, 'left-pad', 'index.js'), 'utf8')).toBe('module.exports = 42\n')

    await writeFile(join(worktree, 'node_modules', 'local-only.txt'), 'isolated\n')
    expect(await readdir(sourceDep)).toEqual(['left-pad'])
  }, 30_000)

  it('skips sharing when lockfiles differ between the repository and the worktree', async () => {
    const repository = await createRepository()
    roots.push(repository)
    const worktree = join(repository, '.agents', 'worktrees', 'lane-lock')
    await mkdir(worktree, { recursive: true })
    await mkdir(join(repository, 'node_modules'), { recursive: true })
    await writeFile(join(repository, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')

    const results = await shareDependencies(worktree, repository, ['node_modules'])
    expect(results[0]).toMatchObject({ shared: false, kind: 'skipped' })
    await expect(lstat(join(worktree, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' })
  }, 30_000)
})
