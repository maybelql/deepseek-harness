/**
 * Collaboration MCP injection for external harness sessions: deterministic
 * Antigravity server-name scoping and per-session ticket/config preparation
 * for Antigravity, Codex, and Claude Code without a package dependency on the
 * collaboration bridge packages.
 * @module
 */

import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Logical MCP server name exposed to every external harness. */
const DEFAULT_SERVER_NAME = 'dsh_collab'
/** Hex length of the deterministic per-session server-name suffix. */
const SCOPE_SUFFIX_LENGTH = 8
/** Maximum ACP MCP server name length accepted by Antigravity. */
const MAX_SCOPED_NAME_LENGTH = 64
/** Maximum base-name prefix retained before appending the scope suffix. */
const MAX_SCOPED_PREFIX_LENGTH = MAX_SCOPED_NAME_LENGTH - SCOPE_SUFFIX_LENGTH - 1
/** Relative path from this module to the shipped zero-dependency stdio bridge script. */
const BRIDGE_SCRIPT_RELATIVE_PATH = '../../harness-mcp-stdio-bridge/bin/dsh-collab-mcp-stdio.mjs'

/** Minimal context surface needed to read the optional `collabMcpBridge` service. */
export interface CollabMcpInjectionContext {
  /**
   * Look up an optional Cordis service by name.
   * @param name - service name.
   * @returns the service instance, or undefined when not mounted.
   */
  get(name: string): unknown
}

/** Session ticket shape returned by `collab-mcp-bridge`, declared duck-typed. */
export interface CollabMcpSessionTicket {
  /** Actual listening loopback port of the bridge server. */
  readonly port: number
  /** Full loopback MCP endpoint URL. */
  readonly endpoint: string
  /** Session-scoped bearer token. */
  readonly token: string
  /**
   * Create an ephemeral owner-only ticket file containing the bearer token.
   * @returns the absolute ticket file path.
   */
  createTicketFile(): Promise<string>
  /** Revoke the bearer token and delete ticket files owned by the bridge. */
  revoke(): void
}

/** Minimal `collabMcpBridge` surface used by the driver, declared duck-typed. */
export interface CollabMcpBridgeLike {
  /**
   * Issue a bearer ticket bound to one DSH Session.
   * @param sessionId - Session id of the external harness caller.
   * @returns the ticket handle.
   */
  issueSessionTicket(sessionId: string): CollabMcpSessionTicket
}

/** One ACP stdio MCP server entry; intentionally carries no `env` or `headers`. */
export interface AcpStdioMcpServer {
  /** Scoped server name unique to this Session. */
  readonly name: string
  /** Executable that launches the stdio bridge. */
  readonly command: string
  /** Arguments passed to the stdio bridge executable. */
  readonly args: readonly string[]
}

/** One Codex HTTP MCP server entry. */
export interface CodexHttpMcpServer {
  /** Loopback MCP endpoint URL. */
  readonly url: string
  /** Bearer token authorized for this Session. */
  readonly bearerToken: string
}

/** Prepared collaboration MCP injection for one harness session. */
export type CollabMcpInjection =
  | {
    readonly kind: 'acp-stdio'
    readonly server: AcpStdioMcpServer
    readonly cleanup: () => Promise<void>
  }
  | {
    readonly kind: 'codex-http'
    readonly mcpServers: Readonly<Record<string, CodexHttpMcpServer>>
    readonly cleanup: () => Promise<void>
  }
  | {
    readonly kind: 'claude-config-file'
    readonly configPath: string
    readonly cleanup: () => Promise<void>
  }

/**
 * Derive a deterministic, collision-resistant MCP server name scoped to one
 * Session. The suffix is the first eight hex characters of SHA-256 over the
 * base name and Session id; long base names are clamped to keep the result at
 * most 64 characters.
 * @param baseName - logical server name such as `dsh_collab`.
 * @param sessionId - DSH Session id scoping the server entry.
 * @returns a stable server name ending in `_<8-hex-suffix>`.
 */
export function scopeMcpServerName(baseName: string, sessionId: string): string {
  const suffix = createHash('sha256')
    .update(JSON.stringify([sessionId, baseName]))
    .digest('hex')
    .slice(0, SCOPE_SUFFIX_LENGTH)
  const prefix = baseName.length > MAX_SCOPED_PREFIX_LENGTH
    ? baseName.slice(0, MAX_SCOPED_PREFIX_LENGTH)
    : baseName
  return `${prefix}_${suffix}`
}

/**
 * Resolve the shipped `dsh-collab-mcp-stdio.mjs` script path from this
 * package's source or bundle location.
 * @returns the absolute path of the zero-dependency stdio bridge script.
 */
export function getCollabBridgeScriptPath(): string {
  return fileURLToPath(new URL(BRIDGE_SCRIPT_RELATIVE_PATH, import.meta.url))
}

/** Read the duck-typed collaboration bridge service from the host context. */
function collabBridgeOf(ctx: CollabMcpInjectionContext): CollabMcpBridgeLike | undefined {
  const candidate: unknown = ctx.get('collabMcpBridge')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  if (typeof (candidate as { issueSessionTicket?: unknown }).issueSessionTicket !== 'function') {
    return undefined
  }
  return candidate as CollabMcpBridgeLike
}

/** Build an idempotent best-effort cleanup that revokes the ticket and removes temporary files. */
function createCleanup(
  ticket: CollabMcpSessionTicket,
  files: readonly string[],
  directories: readonly string[],
): () => Promise<void> {
  let cleaned = false
  return async (): Promise<void> => {
    if (cleaned) return
    cleaned = true
    try {
      ticket.revoke()
    } catch (_revokeFailure: unknown) {
      // Teardown stays best-effort; temporary files are still removed below.
    }
    for (const file of files) {
      try {
        await rm(file, { force: true })
      } catch (_fileRemovalFailure: unknown) {
        // A missing or locked temporary file must not block teardown.
      }
    }
    for (const directory of directories) {
      try {
        await rm(directory, { recursive: true, force: true })
      } catch (_directoryRemovalFailure: unknown) {
        // A missing or locked temporary directory must not block teardown.
      }
    }
  }
}

/**
 * Prepare the per-session collaboration MCP injection for one external
 * harness. Returns undefined when `collabMcpBridge` is not mounted or the
 * harness has no injection capability. On any failure the issued ticket and
 * temporary files are cleaned up before the error is rethrown.
 * @param ctx - host context used to read `ctx.get('collabMcpBridge')`.
 * @param harnessId - external harness id (`antigravity`, `codex`, or `claude`).
 * @param sessionId - DSH Session id bound to the issued bearer ticket.
 * @returns the prepared injection with its cleanup callback, or undefined.
 */
export async function prepareCollabMcpInjection(
  ctx: CollabMcpInjectionContext,
  harnessId: string,
  sessionId: string,
): Promise<CollabMcpInjection | undefined> {
  if (harnessId !== 'antigravity' && harnessId !== 'codex' && harnessId !== 'claude') return undefined
  const bridge = collabBridgeOf(ctx)
  if (bridge === undefined) return undefined
  const ticket = bridge.issueSessionTicket(sessionId)
  const files: string[] = []
  const directories: string[] = []
  const cleanup = createCleanup(ticket, files, directories)
  try {
    if (harnessId === 'antigravity') {
      const ticketPath = await ticket.createTicketFile()
      files.push(ticketPath)
      const server: AcpStdioMcpServer = {
        name: scopeMcpServerName(DEFAULT_SERVER_NAME, sessionId),
        command: process.execPath,
        args: [
          getCollabBridgeScriptPath(),
          '--port', String(ticket.port),
          '--ticket-file', ticketPath,
        ],
      }
      return { kind: 'acp-stdio', server, cleanup }
    }
    if (harnessId === 'codex') {
      return {
        kind: 'codex-http',
        mcpServers: {
          [DEFAULT_SERVER_NAME]: { url: ticket.endpoint, bearerToken: ticket.token },
        },
        cleanup,
      }
    }
    const directory = await mkdtemp(join(tmpdir(), 'dsh-collab-mcp-'))
    directories.push(directory)
    const configPath = join(directory, 'mcp.json')
    const payload = {
      mcpServers: {
        [DEFAULT_SERVER_NAME]: {
          type: 'http',
          url: ticket.endpoint,
          headers: { Authorization: `Bearer ${ticket.token}` },
        },
      },
    }
    await writeFile(configPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    files.push(configPath)
    return { kind: 'claude-config-file', configPath, cleanup }
  } catch (error: unknown) {
    await cleanup()
    throw error
  }
}
