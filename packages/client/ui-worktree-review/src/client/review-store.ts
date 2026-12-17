/**
 * Worktree review store: the Worktree Diff review drawer's lane summary, diff
 * text, filter state, and per-action busy and error state over the
 * `worktreeReview` Remote namespace.
 *
 * Lane inspection and diff reads refuse to overlap with themselves; review,
 * model-review, merge, conflict-resolution, and checkpoint-restore actions are
 * single-flighted by action name so rapid clicks cannot submit twice. Remote
 * refusals and thrown transport failures land in the matching error field —
 * the drawer shows the message, never a stack.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.remote merge and the `worktreeReview` namespace's
// endpoint keys (via the assembly's /remote re-export) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {
  DispatchConflictResolutionResult, LaneDiffSummary, MergeLaneRequest, MergeLaneResult, ReadDiffOptions,
  RequestModelReviewRequest, RequestModelReviewResult, SubmitReviewRequest, SubmitReviewResult,
} from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'

/** Busy state of the drawer's single-flight actions. */
export type ReviewAction =
  | 'submitReview'
  | 'requestModelReview'
  | 'mergeLane'
  | 'dispatchConflictResolution'
  | 'restoreCheckpoint'

/** The Worktree review drawer's snapshot. */
export interface WorktreeReviewState {
  /** Lane summary load state. */
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  /** Lane whose summary and diff the store currently holds. */
  readonly laneId: string | null
  /** Message of the last failed lane inspection; null otherwise. */
  readonly error: string | null
  /** Latest lane diff summary and merge-tree precheck; null before the first load. */
  readonly summary: LaneDiffSummary | null
  /** Latest unified diff text. */
  readonly diff: string
  /** Diff read state. */
  readonly diffStatus: 'idle' | 'loading' | 'ready' | 'error'
  /** Message of the last failed diff read; null otherwise. */
  readonly diffError: string | null
  /** File filter currently applied to diff reads; null shows every file. */
  readonly selectedFile: string | null
  /** Starting hidden checkpoint turn; undefined starts from the lane baseline. */
  readonly fromTurn: number | undefined
  /** Ending hidden checkpoint turn; undefined ends at the lane head. */
  readonly toTurn: number | undefined
  /** Actions currently in flight. */
  readonly busy: readonly ReviewAction[]
  /** Message of the last failed review, model-review, merge, or checkpoint action. */
  readonly actionError: string | null
  /** Review id from the last successful submission. */
  readonly reviewId: string | null
  /** Worker message id queued when the last review dispatched fixes. */
  readonly dispatchedMessageId: string | null
  /** Reviewer Session id started by the last model review request. */
  readonly reviewerSessionId: string | null
  /** Latest merge outcome, including a conflicts or dirty-target refusal. */
  readonly mergeResult: MergeLaneResult | null
  /** Worker message id queued by the last conflict-resolution dispatch. */
  readonly conflictMessageId: string | null
  /** Turn restored by the last successful checkpoint restore. */
  readonly restoredTurn: number | null
}

const INITIAL: WorktreeReviewState = {
  status: 'idle',
  laneId: null,
  error: null,
  summary: null,
  diff: '',
  diffStatus: 'idle',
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
}

/** Message of a caught value: the Error text, or the string itself. */
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** One Remote answer the controller waits on. */
type Answer<V> =
  | { readonly ok: true; readonly value: V }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** Review submission input with an optional lane override. */
export type SubmitReviewInput = Omit<SubmitReviewRequest, 'laneId'> & { readonly laneId?: string }

/** Model review input with an optional lane override. */
export type RequestModelReviewInput = Omit<RequestModelReviewRequest, 'laneId'> & { readonly laneId?: string }

/** Merge input with an optional lane override. */
export type MergeLaneInput = Omit<MergeLaneRequest, 'laneId'> & { readonly laneId?: string }

/** Loads one lane's review state and runs its review, merge, and checkpoint actions. */
export class WorktreeReviewController {
  /** Lane summary, diff, filter, busy, and error state. */
  readonly store: SnapshotStore<WorktreeReviewState> = createSnapshotStore(INITIAL)

  /**
   * @param ctx - the browser plugin context carrying the `worktreeReview` Remote namespace.
   */
  constructor(
    private readonly ctx: ClientContext,
  ) {}

  private set(patch: Partial<WorktreeReviewState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }

  /**
   * Load one lane's summary and diff, resetting filters and previous action outcomes.
   * @param laneId - lane to inspect.
   * @returns once inspection and the initial diff read settle.
   */
  async load(laneId: string): Promise<void> {
    const before = this.store.getSnapshot()
    if (before.status === 'loading' || before.diffStatus === 'loading') return
    this.set({
      status: 'loading',
      laneId,
      error: null,
      summary: null,
      diff: '',
      diffStatus: 'idle',
      diffError: null,
      selectedFile: null,
      fromTurn: undefined,
      toTurn: undefined,
      actionError: null,
      reviewId: null,
      dispatchedMessageId: null,
      reviewerSessionId: null,
      mergeResult: null,
      conflictMessageId: null,
      restoredTurn: null,
    })
    const ok = await this.fetchInspect(laneId)
    if (!ok) return
    await this.readDiff()
  }

  /**
   * Re-read the current lane summary and diff with the active file and turn filters.
   * @returns once both reads settle.
   */
  async refresh(): Promise<void> {
    const before = this.store.getSnapshot()
    if (before.laneId === null) return
    if (before.status === 'loading' || before.diffStatus === 'loading') return
    const ok = await this.fetchInspect(before.laneId)
    if (!ok) return
    await this.readDiff()
  }

  /**
   * Inspect one lane's summary and mergeability without reading its diff.
   * @param laneId - lane to inspect.
   * @returns once the summary read settles.
   */
  async inspectLane(laneId: string): Promise<void> {
    const before = this.store.getSnapshot()
    if (before.status === 'loading') return
    if (before.laneId !== laneId) {
      this.set({
        laneId,
        summary: null,
        diff: '',
        diffStatus: 'idle',
        diffError: null,
        selectedFile: null,
        fromTurn: undefined,
        toTurn: undefined,
        actionError: null,
        reviewId: null,
        dispatchedMessageId: null,
        reviewerSessionId: null,
        mergeResult: null,
        conflictMessageId: null,
        restoredTurn: null,
      })
    }
    await this.fetchInspect(laneId)
  }

  /**
   * Read the current lane's unified diff with optional file and turn filters.
   * @param options - explicit filters; omitted fields keep the store's current filters.
   * @returns once the diff read settles.
   */
  async readDiff(options?: ReadDiffOptions): Promise<void> {
    const before = this.store.getSnapshot()
    const laneId = before.laneId
    if (laneId === null || before.diffStatus === 'loading') return
    const file = options?.file ?? before.selectedFile ?? undefined
    const fromTurn = options?.fromTurn ?? before.fromTurn
    const toTurn = options?.toTurn ?? before.toTurn
    const filterPatch: Partial<WorktreeReviewState> = {
      ...(options?.file === undefined ? {} : { selectedFile: options.file }),
      ...(options?.fromTurn === undefined ? {} : { fromTurn: options.fromTurn }),
      ...(options?.toTurn === undefined ? {} : { toTurn: options.toTurn }),
    }
    this.set({ ...filterPatch, diffStatus: 'loading', diffError: null })
    const request: ReadDiffOptions = {
      ...(file === undefined ? {} : { file }),
      ...(fromTurn === undefined ? {} : { fromTurn }),
      ...(toTurn === undefined ? {} : { toTurn }),
    }
    try {
      const result = await this.ctx.remote.worktreeReview.readDiff(
        laneId,
        Object.keys(request).length === 0 ? undefined : request,
      )
      if (!result.ok) throw new Error(result.error.message)
      this.set({ diffStatus: 'ready', diffError: null, diff: result.value })
    } catch (error) {
      this.set({ diffStatus: 'error', diffError: errorMessage(error), diff: '' })
    }
  }

  /**
   * Select a file filter and re-read the lane diff.
   * @param file - repository-relative path, or null for every file.
   * @returns once the diff read settles.
   */
  async selectFile(file: string | null): Promise<void> {
    this.set({ selectedFile: file })
    await this.readDiff()
  }

  /**
   * Apply a turn-checkpoint range and re-read the lane diff.
   * @param fromTurn - starting turn, or null for the lane baseline.
   * @param toTurn - ending turn, or null for the lane head.
   * @returns once the diff read settles.
   */
  async setTurnRange(fromTurn: number | null, toTurn: number | null): Promise<void> {
    this.set({ fromTurn: fromTurn ?? undefined, toTurn: toTurn ?? undefined })
    await this.readDiff()
  }

  /**
   * Submit a human review verdict and optional line comments.
   * @param request - verdict, summary, comments, and fix-dispatch switch.
   * @returns the review result, or undefined when refused or while busy.
   */
  async submitReview(request: SubmitReviewInput): Promise<SubmitReviewResult | undefined> {
    const laneId = this.laneIdOf(request.laneId)
    if (laneId === undefined) return undefined
    const payload: SubmitReviewRequest = {
      laneId,
      verdict: request.verdict,
      summary: request.summary,
      ...(request.comments === undefined ? {} : { comments: request.comments }),
      ...(request.autoDispatchFix === undefined ? {} : { autoDispatchFix: request.autoDispatchFix }),
    }
    const outcome = await this.runAction(
      'submitReview',
      () => this.ctx.remote.worktreeReview.submitReview(payload),
      value => ({
        reviewId: value.reviewId,
        dispatchedMessageId: value.dispatchedMessageId ?? null,
      }),
    )
    return outcome.ok ? outcome.value : undefined
  }

  /**
   * Start a read-only reviewer harness session for the current lane.
   * @param request - reviewer harness, optional model, and optional focus.
   * @returns the reviewer session result, or undefined when refused or busy.
   */
  async requestModelReview(request: RequestModelReviewInput): Promise<RequestModelReviewResult | undefined> {
    const laneId = this.laneIdOf(request.laneId)
    if (laneId === undefined) return undefined
    const payload: RequestModelReviewRequest = {
      laneId,
      reviewerHarness: request.reviewerHarness,
      ...(request.reviewerModel === undefined ? {} : { reviewerModel: request.reviewerModel }),
      ...(request.focus === undefined ? {} : { focus: request.focus }),
    }
    const outcome = await this.runAction(
      'requestModelReview',
      () => this.ctx.remote.worktreeReview.requestModelReview(payload),
      value => ({ reviewerSessionId: value.reviewerSessionId }),
    )
    return outcome.ok ? outcome.value : undefined
  }

  /**
   * Merge the current lane using the chosen strategy.
   * @param request - strategy, optional commit message, cleanup switch, and target branch.
   * @returns the merge outcome, including conflicts or dirty-target refusals.
   */
  async mergeLane(request: MergeLaneInput): Promise<MergeLaneResult | undefined> {
    const laneId = this.laneIdOf(request.laneId)
    if (laneId === undefined) return undefined
    const payload: MergeLaneRequest = {
      laneId,
      strategy: request.strategy,
      ...(request.targetBranch === undefined ? {} : { targetBranch: request.targetBranch }),
      ...(request.commitMessage === undefined ? {} : { commitMessage: request.commitMessage }),
      ...(request.cleanupWorktree === undefined ? {} : { cleanupWorktree: request.cleanupWorktree }),
    }
    const outcome = await this.runAction(
      'mergeLane',
      () => this.ctx.remote.worktreeReview.mergeLane(payload),
      value => ({ mergeResult: value }),
    )
    return outcome.ok ? outcome.value : undefined
  }

  /**
   * Ask the current lane's bound worker to rebase and resolve merge conflicts.
   * @param laneId - optional lane override.
   * @returns the dispatcher result, or undefined when refused or busy.
   */
  async dispatchConflictResolution(laneId?: string): Promise<DispatchConflictResolutionResult | undefined> {
    const resolved = this.laneIdOf(laneId)
    if (resolved === undefined) return undefined
    const outcome = await this.runAction(
      'dispatchConflictResolution',
      () => this.ctx.remote.worktreeReview.dispatchConflictResolution(resolved),
      value => ({ conflictMessageId: value.messageId }),
    )
    return outcome.ok ? outcome.value : undefined
  }

  /**
   * Restore the current lane worktree to a hidden checkpoint turn and re-read the diff.
   * @param turn - checkpoint turn number.
   */
  async restoreCheckpoint(turn: number): Promise<void> {
    const laneId = this.laneIdOf()
    if (laneId === undefined) return
    const outcome = await this.runAction(
      'restoreCheckpoint',
      () => this.ctx.remote.worktreeReview.restoreCheckpoint(laneId, turn),
      () => ({ restoredTurn: turn }),
    )
    if (outcome.ok) await this.readDiff()
  }

  /** Resolve an explicit lane id, falling back to the loaded lane. */
  private laneIdOf(explicit?: string): string | undefined {
    return explicit ?? this.store.getSnapshot().laneId ?? undefined
  }

  /** Run one lane summary read and publish its outcome. */
  private async fetchInspect(laneId: string): Promise<boolean> {
    this.set({ status: 'loading', error: null })
    try {
      const result = await this.ctx.remote.worktreeReview.inspectLane(laneId)
      if (!result.ok) throw new Error(result.error.message)
      this.set({ status: 'ready', error: null, summary: result.value })
      return true
    } catch (error) {
      this.set({ status: 'error', error: errorMessage(error) })
      return false
    }
  }

  /**
   * Run one keyed action: refuse while the action is busy, clear its error,
   * then publish the outcome or record the failure.
   */
  private async runAction<V>(
    action: ReviewAction,
    call: () => Promise<Answer<V>>,
    accept: (value: V) => Partial<WorktreeReviewState>,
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
