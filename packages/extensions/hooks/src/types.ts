/**
 * Lifecycle hook events, hook definitions, stdin payloads, execution records,
 * service configuration, and Remote request/response types.
 * @module @deepseek-ai/dsh-hooks/types
 */

/** Every lifecycle event an external hook can subscribe to. */
export const HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'SessionStart',
  'SessionEnd',
  'PreCompact',
] as const

/** One supported lifecycle hook event name. */
export type HookEventName = (typeof HOOK_EVENTS)[number]

/** One external command hook configured globally or by a trusted project. */
export interface HookDefinition {
  /** Unique hook identifier, used to correlate execution records. */
  id: string
  /** Lifecycle event that triggers this hook. */
  event: HookEventName
  /** Regex or exact tool name; omission or `'*'` matches every target. */
  matcher?: string
  /** Executable spawned without a shell. */
  command: string
  /** Arguments passed to the executable. */
  args?: readonly string[]
  /** Per-hook timeout in milliseconds; omission uses the service default (15000). */
  timeoutMs?: number
  /** Whether a crash or timeout allows or denies continuation; default `'open'`. */
  failPolicy?: 'open' | 'closed'
  /** Whether this hook runs; default `true`. */
  enabled?: boolean
  /** Source that defined this hook: the global config or a workspace `.dsh/hooks.json`. */
  scope: 'global' | 'project'
}

/** JSON payload written to a triggered hook's stdin. */
export interface HookPayload {
  /** Event that triggered the hook. */
  event: HookEventName
  /** Session identifier when the event belongs to a live Session. */
  sessionId?: string
  /** Working directory associated with the event. */
  cwd?: string
  /** Tool name for tool events. */
  toolName?: string
  /** Parsed tool arguments for tool events. */
  args?: unknown
  /** Normalized tool result for PostToolUse events. */
  result?: unknown
  /** Submitted prompt text for UserPromptSubmit events. */
  prompt?: string
  /** Additional event-specific metadata. */
  metadata?: Record<string, unknown>
}

/** Structured decision parsed from a hook's JSON stdout. */
export interface HookDecisionOutput {
  /** Decision to apply; omission means no opinion. */
  decision?: 'allow' | 'deny' | 'block'
  /** Human-readable reason for a denial or block. */
  reason?: string
  /** Model-facing feedback for a PostToolUse block. */
  feedback?: string
  /** Extra context a caller may surface to the model. */
  additionalContext?: string
}

/** Recorded outcome of one hook command execution. */
export interface HookExecutionRecord {
  /** Unique execution identifier. */
  id: string
  /** Configured hook identifier that ran. */
  hookId: string
  /** Lifecycle event that triggered the hook. */
  event: HookEventName
  /** Tool name for tool events. */
  toolName?: string
  /** Whether the process completed with exit code `0` or the blocking exit code `2`. */
  ok: boolean
  /** Process exit code, or `null` for spawn failure, timeout, abort, or signal termination. */
  exitCode: number | null
  /** Wall-clock execution time in milliseconds. */
  durationMs: number
  /** Parsed decision, when the hook supplied one. */
  decision?: HookDecisionOutput
  /** Failure description for spawn failures, timeouts, aborts, and unexpected exit codes. */
  error?: string
  /** ISO-8601 timestamp when the execution started. */
  timestamp: string
}

/** Service configuration for hook loading, execution limits, and workspace trust. */
export interface HooksConfig {
  /** Master switch for hook execution; listing still reads configured hooks. */
  enabled: boolean
  /** Path to the global hook configuration JSON file. */
  globalConfigPath: string
  /** Path to the workspace trust store JSON file. */
  trustStorePath: string
  /** Default per-hook timeout in milliseconds. */
  defaultTimeoutMs: number
  /** Maximum captured bytes per output stream. */
  maxOutputBytes: number
  /** Trust every workspace's project hook configuration without a store entry. */
  trustAllWorkspaces: boolean
}

/** Request to list effective hooks for a workspace. */
export interface ListHooksRequest {
  /** Workspace root whose `.dsh/hooks.json` is included when trusted. */
  workspaceRoot?: string
}

/** Effective hooks visible to a workspace. */
export interface ListHooksResponse {
  /** Active hook definitions in global-then-project order. */
  hooks: HookDefinition[]
  /** Whether the workspace's project hooks are trusted to run. */
  workspaceTrusted: boolean
  /** Alias of `workspaceTrusted`. */
  trusted: boolean
  /** Normalized workspace root, when the request named one. */
  workspaceRoot?: string
  /** SHA-256 fingerprint of the workspace `.dsh/hooks.json` bytes, when present. */
  fingerprint?: string
}

/** Request to approve or revoke project hook execution for one workspace. */
export interface SetWorkspaceTrustRequest {
  /** Workspace root containing `.dsh/hooks.json`. */
  workspaceRoot: string
  /** `true` records the current config fingerprint as trusted; `false` removes it. */
  trusted: boolean
}

/** Workspace trust state after an approval or revocation. */
export interface SetWorkspaceTrustResponse {
  /** Normalized workspace root. */
  workspaceRoot: string
  /** Whether the workspace is now trusted. */
  trusted: boolean
  /** SHA-256 fingerprint recorded when `trusted` is true. */
  fingerprint?: string
  /** ISO-8601 approval timestamp recorded when `trusted` is true. */
  trustedAt?: string
}

/** Request to list recorded hook executions. */
export interface ListHookRunsRequest {
  /** Restrict results to one hook id. */
  hookId?: string
  /** Restrict results to one lifecycle event. */
  event?: HookEventName
  /** Maximum number of most recent matching records to return. */
  limit?: number
}

/** Recorded hook executions in chronological order. */
export interface ListHookRunsResponse {
  /** Matching execution records. */
  runs: HookExecutionRecord[]
}
