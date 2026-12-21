/**
 * Harness registry service (`ctx.harnesses`): a registry of harness probes
 * plus its Typert Remote methods. Probes are registered in-process through
 * {@link HarnessRegistryService.register}; the Remote methods list, refresh,
 * configure, check, provision, and log in to the registered harnesses for the
 * Settings page. Probe results are cached per harness, and every probe stage
 * is contained, so one failing stage never hides the others' results.
 * @module @deepseek-ai/dsh-harness-registry
 */

import { homedir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-session-projection'
import { harnessRegistryDomain, type HarnessOverridesRecord } from './overrides.ts'
import { harnessStateProjectionDefinition } from './projection.ts'
import { createProbeCli } from './cli.ts'
import { collapseEffortVariantModels } from './probes/shared.ts'
import type {
  HarnessAuthState, HarnessConfigPatch, HarnessConnectivityResult, HarnessDescriptor, HarnessId,
  HarnessInstallState, HarnessLoginEvent, HarnessModelInfo, HarnessOverrides, HarnessProbe,
  HarnessProbeEnvironment, HarnessProbeError, HarnessProvisionProgress, HarnessQuota,
} from './types.ts'

export type * from './types.ts'
export { harnessStateProjectionDefinition } from './projection.ts'
export { createProbeCli, HarnessCliError, HarnessCliRpcError } from './cli.ts'
export type { HarnessCliErrorKind, HarnessCliErrorOptions, ProbeCli, ProbeCliSeams } from './cli.ts'
export { spawnableArgv } from './npm-shim.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    harnesses: HarnessRegistryService
  }
}

/** Deployment config for the harness registry. */
export interface Config {
  /** Per-probe-call deadline in milliseconds for one-shot probe commands (default 15000). */
  readonly probeTimeoutMs?: number
}

/** Human-readable message of any thrown probe-stage failure. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The harness registry service. */
export class HarnessRegistryService extends TypertRemoteService {
  /** The domain facility backs the durable overrides; probes spawn through the managed subprocess seam. */
  static inject = ['storageDomain', 'subprocess', 'sessionProjections']

  /** Deployment config. */
  static Config: z<Config> = z.object({
    probeTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(15_000),
  })

  /** Per-probe-call deadline in milliseconds for one-shot probe commands, resolved from the defaulted config field. */
  private readonly probeTimeoutMs: number

  /** Registered probes keyed by harness id; Map insertion order breaks `order` ties. */
  private readonly probeEntries = new Map<HarnessId, HarnessProbe>()
  /** Cached descriptors keyed by harness id; a probe registered but not yet probed has none. */
  private readonly descriptors = new Map<HarnessId, HarnessDescriptor>()
  /** In-flight probe runs keyed by harness id, so concurrent refreshes share one spawn set. */
  private readonly inFlight = new Map<HarnessId, Promise<HarnessDescriptor>>()
  /** The CLI release of one probe environment, remembered when the environment was built. */
  private readonly cliReleases = new WeakMap<HarnessProbeEnvironment, () => Promise<void>>()
  /** The `overrides` table of the registry domain, set by `[Service.init]`. */
  private overridesTable!: KvTable<HarnessId, HarnessOverridesRecord>

  /**
   * @param ctx - Host context carrying the storage domain facility and the subprocess runtime.
   * @param config - deployment config; schemastery has applied the schema defaults.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'harnesses')
    // schemastery (the exported Config schema) has already filled the defaulted
    // field; the assertion records that resolution, not a hidden fallback.
    this.probeTimeoutMs = (config as Required<Config>).probeTimeoutMs
  }

  protected async [Service.init](): Promise<void> {
    await this.ctx.sessionProjections.register(harnessStateProjectionDefinition)
    const domain = await this.ctx.storageDomain.open(harnessRegistryDomain)
    this.overridesTable = domain.table('overrides')
    this.ctx.effect(() => () => domain.close(), 'harnesses.registry-domain')
  }

  /**
   * Register one harness probe. The registration is an effect of the caller's
   * context, so it leaves with the caller's fiber; a second probe with the
   * same id fails loud.
   * @param probe - the probe implementation.
   * @returns the exact Cordis effect disposer; disposing also drops the cached descriptor.
   */
  register(probe: HarnessProbe): () => void {
    // oxlint-disable-next-line typescript/no-misused-promises -- the yielded disposers are synchronous
    return this.ctx.effect(function* (this: HarnessRegistryService) {
      if (this.probeEntries.has(probe.id)) throw new Error(`Duplicate harness probe: ${probe.id}`)
      this.probeEntries.set(probe.id, probe)
      yield () => {
        this.probeEntries.delete(probe.id)
        this.descriptors.delete(probe.id)
        this.inFlight.delete(probe.id)
      }
    }.bind(this), 'harnesses.register()')
  }

  /**
   * The registered probe for one harness id.
   * @param id - harness id.
   * @returns the probe, or undefined when none carries the id.
   */
  get(id: HarnessId): HarnessProbe | undefined {
    return this.probeEntries.get(id)
  }

  /**
   * Registered probes in display order.
   * @returns probes ascending by `order`; ties keep registration order.
   */
  probes(): readonly HarnessProbe[] {
    return [...this.probeEntries.values()].sort((a, b) => a.order - b.order)
  }

  /**
   * List every registered harness descriptor in display order. Harnesses
   * without a cached descriptor are probed first; already cached ones are
   * served from the cache untouched.
   * @param signal - request cancellation.
   * @returns cached descriptors in display order.
   */
  @Remote
  async list(signal?: AbortSignal): Promise<HarnessDescriptor[]> {
    const uncached = this.probes().filter(probe => !this.descriptors.has(probe.id))
    const requestSignal = this.signalOf(signal)
    await Promise.all(uncached.map(probe => this.refreshOnce(probe.id, requestSignal)))
    return this.orderedDescriptors()
  }

  /**
   * Re-probe one harness and update its cached descriptor.
   * @param harnessId - registered harness id.
   * @param signal - request cancellation.
   * @returns the fresh descriptor.
   * @throws RemoteError `harnesses/unknown-harness` when no probe carries the id.
   */
  @Remote
  async refresh(harnessId: HarnessId, signal?: AbortSignal): Promise<HarnessDescriptor> {
    return this.refreshOnce(harnessId, this.signalOf(signal))
  }

  /**
   * Re-probe every registered harness and return the fresh descriptors.
   * @param signal - request cancellation.
   * @returns descriptors in display order.
   */
  @Remote
  async refreshAll(signal?: AbortSignal): Promise<HarnessDescriptor[]> {
    await this.refreshAllInto(this.signalOf(signal))
    return this.orderedDescriptors()
  }

  /**
   * Persist one harness's configuration patch and re-probe it. `null` clears
   * a field and an absent field keeps the stored one; an override record with
   * no remaining field is dropped. The next probe receives the persisted
   * choices through its environment's `overrides`. An in-flight refresh is
   * drained first; its outcome belongs to the caller that started it and
   * never fails this call.
   * @param harnessId - registered harness id.
   * @param patch - the fields to set or clear.
   * @param signal - request cancellation.
   * @returns the descriptor probed with the persisted overrides.
   * @throws RemoteError `harnesses/unknown-harness` when no probe carries the id.
   */
  @Remote
  async updateConfig(harnessId: HarnessId, patch: HarnessConfigPatch, signal?: AbortSignal): Promise<HarnessDescriptor> {
    this.expectProbe(harnessId)
    // A refresh started before the patch would re-probe with the old overrides, so drain it first; its
    // outcome belongs to the caller that started it, and a cancelled run must not fail this save.
    const pending = this.inFlight.get(harnessId)
    if (pending !== undefined) await pending.then(() => undefined, () => undefined)
    await this.persistOverrides(harnessId, patch)
    return this.refreshOnce(harnessId, this.signalOf(signal))
  }

  /**
   * Run one harness's connectivity self-check. A harness whose last probe did
   * not find a ready install is discovered again first; a non-ready install
   * answers `ok: false` without calling the probe.
   * @param harnessId - registered harness id.
   * @param signal - request cancellation.
   * @returns the handshake outcome, or the refusal a non-ready install produces.
   * @throws RemoteError `harnesses/unknown-harness` when no probe carries the id.
   */
  @Remote
  async checkConnectivity(harnessId: HarnessId, signal?: AbortSignal): Promise<HarnessConnectivityResult> {
    const probe = this.expectProbe(harnessId)
    return this.withProbeEnvironment(probe, this.signalOf(signal), async (environment) => {
      let install = this.descriptors.get(harnessId)?.install
      if (install === undefined || install.kind !== 'ready') {
        install = await this.discoverState(probe, environment)
      }
      if (install.kind === 'not-installed') return { ok: false, reason: install.provisionHint, durationMs: 0 }
      if (install.kind === 'error') return { ok: false, reason: install.message, durationMs: 0 }
      return probe.checkConnectivity(environment, install)
    })
  }

  /**
   * Stream one harness's provisioning progress. A probe without a
   * `provision` member yields one `failed` item.
   * @param harnessId - registered harness id.
   * @param signal - request cancellation.
   * @returns the probe's progress stream, or the single unsupported item.
   * @throws RemoteError `harnesses/unknown-harness` when no probe carries the id.
   */
  @Remote({ mode: 'stream' })
  async *provision(harnessId: HarnessId, signal?: AbortSignal): AsyncIterable<HarnessProvisionProgress> {
    const probe = this.expectProbe(harnessId)
    const environment = this.environmentFor(probe, this.signalOf(signal))
    try {
      if (probe.provision === undefined) {
        yield { harnessId, stage: 'failed', message: `Harness ${harnessId} does not support provisioning` }
        return
      }
      yield* probe.provision(environment)
    } finally {
      // A consumer that stops reading early also releases, through the generator's return.
      await this.cliReleaseOf(environment)()
    }
  }

  /**
   * Stream one harness's login events. A probe without a `login` member
   * yields one `error` item.
   * @param harnessId - registered harness id.
   * @param signal - request cancellation.
   * @returns the probe's login stream, or the single unsupported item.
   * @throws RemoteError `harnesses/unknown-harness` when no probe carries the id.
   */
  @Remote({ mode: 'stream' })
  async *login(harnessId: HarnessId, signal?: AbortSignal): AsyncIterable<HarnessLoginEvent> {
    const probe = this.expectProbe(harnessId)
    const environment = this.environmentFor(probe, this.signalOf(signal))
    try {
      if (probe.login === undefined) {
        yield { kind: 'error', text: `Harness ${harnessId} does not support login` }
        return
      }
      yield* probe.login(environment)
    } finally {
      // A consumer that stops reading early also releases, through the generator's return.
      await this.cliReleaseOf(environment)()
    }
  }

  /** The registered probe for one harness id, or the `harnesses/unknown-harness` failure. */
  private expectProbe(id: HarnessId): HarnessProbe {
    const probe = this.probeEntries.get(id)
    if (probe === undefined) {
      throw new RemoteError('harnesses/unknown-harness', `Unknown harness: ${id}`, { harnessId: id })
    }
    return probe
  }

  /** The caller's signal, or a fresh never-aborted signal for a call without one. */
  private signalOf(signal: AbortSignal | undefined): AbortSignal {
    if (signal !== undefined) return signal
    return new AbortController().signal
  }

  /**
   * Cached descriptors in display order.
   * @returns one descriptor per probe that has one, ascending by `order`, ties by registration order.
   */
  private orderedDescriptors(): HarnessDescriptor[] {
    const rows: HarnessDescriptor[] = []
    for (const probe of this.probes()) {
      const descriptor = this.descriptors.get(probe.id)
      if (descriptor !== undefined) rows.push(descriptor)
    }
    return rows
  }

  /** Build the per-probe-call environment, carrying the stored overrides for this harness and the CLI helpers bound to its release. */
  private environmentFor(probe: HarnessProbe, signal: AbortSignal): HarnessProbeEnvironment {
    const record = this.overridesTable.get(probe.id)
    const overrides: HarnessOverrides = {
      ...(record?.binaryPath === undefined ? {} : { binaryPath: record.binaryPath }),
      ...(record?.defaultPermissionMode === undefined ? {} : { defaultPermissionMode: record.defaultPermissionMode }),
    }
    const homeDir = homedir()
    const cli = createProbeCli({
      subprocess: this.ctx.subprocess,
      signal,
      timeoutMs: this.probeTimeoutMs,
      homeDir,
      platform: process.platform,
    })
    const environment: HarnessProbeEnvironment = {
      subprocess: this.ctx.subprocess,
      signal,
      timeoutMs: this.probeTimeoutMs,
      homeDir,
      platform: process.platform,
      overrides,
      run: cli.run,
      openSession: cli.openSession,
    }
    this.cliReleases.set(environment, () => cli.release())
    return environment
  }

  /**
   * Build the environment for one probe call, run the call's body with it, and always release the CLI it started
   * afterwards — a probe that forgets to close a session, or one whose call was cancelled, never leaks a CLI
   * process past its probe call.
   * @param probe - the registered probe the environment belongs to.
   * @param signal - the probe call's cancellation.
   * @param probeCall - the call's body.
   * @returns the body's outcome.
   */
  private async withProbeEnvironment<T>(
    probe: HarnessProbe,
    signal: AbortSignal,
    probeCall: (environment: HarnessProbeEnvironment) => Promise<T>,
  ): Promise<T> {
    const environment = this.environmentFor(probe, signal)
    try {
      return await probeCall(environment)
    } finally {
      await this.cliReleaseOf(environment)()
    }
  }

  /**
   * The CLI release of one environment, recorded when the environment was built.
   * @param environment - the per-probe-call environment.
   * @returns the release that ends everything the environment's CLI started.
   */
  private cliReleaseOf(environment: HarnessProbeEnvironment): () => Promise<void> {
    return this.cliReleases.get(environment) as () => Promise<void>
  }

  /**
   * Probe one registered harness, updating the descriptor cache.
   *
   * Concurrent callers share one in-flight probe run keyed by harness id, so
   * one harness is never probed twice concurrently. The shared run is bound
   * to the first caller's signal; later callers join its outcome, including
   * its cancellation. A completed run updates the cache only while the
   * registration that started it is still current, so a disposed probe's late
   * result never feeds a re-registered id.
   * @param id - registered harness id.
   * @param signal - cancels the run this call starts.
   * @returns the probed descriptor.
   */
  private async refreshOnce(id: HarnessId, signal: AbortSignal): Promise<HarnessDescriptor> {
    const pending = this.inFlight.get(id)
    if (pending !== undefined) return pending
    const probe = this.expectProbe(id)
    const run = this.descriptorOf(probe, signal)
      .then((descriptor) => {
        if (this.probeEntries.get(id) === probe) this.descriptors.set(id, descriptor)
        return descriptor
      })
      .finally(() => {
        if (this.inFlight.get(id) === run) this.inFlight.delete(id)
      })
    this.inFlight.set(id, run)
    return run
  }

  /**
   * Probe every registered harness concurrently, updating the descriptor cache.
   * @param signal - shared cancellation for the runs this call starts.
   * @returns the probed descriptors in display order.
   */
  private async refreshAllInto(signal: AbortSignal): Promise<HarnessDescriptor[]> {
    return Promise.all(this.probes().map(probe => this.refreshOnce(probe.id, signal)))
  }

  /**
   * Probe one harness into a descriptor: `discover` first, then the optional
   * stages concurrently for a ready install. Each stage is contained: a
   * rejected `discover` yields an `error` install with no further stages, and
   * a rejected optional stage records a `HarnessProbeError` while the other
   * stages' results stand. An absent optional member is not an error.
   * @param probe - the registered probe.
   * @param signal - cancels the probe call; a cancellation rejects instead of caching a partial descriptor.
   * @returns the descriptor for the probe's current state.
   */
  private async descriptorOf(probe: HarnessProbe, signal: AbortSignal): Promise<HarnessDescriptor> {
    return this.withProbeEnvironment(probe, signal, environment => this.probeDescriptor(probe, environment))
  }

  /**
   * Probe one harness into a descriptor inside one environment: `discover` first, then the optional stages
   * concurrently for a ready install. Each stage is contained: a rejected `discover` yields an `error` install
   * with no further stages, and a rejected optional stage records a `HarnessProbeError` while the other stages'
   * results stand. An absent optional member is not an error.
   * @param probe - the registered probe.
   * @param environment - the per-call probe environment, released when the descriptor is settled.
   * @returns the descriptor for the probe's current state.
   */
  private async probeDescriptor(probe: HarnessProbe, environment: HarnessProbeEnvironment): Promise<HarnessDescriptor> {
    const signal = environment.signal
    const install = await this.discoverState(probe, environment)
    if (install.kind !== 'ready') {
      return {
        id: probe.id, order: probe.order, displayName: probe.displayName, brandIcon: null,
        capabilities: probe.capabilities, install, auth: { kind: 'unknown' }, models: [],
        overrides: environment.overrides, errors: [],
      }
    }
    const errors: HarnessProbeError[] = []
    const unknownAuth: HarnessAuthState = { kind: 'unknown' }
    // The three optional calls start together through `?.`; Promise.all joins
    // every rejection, so a cancelled run leaves none of them unhandled.
    const authRun: Promise<HarnessAuthState> = this.contained(signal, errors, 'auth', unknownAuth, probe.probeAuth?.(environment, install))
    const modelsRun: Promise<readonly HarnessModelInfo[]> = this.contained(signal, errors, 'models', [], probe.listModels?.(environment, install))
    const quotaRun: Promise<HarnessQuota | undefined> = this.contained(signal, errors, 'quota', undefined, probe.readQuota?.(environment, install))
    const [auth, rawModels, quota] = await Promise.all([authRun, modelsRun, quotaRun])
    const models = String(probe.id) === 'dsh' ? rawModels : collapseEffortVariantModels(rawModels)
    return {
      id: probe.id,
      order: probe.order,
      displayName: probe.displayName,
      brandIcon: null,
      capabilities: probe.capabilities,
      install,
      auth,
      models,
      ...(quota === undefined ? {} : { quota }),
      overrides: environment.overrides,
      errors,
    }
  }

  /**
   * Join one optional probe stage, containing its failure as a descriptor
   * error entry. An absent member resolves to the fallback. Caller
   * cancellation rethrows, so a cancelled probe never caches a partial result.
   * @param signal - the probe call's cancellation signal.
   * @param errors - the descriptor's error list the failure is recorded in.
   * @param stage - the failing stage's name.
   * @param fallback - the stage's value when absent or failed.
   * @param run - the already-started stage call, or undefined for an absent member.
   * @returns the stage's value, or the fallback.
   */
  private async contained<T>(
    signal: AbortSignal,
    errors: HarnessProbeError[],
    stage: HarnessProbeError['stage'],
    fallback: T,
    run: Promise<T> | undefined,
  ): Promise<T> {
    if (run === undefined) return fallback
    try {
      return await run
    } catch (error) {
      if (signal.aborted) throw signal.reason
      errors.push({ stage, message: messageOf(error) })
      return fallback
    }
  }

  /**
   * Run one probe's `discover` stage, containing a rejection as an `error`
   * install state. Caller cancellation rethrows.
   * @param probe - the registered probe.
   * @param environment - the per-call probe environment.
   * @returns the discovered install state.
   */
  private async discoverState(probe: HarnessProbe, environment: HarnessProbeEnvironment): Promise<HarnessInstallState> {
    try {
      return await probe.discover(environment)
    } catch (error) {
      if (environment.signal.aborted) throw environment.signal.reason
      return { kind: 'error', message: messageOf(error) }
    }
  }

  /**
   * Apply one config patch to the stored overrides of one harness: `null`
   * clears a field and an absent field keeps the stored one; a record with no
   * remaining field is dropped.
   * @param id - registered harness id.
   * @param patch - the fields to set or clear.
   */
  private async persistOverrides(id: HarnessId, patch: HarnessConfigPatch): Promise<void> {
    const current = this.overridesTable.get(id)
    let binaryPath = current?.binaryPath
    let permissionMode = current?.defaultPermissionMode
    if (patch.binaryPath !== undefined) binaryPath = patch.binaryPath === null ? undefined : patch.binaryPath
    if (patch.defaultPermissionMode !== undefined) {
      permissionMode = patch.defaultPermissionMode === null ? undefined : patch.defaultPermissionMode
    }
    if (binaryPath === undefined && permissionMode === undefined) {
      await this.overridesTable.delete(id)
      return
    }
    const record: HarnessOverridesRecord = {
      ...(binaryPath === undefined ? {} : { binaryPath }),
      ...(permissionMode === undefined ? {} : { defaultPermissionMode: permissionMode }),
    }
    await this.overridesTable.put(id, record)
  }
}

export default HarnessRegistryService
