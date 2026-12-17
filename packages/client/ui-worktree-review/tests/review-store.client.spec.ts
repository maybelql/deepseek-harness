/**
 * The Worktree review controller against scripted `worktreeReview` Remote
 * answers: lane inspection and diff loading (success, refusal, failure),
 * file and turn filters, review submission with and without auto-dispatch,
 * model review, merge success and conflict refusal, conflict-resolution
 * dispatch, and checkpoint restore with a diff refresh.
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { RemoteError, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  HarnessId, LaneDiffSummary, MergeLaneRequest, ReadDiffOptions, RequestModelReviewRequest, SubmitReviewRequest,
} from '@deepseek-ai/dsh-api-remotes/client'
import { WorktreeReviewController } from '../src/client/review-store.ts'

const DIFF = [
  'diff --git a/tracked.txt b/tracked.txt',
  '--- a/tracked.txt',
  '+++ b/tracked.txt',
  '@@ -1 +1 @@',
  '-initial',
  '+lane change',
  '',
].join('\n')

/** One lane summary fixture. */
function summary(laneId: string, overrides: Partial<LaneDiffSummary> = {}): LaneDiffSummary {
  return {
    laneId,
    branch: 'dsh/team/lane-1',
    baseBranch: 'main',
    mergeability: 'clean',
    conflictFiles: [],
    files: [
      { path: 'tracked.txt', status: 'modified', insertions: 1, deletions: 1 },
      { path: 'added.txt', status: 'added', insertions: 3, deletions: 0 },
    ],
    ...overrides,
  }
}

interface Call {
  readonly method: string
  readonly args: readonly unknown[]
}

/** Handler scripts for the `worktreeReview` Remote face; absent handlers fall back to a permissive default. */
interface FaceHandlers {
  inspectLane?: (laneId: string) => Promise<unknown>
  readDiff?: (laneId: string, options?: ReadDiffOptions) => Promise<unknown>
  submitReview?: (request: SubmitReviewRequest) => Promise<unknown>
  requestModelReview?: (request: RequestModelReviewRequest) => Promise<unknown>
  mergeLane?: (request: MergeLaneRequest) => Promise<unknown>
  dispatchConflictResolution?: (laneId: string) => Promise<unknown>
  restoreCheckpoint?: (laneId: string, turn: number) => Promise<unknown>
}

/** The spec's bench: one Context whose `worktreeReview` Remote answers through `handlers`, and a controller over it. */
async function bench(handlers: FaceHandlers = {}) {
  const calls: Call[] = []
  const face = {
    inspectLane: (laneId: string) => {
      calls.push({ method: 'inspectLane', args: [laneId] })
      return (handlers.inspectLane ?? (() => Promise.resolve({ ok: true, value: summary(laneId) })))(laneId)
    },
    readDiff: (laneId: string, options?: ReadDiffOptions) => {
      calls.push({ method: 'readDiff', args: options === undefined ? [laneId] : [laneId, options] })
      return (handlers.readDiff ?? (() => Promise.resolve({ ok: true, value: DIFF })))(laneId, options)
    },
    submitReview: (request: SubmitReviewRequest) => {
      calls.push({ method: 'submitReview', args: [request] })
      const fallback = () => Promise.resolve({
        ok: true as const,
        value: {
          reviewId: 'review-1',
          ...(request.verdict === 'request-changes' && request.autoDispatchFix !== false
            ? { dispatchedMessageId: 'msg-fix-1' }
            : {}),
        },
      })
      return (handlers.submitReview ?? fallback)(request)
    },
    requestModelReview: (request: RequestModelReviewRequest) => {
      calls.push({ method: 'requestModelReview', args: [request] })
      return (handlers.requestModelReview ?? (() => Promise.resolve({
        ok: true as const, value: { reviewerSessionId: 'reviewer-1' },
      })))(request)
    },
    mergeLane: (request: MergeLaneRequest) => {
      calls.push({ method: 'mergeLane', args: [request] })
      return (handlers.mergeLane ?? (() => Promise.resolve({
        ok: true as const, value: { ok: true as const, commitSha: 'abc123' },
      })))(request)
    },
    dispatchConflictResolution: (laneId: string) => {
      calls.push({ method: 'dispatchConflictResolution', args: [laneId] })
      return (handlers.dispatchConflictResolution ?? (() => Promise.resolve({
        ok: true as const, value: { messageId: 'msg-conflict-1' },
      })))(laneId)
    },
    restoreCheckpoint: (laneId: string, turn: number) => {
      calls.push({ method: 'restoreCheckpoint', args: [laneId, turn] })
      return (handlers.restoreCheckpoint ?? (() => Promise.resolve({ ok: true as const, value: undefined })))(laneId, turn)
    },
  }
  const ctx = new Context()
  new TestRemote(ctx, { worktreeReview: face })
  return { ctx, calls, controller: new WorktreeReviewController(ctx) }
}

describe('WorktreeReviewController loading', () => {
  it('loads the lane summary and initial diff into the ready state', async () => {
    const b = await bench()

    await b.controller.load('lane-1')

    const state = b.controller.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.laneId).toBe('lane-1')
    expect(state.error).toBeNull()
    expect(state.summary).toEqual(summary('lane-1'))
    expect(state.diffStatus).toBe('ready')
    expect(state.diff).toBe(DIFF)
    expect(state.diffError).toBeNull()
    expect(state.busy).toEqual([])
    expect(b.calls.map(call => call.method)).toEqual(['inspectLane', 'readDiff'])
    expect(b.calls[0]?.args).toEqual(['lane-1'])
  })

  it('reports a refused inspection as the lane error without reading the diff', async () => {
    const b = await bench({
      inspectLane: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'host refused', {}) }),
    })

    await b.controller.load('lane-1')

    expect(b.controller.store.getSnapshot()).toMatchObject({ status: 'error', error: 'host refused' })
    expect(b.calls.map(call => call.method)).toEqual(['inspectLane'])
  })

  it('reports a thrown inspection as a refusal through its string form', async () => {
    const b = await bench({ inspectLane: () => Promise.resolve().then((): never => { throw 'inspect failed' }) })

    await b.controller.load('lane-1')

    expect(b.controller.store.getSnapshot()).toMatchObject({ status: 'error', error: 'inspect failed' })
  })

  it('keeps the ready summary and records a diff read failure', async () => {
    const b = await bench({ readDiff: () => Promise.reject(new Error('diff failed')) })

    await b.controller.load('lane-1')

    const state = b.controller.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.summary).toEqual(summary('lane-1'))
    expect(state.diffStatus).toBe('error')
    expect(state.diffError).toBe('diff failed')
    expect(state.diff).toBe('')
  })

  it('refuses a second load while the first is in flight', async () => {
    const gate = Promise.withResolvers<undefined>()
    const b = await bench({
      inspectLane: laneId => gate.promise.then(() => ({ ok: true as const, value: summary(laneId) })),
    })
    const first = b.controller.load('lane-1')

    await b.controller.load('lane-1')

    gate.resolve(undefined)
    await first
    expect(b.calls.filter(call => call.method === 'inspectLane')).toHaveLength(1)
    expect(b.controller.store.getSnapshot().status).toBe('ready')
  })

  it('re-reads the diff for the selected file and checkpoint turn range', async () => {
    const b = await bench()
    await b.controller.load('lane-1')
    b.calls.length = 0

    await b.controller.selectFile('tracked.txt')
    expect(b.calls.at(-1)).toEqual({
      method: 'readDiff',
      args: ['lane-1', { file: 'tracked.txt' }],
    })
    expect(b.controller.store.getSnapshot().selectedFile).toBe('tracked.txt')

    await b.controller.setTurnRange(1, 2)
    expect(b.calls.at(-1)).toEqual({
      method: 'readDiff',
      args: ['lane-1', { file: 'tracked.txt', fromTurn: 1, toTurn: 2 }],
    })
    expect(b.controller.store.getSnapshot()).toMatchObject({
      selectedFile: 'tracked.txt', fromTurn: 1, toTurn: 2,
    })

    await b.controller.selectFile(null)
    expect(b.calls.at(-1)).toEqual({
      method: 'readDiff',
      args: ['lane-1', { fromTurn: 1, toTurn: 2 }],
    })
  })

  it('refreshes the summary and diff with the active filters', async () => {
    const b = await bench()
    await b.controller.load('lane-1')
    await b.controller.setTurnRange(2, null)
    b.calls.length = 0

    await b.controller.refresh()

    expect(b.calls).toEqual([
      { method: 'inspectLane', args: ['lane-1'] },
      { method: 'readDiff', args: ['lane-1', { fromTurn: 2 }] },
    ])
  })
})

describe('WorktreeReviewController actions', () => {
  it('submits request-changes with autoDispatchFix and records the dispatched message', async () => {
    const b = await bench()
    await b.controller.load('lane-1')

    const result = await b.controller.submitReview({
      verdict: 'request-changes',
      summary: 'Please guard the branch.',
      comments: [{ file: 'tracked.txt', startLine: 1, endLine: 2, body: 'Use the guarded branch.' }],
      autoDispatchFix: true,
    })

    expect(result).toEqual({ reviewId: 'review-1', dispatchedMessageId: 'msg-fix-1' })
    expect(b.calls.at(-1)).toEqual({
      method: 'submitReview',
      args: [{
        laneId: 'lane-1',
        verdict: 'request-changes',
        summary: 'Please guard the branch.',
        comments: [{ file: 'tracked.txt', startLine: 1, endLine: 2, body: 'Use the guarded branch.' }],
        autoDispatchFix: true,
      }],
    })
    expect(b.controller.store.getSnapshot()).toMatchObject({
      reviewId: 'review-1',
      dispatchedMessageId: 'msg-fix-1',
      actionError: null,
      busy: [],
    })
  })

  it('forwards autoDispatchFix false and does not record a dispatched message', async () => {
    const b = await bench()
    await b.controller.load('lane-1')

    await b.controller.submitReview({
      verdict: 'request-changes',
      summary: 'Note only.',
      autoDispatchFix: false,
    })

    expect(b.calls.at(-1)).toEqual({
      method: 'submitReview',
      args: [{ laneId: 'lane-1', verdict: 'request-changes', summary: 'Note only.', autoDispatchFix: false }],
    })
    const state = b.controller.store.getSnapshot()
    expect(state.dispatchedMessageId).toBeNull()
    expect(state.reviewId).toBe('review-1')
  })

  it('records a refused review submission in actionError and clears busy', async () => {
    const b = await bench({
      submitReview: () => Promise.resolve({
        ok: false, error: new RemoteError('gateway/internal', 'review refused', {}),
      }),
    })
    await b.controller.load('lane-1')

    const result = await b.controller.submitReview({ verdict: 'approve', summary: 'LGTM' })

    expect(result).toBeUndefined()
    expect(b.controller.store.getSnapshot()).toMatchObject({
      actionError: 'review refused',
      reviewId: null,
      busy: [],
    })
  })

  it('starts a model review with the selected harness and optional focus', async () => {
    const b = await bench()
    await b.controller.load('lane-1')

    const result = await b.controller.requestModelReview({
      reviewerHarness: 'claude' as HarnessId,
      focus: 'Check token validation',
    })

    expect(result).toEqual({ reviewerSessionId: 'reviewer-1' })
    expect(b.calls.at(-1)).toEqual({
      method: 'requestModelReview',
      args: [{ laneId: 'lane-1', reviewerHarness: 'claude', focus: 'Check token validation' }],
    })
    expect(b.controller.store.getSnapshot()).toMatchObject({
      reviewerSessionId: 'reviewer-1',
      actionError: null,
      busy: [],
    })
  })

  it('stores a successful merge result', async () => {
    const b = await bench()
    await b.controller.load('lane-1')

    const result = await b.controller.mergeLane({
      strategy: 'squash',
      commitMessage: 'feat: merge lane-1',
      cleanupWorktree: true,
    })

    expect(result).toEqual({ ok: true, commitSha: 'abc123' })
    expect(b.calls.at(-1)).toEqual({
      method: 'mergeLane',
      args: [{
        laneId: 'lane-1',
        strategy: 'squash',
        commitMessage: 'feat: merge lane-1',
        cleanupWorktree: true,
      }],
    })
    expect(b.controller.store.getSnapshot()).toMatchObject({
      mergeResult: { ok: true, commitSha: 'abc123' },
      actionError: null,
      busy: [],
    })
  })

  it('stores a conflict merge refusal as the merge result without an action error', async () => {
    const b = await bench({
      mergeLane: () => Promise.resolve({
        ok: true,
        value: { ok: false, reason: 'conflicts', conflictFiles: ['tracked.txt'] },
      }),
    })
    await b.controller.load('lane-1')

    const result = await b.controller.mergeLane({ strategy: 'squash' })

    expect(result).toEqual({ ok: false, reason: 'conflicts', conflictFiles: ['tracked.txt'] })
    expect(b.controller.store.getSnapshot()).toMatchObject({
      mergeResult: { ok: false, reason: 'conflicts', conflictFiles: ['tracked.txt'] },
      actionError: null,
      busy: [],
    })
  })

  it('dispatches conflict resolution to the current lane', async () => {
    const b = await bench()
    await b.controller.load('lane-1')

    const result = await b.controller.dispatchConflictResolution()

    expect(result).toEqual({ messageId: 'msg-conflict-1' })
    expect(b.calls.at(-1)).toEqual({
      method: 'dispatchConflictResolution',
      args: ['lane-1'],
    })
    expect(b.controller.store.getSnapshot()).toMatchObject({
      conflictMessageId: 'msg-conflict-1',
      actionError: null,
      busy: [],
    })
  })

  it('restores a checkpoint turn and re-reads the diff', async () => {
    const b = await bench()
    await b.controller.load('lane-1')
    b.calls.length = 0

    await b.controller.restoreCheckpoint(2)

    expect(b.calls).toEqual([
      { method: 'restoreCheckpoint', args: ['lane-1', 2] },
      { method: 'readDiff', args: ['lane-1'] },
    ])
    expect(b.controller.store.getSnapshot()).toMatchObject({
      restoredTurn: 2,
      actionError: null,
      busy: [],
      diffStatus: 'ready',
    })
  })
})
