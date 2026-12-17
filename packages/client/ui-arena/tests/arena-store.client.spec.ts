/**
 * The Arena controller against scripted `arena` Remote answers: Arena listing
 * and active selection, contest start, judge launch, winner adoption with both
 * merge strategies and cleanup switches, focus state, and error handling.
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { RemoteError, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  ArenaPickWinnerRequest, ArenaRecord, ArenaRunJudgeRequest, ArenaStartRequest, HarnessId,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  ArenaController, type PickWinnerInput, type RunJudgeInput,
} from '../src/client/arena-store.ts'

const PARENT = 'session-1' as SessionId
const OTHER_PARENT = 'session-2' as SessionId
const ANTIGRAVITY_SESSION = 'arena-1-antigravity-session' as SessionId
const CODEX_SESSION = 'arena-1-codex-session' as SessionId

function arena(overrides: Partial<ArenaRecord> = {}): ArenaRecord {
  return {
    arenaId: 'arena-1',
    parentSessionId: PARENT,
    prompt: 'Implement OAuth login',
    baseCommit: 'abc123',
    verifyCommand: 'pnpm run typecheck',
    contestants: [
      {
        sessionId: ANTIGRAVITY_SESSION,
        harnessId: 'antigravity' as HarnessId,
        model: 'gemini-pro',
        laneId: 'arena-1-antigravity',
        verifyStatus: 'pass',
      },
      {
        sessionId: CODEX_SESSION,
        harnessId: 'codex' as HarnessId,
        model: 'gpt-5-codex',
        laneId: 'arena-1-codex',
        verifyStatus: 'fail',
      },
    ],
    status: 'running',
    repositoryRoot: '/repo',
    ...overrides,
  }
}

interface Call {
  readonly method: string
  readonly args: readonly unknown[]
}

interface FaceHandlers {
  listArenas?: () => Promise<unknown>
  getArena?: (arenaId: string) => Promise<unknown>
  start?: (request: ArenaStartRequest) => Promise<unknown>
  runJudge?: (request: ArenaRunJudgeRequest) => Promise<unknown>
  pickWinner?: (request: ArenaPickWinnerRequest) => Promise<unknown>
}

/** The spec's bench: one Context whose `arena` Remote answers through `handlers`, and a controller over it. */
async function bench(handlers: FaceHandlers = {}) {
  const calls: Call[] = []
  const primary = arena()
  const other = arena({
    arenaId: 'arena-2',
    parentSessionId: OTHER_PARENT,
    prompt: 'Other session assignment',
  })
  const face = {
    listArenas: () => {
      calls.push({ method: 'listArenas', args: [] })
      return (handlers.listArenas ?? (() => Promise.resolve({ ok: true, value: [primary, other] })))()
    },
    getArena: (arenaId: string) => {
      calls.push({ method: 'getArena', args: [arenaId] })
      return (handlers.getArena ?? (() => Promise.resolve({
        ok: true,
        value: arenaId === primary.arenaId ? primary : undefined,
      })))(arenaId)
    },
    start: (request: ArenaStartRequest) => {
      calls.push({ method: 'start', args: [request] })
      return (handlers.start ?? (() => Promise.resolve({
        ok: true,
        value: {
          arenaId: 'arena-new',
          contestantSessionIds: [
            'arena-new-antigravity-session' as SessionId,
            'arena-new-codex-session' as SessionId,
          ],
        },
      })))(request)
    },
    runJudge: (request: ArenaRunJudgeRequest) => {
      calls.push({ method: 'runJudge', args: [request] })
      return (handlers.runJudge ?? (() => Promise.resolve({
        ok: true,
        value: { judgeSessionId: 'judge-1' as SessionId },
      })))(request)
    },
    pickWinner: (request: ArenaPickWinnerRequest) => {
      calls.push({ method: 'pickWinner', args: [request] })
      return (handlers.pickWinner ?? (() => Promise.resolve({ ok: true, value: undefined })))(request)
    },
  }
  const ctx = new Context()
  new TestRemote(ctx, { arena: face })
  return { ctx, calls, controller: new ArenaController(ctx) }
}

describe('ArenaController reads and focus', () => {
  it('refreshes and filters Arenas for the parent Session, selecting the latest', async () => {
    const b = await bench()

    const arenas = await b.controller.refresh(PARENT)

    expect(arenas.map(record => record.arenaId)).toEqual(['arena-1'])
    expect(b.calls).toEqual([{ method: 'listArenas', args: [] }])
    expect(b.controller.store.getSnapshot()).toMatchObject({
      status: 'ready',
      error: null,
      busy: [],
      current: { arenaId: 'arena-1' },
    })
    expect(b.controller.store.getSnapshot().arenas).toHaveLength(1)
  })

  it('loads one Arena by id and records its judge session', async () => {
    const judged = arena({ status: 'reviewing', judgeSessionId: 'judge-prev' as SessionId })
    const b = await bench({ getArena: () => Promise.resolve({ ok: true, value: judged }) })

    const record = await b.controller.getArena('arena-1')

    expect(record).toEqual(judged)
    expect(b.calls).toEqual([{ method: 'getArena', args: ['arena-1'] }])
    expect(b.controller.store.getSnapshot()).toMatchObject({
      status: 'ready',
      current: judged,
      judgeSessionId: 'judge-prev',
      busy: [],
    })
  })

  it('reports a refused list as the load error', async () => {
    const b = await bench({
      listArenas: () => Promise.resolve({
        ok: false,
        error: new RemoteError('gateway/internal', 'list refused', {}),
      }),
    })

    await b.controller.refresh(PARENT)

    expect(b.controller.store.getSnapshot()).toMatchObject({
      status: 'error',
      error: 'list refused',
      busy: [],
    })
  })

  it('stores and clears the focused contestant Session', async () => {
    const b = await bench()

    b.controller.focus(CODEX_SESSION)
    expect(b.controller.store.getSnapshot().focusedSessionId).toBe(CODEX_SESSION)

    b.controller.focus(null)
    expect(b.controller.store.getSnapshot().focusedSessionId).toBeNull()
  })
})

describe('ArenaController start', () => {
  it('starts a two-contestant Arena with prompt and verify command', async () => {
    const b = await bench()
    const request: ArenaStartRequest = {
      parentSessionId: PARENT,
      prompt: 'Implement OAuth login',
      contestants: [
        { harnessId: 'antigravity' as HarnessId },
        { harnessId: 'codex' as HarnessId },
      ],
      verifyCommand: 'pnpm run typecheck',
    }

    const result = await b.controller.start(request)

    expect(result).toEqual({
      arenaId: 'arena-new',
      contestantSessionIds: [
        'arena-new-antigravity-session',
        'arena-new-codex-session',
      ],
    })
    expect(b.calls.map(call => call.method)).toEqual(['start', 'getArena'])
    expect(b.calls[0]?.args).toEqual([request])
    expect(b.calls[1]?.args).toEqual(['arena-new'])
    const state = b.controller.store.getSnapshot()
    expect(state).toMatchObject({
      status: 'ready',
      error: null,
      actionError: null,
      busy: [],
      focusedSessionId: null,
      judgeSessionId: null,
      current: {
        arenaId: 'arena-new',
        prompt: 'Implement OAuth login',
        verifyCommand: 'pnpm run typecheck',
        status: 'running',
      },
    })
    expect(state.current?.contestants).toHaveLength(2)
    expect(state.current?.contestants.map(contestant => contestant.harnessId))
      .toEqual(['antigravity', 'codex'])
    expect(state.arenas.map(record => record.arenaId)).toContain('arena-new')
  })

  it('rejects contestant counts outside 2-4 and empty prompts before calling the Host', async () => {
    const b = await bench()

    const tooFew = await b.controller.start({
      parentSessionId: PARENT,
      prompt: 'Task',
      contestants: [{ harnessId: 'codex' as HarnessId }],
    })
    expect(tooFew).toBeUndefined()
    expect(b.controller.store.getSnapshot().actionError).toContain('between 2 and 4')

    const tooMany = await b.controller.start({
      parentSessionId: PARENT,
      prompt: 'Task',
      contestants: [
        { harnessId: 'antigravity' as HarnessId },
        { harnessId: 'codex' as HarnessId },
        { harnessId: 'claude' as HarnessId },
        { harnessId: 'dsh' as HarnessId },
        { harnessId: 'antigravity' as HarnessId },
      ],
    })
    expect(tooMany).toBeUndefined()
    expect(b.controller.store.getSnapshot().actionError).toContain('between 2 and 4')

    const emptyPrompt = await b.controller.start({
      parentSessionId: PARENT,
      prompt: '   ',
      contestants: [
        { harnessId: 'codex' as HarnessId },
        { harnessId: 'claude' as HarnessId },
      ],
    })
    expect(emptyPrompt).toBeUndefined()
    expect(b.controller.store.getSnapshot().actionError).toContain('prompt')
    expect(b.calls).toEqual([])
  })

  it('records a refused start in actionError without creating an Arena', async () => {
    const b = await bench({
      start: () => Promise.resolve({
        ok: false,
        error: new RemoteError('gateway/internal', 'start refused', {}),
      }),
    })

    const result = await b.controller.start({
      parentSessionId: PARENT,
      prompt: 'Task',
      contestants: [
        { harnessId: 'codex' as HarnessId },
        { harnessId: 'claude' as HarnessId },
      ],
    })

    expect(result).toBeUndefined()
    expect(b.controller.store.getSnapshot()).toMatchObject({
      actionError: 'start refused',
      current: null,
      busy: [],
    })
  })
})

describe('ArenaController judge and winner adoption', () => {
  it('starts the judge with selected harness, model, and criteria, then records the session', async () => {
    const b = await bench()
    await b.controller.refresh(PARENT)
    b.calls.length = 0
    const input: RunJudgeInput = {
      judgeHarness: 'claude' as HarnessId,
      judgeModel: 'claude-opus',
      criteria: 'Correctness and tests',
    }

    const result = await b.controller.runJudge(input)

    expect(result).toEqual({ judgeSessionId: 'judge-1' })
    expect(b.calls).toEqual([{
      method: 'runJudge',
      args: [{
        arenaId: 'arena-1',
        judgeHarness: 'claude',
        judgeModel: 'claude-opus',
        criteria: 'Correctness and tests',
      }],
    }])
    expect(b.controller.store.getSnapshot()).toMatchObject({
      judgeSessionId: 'judge-1',
      actionError: null,
      busy: [],
      current: { arenaId: 'arena-1', status: 'reviewing', judgeSessionId: 'judge-1' },
    })
    expect(b.controller.store.getSnapshot().arenas[0]?.status).toBe('reviewing')
  })

  it('adopts a winner with squash and cleanupLosers enabled', async () => {
    const b = await bench()
    await b.controller.refresh(PARENT)
    b.calls.length = 0
    const input: PickWinnerInput = {
      arenaId: 'arena-1',
      winnerSessionId: CODEX_SESSION,
      mergeStrategy: 'squash',
      commitMessage: 'feat: adopt codex',
      cleanupLosers: true,
    }

    const picked = await b.controller.pickWinner(input)

    expect(picked).toBe(true)
    expect(b.calls).toEqual([{
      method: 'pickWinner',
      args: [{
        arenaId: 'arena-1',
        winnerSessionId: CODEX_SESSION,
        mergeStrategy: 'squash',
        commitMessage: 'feat: adopt codex',
        cleanupLosers: true,
      }],
    }])
    expect(b.controller.store.getSnapshot()).toMatchObject({
      actionError: null,
      busy: [],
      current: { arenaId: 'arena-1', status: 'completed', winnerSessionId: CODEX_SESSION },
    })
    expect(b.controller.store.getSnapshot().arenas[0]).toMatchObject({
      status: 'completed',
      winnerSessionId: CODEX_SESSION,
    })
  })

  it('adopts a winner with apply-staged and cleanupLosers disabled', async () => {
    const b = await bench()
    await b.controller.refresh(PARENT)
    b.calls.length = 0

    const picked = await b.controller.pickWinner({
      winnerSessionId: ANTIGRAVITY_SESSION,
      mergeStrategy: 'apply-staged',
      cleanupLosers: false,
    })

    expect(picked).toBe(true)
    expect(b.calls).toEqual([{
      method: 'pickWinner',
      args: [{
        arenaId: 'arena-1',
        winnerSessionId: ANTIGRAVITY_SESSION,
        mergeStrategy: 'apply-staged',
        cleanupLosers: false,
      }],
    }])
    expect(b.controller.store.getSnapshot().current).toMatchObject({
      status: 'completed',
      winnerSessionId: ANTIGRAVITY_SESSION,
    })
  })

  it('records a refused winner merge in actionError', async () => {
    const b = await bench({
      pickWinner: () => Promise.resolve({
        ok: false,
        error: new RemoteError('gateway/internal', 'merge refused', {}),
      }),
    })
    await b.controller.refresh(PARENT)

    const picked = await b.controller.pickWinner({
      winnerSessionId: CODEX_SESSION,
      mergeStrategy: 'squash',
    })

    expect(picked).toBe(false)
    expect(b.controller.store.getSnapshot()).toMatchObject({
      actionError: 'merge refused',
      busy: [],
      current: { arenaId: 'arena-1', status: 'running' },
    })
  })
})
