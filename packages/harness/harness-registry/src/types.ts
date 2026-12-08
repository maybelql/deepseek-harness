/**
 * Values the harness registry exchanges with the Settings page and the
 * orchestrator, and the failures its Remote reports. Types only: the runtime
 * half lives in `src/index.ts`.
 * @module
 */

import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Branded } from '@deepseek-ai/dsh-brand'

/** Harness id: a built-in id such as `dsh`, `codex`, `claude`, `zcode`, `antigravity`, or a registered extension id. */
export type HarnessId = Branded<'HarnessId'>

/** Permission presets a harness accepts; each probe lists the subset it supports. */
export type HarnessPermissionMode = 'supervised' | 'accept-edits' | 'plan' | 'full-auto' | 'read-only'

/** What the orchestrator and the client may assume about one harness. Readers use these flags instead of branching on the harness id. */
export interface HarnessCapabilities {
  readonly supportsNativeResume: boolean
  readonly supportsMidTurnSteer: boolean
  readonly supportsWithdrawQueued: boolean
  readonly supportsDynamicModelSwitch: boolean
  readonly supportsInteractiveApproval: boolean
  readonly supportsUserQuestions: boolean
  readonly mcpInjection: 'http' | 'stdio-bridge' | 'config-overlay' | 'none'
  readonly permissionModes: readonly HarnessPermissionMode[]
}

/** Where the executable that answered came from. */
export type HarnessBinarySource = 'path' | 'managed' | 'local-build' | 'bundled' | 'custom'

/**
 * The install result one probe reports for its harness.
 * `ready` carries the resolved executable; `not-installed` says whether the
 * probe can provision it and how; `error` reports a failed discovery.
 */
export type HarnessInstallState =
  | { readonly kind: 'ready'; readonly binaryPath: string; readonly version?: string; readonly source: HarnessBinarySource }
  | { readonly kind: 'not-installed'; readonly canAutoProvision: boolean; readonly provisionHint: string }
  | { readonly kind: 'error'; readonly message: string }

/** How a user signs in to a harness. */
export type HarnessLoginAction = 'cli-login' | 'api-key' | 'reuse-desktop'

/** The auth result one probe reports; `unknown` means the probe could not or did not check. */
export type HarnessAuthState =
  | { readonly kind: 'authenticated'; readonly accountLabel?: string; readonly method?: string }
  | { readonly kind: 'unauthenticated'; readonly loginAction: HarnessLoginAction }
  | { readonly kind: 'unknown' }

/** One model a harness offers. */
export interface HarnessModelInfo {
  readonly id: string
  readonly displayName: string
  readonly isDefault?: boolean
  readonly effortLevels?: readonly string[]
  readonly contextWindow?: number
}

/** Remaining usage a harness reports for the signed-in account. */
export interface HarnessQuota {
  readonly remainingPercent?: number
  readonly resetsAt?: string
  readonly note?: string
}

/** A probe stage that failed; the descriptor keeps the other stages' results. */
export interface HarnessProbeError {
  readonly stage: 'discover' | 'auth' | 'models' | 'quota'
  readonly message: string
}

/** One harness as the Settings page and the orchestrator read it. */
export interface HarnessDescriptor {
  readonly id: HarnessId
  readonly order: number
  readonly displayName: string
  readonly brandIcon: string | null
  readonly capabilities: HarnessCapabilities
  readonly install: HarnessInstallState
  readonly auth: HarnessAuthState
  readonly models: readonly HarnessModelInfo[]
  readonly quota?: HarnessQuota
  readonly errors: readonly HarnessProbeError[]
}

/** Outcome of one harness connectivity self-check. */
export type HarnessConnectivityResult =
  | { readonly ok: true; readonly detail: string; readonly durationMs: number }
  | { readonly ok: false; readonly reason: string; readonly durationMs: number }

/** The user's persisted choices for one harness; an absent field means "use the probe default". */
export interface HarnessOverrides {
  readonly binaryPath?: string
  readonly defaultPermissionMode?: HarnessPermissionMode
}

/** Fields the Settings page may change; `null` clears a field. */
export interface HarnessConfigPatch {
  readonly binaryPath?: string | null
  readonly defaultPermissionMode?: HarnessPermissionMode | null
}

/** One provisioning step of one harness. */
export type HarnessProvisionStage = 'checking' | 'downloading' | 'building' | 'verifying' | 'done' | 'failed'

/** One provisioning progress item. */
export interface HarnessProvisionProgress {
  readonly harnessId: HarnessId
  readonly stage: HarnessProvisionStage
  readonly message: string
  readonly percent?: number
}

/** One login progress item. */
export interface HarnessLoginEvent {
  readonly kind: 'url' | 'code' | 'done' | 'error'
  readonly text: string
}

/** The `install` value a probe receives once its executable resolved. */
export type HarnessReadyInstall = Extract<HarnessInstallState, { readonly kind: 'ready' }>

/**
 * Everything a probe needs to run a harness CLI; the registry builds one per
 * probe call.
 */
export interface HarnessProbeEnvironment {
  /** Managed subprocess seam used for every spawn. */
  readonly subprocess: SubprocessRuntime
  /** Cancels the current probe call. */
  readonly signal: AbortSignal
  /** Per-probe-call deadline in milliseconds for one-shot commands. */
  readonly timeoutMs: number
  /** The user's home directory; also the default `cwd` for spawned CLIs. */
  readonly homeDir: string
  readonly platform: NodeJS.Platform
  /** The user's persisted choices for this harness. */
  readonly overrides: HarnessOverrides
}

/** A harness provider. The registry calls `discover` first and the other members only for a ready install. */
export interface HarnessProbe {
  readonly id: HarnessId
  /** Ascending position in the Settings page list. */
  readonly order: number
  readonly displayName: string
  readonly capabilities: HarnessCapabilities
  /**
   * Locate the harness executable. A thrown error becomes an `error` install state.
   * @param environment - the per-call probe environment.
   * @returns the install state the descriptor carries.
   */
  discover(environment: HarnessProbeEnvironment): Promise<HarnessInstallState>
  /**
   * Read the harness auth state.
   * @param environment - the per-call probe environment.
   * @param install - the ready install `discover` resolved.
   * @returns the auth state the descriptor carries.
   */
  probeAuth?(environment: HarnessProbeEnvironment, install: HarnessReadyInstall): Promise<HarnessAuthState>
  /**
   * List the models the harness offers.
   * @param environment - the per-call probe environment.
   * @param install - the ready install `discover` resolved.
   * @returns the models the descriptor carries.
   */
  listModels?(environment: HarnessProbeEnvironment, install: HarnessReadyInstall): Promise<readonly HarnessModelInfo[]>
  /**
   * Read the signed-in account's remaining usage.
   * @param environment - the per-call probe environment.
   * @param install - the ready install `discover` resolved.
   * @returns the quota the descriptor carries, or undefined when the harness reports none.
   */
  readQuota?(environment: HarnessProbeEnvironment, install: HarnessReadyInstall): Promise<HarnessQuota | undefined>
  /**
   * One-click connectivity self-check: a protocol handshake with the installed harness, never a model request.
   * @param environment - the per-call probe environment.
   * @param install - the ready install `discover` resolved.
   * @returns the handshake outcome the Remote reports.
   */
  checkConnectivity(environment: HarnessProbeEnvironment, install: HarnessReadyInstall): Promise<HarnessConnectivityResult>
  /**
   * Provision the harness executable, yielding progress until done or failed.
   * @param environment - the per-call probe environment.
   * @returns the progress stream the Remote relays.
   */
  provision?(environment: HarnessProbeEnvironment): AsyncIterable<HarnessProvisionProgress>
  /**
   * Run the harness login flow, yielding URLs, codes, and the outcome.
   * @param environment - the per-call probe environment.
   * @returns the login event stream the Remote relays.
   */
  login?(environment: HarnessProbeEnvironment): AsyncIterable<HarnessLoginEvent>
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The id names no registered harness probe. */
    'harnesses/unknown-harness': { readonly harnessId: string }
  }
}
