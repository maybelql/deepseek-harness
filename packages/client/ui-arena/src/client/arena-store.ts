/**
 * Arena store: the multi-harness Arena panel's tracked contests, active contest,
 * focused contestant, and per-action busy and error state over the `arena`
 * Remote namespace.
 *
 * Arena listing and reads refuse to overlap with themselves; start, judge, and
 * pick-winner actions are single-flighted by action name so rapid clicks cannot
 * submit twice. Remote refusals and thrown transport failures land in the
 * matching error field — the panel shows the message, never a stack.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.remote merge and the `arena` namespace's endpoint
// keys (via the assembly's /remote re-export) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {
  ArenaContestantState, ArenaMergeStrategy, ArenaPickWinnerRequest, ArenaRecord, ArenaRunJudgeRequest,
  ArenaRunJudgeResult, ArenaStartRequest, ArenaStartResult,
} from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Minimum contestant count accepted by the Arena UI. */
export const ARENA_MIN_CONTESTANTS = 2

/** Maximum contestant count accepted by the Arena UI. */
export const ARENA_MAX_CONTESTANTS = 4

/** Busy state of the panel's single-flight actions. */
export type ArenaAction = 'refresh' | 'getArena' | 'start' | 'runJudge' | 'pickWinner'

/** The Arena panel's snapshot. */
export interface ArenaState {
  /** Arena list load state. */
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  /** Tracked Arenas visible to this panel, in creation order. */
  readonly arenas: readonly ArenaRecord[]
  /** Arena whose contestants and decisions the panel shows; null before one exists. */
  readonly current: ArenaRecord | null
  /** Contestant session currently expanded in focus mode; null compares all columns. */
  readonly focusedSessionId: SessionId | null
  /** Actions currently in flight. */
  readonly busy: readonly ArenaAction[]
  /** Message of the last failed Arena list or read; null otherwise. */
  readonly error: string | null
  /** Message of the last failed start, judge, or pick-winner action. */
  readonly actionError: string | null
  /** Judge session started by the last `runJudge` or recorded on the active Arena. */
  readonly judgeSessionId: SessionId | null
}

const INITIAL: ArenaState = {
  status: 'idle',
  arenas: [],
  current: null,
  focusedSessionId: null,
  busy: [],
  error: null,
  actionError: null,
  judgeSessionId: null,
}

/** Message of a caught value: the Error text, or the string itself. */
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** One Remote answer the controller waits on. */
type Answer<V> =
  | { readonly ok: true; readonly value: V }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** Judge input with an optional active-Arena override. */
export type RunJudgeInput = Omit<ArenaRunJudgeRequest, 'arenaId'> & { readonly arenaId?: string }

/** Winner-pick input with an optional active-Arena override. */
export type PickWinnerInput = Omit<ArenaPickWinnerRequest, 'arenaId'> & { readonly arenaId?: string }

/** Replace or append one Arena record in creation order. */
function upsertArena(arenas: readonly ArenaRecord[], record: ArenaRecord): ArenaRecord[] {
  const index = arenas.findIndex(candidate => candidate.arenaId === record.arenaId)
  if (index === -1) return [...arenas, record]
  return arenas.map((candidate, at) => at === index ? record : candidate)
}

/** Build an optimistic record when the follow-up read after `start` is unavailable. */
function synthesizeArenaRecord(request: ArenaStartRequest, result: ArenaStartResult): ArenaRecord {
  const contestants: ArenaContestantState[] = result.contestantSessionIds.map((sessionId, index) => {
    const requested = request.contestants[index]
    const harnessId = requested?.harnessId ?? ('dsh' as ArenaContestantState['harnessId'])
    return {
      sessionId,
      harnessId,
      model: requested?.model ?? '@default',
      laneId: `${result.arenaId}-${String(harnessId)}`,
    }
  })
  return {
    arenaId: result.arenaId,
    parentSessionId: request.parentSessionId,
    prompt: request.prompt,
    baseCommit: request.baseCommit ?? request.baseRef ?? request.baseBranch ?? '',
    ...(request.verifyCommand === undefined ? {} : { verifyCommand: request.verifyCommand }),
    contestants,
    status: 'running',
    ...(request.repoRoot === undefined ? {} : { repositoryRoot: request.repoRoot }),
  }
}

/** Loads and controls Arena contests for one Session panel section. */
export class ArenaController {
  /** Arena records, active contest, focus, busy, and error state. */
  readonly store: SnapshotStore<ArenaState> = createSnapshotStore(INITIAL)

  /**
   * @param ctx - the browser plugin context carrying the `arena` Remote namespace.
   */
  constructor(
    private readonly ctx: ClientContext,
  ) {}

  private set(patch: Partial<ArenaState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }

  /**
   * List tracked Arenas, optionally filtered to one parent Session, and select
   * the active Arena (keeping the current one when it still exists).
   * @param parentSessionId - parent Session whose Arenas belong to this panel.
   * @returns the tracked Arenas visible to the panel.
   */
  async listArenas(parentSessionId?: SessionId | string): Promise<ArenaRecord[]> {
    const before = this.store.getSnapshot()
    if (before.busy.includes('refresh')) return []
    this.set({ busy: [...before.busy, 'refresh'], status: 'loading', error: null })
    try {
      const result = await this.ctx.remote.arena.listArenas()
      if (!result.ok) throw new Error(result.error.message)
      const arenas = parentSessionId === undefined
        ? result.value
        : result.value.filter(record => String(record.parentSessionId) === String(parentSessionId))
      const after = this.store.getSnapshot()
      const previousId = after.current?.arenaId
      const current = (previousId === undefined
        ? undefined
        : arenas.find(record => record.arenaId === previousId))
        ?? arenas.at(-1)
        ?? null
      const focusedSessionId = after.focusedSessionId !== null
        && current !== null
        && current.contestants.some(contestant => String(contestant.sessionId) === String(after.focusedSessionId))
        ? after.focusedSessionId
        : null
      this.set({
        status: 'ready',
        error: null,
        arenas,
        current,
        focusedSessionId,
        busy: after.busy.filter(member => member !== 'refresh'),
        judgeSessionId: current?.judgeSessionId ?? null,
      })
      return arenas
    } catch (error) {
      const after = this.store.getSnapshot()
      this.set({
        status: 'error',
        error: errorMessage(error),
        busy: after.busy.filter(member => member !== 'refresh'),
      })
      return []
    }
  }

  /**
   * Refresh the Arena list for the panel.
   * @param parentSessionId - parent Session whose Arenas belong to this panel.
   * @returns the tracked Arenas visible to the panel.
   */
  async refresh(parentSessionId?: SessionId | string): Promise<ArenaRecord[]> {
    return this.listArenas(parentSessionId)
  }

  /**
   * Read one Arena by id and make it the active contest.
   * @param arenaId - Arena identifier.
   * @returns the Arena record, or undefined when refused, missing, or busy.
   */
  async getArena(arenaId: string): Promise<ArenaRecord | undefined> {
    const before = this.store.getSnapshot()
    if (before.busy.includes('getArena')) return undefined
    this.set({ busy: [...before.busy, 'getArena'], status: 'loading', error: null })
    try {
      const result = await this.ctx.remote.arena.getArena(arenaId)
      if (!result.ok) throw new Error(result.error.message)
      if (result.value === undefined) throw new Error(`arena not found: ${arenaId}`)
      const record = result.value
      const after = this.store.getSnapshot()
      const focusedSessionId = after.focusedSessionId !== null
        && record.contestants.some(contestant => String(contestant.sessionId) === String(after.focusedSessionId))
        ? after.focusedSessionId
        : null
      this.set({
        status: 'ready',
        error: null,
        current: record,
        arenas: upsertArena(after.arenas, record),
        focusedSessionId,
        busy: after.busy.filter(member => member !== 'getArena'),
        judgeSessionId: record.judgeSessionId ?? null,
      })
      return record
    } catch (error) {
      const after = this.store.getSnapshot()
      this.set({
        status: 'error',
        error: errorMessage(error),
        busy: after.busy.filter(member => member !== 'getArena'),
      })
      return undefined
    }
  }

  /**
   * Start a multi-harness Arena contest, then adopt its record as active.
   * @param request - parent Session, prompt, 2-4 contestants, and optional verification command.
   * @returns the start result, or undefined when refused, invalid, or busy.
   */
  async start(request: ArenaStartRequest): Promise<ArenaStartResult | undefined> {
    const before = this.store.getSnapshot()
    if (before.busy.includes('start')) return undefined
    if (typeof request.prompt !== 'string' || request.prompt.trim().length === 0) {
      this.set({ actionError: 'arena prompt must be a non-empty string' })
      return undefined
    }
    if (request.contestants.length < ARENA_MIN_CONTESTANTS || request.contestants.length > ARENA_MAX_CONTESTANTS) {
      this.set({
        actionError: `arena requires between ${String(ARENA_MIN_CONTESTANTS)} and ${String(ARENA_MAX_CONTESTANTS)} contestants`,
      })
      return undefined
    }
    this.set({ busy: [...before.busy, 'start'], actionError: null })
    try {
      const result = await this.ctx.remote.arena.start(request)
      if (!result.ok) throw new Error(result.error.message)
      const fetched = await this.ctx.remote.arena.getArena(result.value.arenaId).catch(() => undefined)
      const record = fetched !== undefined && fetched.ok && fetched.value !== undefined
        ? fetched.value
        : synthesizeArenaRecord(request, result.value)
      const after = this.store.getSnapshot()
      this.set({
        status: 'ready',
        error: null,
        actionError: null,
        current: record,
        arenas: upsertArena(after.arenas, record),
        focusedSessionId: null,
        judgeSessionId: record.judgeSessionId ?? null,
        busy: after.busy.filter(member => member !== 'start'),
      })
      return result.value
    } catch (error) {
      const after = this.store.getSnapshot()
      this.set({
        busy: after.busy.filter(member => member !== 'start'),
        actionError: errorMessage(error),
      })
      return undefined
    }
  }

  /**
   * Start a judge harness session for the active Arena.
   * @param input - judge harness/model, optional criteria, and optional Arena override.
   * @returns the judge session result, or undefined when refused, missing, or busy.
   */
  async runJudge(input: RunJudgeInput): Promise<ArenaRunJudgeResult | undefined> {
    const arenaId = input.arenaId ?? this.store.getSnapshot().current?.arenaId
    if (arenaId === undefined) {
      this.set({ actionError: 'no active arena' })
      return undefined
    }
    const payload: ArenaRunJudgeRequest = {
      arenaId,
      judgeHarness: input.judgeHarness,
      ...(input.judgeModel === undefined ? {} : { judgeModel: input.judgeModel }),
      ...(input.criteria === undefined ? {} : { criteria: input.criteria }),
    }
    const outcome = await this.runAction(
      'runJudge',
      () => this.ctx.remote.arena.runJudge(payload),
      (value) => {
        const after = this.store.getSnapshot()
        if (after.current?.arenaId !== arenaId) {
          return { judgeSessionId: value.judgeSessionId }
        }
        const current: ArenaRecord = {
          ...after.current,
          status: 'reviewing',
          judgeSessionId: value.judgeSessionId,
        }
        return {
          judgeSessionId: value.judgeSessionId,
          current,
          arenas: upsertArena(after.arenas, current),
        }
      },
    )
    return outcome.ok ? outcome.value : undefined
  }

  /**
   * Adopt a winning contestant, merge its lane, and update the active Arena record.
   * @param input - winner Session, merge strategy, commit message, cleanup switch, optional Arena override.
   * @returns true when the merge was accepted, false when refused or busy.
   */
  async pickWinner(input: PickWinnerInput): Promise<boolean> {
    const arenaId = input.arenaId ?? this.store.getSnapshot().current?.arenaId
    if (arenaId === undefined) {
      this.set({ actionError: 'no active arena' })
      return false
    }
    const mergeStrategy: ArenaMergeStrategy = input.mergeStrategy
    const payload: ArenaPickWinnerRequest = {
      arenaId,
      winnerSessionId: input.winnerSessionId,
      mergeStrategy,
      ...(input.commitMessage === undefined ? {} : { commitMessage: input.commitMessage }),
      ...(input.cleanupLosers === undefined ? {} : { cleanupLosers: input.cleanupLosers }),
    }
    const outcome = await this.runAction(
      'pickWinner',
      () => this.ctx.remote.arena.pickWinner(payload),
      () => {
        const after = this.store.getSnapshot()
        if (after.current?.arenaId !== arenaId) return {}
        const current: ArenaRecord = {
          ...after.current,
          status: 'completed',
          winnerSessionId: input.winnerSessionId,
        }
        return { current, arenas: upsertArena(after.arenas, current) }
      },
    )
    return outcome.ok
  }

  /**
   * Focus one contestant column, or clear focus to compare every column.
   * @param sessionId - contestant Session to focus, or null for side-by-side compare.
   */
  focus(sessionId: SessionId | null): void {
    this.set({ focusedSessionId: sessionId })
  }

  /**
   * Run one keyed action: refuse while the action is busy, clear its error,
   * then publish the outcome or record the failure.
   */
  private async runAction<V>(
    action: ArenaAction,
    call: () => Promise<Answer<V>>,
    accept: (value: V) => Partial<ArenaState>,
  ): Promise<{ readonly ok: true; readonly value: V } | { readonly ok: false }> {
    const before = this.store.getSnapshot()
    if (before.busy.includes(action)) return { ok: false }
    this.set({ busy: [...before.busy, action], actionError: null })
    try {
      const result = await call()
      if (!result.ok) throw new Error(result.error.message)
      const after = this.store.getSnapshot()
      this.set({
        busy: after.busy.filter(member => member !== action),
        actionError: null,
        ...accept(result.value),
      })
      return { ok: true, value: result.value }
    } catch (error) {
      const after = this.store.getSnapshot()
      this.set({
        busy: after.busy.filter(member => member !== action),
        actionError: errorMessage(error),
      })
      return { ok: false }
    }
  }
}
