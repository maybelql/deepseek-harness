import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { git, makeSession, messageText, provideWorker, removeTree, setup } from './helpers.ts'

const roots: string[] = []
const disposers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  for (const root of roots.splice(0)) await removeTree(root)
})

async function reviewFixture() {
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

describe('WorktreeReviewService reviews', () => {
  it('records request-changes and dispatches the comments to the bound worker agent', async () => {
    const { repository, ctx } = await reviewFixture()
    const session = await makeSession(ctx, repository)
    const followups = provideWorker(ctx, session)
    await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-review', session })

    const result = await ctx.worktreeReview.submitReview({
      laneId: 'lane-review',
      verdict: 'request-changes',
      summary: 'Please handle the edge case.',
      comments: [
        { file: 'tracked.txt', startLine: 1, endLine: 2, body: 'Use the guarded branch.' },
        { file: 'tracked.txt', startLine: 4, body: 'Add a test.' },
      ],
      autoDispatchFix: true,
    })
    expect(typeof result.reviewId).toBe('string')
    expect(result.reviewId.length).toBeGreaterThan(0)
    expect(result.dispatchedMessageId).toBeDefined()

    const event = session.snapshotEvents().find(entry => entry.type === 'collab/review-submitted')
    expect(event?.data).toEqual({
      reviewId: result.reviewId,
      laneId: 'lane-review',
      reviewerKind: 'human',
      reviewerId: 'user',
      verdict: 'request-changes',
      summary: 'Please handle the edge case.',
      comments: [
        { file: 'tracked.txt', startLine: 1, endLine: 2, body: 'Use the guarded branch.' },
        { file: 'tracked.txt', startLine: 4, body: 'Add a test.' },
      ],
    })
    expect(followups).toHaveLength(1)
    const prompt = messageText(followups[0])
    expect(prompt).toContain('Please handle the edge case.')
    expect(prompt).toContain('tracked.txt:1-2: Use the guarded branch.')
    expect(prompt).toContain('tracked.txt:4: Add a test.')
  }, 30_000)

  it('does not dispatch when autoDispatchFix is false or the verdict is not request-changes', async () => {
    const { repository, ctx } = await reviewFixture()
    const session = await makeSession(ctx, repository)
    const followups = provideWorker(ctx, session)
    await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-quiet', session })

    const comment = await ctx.worktreeReview.submitReview({
      laneId: 'lane-quiet',
      verdict: 'comment',
      summary: 'Looks mostly good.',
    })
    expect(comment.dispatchedMessageId).toBeUndefined()
    const changes = await ctx.worktreeReview.submitReview({
      laneId: 'lane-quiet',
      verdict: 'request-changes',
      summary: 'Fix this.',
      autoDispatchFix: false,
    })
    expect(changes.dispatchedMessageId).toBeUndefined()
    expect(followups).toHaveLength(0)
    expect(session.snapshotEvents().filter(entry => entry.type === 'collab/review-submitted')).toHaveLength(2)
  }, 30_000)

  it('approves and squash-merges with cleanup, emitting lane-merged', async () => {
    const { repository, ctx } = await reviewFixture()
    const session = await makeSession(ctx, repository)
    provideWorker(ctx, session)
    const lane = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-approve', session })
    const base = await git(repository, 'rev-parse', 'HEAD')
    const laneSha = await commitInWorktree(lane.worktreePath, 'feature', 'feature.txt', 'done\n')

    await ctx.worktreeReview.submitReview({
      laneId: 'lane-approve',
      verdict: 'approve',
      summary: 'LGTM',
    })
    const merged = await ctx.worktreeReview.mergeLane({
      laneId: 'lane-approve',
      strategy: 'squash',
      commitMessage: 'feat: merge lane-approve',
      cleanupWorktree: true,
    })
    expect(merged.ok).toBe(true)
    if (!merged.ok) throw new Error('expected merge to succeed')
    expect(merged.commitSha).toBeDefined()
    expect(await git(repository, 'log', '-1', '--format=%s')).toBe('feat: merge lane-approve')
    expect(await git(repository, 'rev-parse', 'HEAD^')).toBe(base)
    expect(await readFile(join(repository, 'feature.txt'), 'utf8')).toBe('done\n')
    expect(laneSha).not.toBe(merged.commitSha)
    expect(existsSync(lane.worktreePath)).toBe(false)
    expect(await git(repository, 'branch', '--list', 'dsh/team/lane-approve')).toBe('')

    const events = session.snapshotEvents()
    expect(events.filter(entry => entry.type === 'collab/review-submitted')).toHaveLength(1)
    const mergedEvent = events.find(entry => entry.type === 'collab/lane-merged')
    expect(mergedEvent?.data).toMatchObject({
      laneId: 'lane-approve',
      targetBranch: 'main',
      strategy: 'squash',
      mergeCommitSha: merged.commitSha,
      mergedBy: { kind: 'human' },
      worktreeCleaned: true,
    })
  }, 30_000)

  it('rejects mergeLane on conflicts with conflict files', async () => {
    const { repository, ctx } = await reviewFixture()
    const session = await makeSession(ctx, repository)
    const lane = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-conflict', session })
    await commitInWorktree(lane.worktreePath, 'lane change', 'tracked.txt', 'lane\n')
    await writeFile(join(repository, 'tracked.txt'), 'main\n')
    await git(repository, 'commit', '-am', 'main change')

    const result = await ctx.worktreeReview.mergeLane({ laneId: 'lane-conflict', strategy: 'squash' })
    expect(result).toEqual({ ok: false, reason: 'conflicts', conflictFiles: ['tracked.txt'] })
    expect(session.snapshotEvents().some(entry => entry.type === 'collab/lane-merged')).toBe(false)
  }, 30_000)

  it('dispatches conflict resolution to the bound worker', async () => {
    const { repository, ctx } = await reviewFixture()
    const session = await makeSession(ctx, repository)
    const followups = provideWorker(ctx, session)
    await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-rebase', session })

    const result = await ctx.worktreeReview.dispatchConflictResolution('lane-rebase')
    expect(result.messageId).toBeDefined()
    expect(followups).toHaveLength(1)
    const prompt = messageText(followups[0])
    expect(prompt).toContain('git rebase main')
    expect(prompt).toContain('dsh/team/lane-rebase')
  }, 30_000)

  it('starts a read-only reviewer session with reviewer harness, model, and focus', async () => {
    const { repository, ctx } = await reviewFixture()
    const reviewerSession = await makeSession(ctx, repository, 'reviewer-session')
    const followups: unknown[] = []
    let createdOptions: unknown
    const handle = {
      agent: {
        id: reviewerSession.id,
        session: reviewerSession,
        followup(message: unknown) { followups.push(message) },
      },
      dispose: async () => undefined,
    }
    ctx.provide('agents', {
      get: () => undefined,
      create: async (options: unknown) => {
        createdOptions = options
        return handle
      },
    } as never)
    const lane = await ctx.worktreeLanes.createLane({ repoRoot: repository, laneId: 'lane-model-review' })

    const result = await ctx.worktreeReview.requestModelReview({
      laneId: 'lane-model-review',
      reviewerHarness: 'codex' as never,
      reviewerModel: 'gpt-5',
      focus: 'error handling',
    })
    expect(result.reviewerSessionId).toBe((createdOptions as { sessionId: string }).sessionId)
    expect(createdOptions).toMatchObject({
      meta: { cwd: lane.worktreePath },
      agentOptions: { provider: 'harness:codex', model: 'gpt-5' },
    })
    expect(reviewerSession.snapshotEvents().find(entry => entry.type === 'harness/permission-mode')?.data)
      .toEqual({ mode: 'read-only' })
    expect(followups).toHaveLength(1)
    const prompt = messageText(followups[0] as never)
    expect(prompt).toContain('error handling')
    expect(prompt).toContain('lane-model-review')
  }, 30_000)
})
