/**
 * Harness hub store: the Settings → Harnesses section's roster and per-harness
 * action state over the `harnesses` Remote namespace.
 *
 * The roster is one read at a time (`list` or `refreshAll`); per-harness
 * actions (re-probe, self-check, config writes) are keyed by harness id and
 * refuse to double-run. Remote refusals and thrown transport failures land in
 * the same error fields — the section shows the message, never a stack.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.remote merge and the `harnesses` namespace's
// endpoint keys (via the assembly's /remote re-export) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {
  HarnessConnectivityResult, HarnessDescriptor, HarnessId, HarnessPermissionMode,
} from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'

/** The Harnesses section's snapshot. */
export interface HarnessHubState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  /** Message of the last failed list or refresh-all; null otherwise. */
  readonly error: string | null
  readonly harnesses: readonly HarnessDescriptor[]
  /** Harness ids with an action in flight. */
  readonly busy: readonly HarnessId[]
  /** Last self-check outcome per harness id. */
  readonly checks: Readonly<Record<string, HarnessConnectivityResult | undefined>>
  /** Message of the last failed per-harness action, cleared when the next action for that harness succeeds. */
  readonly actionErrors: Readonly<Record<string, string | undefined>>
}

const INITIAL: HarnessHubState = {
  status: 'idle',
  error: null,
  harnesses: [],
  busy: [],
  checks: {},
  actionErrors: {},
}

/** Message of a caught value: the Error text, or the string itself. */
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

/**
 * Assert the harness-id brand on an id that arrived from the Host's own
 * descriptors or the section's cards: the value is a wire id, so the cast
 * names the fact rather than minting a brand.
 * @param id - harness id as the inject face carries it.
 * @returns the same id, carrying the `HarnessId` brand.
 */
const asHarnessId = (id: string): HarnessId => id as HarnessId

/** One Remote answer the controller waits on. */
type Answer<V> =
  | { readonly ok: true; readonly value: V }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/**
 * Copy a keyed record, keeping only the entries whose key is still a live id.
 * @param record - the previous keyed record.
 * @param ids - the ids of the fresh roster.
 * @returns a record without entries for vanished ids.
 */
function pruneIds<V>(record: Readonly<Record<string, V | undefined>>, ids: ReadonlySet<string>): Record<string, V | undefined> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => ids.has(key)))
}

/** Loads the roster and runs one harness action at a time for the Settings → Harnesses section. */
export class HarnessHubController {
  /** Roster, busy set, self-check outcomes, and per-harness failures. */
  readonly store: SnapshotStore<HarnessHubState> = createSnapshotStore(INITIAL)

  /**
   * @param ctx - the browser plugin context carrying the `harnesses` Remote namespace.
   */
  constructor(
    private readonly ctx: ClientContext,
  ) {}

  private set(patch: Partial<HarnessHubState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }

  /**
   * Read the roster. Refused while a roster read is already in flight.
   * @returns once the snapshot reflects the host answer.
   */
  async load(): Promise<void> {
    if (this.store.getSnapshot().status === 'loading') return
    this.set({ status: 'loading', error: null })
    try {
      const result = await this.ctx.remote.harnesses.list()
      if (!result.ok) throw new Error(result.error.message)
      this.applyRoster(result.value)
    } catch (error) {
      this.set({ status: 'error', error: errorMessage(error) })
    }
  }

  /**
   * Re-probe every harness and replace the roster. Refused while a roster read
   * is already in flight.
   * @returns once the snapshot reflects the host answer.
   */
  async refreshAll(): Promise<void> {
    if (this.store.getSnapshot().status === 'loading') return
    this.set({ status: 'loading', error: null })
    try {
      const result = await this.ctx.remote.harnesses.refreshAll()
      if (!result.ok) throw new Error(result.error.message)
      this.applyRoster(result.value)
    } catch (error) {
      this.set({ status: 'error', error: errorMessage(error) })
    }
  }

  /**
   * Re-probe one harness and replace its descriptor in place.
   * @param id - the harness to re-probe; refused while it is busy.
   * @returns once the action settles; a refusal lands in `actionErrors[id]`.
   */
  async refresh(id: string): Promise<void> {
    await this.runAction(id, () => this.ctx.remote.harnesses.refresh(asHarnessId(id)), fresh => ({
      harnesses: this.replaceDescriptor(fresh),
    }))
  }

  /**
   * Run one harness's connectivity self-check and store the outcome.
   * @param id - the harness to check; refused while it is busy.
   * @returns once the check settles; a refusal lands in `actionErrors[id]`.
   */
  async check(id: string): Promise<void> {
    await this.runAction(id, () => this.ctx.remote.harnesses.checkConnectivity(asHarnessId(id)), outcome => ({
      checks: { ...this.store.getSnapshot().checks, [id]: outcome },
    }))
  }

  /**
   * Persist or clear one harness's custom binary path and replace its descriptor in place.
   * @param id - the harness to configure; refused while it is busy.
   * @param value - the custom path, or null to clear it.
   * @returns once the write settles; a refusal lands in `actionErrors[id]`.
   */
  async saveBinaryPath(id: string, value: string | null): Promise<void> {
    await this.runAction(id, () => this.ctx.remote.harnesses.updateConfig(asHarnessId(id), { binaryPath: value }), fresh => ({
      harnesses: this.replaceDescriptor(fresh),
    }))
  }

  /**
   * Persist or clear one harness's default permission mode and replace its descriptor in place.
   * @param id - the harness to configure; refused while it is busy.
   * @param mode - the mode, or null to fall back to the probe default.
   * @returns once the write settles; a refusal lands in `actionErrors[id]`.
   */
  async savePermissionMode(id: string, mode: HarnessPermissionMode | null): Promise<void> {
    await this.runAction(id, () => this.ctx.remote.harnesses.updateConfig(asHarnessId(id), { defaultPermissionMode: mode }), fresh => ({
      harnesses: this.replaceDescriptor(fresh),
    }))
  }

  /** Publish a fresh roster and drop keyed entries whose harness disappeared. */
  private applyRoster(value: readonly HarnessDescriptor[]): void {
    const ids = new Set<string>(value.map(descriptor => descriptor.id))
    const after = this.store.getSnapshot()
    this.set({
      status: 'ready',
      error: null,
      harnesses: value,
      checks: pruneIds(after.checks, ids),
      actionErrors: pruneIds(after.actionErrors, ids),
    })
  }

  /** Replace one descriptor by id, keeping the roster's order (an unknown id changes nothing). */
  private replaceDescriptor(fresh: HarnessDescriptor): readonly HarnessDescriptor[] {
    return this.store.getSnapshot().harnesses.map(descriptor => descriptor.id === fresh.id ? fresh : descriptor)
  }

  /**
   * Run one per-harness action: refuse while the id is busy, mark it busy,
   * clear its action error, then settle the outcome or record the failure.
   * A thrown transport failure is a refusal carrying `error.message`.
   */
  private async runAction<V>(
    id: string,
    call: () => Promise<Answer<V>>,
    accept: (value: V) => Partial<HarnessHubState>,
  ): Promise<void> {
    const before = this.store.getSnapshot()
    if (before.busy.some(member => member === id)) return
    this.set({ busy: [...before.busy, asHarnessId(id)], actionErrors: { ...before.actionErrors, [id]: undefined } })
    try {
      const result = await call()
      if (!result.ok) throw new Error(result.error.message)
      const after = this.store.getSnapshot()
      this.set({ busy: after.busy.filter(member => member !== id), ...accept(result.value) })
    } catch (error) {
      const after = this.store.getSnapshot()
      this.set({
        busy: after.busy.filter(member => member !== id),
        actionErrors: { ...after.actionErrors, [id]: errorMessage(error) },
      })
    }
  }
}
