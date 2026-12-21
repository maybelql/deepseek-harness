/**
 * Public contracts of the external harness driver: runtime adapters, normalized
 * external events, interaction payloads, and adapter open options.
 * @module @deepseek-ai/dsh-harness-driver/types
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { HarnessPermissionMode } from '@deepseek-ai/dsh-harness-registry'
import type { CollabMcpInjection } from './mcp-injection.ts'

/** One native permission option an external harness offers; `optionId` is echoed back verbatim. */
export interface HarnessApprovalOption {
  /** Harness-native option identity such as `allow_once` or `accept`. */
  readonly optionId: string
  /** Human-readable option label for UI presentation. */
  readonly label: string
  /** Harness-native option kind, when the protocol reports one. */
  readonly kind?: string
  /** Optional supporting description. */
  readonly description?: string
}

/** One approval request emitted by a runtime adapter and answered with a native option id. */
export interface ExternalApprovalEvent {
  readonly type: 'approval'
  /** Protocol request id, for diagnostics. */
  readonly requestId: string
  /** Tool the runtime wants to use. */
  readonly toolName: string
  /** Harness-supplied reason or command summary, when present. */
  readonly reason?: string
  /** Exact native options; the reply must be one of their `optionId` values. */
  readonly options: readonly HarnessApprovalOption[]
  /** Deliver the chosen native option id back to the runtime. */
  readonly respond: (optionId: string) => void
}

/** One selectable option of an external harness user question. */
export interface HarnessQuestionOption {
  /** Harness-native option identity, when the protocol exposes one. */
  readonly optionId?: string
  /** User-facing option label. */
  readonly label: string
  /** Optional supporting description. */
  readonly description?: string
}

/** One structured question asked by an external harness. */
export interface HarnessQuestion {
  /** Stable question identity, echoed in the answer. */
  readonly id: string
  /** Question text shown to the user. */
  readonly question: string
  /** Optional short heading. */
  readonly header?: string
  /** Optional supporting detail. */
  readonly detail?: string
  /** Optional selectable answers. */
  readonly options?: readonly HarnessQuestionOption[]
  /** Whether multiple options may be selected. */
  readonly multiSelect?: boolean
}

/** Answer to one external harness question. */
export interface HarnessQuestionAnswerItem {
  /** Question identity being answered. */
  readonly id: string
  /** Selected option labels. */
  readonly selected: string[]
  /** Optional free-text answer. */
  readonly custom?: string
}

/** Complete answer batch for one external harness question request. */
export interface HarnessQuestionAnswer {
  /** One entry per asked question. */
  readonly answers: HarnessQuestionAnswerItem[]
}

/** One user-question request emitted by a runtime adapter. */
export interface ExternalQuestionEvent {
  readonly type: 'question'
  /** Protocol request id, for diagnostics. */
  readonly requestId: string
  /** Questions to present. */
  readonly questions: readonly HarnessQuestion[]
  /** Deliver the user's answer batch back to the runtime. */
  readonly respond: (answer: HarnessQuestionAnswer) => void
}

/**
 * Normalized event stream emitted by every runtime adapter. The event bridge
 * translates this stream into DSH Session events and live assistant frames.
 */
export type ExternalHarnessEvent =
  | { readonly type: 'reasoning-delta'; readonly text: string }
  | { readonly type: 'text-delta'; readonly text: string }
  | {
    readonly type: 'tool-call-started'
    readonly callId: string
    readonly name: string
    /** Complete arguments JSON when already known; omission waits for `tool-call-input`. */
    readonly arguments?: string
  }
  | { readonly type: 'tool-call-input'; readonly callId: string; readonly arguments: string }
  | { readonly type: 'tool-call-progress'; readonly callId: string; readonly output: string }
  | {
    readonly type: 'tool-call-ended'
    readonly callId: string
    readonly output?: string
    readonly isError?: boolean
    readonly exitCode?: number
  }
  | {
    readonly type: 'usage'
    readonly usage: TokenUsage
    /** Actual model id reported by the runtime for this step, when known. */
    readonly model?: string
    /** Runtime-reported USD cost for diagnostics, when present. */
    readonly costUsd?: number
  }
  | {
    readonly type: 'context-window'
    readonly contextWindow: number
    readonly usedTokens?: number
  }
  | ExternalApprovalEvent
  | ExternalQuestionEvent

/** Terminal outcome an adapter reports for one prompt turn. */
export interface HarnessTurnResult {
  /** Why the turn ended. */
  readonly outcome: 'completed' | 'aborted' | 'failed' | 'quota_exhausted'
  /** Human-readable failure detail when not completed or aborted. */
  readonly error?: string
  /** ISO timestamp when an exhausted quota resets, when the runtime reports it. */
  readonly quotaResetsAt?: string
}

/** Input for one prompt turn over an opened runtime session. */
export interface HarnessTurnInput {
  /** Complete prompt text, including any handoff package. */
  readonly prompt: string
  /** Selected model id; `@default` means the runtime's own configured default. */
  readonly model?: string
  /** Selected reasoning effort, when applicable. */
  readonly reasoningEffort?: string
  /** Turn cancellation signal. */
  readonly signal: AbortSignal
  /** Receives each normalized event in order. */
  readonly emit: (event: ExternalHarnessEvent) => void
}

/** One opened native harness session tied to a single runtime process. */
export interface HarnessRuntimeSession {
  /** Native session, thread, or conversation id the runtime assigned or accepted. */
  readonly nativeSessionId: string
  /**
   * Run one prompt turn to completion.
   * @param input - prompt, selection, cancellation, and event sink.
   * @returns the terminal turn outcome.
   */
  runTurn(input: HarnessTurnInput): Promise<HarnessTurnResult>
  /**
   * Inject steering text into the active native turn.
   * @param text - steering message text.
   * @returns whether the runtime accepted the steer.
   */
  steer?(text: string): Promise<boolean>
  /**
   * Release the runtime process and all resources it owns.
   * @returns completion of process exit.
   */
  dispose(): Promise<void>
}

/** Options for opening one native runtime session. */
export interface HarnessOpenSessionOptions {
  /** Working directory the runtime operates in. */
  readonly cwd: string
  /** Effective permission mode. */
  readonly permissionMode: HarnessPermissionMode
  /** Selected model id; `@default` keeps the runtime's configured default. */
  readonly model?: string
  /** Selected reasoning effort. */
  readonly reasoningEffort?: string
  /** Resolved executable path, when the driver already located one. */
  readonly binaryPath?: string
  /** Additional environment entries for the child process. */
  readonly env?: Readonly<Record<string, string>>
  /** Collaboration MCP injection prepared by the driver for this session, when available. */
  readonly mcpInjection?: CollabMcpInjection
  /** Session lifetime cancellation signal. */
  readonly signal: AbortSignal
  /** Existing native session to resume instead of starting a new one. */
  readonly resume?: { readonly nativeSessionId: string; readonly cursor?: JsonValue }
}

/** One runtime adapter that drives a specific external harness CLI. */
export interface HarnessRuntimeAdapter {
  /** Harness id without the `harness:` provider prefix. */
  readonly harnessId: string
  /**
   * Open or resume a native runtime session.
   * @param options - workspace, selection, permissions, environment, and cancellation.
   * @returns the live runtime session.
   */
  openSession(options: HarnessOpenSessionOptions): Promise<HarnessRuntimeSession>
}

/** Per-harness deployment configuration accepted by the driver config. */
export interface HarnessAdapterConfig {
  /** Explicit executable path overriding registry and PATH discovery. */
  readonly binaryPath?: string
  /** Default permission mode overriding the Session projection value. */
  readonly permissionMode?: HarnessPermissionMode
  /** Additional child-process environment entries. */
  readonly env?: Readonly<Record<string, string>>
}

/** Dependencies an adapter factory runs on. */
export interface HarnessAdapterDependencies {
  /** Managed subprocess runtime every CLI spawn goes through. */
  readonly subprocess: import('@deepseek-ai/dsh-subprocess').SubprocessRuntime
  /** Platform used for binary and environment handling. */
  readonly platform: NodeJS.Platform
  /** Home directory used as the CLI helper default. */
  readonly homeDir: string
  /** Per-request RPC deadline in milliseconds. */
  readonly requestTimeoutMs: number
  /** Configured executable path, when an adapter-level override is set. */
  readonly binaryPath?: string
  /** Configured environment entries. */
  readonly env?: Readonly<Record<string, string>>
}
