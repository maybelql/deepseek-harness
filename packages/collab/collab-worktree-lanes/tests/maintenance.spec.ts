import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it } from 'vitest'
import { captureCheckpoint } from '../src/checkpoint.ts'
import WorktreeLaneService, { inspectWorktreeStorage, reclaimWorktreeStorage } from '../src/index.ts'
import { shareDependencies } from '../src/junction.ts'
import { createRepository, git, removeTree } from './helpers.ts'

const disposers: (() => Promise<void>)[] = []
const PAYLOAD_BYTES = 64 * 1024

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
})

async function makeRepository(): Promise<string> {
  const repository = await createRepository()
  disposers.push(() => removeTree(repository))
  return repository
}

async function makeDependency(repository: string): Promise<string> {
  const packageDir = join(repository, 'node_modules', 'pkg')
  await mkdir(packageDir, { recursive: true })
  const payloadPath = join(packageDir, 'payload.bin')
  await writeFile(payloadPath, 'x'.repeat(PAYLOAD_BYTES))
  return payloadPath
}

async function addWorktree(repository: string, name: string, branch: string): Promise<string> {
  const worktree = join(repository, '.agents', 'worktrees', name)
  await git(repository, 'worktree', 'add', '-b', branch, worktree, 'HEAD')
  return worktree
}

describe('worktree storage maintenance', () => {
  it('previews eligible worktrees in dry-run mode and skips dependency junctions in size estimates', async () => {
    const repository = await makeRepository()
    await makeDependency(repository)
    const worktree = await addWorktree(repository, 'lane-a', 'dsh/team/lane-a')
    const shared = await shareDependencies(worktree, repository, ['node_modules'])
    expect(shared[0]).toMatchObject({ shared: true })
    expect((await lstat(join(worktree, 'node_modules'))).isSymbolicLink()).toBe(true)

    const report = await inspectWorktreeStorage(repository)
    expect(report.repositoryRoot).toBe(repository)
    expect(report.entries).toHaveLength(1)
    const entry = report.entries[0]
    if (entry === undefined) throw new Error('expected one worktree storage entry')
    expect(entry).toMatchObject({
      path: worktree,
      laneId: 'lane-a',
      branch: 'dsh/team/lane-a',
      isActive: false,
      isClean: true,
      sharedDeps: ['node_modules'],
    })
    expect(entry.estimatedBytes).toBeGreaterThan(0)
    expect(entry.estimatedBytes).toBeLessThan(PAYLOAD_BYTES)
    expect(report.totalEstimatedBytes).toBe(entry.estimatedBytes)

    const preview = await reclaimWorktreeStorage(repository)
    expect(preview.dryRun).toBe(true)
    expect(preview.removedWorktrees).toEqual([worktree])
    expect(preview.reclaimedBytes).toBe(entry.estimatedBytes)
    expect(existsSync(worktree)).toBe(true)
    expect(existsSync(join(worktree, 'node_modules', 'pkg', 'payload.bin'))).toBe(true)

    const recent = await reclaimWorktreeStorage(repository, { minAgeDays: 7 })
    expect(recent.skippedRecentWorktrees).toEqual([worktree])
    expect(recent.removedWorktrees).toEqual([])

    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    await utimes(worktree, old, old)
    const aged = await reclaimWorktreeStorage(repository, { minAgeDays: 7 })
    expect(aged.removedWorktrees).toEqual([worktree])
    expect(aged.skippedRecentWorktrees).toEqual([])
  }, 30_000)

  it('protects dirty worktrees from reclamation', async () => {
    const repository = await makeRepository()
    const worktree = await addWorktree(repository, 'lane-dirty', 'dsh/team/lane-dirty')
    await writeFile(join(worktree, 'untracked.txt'), 'local work\n')

    const report = await inspectWorktreeStorage(repository)
    expect(report.entries[0]).toMatchObject({ path: worktree, isClean: false })

    const result = await reclaimWorktreeStorage(repository, { dryRun: false })
    expect(result.dryRun).toBe(false)
    expect(result.skippedDirtyWorktrees).toEqual([worktree])
    expect(result.removedWorktrees).toEqual([])
    expect(existsSync(worktree)).toBe(true)
    expect(await readFile(join(worktree, 'untracked.txt'), 'utf8')).toBe('local work\n')
  }, 30_000)

  it('protects active lanes tracked by the service and caller-supplied active paths', async () => {
    const repository = await makeRepository()
    await makeDependency(repository)
    const ctx = new Context()
    disposers.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(WorktreeLaneService)
    const lane = await ctx.worktreeLanes.createLane({
      repoRoot: repository,
      laneId: 'lane-active',
      mode: 'team',
    })

    const report = await ctx.worktreeLanes.inspectStorage(repository)
    expect(report.entries).toHaveLength(1)
    expect(report.entries[0]).toMatchObject({
      path: lane.worktreePath,
      laneId: 'lane-active',
      isActive: true,
    })

    const standalone = await reclaimWorktreeStorage(repository, {
      dryRun: false,
      activeLanePaths: new Set([lane.worktreePath]),
    })
    expect(standalone.skippedActiveWorktrees).toEqual([lane.worktreePath])
    expect(standalone.removedWorktrees).toEqual([])
    expect(existsSync(lane.worktreePath)).toBe(true)

    const serviceResult = await ctx.worktreeLanes.reclaimStorage(repository, { dryRun: false })
    expect(serviceResult.skippedActiveWorktrees).toEqual([lane.worktreePath])
    expect(serviceResult.removedWorktrees).toEqual([])
    expect(existsSync(lane.worktreePath)).toBe(true)
    expect(await readFile(join(repository, 'node_modules', 'pkg', 'payload.bin'), 'utf8'))
      .toHaveLength(PAYLOAD_BYTES)
  }, 30_000)

  it('reclaims a clean orphan worktree without touching the source node_modules', async () => {
    const repository = await makeRepository()
    const payloadPath = await makeDependency(repository)
    const worktree = await addWorktree(repository, 'lane-orphan', 'dsh/team/lane-orphan')
    await shareDependencies(worktree, repository, ['node_modules'])

    const report = await inspectWorktreeStorage(repository)
    const entry = report.entries[0]
    if (entry === undefined) throw new Error('expected one worktree storage entry')
    expect(entry).toMatchObject({
      path: worktree,
      laneId: 'lane-orphan',
      isClean: true,
      sharedDeps: ['node_modules'],
    })

    const result = await reclaimWorktreeStorage(repository, { dryRun: false })
    expect(result.removedWorktrees).toEqual([worktree])
    expect(result.reclaimedBytes).toBe(entry.estimatedBytes)
    expect(existsSync(worktree)).toBe(false)
    expect(existsSync(payloadPath)).toBe(true)
    expect(await readFile(payloadPath, 'utf8')).toHaveLength(PAYLOAD_BYTES)
    const listed = await git(repository, 'worktree', 'list', '--porcelain')
    expect(listed.split('\n').filter(line => line.startsWith('worktree '))).toHaveLength(1)
  }, 30_000)

  it('cleans orphan checkpoint refs while keeping checkpoints for remaining worktrees', async () => {
    const repository = await makeRepository()
    const activeWorktree = await addWorktree(repository, 'lane-keep', 'dsh/team/lane-keep')
    const valid = await captureCheckpoint({
      worktreePath: activeWorktree,
      sessionId: 'session-keep',
      turn: 1,
      laneId: 'lane-keep',
    })
    const orphan = await captureCheckpoint({
      worktreePath: repository,
      sessionId: 'session-orphan',
      turn: 1,
      laneId: 'ghost-lane',
    })
    const rawRef = 'refs/dsh/checkpoints/raw-session/turn-2'
    await git(repository, 'update-ref', rawRef, 'HEAD')

    const report = await inspectWorktreeStorage(repository)
    expect([...report.orphanCheckpointRefs].sort()).toEqual([orphan.refName, rawRef].sort())

    const activeLanePaths = new Set([activeWorktree])
    const preview = await reclaimWorktreeStorage(repository, { activeLanePaths })
    expect(preview.dryRun).toBe(true)
    expect(preview.skippedActiveWorktrees).toEqual([activeWorktree])
    expect([...preview.removedCheckpointRefs].sort()).toEqual([orphan.refName, rawRef].sort())
    expect(preview.removedCheckpointRefs).not.toContain(valid.refName)
    expect(await git(repository, 'for-each-ref', 'refs/dsh/checkpoints/')).not.toBe('')

    const applied = await reclaimWorktreeStorage(repository, {
      dryRun: false,
      activeLanePaths,
    })
    expect(applied.removedCheckpointRefs).toEqual(preview.removedCheckpointRefs)
    expect(await git(repository, 'rev-parse', '--verify', valid.refName)).toBe(valid.commitSha)
    expect(await git(repository, 'for-each-ref', 'refs/dsh/checkpoints/', '--format=%(refname)'))
      .toBe(valid.refName)
    expect(existsSync(activeWorktree)).toBe(true)
  }, 30_000)
})
