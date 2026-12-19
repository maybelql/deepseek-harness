// @vitest-environment jsdom
/**
 * The Worktree review drawer against hand-built store snapshots: header
 * summary and mergeability, unified diff rendering, file selection, line
 * comments, human approve/request-changes, model cross-review, merge
 * strategies, and the conflict-resolution branch.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate, responsiveHooks, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { LaneDiffSummary } from '@deepseek-ai/dsh-api-remotes/client'
import type { WorktreeLaneProjection } from '@deepseek-ai/dsh-collab-worktree-lanes/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  MERGE_STRATEGIES, WorktreeReviewDrawer, type WorktreeReviewDrawerProps,
} from '../src/client/WorktreeReviewDrawer.tsx'
import type { WorktreeReviewState } from '../src/client/review-store.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const SESSION = 'session-1' as SessionId
const LANE_ID = 'lane-1'

const SUMMARY: LaneDiffSummary = {
  laneId: LANE_ID,
  branch: 'dsh/team/lane-1',
  baseBranch: 'main',
  mergeability: 'clean',
  conflictFiles: [],
  files: [
    { path: 'src/auth/oauth.ts', status: 'modified', insertions: 2, deletions: 1 },
    { path: 'tests/auth.spec.ts', status: 'added', insertions: 3, deletions: 0 },
  ],
}

const DIFF = [
  'diff --git a/src/auth/oauth.ts b/src/auth/oauth.ts',
  '--- a/src/auth/oauth.ts',
  '+++ b/src/auth/oauth.ts',
  '@@ -42,2 +42,3 @@',
  ' const token = await exchange(code)',
  '-if (!token) throw new Error()',
  '+if (!token.sub) throw new AuthError()',
  '+return verifyJwt(token.id_token)',
  '',
].join('\n')

const LANE: WorktreeLaneProjection = {
  laneId: LANE_ID,
  branch: 'dsh/team/lane-1',
  baseBranch: 'main',
  worktreePath: '/repo/.agents/worktrees/lane-1',
  access: 'write',
  reviewStatus: 'ready',
}

function initialState(partial: Partial<WorktreeReviewState> = {}): WorktreeReviewState {
  return {
    status: 'ready',
    laneId: LANE_ID,
    error: null,
    summary: SUMMARY,
    diff: DIFF,
    diffStatus: 'ready',
    diffError: null,
    selectedFile: null,
    fromTurn: undefined,
    toTurn: undefined,
    busy: [],
    actionError: null,
    reviewId: null,
    dispatchedMessageId: null,
    reviewerSessionId: null,
    mergeResult: null,
    conflictMessageId: null,
    restoredTurn: null,
    ...partial,
  }
}

function projectionHook(lane: WorktreeLaneProjection | null) {
  return ((_key: 'worktreeLane', selector?: (value: WorktreeLaneProjection | undefined) => unknown) => {
    const value = lane ?? undefined
    return selector === undefined ? value : selector(value)
  }) as WorktreeReviewDrawerProps['useProjection']
}

/** Render the drawer with hand-built store state and recording actions. */
function view(partial: Partial<WorktreeReviewState> = {}, options: { lane?: WorktreeLaneProjection | null } = {}) {
  const store = createSnapshotStore<WorktreeReviewState>(initialState(partial))
  const actions = {
    load: vi.fn(async (_laneId: string) => {}),
    refresh: vi.fn(async () => {}),
    readDiff: vi.fn(async () => {}),
    selectFile: vi.fn(async (_file: string | null) => {}),
    setTurnRange: vi.fn(async (_fromTurn: number | null, _toTurn: number | null) => {}),
    submitReview: vi.fn(async (_request: unknown) => {}),
    requestModelReview: vi.fn(async (_request: unknown) => {}),
    mergeLane: vi.fn(async (_request: unknown) => {}),
    dispatchConflictResolution: vi.fn(async () => {}),
    restoreCheckpoint: vi.fn(async (_turn: number) => {}),
  }
  const unusedHook = (): never => { throw new Error('This drawer does not read these global slot sources') }
  const dismissOverlay = (): void => {}
  const props: ComponentProps<typeof WorktreeReviewDrawer> = {
    sessionId: SESSION,
    useProjection: projectionHook(options.lane === undefined ? LANE : options.lane),
    presentation: 'docked',
    dismissOverlay,
    ...actions,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(),
    ...themeHooks(),
    useConversation: unusedHook, useInput: unusedHook, inputActions: unusedHook as never,
    useChat: unusedHook, useTrajectory: unusedHook,
    usePanelInfo: unusedHook, useWorkspaces: unusedHook, useSessions: unusedHook,
    useSessionStatus: unusedHook, useSessionRetainInfo: unusedHook, useResource: unusedHook,
    useSession: unusedHook,
    useWorktreeReview: bindSnapshotSelector(store),
    t: makeTranslate(en),
  }
  render(<WorktreeReviewDrawer {...props} />)
  return { ...actions, store }
}

describe('WorktreeReviewDrawer', () => {
  it('renders the lane header, stats, mergeability, files, and unified diff', () => {
    const actions = view()

    expect(actions.load).toHaveBeenCalledWith(LANE_ID)
    expect(screen.getByText('dsh/team/lane-1')).toBeTruthy()
    expect(screen.getByText('Target branch: main')).toBeTruthy()
    expect(screen.getByText(en['mergeability.clean'])).toBeTruthy()
    expect(screen.getByText('+5')).toBeTruthy()
    expect(screen.getByText('-1')).toBeTruthy()
    expect(screen.getByText('2 files')).toBeTruthy()

    const added = document.querySelector<HTMLElement>('[data-new-line="43"]')
    expect(added?.textContent).toContain('if (!token.sub) throw new AuthError()')
    expect(added?.getAttribute('data-kind')).toBe('addition')
    const removed = document.querySelector<HTMLElement>('[data-old-line="43"]')
    expect(removed?.textContent).toContain('if (!token) throw new Error()')
    expect(removed?.getAttribute('data-kind')).toBe('deletion')
    expect(document.querySelector('[data-diff-file="src/auth/oauth.ts"]')?.textContent)
      .toContain('return verifyJwt(token.id_token)')
  })

  it('renders nothing when the Session has no worktree lane', () => {
    view({ laneId: null, status: 'idle', summary: null, diff: '' }, { lane: null })
    expect(document.querySelector('[data-worktree-review]')).toBeNull()
  })

  it('selects a file filter and returns to all files', () => {
    const actions = view()

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-file-path="src/auth/oauth.ts"]')!)
    expect(actions.selectFile).toHaveBeenCalledWith('src/auth/oauth.ts')
    fireEvent.click(screen.getByRole('button', { name: en.allFiles }))
    expect(actions.selectFile).toHaveBeenCalledWith(null)
  })

  it('adds a line comment and submits request-changes with auto-dispatch', () => {
    const actions = view()

    fireEvent.click(screen.getByRole('button', { name: 'Comment on line 43' }))
    fireEvent.change(screen.getByLabelText(en['review.summary']), { target: { value: 'Needs audience check' } })
    fireEvent.change(screen.getByRole('spinbutton', { name: en['review.endLine'] }), { target: { value: '44' } })
    fireEvent.change(screen.getByPlaceholderText(en['review.commentBodyPlaceholder']), {
      target: { value: 'Validate the audience claim.' },
    })
    fireEvent.click(screen.getByRole('button', { name: en['review.saveComment'] }))

    const draft = document.querySelector<HTMLElement>('[data-draft-comment]')
    expect(draft?.textContent).toContain('Line 43-44')
    expect(draft?.textContent).toContain('Validate the audience claim.')
    expect(screen.getByText('Pending comments (1)')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Request changes (1 comments)' }))
    expect(actions.submitReview).toHaveBeenCalledWith({
      verdict: 'request-changes',
      summary: 'Needs audience check',
      comments: [{ file: 'src/auth/oauth.ts', startLine: 43, endLine: 44, body: 'Validate the audience claim.' }],
      autoDispatchFix: true,
    })

    fireEvent.click(screen.getByRole('button', { name: en['review.removeComment'] }))
    expect(document.querySelector('[data-draft-comment]')).toBeNull()
    expect(screen.queryByText('Validate the audience claim.')).toBeNull()
  })

  it('submits an approval verdict', () => {
    const actions = view()

    fireEvent.click(screen.getByRole('button', { name: en['review.approve'] }))
    expect(actions.submitReview).toHaveBeenCalledWith({ verdict: 'approve', summary: '', comments: [] })
  })

  it('selects a multi-line range with Shift-click and saves one range comment', () => {
    view()

    fireEvent.click(screen.getByRole('button', { name: 'Comment on line 43' }))
    expect(document.querySelector('[data-diff-draft]')?.textContent).toContain('L43')
    fireEvent.click(screen.getByRole('button', { name: 'Comment on line 44' }), { shiftKey: true })
    expect(document.querySelector('[data-diff-draft]')?.textContent).toContain('L43-L44')
    const endLine = screen.getByRole('spinbutton', { name: en['review.endLine'] }) as HTMLInputElement
    expect(endLine.value).toBe('44')
    fireEvent.change(screen.getByPlaceholderText(en['review.commentBodyPlaceholder']), {
      target: { value: 'Cover the whole addition.' },
    })
    fireEvent.click(screen.getByRole('button', { name: en['review.saveComment'] }))

    const draft = document.querySelector<HTMLElement>('[data-draft-comment]')
    expect(draft?.textContent).toContain('Line 43-44')
    expect(draft?.textContent).toContain('Cover the whole addition.')
    expect(document.querySelector('[data-diff-draft]')).toBeNull()
  })

  it('starts and extends a range from line-number buttons', () => {
    view()

    fireEvent.click(screen.getByRole('button', { name: 'Select line 43' }))
    fireEvent.click(screen.getByRole('button', { name: 'Select line 44' }), { shiftKey: true })
    const draft = document.querySelector<HTMLElement>('[data-diff-draft]')
    expect(draft?.textContent).toContain('L43-L44')
    expect(draft?.getAttribute('data-start-line')).toBe('43')
    expect(draft?.getAttribute('data-end-line')).toBe('44')
  })

  it('defers the visible busy label by 200 ms while disabling immediately', () => {
    vi.useFakeTimers()
    try {
      const actions = view()
      act(() => { actions.store.set(initialState({ busy: ['submitReview'] })) })
      const disabled = screen.getByRole<HTMLButtonElement>('button', { name: en['review.approve'] })
      expect(disabled.disabled).toBe(true)
      act(() => { vi.advanceTimersByTime(199) })
      expect(screen.getByRole<HTMLButtonElement>('button', { name: en['review.approve'] }).disabled).toBe(true)
      act(() => { vi.advanceTimersByTime(1) })
      expect(screen.getByRole('button', { name: en['review.submitting'] })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('requests a model review with the selected harness and focus', () => {
    const actions = view()

    fireEvent.change(screen.getByLabelText(en['model.harness']), { target: { value: 'claude' } })
    fireEvent.change(screen.getByLabelText(en['model.focus']), { target: { value: 'Check token validation' } })
    fireEvent.click(screen.getByRole('button', { name: en['model.action'] }))

    expect(actions.requestModelReview).toHaveBeenCalledWith({
      reviewerHarness: 'claude',
      focus: 'Check token validation',
    })
  })

  it('applies checkpoint ranges and restores a checkpoint turn', () => {
    const actions = view()

    fireEvent.change(screen.getByLabelText(en['checkpoint.fromTurn']), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText(en['checkpoint.toTurn']), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: en['checkpoint.apply'] }))
    expect(actions.setTurnRange).toHaveBeenCalledWith(1, 2)

    fireEvent.change(screen.getByLabelText(en['checkpoint.turn']), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: en['checkpoint.restore'] }))
    expect(actions.restoreCheckpoint).toHaveBeenCalledWith(2)
  })

  it('merges with the selected strategy, commit message, and cleanup switch', () => {
    const actions = view()

    const strategy = screen.getByLabelText(en['merge.strategy']) as HTMLSelectElement
    expect([...strategy.options].map(option => option.value)).toEqual([...MERGE_STRATEGIES])
    expect(strategy.value).toBe('squash')
    fireEvent.change(strategy, { target: { value: 'squash' } })
    fireEvent.change(screen.getByLabelText(en['merge.commitMessage']), {
      target: { value: 'feat: merge lane-1' },
    })
    const cleanup = screen.getByRole<HTMLInputElement>('checkbox')
    expect(cleanup.checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: en['merge.action'] }))

    expect(actions.mergeLane).toHaveBeenCalledWith({
      strategy: 'squash',
      commitMessage: 'feat: merge lane-1',
      cleanupWorktree: true,
    })
  })

  it('shows conflicting files and dispatches conflict resolution instead of merging', () => {
    const actions = view({
      summary: {
        ...SUMMARY,
        mergeability: 'conflicts',
        conflictFiles: ['src/auth/oauth.ts'],
      },
    })

    expect(screen.getByText(en['mergeability.conflicts'].replace('{count}', '1'))).toBeTruthy()
    expect(screen.getByText('Conflicting files: src/auth/oauth.ts')).toBeTruthy()
    const merge = screen.getByRole<HTMLButtonElement>('button', { name: en['merge.action'] })
    expect(merge.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: en['merge.resolveConflicts'] }))
    expect(actions.dispatchConflictResolution).toHaveBeenCalledTimes(1)
  })

  it('renders loading, diff failure, and merge result states', async () => {
    const loading = view({ status: 'loading', summary: null, diffStatus: 'idle', diff: '' })
    expect(screen.getByText(en.loading)).toBeTruthy()
    loading.store.set(initialState({ diff: '', diffStatus: 'error', diffError: 'boom' }))
    await waitFor(() => {
      expect(screen.getByText('Failed to read diff: boom')).toBeTruthy()
    })

    cleanup()
    view({ mergeResult: { ok: true, commitSha: 'abc123' } })
    expect(screen.getByText('Merged (abc123)')).toBeTruthy()
  })

  it('shows a load error and an action error', () => {
    view({ status: 'error', error: 'host refused', actionError: 'merge refused' })
    expect(screen.getByText('Failed to load lane: host refused')).toBeTruthy()
    expect(screen.getByText('Action failed: merge refused')).toBeTruthy()
  })
})
