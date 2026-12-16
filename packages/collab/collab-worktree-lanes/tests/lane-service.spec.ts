import { existsSync } from 'node:fs'
import { access, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SESSION_FORMAT_VERSION, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it } from 'vitest'
import WorktreeLaneService from '../src/index.ts'
import { createRepository, git, removeTree } from './helpers.ts'

const disposers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
})

async function makeSession(ctx: Context, cwd: string, id = 'session-1') {
  const fixtureCtx = ctx.isolate('sessionData')
  await fixtureCtx.plugin(MemorySessionDataService)
  const sessionId = brandString<SessionId>(id)
  const header: SessionHeader = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 0, isSeeded: false, cwd }
  return await createUnpublishedSession(fixtureCtx, { id: sessionId, seed: [], header })
}

async function setup(): Promise<{ repository: string; ctx: Context }> {
  const repository = await createRepository()
  disposers.push(() => removeTree(repository))
  await mkdir(join(repository, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(repository, 'node_modules', 'pkg', 'index.js'), 'export default 1\n')
  const ctx = new Context()
  disposers.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(WorktreeLaneService)
  return { repository, ctx }
}

describe('WorktreeLaneService', () => {
  it('creates a lane with junction sharing, captures and restores checkpoints, updates projection, and removes cleanly', async () => {
    const { repository, ctx } = await setup()
    const session = await makeSession(ctx, repository)
    const baseCommit = await git(repository, 'rev-parse', 'HEAD')
    const lane = await ctx.worktreeLanes.createLane({
      repoRoot: repository,
      laneId: 'lane-a',
      mode: 'team',
      access: 'write',
      session,
    })
    const expectedPath = join(repository, '.agents', 'worktrees', 'lane-a')
    expect(lane).toMatchObject({
      laneId: 'lane-a',
      repositoryRoot: repository,
      worktreePath: expectedPath,
      branch: 'dsh/team/lane-a',
      baseBranch: 'main',
      baseCommit,
      access: 'write',
      sessionId: session.id,
    })
    expect(lane.sharedDeps).toEqual(['node_modules'])
    expect(await readFile(join(expectedPath, 'tracked.txt'), 'utf8')).toBe('initial\n')
    expect((await lstat(join(expectedPath, 'node_modules'))).isSymbolicLink()).toBe(true)
    expect(await readFile(join(expectedPath, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('export default 1\n')
    expect(ctx.worktreeLanes.getLane('lane-a')).toEqual(lane)
    expect(ctx.worktreeLanes.listLanes()).toEqual([lane])

    const events = session.snapshotEvents()
    expect(events.find(event => event.type === 'worktree/lane-bound')?.data).toEqual({
      laneId: 'lane-a',
      repositoryRoot: repository,
      worktreePath: expectedPath,
      branch: 'dsh/team/lane-a',
      baseBranch: 'main',
      baseCommit,
      sharedDeps: ['node_modules'],
      access: 'write',
    })

    await writeFile(join(expectedPath, 'tracked.txt'), 'lane change\n')
    const checkpoint = await ctx.worktreeLanes.captureCheckpoint('lane-a', 1)
    expect(checkpoint).toMatchObject({
      laneId: 'lane-a',
      turn: 1,
      refName: `refs/dsh/checkpoints/${session.id}/turn-1`,
      filesChanged: 1,
      insertions: 1,
      deletions: 1,
    })
    expect(session.snapshotEvents().some(event => event.type === 'worktree/checkpoint')).toBe(true)

    const projected = ctx.sessionProjections.snapshot(session, ['worktreeLane']).values.worktreeLane
    expect(projected).toEqual({
      laneId: 'lane-a',
      branch: 'dsh/team/lane-a',
      baseBranch: 'main',
      worktreePath: expectedPath,
      access: 'write',
      latestCheckpointSha: checkpoint.commitSha,
      reviewStatus: 'coding',
    })

    await writeFile(join(expectedPath, 'tracked.txt'), 'later change\n')
    await ctx.worktreeLanes.restoreCheckpoint('lane-a', 1)
    expect(await readFile(join(expectedPath, 'tracked.txt'), 'utf8')).toBe('lane change\n')
    expect(await git(expectedPath, 'rev-parse', 'HEAD')).toBe(baseCommit)

    await ctx.worktreeLanes.removeLane('lane-a')
    expect(existsSync(expectedPath)).toBe(false)
    expect(await readFile(join(repository, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('export default 1\n')
    expect(await git(repository, 'branch', '--list', 'dsh/team/lane-a')).toBe('')
    expect(await git(repository, 'for-each-ref', `refs/dsh/checkpoints/${session.id}/`)).toBe('')
    expect(ctx.worktreeLanes.getLane('lane-a')).toBeUndefined()
    expect(ctx.worktreeLanes.listLanes()).toEqual([])
  }, 30_000)

  it('unshares a dependency junction into an independent directory without touching the source checkout', async () => {
    const { repository, ctx } = await setup()
    const lane = await ctx.worktreeLanes.createLane({ repositoryRoot: repository, slug: 'lane-b' })
    const worktreeNodeModules = join(lane.worktreePath, 'node_modules')
    expect((await lstat(worktreeNodeModules)).isSymbolicLink()).toBe(true)

    const result = await ctx.worktreeLanes.unshareDependency(lane.laneId, 'node_modules')
    expect(result).toMatchObject({ depName: 'node_modules', shared: false, kind: 'directory' })
    expect((await lstat(worktreeNodeModules)).isSymbolicLink()).toBe(false)
    expect(await readdir(worktreeNodeModules)).toEqual([])
    expect(lane.sharedDeps).toEqual([])
    expect(await readFile(join(repository, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('export default 1\n')

    await ctx.worktreeLanes.removeLane(lane.laneId, { force: true })
    await expect(access(lane.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(repository, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('export default 1\n')
  }, 30_000)
})
