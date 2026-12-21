/**
 * Values the harness registry exchanges with the Settings page and the
 * orchestrator, and the failures its Remote reports. Types only: the runtime
 * half lives in `src/index.ts`.
 * @module
 */

import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-session-projection/types'

/** Harness id: a built-in id such as `dsh`, `codex`, `claude`, `zcode`, `antigravity`, or a registered extension id. */
export type HarnessId = Branded<'HarnessId'>

/** Permission presets a harness accepts; each probe lists the subset it supports. */
export type HarnessPermissionMode = 'supervised' | 'accept-edits' | 'plan' | 'full-auto' | 'read-only'

/** One harness's native session binding folded from `harness/session-bound`. */
export interface HarnessSessionBinding {
  /** Harness-issued native session or thread id. */
  readonly nativeSessionId: string
  /** DSH Session sequence through which the native session is synchronized. */
  readonly syncedThroughSeq: SessionSeq
  /** Effective working directory at bind time. */
  readonly cwd: string
}

/** Client-visible harness state folded from the Session's `harness/*` events. */
export interface HarnessStateProjection {
  /** Harness currently driving the Session; `dsh` before the first harness event. */
  readonly activeHarnessId: HarnessId
  /** Session-scoped permission mode; `supervised` before the first harness event. */
  readonly permissionMode: string
  /** Native session bindings keyed by harness id. */
  readonly bindings: Readonly<Record<string, HarnessSessionBinding>>
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Records a harness's native session binding for this Session, including
     * the synchronized DSH sequence watermark and an adapter-private resume cursor.
     */
    'harness/session-bound': {
      /** Harness that owns the native session. */
      harnessId: HarnessId
      /** Harness-issued native session or thread id. */
      nativeSessionId: string
      /** Effective working directory when the binding was recorded. */
      cwd: string
      /** Permission mode in effect for the binding. */
      permissionMode: string
      /** DSH Session sequence through which the native session is synchronized. */
      syncedThroughSeq: SessionSeq
      /** Adapter-private resume cursor. */
      resumeCursor?: JsonValue
    }
    /**
     * Records a Portable Context Handoff that transferred Session context from
     * one harness to another over an inclusive DSH sequence range.
     */
    'harness/context-handoff': {
      /** Harness supplying the history. */
      fromHarnessId: HarnessId
      /** Harness receiving the history. */
      toHarnessId: HarnessId
      /** First inclusive DSH sequence covered by the handoff. */
      coveredFromSeq: SessionSeq
      /** Last inclusive DSH sequence covered by the handoff. */
      coveredThroughSeq: SessionSeq
      /** Estimated token size of the transferred context. */
      estimatedTokens: number
      /** Structured handoff summary digest. */
      summaryDigest: string
      /** Working-tree paths changed before the handoff. */
      changedFiles: string[]
    }
    /**
     * Records a session-scoped harness permission-mode change.
     */
    'harness/permission-mode': {
      /** Permission mode in effect from this event forward. */
      mode: HarnessPermissionMode
    }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Active harness, permission mode, and native session bindings folded from `harness/*` events. */
    harnessState: HarnessStateProjection
  }
}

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
  /** Preferred default reasoning effort when `effortLevels` is populated. */
  readonly defaultEffort?: string
  /**
   * Map from normalized reasoning effort id (`low`, `medium`, `high`, `xhigh`, etc.)
   * to the underlying wire model id when a harness exposes effort variants as separate ids.
   */
  readonly effortModelIds?: Readonly<Record<string, string>>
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
  /** The user's persisted choices for this harness; an absent field means "use the probe default". */
  readonly overrides: HarnessOverrides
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

/** Options for one one-shot CLI run through the probe environment. */
export interface HarnessCliRunOptions {
  /** Working directory of the command; defaults to the environment's `homeDir`. */
  readonly cwd?: string
  /** Explicit environment entries merged over the scrubbed parent environment the seam provides. */
  readonly env?: Readonly<Record<string, string>>
  /** Deadline for the whole command in milliseconds; defaults to the environment's `timeoutMs`. */
  readonly timeoutMs?: number
}

/** One CLI command that ran to exit; a nonzero exit is the caller's to interpret. */
export interface HarnessCliResult {
  /** Exit code; null when the process died from a signal. */
  readonly exitCode: number | null
  /** Terminating signal name such as `SIGTERM`; null on a normal exit. */
  readonly signal: string | null
  /** Head of stdout, at most 1 MiB in UTF-8 bytes. */
  readonly stdout: string
  /** Tail of stderr, at most 16 KiB in UTF-8 bytes. */
  readonly stderr: string
}

/** Options for one CLI stdio session. */
export interface HarnessCliSessionOptions {
  /** Working directory of the process; defaults to the environment's `homeDir`. */
  readonly cwd?: string
  /** Explicit environment entries merged over the scrubbed parent environment the seam provides. */
  readonly env?: Readonly<Record<string, string>>
  /** Whether outbound frames carry `"jsonrpc":"2.0"`; `true` when absent. */
  readonly jsonrpc?: boolean
  /** Time in milliseconds stdin may stay closed before the process is terminated; 2000 when absent. */
  readonly closeGraceMs?: number
}

/** One inbound frame carrying a method: a notification, or a request when `id` is present. */
export interface HarnessCliInbound {
  readonly method: string
  readonly params: unknown
  /** Present exactly when the peer expects a response to this frame. */
  readonly id?: number | string
}

/** How a session's process ended, with the bounded output that was not protocol frames. */
export interface HarnessCliExit {
  /** Exit code; null when the process died from a signal or could not start. */
  readonly exitCode: number | null
  /** Terminating signal name; null on a normal exit. */
  readonly signal: string | null
  /** Last 16 KiB of stderr followed by unparsable stdout lines, for diagnostics. */
  readonly diagnostics: string
}

/** A running CLI stdio server speaking one JSON object per line. */
export interface HarnessCliSession {
  /**
   * Send one JSON-RPC request and await its `result`.
   * @param method - the method name.
   * @param params - the params field; omitted from the frame when `undefined`.
   * @param options - a per-request deadline, defaulting to the environment's `timeoutMs`.
   * @returns the response's `result`.
   * @throws HarnessCliRpcError for an error response; HarnessCliError `timeout`, `closed` (this side ended the
   *   session), or `exited` (the process ended first); the environment's abort reason when the probe call was
   *   cancelled.
   */
  request<T = unknown>(method: string, params?: unknown, options?: { readonly timeoutMs?: number }): Promise<T>
  /**
   * Send one JSON-RPC notification (no response expected). A no-op once the session is no longer open.
   * @param method - the method name.
   * @param params - the params field; omitted from the frame when `undefined`.
   */
  notify(method: string, params?: unknown): void
  /**
   * Send one pre-built JSON object as a single line, for protocols other than JSON-RPC 2.0. A no-op once the
   * session is no longer open.
   * @param frame - the object to write as one line.
   */
  write(frame: object): void
  /**
   * Observe every parsed JSON line before the JSON-RPC dispatch.
   * @param listener - receives each parsed object frame.
   * @returns a disposer removing the listener.
   */
  onFrame(listener: (frame: unknown) => void): () => void
  /**
   * Observe inbound notifications.
   * @param listener - receives each notification.
   * @returns a disposer removing the listener.
   */
  onNotification(listener: (notification: HarnessCliInbound) => void): () => void
  /**
   * Install the handler for requests the peer sends (frames with both `method` and `id`).
   * @param handler - returns (or resolves to) the result; a thrown `HarnessCliRpcError` becomes its error response
   *   and any other throw becomes code `-32000`. `undefined` removes the handler, so the peer receives
   *   `-32601 Method not found`.
   * @returns a disposer restoring the handler that was active before this call.
   */
  onRequest(handler: ((request: HarnessCliInbound) => unknown) | undefined): () => void
  /** Resolves once the process has ended and its pipes are drained; never rejects. */
  readonly exited: Promise<HarnessCliExit>
  /**
   * End stdin, give the process `closeGraceMs` to exit, then terminate it.
   * @returns resolves once the process is gone and its pipes are drained. Idempotent: every call returns the same
   *   promise.
   */
  close(): Promise<void>
}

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
  /**
   * Run one CLI command to exit. `argv[0]` is an absolute path or a bare PATH name.
   * @param argv - the program and its arguments.
   * @param options - the working directory, environment entries, and deadline choices.
   * @returns the exit facts and the bounded output.
   */
  run(argv: readonly string[], options?: HarnessCliRunOptions): Promise<HarnessCliResult>
  /**
   * Open a newline-delimited JSON session over one CLI's stdio. `argv[0]` as for `run`.
   * @param argv - the program and its arguments.
   * @param options - the working directory, environment entries, framing, and close grace.
   * @returns the session's protocol face.
   */
  openSession(argv: readonly string[], options?: HarnessCliSessionOptions): Promise<HarnessCliSession>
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
