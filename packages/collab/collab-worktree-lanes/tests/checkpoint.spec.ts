import { access, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  captureCheckpoint,
  cleanupCheckpoints,
  listCheckpoints,
  restoreCheckpoint,
} from '../src/checkpoint.ts'
import { createRepository, git, removeTree } from './helpers.ts'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await removeTree(root)
})

async function laneWorktree(): Promise<{ repository: string; worktree: string; baseCommit: string }> {
  const repository = await createRepository()
  roots.push(repository)
  const baseCommit = await git(repository, 'rev-parse', 'HEAD')
  const worktree = join(repository, '.agents', 'worktrees', 'lane-a')
  await git(repository, 'worktree', 'add', '-b', 'dsh/team/lane-a', worktree, 'HEAD')
  return { repository, worktree, baseCommit }
}

describe('hidden Git ref checkpoints', () => {
  it('captures two turns under hidden refs without moving HEAD, lists them, and restores turn 1', async () => {
    const { repository, worktree, baseCommit } = await laneWorktree()
    const sessionId = 'session-1'

    await writeFile(join(worktree, 'tracked.txt'), 'turn-1\n')
    await writeFile(join(worktree, 'added-1.txt'), 'one\n')
    const first = await captureCheckpoint({ worktreePath: worktree, sessionId, turn: 1, laneId: 'lane-a', baseCommit })
    expect(first).toMatchObject({
      laneId: 'lane-a',
      turn: 1,
      refName: `refs/dsh/checkpoints/${sessionId}/turn-1`,
      filesChanged: 2,
      insertions: 2,
      deletions: 1,
    })
    expect(await git(worktree, 'rev-parse', first.refName)).toBe(first.commitSha)
    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(baseCommit)
    expect(await git(worktree, 'rev-list', '--count', 'HEAD')).toBe('1')
    expect(await git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe('dsh/team/lane-a')

    await writeFile(join(worktree, 'tracked.txt'), 'turn-2\n')
    await writeFile(join(worktree, 'added-2.txt'), 'two\n')
    const second = await captureCheckpoint(worktree, sessionId, 2, 'lane-a', baseCommit)
    expect(second.filesChanged).toBe(3)
    expect(await git(worktree, 'rev-parse', second.refName)).toBe(second.commitSha)
    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(baseCommit)
    expect(await git(worktree, 'rev-list', '--count', 'HEAD')).toBe('1')

    const listed = await listCheckpoints(repository, sessionId)
    expect(listed.map(record => [record.turn, record.refName, record.commitSha])).toEqual([
      [1, first.refName, first.commitSha],
      [2, second.refName, second.commitSha],
    ])
    expect(listed[0]?.laneId).toBe('lane-a')

    await restoreCheckpoint(worktree, first.refName)
    expect(await readFile(join(worktree, 'tracked.txt'), 'utf8')).toBe('turn-1\n')
    expect(await readFile(join(worktree, 'added-1.txt'), 'utf8')).toBe('one\n')
    await expect(access(join(worktree, 'added-2.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(baseCommit)
    expect(await git(worktree, 'rev-list', '--count', 'HEAD')).toBe('1')

    expect(await cleanupCheckpoints(repository, sessionId)).toBe(2)
    expect(await listCheckpoints(repository, sessionId)).toEqual([])
    expect(await git(repository, 'for-each-ref', `refs/dsh/checkpoints/${sessionId}/`)).toBe('')
  }, 30_000)

  it('restores files deleted after a checkpoint', async () => {
    const { worktree, baseCommit } = await laneWorktree()
    const sessionId = 'session-delete'
    await writeFile(join(worktree, 'tracked.txt'), 'kept\n')
    const checkpoint = await captureCheckpoint(worktree, { sessionId, turn: 3, baseCommit })
    await rm(join(worktree, 'tracked.txt'))
    await restoreCheckpoint(worktree, checkpoint.refName)
    expect(await readFile(join(worktree, 'tracked.txt'), 'utf8')).toBe('kept\n')
  }, 30_000)
})
