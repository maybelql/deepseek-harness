import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { git, makeSession, removeTree, setup } from './helpers.ts'

const roots: string[] = []
const disposers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  for (const root of roots.splice(0)) await removeTree(root)
})

async function repoFixture() {
  const fixture = await setup()
  roots.push(fixture.repository)
  disposers.push(() => fixture.ctx.fiber.dispose())
  return fixture
}

async function commitInWorktree(worktree: string, message: string, file: string, content: string): Promise<string> {
  await writeFile(join(worktree, file), content)
  await git(worktree, 'add', '-A')
  await git(worktree, 'commit', '-m', message)
  return await git(worktree, 'rev-parse', 'HEAD')
}

describe('git merge precheck and diff reading', () => {
  it('reports a clean lane with stats and unified diff', async () => {
    const { repository, ctx } = await repoFixture()
    const lane = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-clean' })
    await writeFile(join(lane.worktreePath, 'tracked.txt'), 'lane change\n')
    await writeFile(join(lane.worktreePath, 'added.txt'), 'new file\n')
    await git(lane.worktreePath, 'add', '-A')
    await git(lane.worktreePath, 'commit', '-m', 'lane work')

    const summary = await ctx.worktreeReview.inspectLane('lane-clean')
    expect(summary).toMatchObject({
      laneId: 'lane-clean',
      branch: 'dsh/team/lane-clean',
      baseBranch: 'main',
      mergeability: 'clean',
      conflictFiles: [],
    })
    expect(summary.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'tracked.txt', status: 'modified', insertions: 1, deletions: 1 }),
      expect.objectContaining({ path: 'added.txt', status: 'added', insertions: 1, deletions: 0 }),
    ]))

    const diff = await ctx.worktreeReview.readDiff('lane-clean')
    expect(diff).toContain('diff --git a/tracked.txt b/tracked.txt')
    expect(diff).toContain('-initial')
    expect(diff).toContain('+lane change')
    expect(diff).toContain('+new file')

    const filtered = await ctx.worktreeReview.readDiff('lane-clean', { file: 'added.txt' })
    expect(filtered).toContain('diff --git a/added.txt b/added.txt')
    expect(filtered).not.toContain('tracked.txt')
  }, 30_000)

  it('detects conflicts with merge-tree without touching the target working tree', async () => {
    const { repository, ctx } = await repoFixture()
    const lane = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-conflict' })
    await commitInWorktree(lane.worktreePath, 'lane edit', 'tracked.txt', 'lane version\n')
    await writeFile(join(repository, 'tracked.txt'), 'main version\n')
    await git(repository, 'commit', '-am', 'main edit')
    const mainHead = await git(repository, 'rev-parse', 'HEAD')

    const summary = await ctx.worktreeReview.inspectLane('lane-conflict')
    expect(summary.mergeability).toBe('conflicts')
    expect(summary.conflictFiles).toEqual(['tracked.txt'])
    expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('main version\n')
    expect(await git(repository, 'rev-parse', 'HEAD')).toBe(mainHead)
    expect(await git(repository, 'status', '--porcelain')).toBe('')

    const merged = await ctx.worktreeReview.mergeLane({ laneId: 'lane-conflict', strategy: 'squash' })
    expect(merged).toEqual({ ok: false, reason: 'conflicts', conflictFiles: ['tracked.txt'] })
    expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('main version\n')
    expect(await git(repository, 'rev-parse', 'HEAD')).toBe(mainHead)
    expect(existsSync(join(repository, '.git', 'MERGE_HEAD'))).toBe(false)
  }, 30_000)

  it('reads diffs between hidden turn checkpoints', async () => {
    const { repository, ctx } = await repoFixture()
    const session = await makeSession(ctx, repository)
    const lane = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-turns', session })
    await writeFile(join(lane.worktreePath, 'tracked.txt'), 'turn one\n')
    await ctx.worktreeLanes.captureCheckpoint('lane-turns', 1)
    await writeFile(join(lane.worktreePath, 'tracked.txt'), 'turn two\n')
    await ctx.worktreeLanes.captureCheckpoint('lane-turns', 2)

    const between = await ctx.worktreeReview.readDiff('lane-turns', { fromTurn: 1, toTurn: 2 })
    expect(between).toContain('-turn one')
    expect(between).toContain('+turn two')
    const fromBase = await ctx.worktreeReview.readDiff('lane-turns', { toTurn: 2 })
    expect(fromBase).toContain('-initial')
    expect(fromBase).toContain('+turn two')

    await writeFile(join(lane.worktreePath, 'tracked.txt'), 'turn three\n')
    await ctx.worktreeReview.restoreCheckpoint('lane-turns', 2)
    expect(await readFile(join(lane.worktreePath, 'tracked.txt'), 'utf8')).toBe('turn two\n')
  }, 30_000)
})

describe('merge strategies', () => {
  it('squashes a lane into a single commit, emits the merged event, and cleans the worktree', async () => {
    const { repository, ctx } = await repoFixture()
    const session = await makeSession(ctx, repository)
    const lane = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-squash', session })
    const base = await git(repository, 'rev-parse', 'HEAD')
    await commitInWorktree(lane.worktreePath, 'first', 'tracked.txt', 'one\n')
    await commitInWorktree(lane.worktreePath, 'second', 'tracked.txt', 'two\n')

    const result = await ctx.worktreeReview.mergeLane({
      laneId: 'lane-squash',
      strategy: 'squash',
      commitMessage: 'squash lane-squash',
      cleanupWorktree: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected squash merge to succeed')
    expect(result.commitSha).toBe(await git(repository, 'rev-parse', 'HEAD'))
    expect(await git(repository, 'log', '-1', '--format=%s')).toBe('squash lane-squash')
    expect(await git(repository, 'rev-parse', 'HEAD^')).toBe(base)
    expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('two\n')
    expect(existsSync(lane.worktreePath)).toBe(false)
    expect(await git(repository, 'branch', '--list', 'dsh/team/lane-squash')).toBe('')
    expect(ctx.worktreeLanes.getLane('lane-squash')).toBeUndefined()

    const event = session.snapshotEvents().find(entry => entry.type === 'collab/lane-merged')
    expect(event?.data).toMatchObject({
      laneId: 'lane-squash',
      targetBranch: 'main',
      strategy: 'squash',
      mergeCommitSha: result.commitSha,
      mergedBy: { kind: 'human' },
      worktreeCleaned: true,
    })
  }, 30_000)

  it('creates a merge commit with merge-no-ff', async () => {
    const { repository, ctx } = await repoFixture()
    const lane = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-noff' })
    const laneSha = await commitInWorktree(lane.worktreePath, 'lane change', 'tracked.txt', 'noff\n')

    const result = await ctx.worktreeReview.mergeLane({
      laneId: 'lane-noff',
      strategy: 'merge-no-ff',
      commitMessage: 'merge noff lane',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected merge-no-ff to succeed')
    expect(result.commitSha).toBe(await git(repository, 'rev-parse', 'HEAD'))
    expect(await git(repository, 'rev-list', '--parents', '-n', '1', 'HEAD').then(line => line.split(' ').length)).toBe(3)
    expect(await git(repository, 'log', '-1', '--format=%s')).toBe('merge noff lane')
    expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('noff\n')
    expect(await git(repository, 'merge-base', '--is-ancestor', laneSha, 'HEAD').then(() => true, () => false)).toBe(true)
  }, 30_000)

  it('applies staged changes without committing with apply-staged', async () => {
    const { repository, ctx } = await repoFixture()
    const session = await makeSession(ctx, repository)
    const lane = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-staged', session })
    const base = await git(repository, 'rev-parse', 'HEAD')
    await commitInWorktree(lane.worktreePath, 'staged edit', 'tracked.txt', 'staged\n')

    const result = await ctx.worktreeReview.mergeLane({ laneId: 'lane-staged', strategy: 'apply-staged' })
    expect(result).toEqual({ ok: true })
    expect(await git(repository, 'rev-parse', 'HEAD')).toBe(base)
    expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('staged\n')
    expect(await git(repository, 'diff', '--cached', '--name-only')).toContain('tracked.txt')
    const event = session.snapshotEvents().find(entry => entry.type === 'collab/lane-merged')
    expect(event?.data).toMatchObject({ strategy: 'apply-staged', worktreeCleaned: false })
  }, 30_000)

  it('fast-forwards with ff-only and cherry-picks lane commits', async () => {
    const { repository, ctx } = await repoFixture()
    const laneFf = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-ff' })
    const ffSha = await commitInWorktree(laneFf.worktreePath, 'ff change', 'ff.txt', 'ff\n')
    const ffResult = await ctx.worktreeReview.mergeLane({ laneId: 'lane-ff', strategy: 'ff-only' })
    expect(ffResult).toEqual({ ok: true, commitSha: ffSha })
    expect(await git(repository, 'rev-parse', 'HEAD')).toBe(ffSha)

    const lanePick = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-pick' })
    await commitInWorktree(lanePick.worktreePath, 'pick one', 'pick.txt', 'pick\n')
    const pickResult = await ctx.worktreeReview.mergeLane({ laneId: 'lane-pick', strategy: 'cherry-pick' })
    expect(pickResult.ok).toBe(true)
    expect(await git(repository, 'log', '-1', '--format=%s')).toBe('pick one')
    expect(await readFile(join(repository, 'pick.txt'), 'utf8')).toBe('pick\n')
  }, 30_000)

  it('refuses to merge into a dirty target without mutating it', async () => {
    const { repository, ctx } = await repoFixture()
    const lane = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-dirty' })
    await commitInWorktree(lane.worktreePath, 'dirty target lane', 'new.txt', 'new\n')
    await writeFile(join(repository, 'tracked.txt'), 'dirty main checkout\n')
    const headBefore = await git(repository, 'rev-parse', 'HEAD')

    const result = await ctx.worktreeReview.mergeLane({
      laneId: 'lane-dirty',
      strategy: 'squash',
      commitMessage: 'should not run',
    })
    expect(result).toEqual({ ok: false, reason: 'dirty-target' })
    expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('dirty main checkout\n')
    expect(await git(repository, 'rev-parse', 'HEAD')).toBe(headBefore)
    expect(existsSync(join(repository, 'new.txt'))).toBe(false)
  }, 30_000)

  it('reports no-changes for a lane without modifications', async () => {
    const { repository, ctx } = await repoFixture()
    await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-empty' })
    const summary = await ctx.worktreeReview.inspectLane('lane-empty')
    expect(summary.mergeability).toBe('no-changes')
    expect(summary.files).toEqual([])
  }, 30_000)
})
