/**
 * Public types for the loopback collaboration MCP bridge: deployment config,
 * caller-session tickets, JSON-RPC envelopes, and MCP tool schemas.
 *
 * Types only; runtime code lives in `index.ts`, `schemas.ts`, and `tools.ts`.
 * @module @deepseek-ai/dsh-collab-mcp-bridge/types
 */

/** Permission presets a harness accepts; a ticket may cap delegated work at one of these modes. */
export type HarnessPermissionMode = 'supervised' | 'accept-edits' | 'plan' | 'full-auto' | 'read-only'

/** Deployment config for the collaboration MCP bridge. */
export interface Config {
  /** Loopback TCP port; defaults to `0` (an OS-assigned ephemeral port). */
  readonly port?: number
  /** Harness home used to place ephemeral ticket files under `<dshHome>/run/tickets`. */
  readonly dshHome?: string
  /** Explicit ticket directory overriding `dshHome`. */
  readonly ticketDirectory?: string
  /** MCP server name reported by `initialize` and `tools/list`. */
  readonly serverName?: string
  /** MCP server version reported by `initialize`. */
  readonly serverVersion?: string
}

/** Options accepted when issuing one caller-session ticket. */
export interface IssueSessionTicketOptions {
  /** Highest permission preset the caller may grant to delegated workers. */
  readonly maxPermissionCeiling?: HarnessPermissionMode
  /** Team/workspace identity used to scope peer messages and task-board operations. */
  readonly teamId?: string
}

/** Read-only ticket facts attached to one authenticated MCP request. */
export interface SessionTicketSnapshot {
  /** Session id bound to the bearer token; never supplied by the MCP client. */
  readonly callerSessionId: string
  /** Highest permission preset the caller may grant to delegated workers. */
  readonly maxPermissionCeiling?: HarnessPermissionMode
  /** Team/workspace identity used to scope peer messages and task-board operations. */
  readonly teamId?: string
}

/** Handle returned by `issueSessionTicket` for one bound caller session. */
export interface IssuedSessionTicket {
  /** Actual listening loopback port of the bridge server. */
  readonly port: number
  /** Full MCP endpoint URL, `http://127.0.0.1:<port>/mcp`. */
  readonly endpoint: string
  /** Random bearer token valid only for this ticket's lifetime. */
  readonly token: string
  /** Create an owner-only ephemeral ticket file containing the bearer token. */
  createTicketFile(): Promise<string>
  /** Revoke the token and delete every ticket file created for it. */
  revoke(): void
}

/** JSON-RPC 2.0 error object. */
export interface JsonRpcError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

/** JSON-RPC 2.0 response envelope. */
export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id?: unknown
  readonly result?: unknown
  readonly error?: JsonRpcError
}

/** One MCP text content block. */
export interface ToolTextContent {
  readonly type: 'text'
  readonly text: string
}

/** MCP `tools/call` result envelope. */
export interface ToolCallResult {
  readonly content: readonly ToolTextContent[]
  readonly isError?: boolean
}

/** Root-object JSON Schema accepted by external MCP clients. */
export interface ToolInputSchema {
  readonly type: 'object'
  readonly properties: Record<string, unknown>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
  readonly description?: string
}

/** One collaboration MCP tool definition returned by `tools/list`. */
export interface CollabToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: ToolInputSchema
}

/** Names of the eight collaboration tools exposed on the MCP server. */
export type CollabToolName =
  | 'collab_capabilities'
  | 'collab_delegate_worker'
  | 'collab_send_message'
  | 'collab_ask_decision'
  | 'collab_task_board'
  | 'collab_inspect_lane'
  | 'collab_submit_review'
  | 'collab_merge_lane'

/** Access mode for a delegated worker. */
export type WorkerAccess = 'write' | 'read-only'

/** Delivery mode for `collab_send_message`. */
export type MessageDeliveryMode = 'auto' | 'steer' | 'queue' | 'interrupt'

/** Lane view requested by `collab_inspect_lane`. */
export type LaneInspectView = 'status' | 'diff-stat' | 'full-diff' | 'recent-messages' | 'check-runs'

/** Review verdict accepted by `collab_submit_review`. */
export type ReviewVerdict = 'approve' | 'request-changes' | 'comment'

/** Merge strategy accepted by `collab_merge_lane`. */
export type MergeStrategy = 'squash' | 'merge-no-ff' | 'ff-only' | 'cherry-pick'

/** Task board action accepted by `collab_task_board`. */
export type TaskBoardAction = 'list' | 'create' | 'claim' | 'complete' | 'block' | 'reassign'

/** Bound caller context passed to a tool handler. */
export interface ToolCallContext {
  /** Session id derived from the authenticated bearer token. */
  readonly callerSessionId: string
  /** Ticket snapshot bound to the authenticated bearer token. */
  readonly ticket: SessionTicketSnapshot
  /** Cancellation signal for the tool call. */
  readonly signal: AbortSignal
}

/** One delegated worker recorded by the bridge for name resolution and team isolation. */
export interface WorkerRecord {
  readonly name: string
  readonly sessionId: string
  readonly harness: string
  readonly access: WorkerAccess
  readonly callerSessionId: string
  readonly teamId: string
  readonly laneId?: string
  readonly worktreeBranch?: string
  readonly worktreePath?: string
  readonly taskId?: string
  readonly createdAt: number
}

/** One pending decision opened by `collab_ask_decision`. */
export interface PendingDecision {
  readonly decisionId: string
  readonly callerSessionId: string
  readonly teamId?: string
  readonly question: string
  readonly options?: readonly string[]
  readonly blocking: boolean
  readonly createdAt: number
  readonly status: 'pending'
}
