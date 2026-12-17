// @vitest-environment jsdom
/**
 * The Arena panel against hand-built store snapshots: contestant cards with
 * verification badges, launcher validation, focus toggle, judge launch,
 * winner adoption with merge strategy and cleanup, and error/empty states.
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate, responsiveHooks, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {
  ArenaContestantState, ArenaRecord, HarnessId,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ArenaView, type ArenaViewProps } from '../src/client/ArenaView.tsx'
import type { ArenaState, PickWinnerInput, RunJudgeInput } from '../src/client/arena-store.ts'
import type { ArenaStartDraft } from '../src/client/ArenaLauncher.tsx'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const SESSION = 'session-1' as SessionId
const ANTIGRAVITY_SESSION = 'arena-1-antigravity-session' as SessionId
const CODEX_SESSION = 'arena-1-codex-session' as SessionId
const CLAUDE_SESSION = 'arena-1-claude-session' as SessionId

const CONTESTANTS: readonly ArenaContestantState[] = [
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
  {
    sessionId: CLAUDE_SESSION,
    harnessId: 'claude' as HarnessId,
    model: 'claude-sonnet',
    laneId: 'arena-1-claude',
    verifyStatus: 'pending',
  },
]

const ARENA: ArenaRecord = {
  arenaId: 'arena-1',
  parentSessionId: SESSION,
  prompt: 'Implement OAuth login',
  baseCommit: 'abc1234567890',
  verifyCommand: 'pnpm run typecheck',
  contestants: CONTESTANTS,
  status: 'running',
  repositoryRoot: '/repo',
}

function initialState(partial: Partial<ArenaState> = {}): ArenaState {
  return {
    status: 'ready',
    arenas: [ARENA],
    current: ARENA,
    focusedSessionId: null,
    busy: [],
    error: null,
    actionError: null,
    judgeSessionId: null,
    ...partial,
  }
}

/** Render the Arena panel with hand-built store state and recording actions. */
function view(partial: Partial<ArenaState> = {}) {
  const store = createSnapshotStore<ArenaState>(initialState(partial))
  const actions = {
    refresh: vi.fn(async () => {}),
    getArena: vi.fn(async (_arenaId: string) => {}),
    start: vi.fn(async (_draft: ArenaStartDraft) => {}),
    runJudge: vi.fn(async (_request: RunJudgeInput) => {}),
    pickWinner: vi.fn(async (_request: PickWinnerInput) => {}),
    focus: vi.fn((_sessionId: SessionId | null) => {}),
  }
  const unusedHook = (): never => { throw new Error('This panel does not read these global slot sources') }
  const projectionHook = ((_key: string, selector?: (value: undefined) => unknown) => {
    const value = undefined
    return selector === undefined ? value : selector(value)
  }) as ArenaViewProps['useProjection']
  const dismissOverlay = (): void => {}
  const props: ArenaViewProps = {
    sessionId: SESSION,
    presentation: 'docked',
    dismissOverlay,
    ...actions,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(),
    ...themeHooks(),
    usePanelInfo: unusedHook, useWorkspaces: unusedHook, useSessions: unusedHook,
    useConversation: unusedHook, useInput: unusedHook, inputActions: unusedHook as never,
    useChat: unusedHook, useTrajectory: unusedHook,
    useSessionStatus: unusedHook, useSessionRetainInfo: unusedHook, useResource: unusedHook,
    useSession: unusedHook,
    useProjection: projectionHook,
    useArena: bindSnapshotSelector(store),
    t: makeTranslate(en),
  }
  render(<ArenaView {...props} />)
  return { ...actions, store }
}

describe('ArenaView', () => {
  it('refreshes on mount and renders the status, prompt, and contestant verify badges', () => {
    const actions = view()

    expect(actions.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByText(en.title)).toBeTruthy()
    expect(screen.getByText('Implement OAuth login')).toBeTruthy()
    expect(screen.getByText(en['status.running'])).toBeTruthy()
    expect(screen.getByText('Base commit: abc1234567890')).toBeTruthy()
    expect(screen.getAllByText(en['verify.pass'])).toHaveLength(1)
    expect(screen.getAllByText(en['verify.fail'])).toHaveLength(1)
    expect(screen.getAllByText(en['verify.pending'])).toHaveLength(1)
    const antigravity = document.querySelector<HTMLElement>(`[data-contestant-session="${ANTIGRAVITY_SESSION}"]`)
    expect(antigravity?.textContent).toContain('Antigravity')
    expect(antigravity?.textContent).toContain('arena-1-antigravity')
    expect(antigravity?.textContent).toContain('gemini-pro')
    expect(antigravity?.querySelector<HTMLElement>('[data-verify-status="pass"]')).toBeTruthy()
    const codex = document.querySelector<HTMLElement>(`[data-contestant-session="${CODEX_SESSION}"]`)
    expect(codex?.textContent).toContain('Codex')
    expect(codex?.querySelector<HTMLElement>('[data-verify-status="fail"]')).toBeTruthy()
    const claude = document.querySelector<HTMLElement>(`[data-contestant-session="${CLAUDE_SESSION}"]`)
    expect(claude?.textContent).toContain('Claude Code')
    expect(claude?.querySelector<HTMLElement>('[data-verify-status="pending"]')).toBeTruthy()
  })

  it('launches a two-contestant Arena with a prompt and verify command', () => {
    const actions = view()
    const start = screen.getByRole<HTMLButtonElement>('button', { name: en.start })
    expect(start.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText(en.prompt), { target: { value: 'Implement OAuth login' } })
    fireEvent.change(screen.getByLabelText(en.verifyCommand), { target: { value: 'pnpm run typecheck' } })
    expect(start.disabled).toBe(false)
    fireEvent.click(start)

    expect(actions.start).toHaveBeenCalledWith({
      prompt: 'Implement OAuth login',
      contestants: [
        { harnessId: 'antigravity' },
        { harnessId: 'codex' },
      ],
      verifyCommand: 'pnpm run typecheck',
    })
  })

  it('requires at least two contestant harnesses to start', () => {
    const actions = view()
    fireEvent.change(screen.getByLabelText(en.prompt), { target: { value: 'Implement OAuth login' } })
    fireEvent.click(screen.getByLabelText(en['harness.codex']))

    const start = screen.getByRole<HTMLButtonElement>('button', { name: en.start })
    expect(start.disabled).toBe(true)
    fireEvent.click(start)
    expect(actions.start).not.toHaveBeenCalled()
  })

  it('focuses one contestant column and returns to side-by-side comparison', async () => {
    const actions = view()
    const card = document.querySelector<HTMLElement>(`[data-contestant-session="${ANTIGRAVITY_SESSION}"]`)!
    fireEvent.click(within(card).getByRole('button', { name: en.focus }))
    expect(actions.focus).toHaveBeenCalledWith(ANTIGRAVITY_SESSION)

    act(() => {
      actions.store.set(initialState({ focusedSessionId: ANTIGRAVITY_SESSION }))
    })
    expect(document.querySelector('[data-arena-view]')?.getAttribute('data-focused-session'))
      .toBe(ANTIGRAVITY_SESSION)
    expect(document.querySelector(`[data-contestant-session="${ANTIGRAVITY_SESSION}"]`)?.getAttribute('data-focused'))
      .toBe('true')
    const showAll = screen.getAllByRole('button', { name: en.showAll })
    fireEvent.click(showAll[0]!)
    expect(actions.focus).toHaveBeenCalledWith(null)
  })

  it('runs the judge with the selected harness, model, and criteria', () => {
    const actions = view()

    fireEvent.change(screen.getByLabelText(en['judge.harness']), { target: { value: 'claude' } })
    fireEvent.change(screen.getByLabelText(en['judge.model']), { target: { value: 'claude-opus' } })
    fireEvent.change(screen.getByLabelText(en['judge.criteria']), { target: { value: 'Correctness and tests' } })
    fireEvent.click(screen.getByRole('button', { name: en['judge.action'] }))

    expect(actions.runJudge).toHaveBeenCalledWith({
      judgeHarness: 'claude',
      judgeModel: 'claude-opus',
      criteria: 'Correctness and tests',
    })
  })

  it('shows the started judge session id', () => {
    view({ judgeSessionId: 'judge-session-1' as SessionId })
    expect(screen.getByText('Judge session started: judge-session-1')).toBeTruthy()
    expect(document.querySelector('[data-judge-session="judge-session-1"]')).toBeTruthy()
  })

  it('picks a winner with apply-staged merge, commit message, and cleanup disabled', () => {
    const actions = view()

    const strategy = screen.getByLabelText<HTMLSelectElement>(en.mergeStrategy)
    expect([...strategy.options].map(option => option.value)).toEqual(['squash', 'apply-staged'])
    fireEvent.change(strategy, { target: { value: 'apply-staged' } })
    fireEvent.change(screen.getByLabelText(en.commitMessage), {
      target: { value: 'feat: adopt codex' },
    })
    const cleanup = screen.getByLabelText<HTMLInputElement>(en.cleanupLosers)
    expect(cleanup.checked).toBe(true)
    fireEvent.click(cleanup)

    const card = document.querySelector<HTMLElement>(`[data-contestant-session="${CODEX_SESSION}"]`)!
    fireEvent.click(within(card).getByRole('button', { name: en.pickWinner }))

    expect(actions.pickWinner).toHaveBeenCalledWith({
      arenaId: 'arena-1',
      winnerSessionId: CODEX_SESSION,
      mergeStrategy: 'apply-staged',
      commitMessage: 'feat: adopt codex',
      cleanupLosers: false,
    })
  })

  it('picks a winner with the default squash strategy and cleanup enabled', () => {
    const actions = view()
    const card = document.querySelector<HTMLElement>(`[data-contestant-session="${ANTIGRAVITY_SESSION}"]`)!
    fireEvent.click(within(card).getByRole('button', { name: en.pickWinner }))

    expect(actions.pickWinner).toHaveBeenCalledWith({
      arenaId: 'arena-1',
      winnerSessionId: ANTIGRAVITY_SESSION,
      mergeStrategy: 'squash',
      cleanupLosers: true,
    })
  })

  it('marks the adopted winner and completes the Arena', () => {
    view({
      current: { ...ARENA, status: 'completed', winnerSessionId: CODEX_SESSION },
      arenas: [{ ...ARENA, status: 'completed', winnerSessionId: CODEX_SESSION }],
    })

    expect(screen.getByText(en['status.completed'])).toBeTruthy()
    expect(screen.getByText('Adopted arena-1-codex-session')).toBeTruthy()
    const winner = document.querySelector<HTMLElement>(`[data-contestant-session="${CODEX_SESSION}"]`)
    expect(winner?.getAttribute('data-winner')).toBe('true')
    expect(winner?.textContent).toContain(en.winner)
    const pick = within(winner!).getByRole<HTMLButtonElement>('button', { name: en.pickWinner })
    expect(pick.disabled).toBe(true)
  })

  it('shows loading, empty, load error, and action error states', async () => {
    const viewError = view({ status: 'error', error: 'host refused', actionError: 'merge refused' })
    expect(screen.getByText('Failed to load arenas: host refused')).toBeTruthy()
    expect(screen.getByText('Action failed: merge refused')).toBeTruthy()
    await act(async () => {
      viewError.store.set(initialState({ status: 'idle', current: null, arenas: [] }))
    })
    expect(screen.getByText(en.empty)).toBeTruthy()
    cleanup()

    view({ status: 'loading', current: null, arenas: [] })
    expect(screen.getByText(en.loading)).toBeTruthy()
  })
})
