/**
 * `CollabMcpBridgeService`: a loopback-only MCP JSON-RPC 2.0 server that
 * exposes the eight `collab_*` collaboration tools to external coding
 * harnesses, with per-caller Session tickets and optional stdio ticket files.
 *
 * The server binds `127.0.0.1` on an ephemeral port (`port: 0`), authenticates
 * every `POST /mcp` request with `Authorization: Bearer <sessionToken>`, and
 * binds each request to the ticket's `callerSessionId` so clients can never
 * forge a sender identity.
 * @module @deepseek-ai/dsh-collab-mcp-bridge
 */

import { createHash, randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Context, Service } from '@deepseek-ai/cordis'
import { createEphemeralTicketFile } from '@deepseek-ai/dsh-harness-mcp-stdio-bridge'
import { COLLAB_TOOL_DEFINITIONS, isCollabToolName } from './schemas.ts'
import { CollabMcpToolRuntime, PERMISSION_MODES } from './tools.ts'
import type {
  Config,
  HarnessPermissionMode,
  IssueSessionTicketOptions,
  IssuedSessionTicket,
  JsonRpcResponse,
  SessionTicketSnapshot,
  ToolCallResult,
} from './types.ts'

export type * from './types.ts'
export { COLLAB_TOOL_DEFINITIONS, COLLAB_TOOL_NAMES, isCollabToolName } from './schemas.ts'
export { CollabMcpToolRuntime, ToolError, PERMISSION_MODES } from './tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Loopback MCP server exposing the `collab_*` collaboration tools. */
    collabMcpBridge: CollabMcpBridgeService
  }
}

const DEFAULT_SERVER_NAME = 'dsh_collab'
const DEFAULT_SERVER_VERSION = '0.2.3-alpha.4'
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const MAX_BODY_BYTES = 1024 * 1024
const LOOPBACK_HOST = '127.0.0.1'

interface TicketRecord {
  readonly callerSessionId: string
  readonly maxPermissionCeiling?: HarnessPermissionMode
  readonly teamId?: string
  readonly ticketFiles: Set<string>
  revoked: boolean
}

class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function tokenKey(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(body)),
    ...extraHeaders,
  })
  response.end(body)
}

function rpcError(id: unknown, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } }
}

function rpcResult(id: unknown, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, result }
}

async function readRequestBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  const stream: AsyncIterable<Buffer | string> = request
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buffer.byteLength
    if (total > maxBytes) throw new HttpError(413, 'Request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function closeHttpServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve()
      return
    }
    server.close(() => { resolve() })
    server.closeAllConnections()
  })
}

function snapshotOf(record: TicketRecord): SessionTicketSnapshot {
  return {
    callerSessionId: record.callerSessionId,
    ...(record.maxPermissionCeiling !== undefined ? { maxPermissionCeiling: record.maxPermissionCeiling } : {}),
    ...(record.teamId !== undefined ? { teamId: record.teamId } : {}),
  }
}

/** Loopback collaboration MCP server mounted as `ctx.collabMcpBridge`. */
export class CollabMcpBridgeService extends Service {
  private readonly tickets = new Map<string, TicketRecord>()
  private readonly runtime: CollabMcpToolRuntime
  private readonly configPort: number
  private readonly dshHome: string | undefined
  private readonly ticketDirectory: string | undefined
  private readonly serverName: string
  private readonly serverVersion: string
  private server: Server | undefined
  private listenedPort: number | undefined

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'collabMcpBridge')
    this.runtime = new CollabMcpToolRuntime(ctx)
    this.configPort = config.port ?? 0
    if (!Number.isSafeInteger(this.configPort) || this.configPort < 0 || this.configPort > 65535) {
      throw new Error(`collab-mcp-bridge: invalid port ${String(this.configPort)}`)
    }
    this.dshHome = config.dshHome
    this.ticketDirectory = config.ticketDirectory
    this.serverName = config.serverName ?? DEFAULT_SERVER_NAME
    this.serverVersion = config.serverVersion ?? DEFAULT_SERVER_VERSION
  }

  protected async [Service.init](): Promise<void> {
    await this.ctx.effect(async () => {
      const server = createServer((request, response) => {
        void this.handleHttpRequest(request, response).catch((error: unknown) => {
          if (!response.headersSent) {
            sendJson(response, 500, rpcError(null, -32603, messageOf(error)))
            return
          }
          response.destroy()
        })
      })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(this.configPort, LOOPBACK_HOST, () => {
          server.off('error', reject)
          resolve()
        })
      })
      const address = server.address()
      if (address === null || typeof address === 'string') {
        await closeHttpServer(server)
        throw new Error('collab-mcp-bridge: server did not bind a TCP port')
      }
      this.server = server
      this.listenedPort = address.port
      return async () => { await this.shutdown(server) }
    }, 'collabMcpBridge.listen')
  }

  /** Actual listening loopback port. */
  get port(): number {
    if (this.listenedPort === undefined) throw new Error('collab-mcp-bridge: server is not listening')
    return this.listenedPort
  }

  /** Full MCP endpoint URL, `http://127.0.0.1:<port>/mcp`. */
  get endpoint(): string {
    return `http://${LOOPBACK_HOST}:${String(this.port)}/mcp`
  }

  /**
   * Issue a random bearer ticket bound to one caller Session.
   * @param callerSessionId - Session id of the external harness caller.
   * @param options - optional permission ceiling and team scope.
   * @returns the ticket handle with port, endpoint, token, ticket-file creation, and revocation.
   */
  issueSessionTicket(callerSessionId: string, options: IssueSessionTicketOptions = {}): IssuedSessionTicket {
    if (typeof callerSessionId !== 'string' || callerSessionId.length === 0) {
      throw new TypeError('collab-mcp-bridge: callerSessionId must be a non-empty string')
    }
    const ceiling = options.maxPermissionCeiling
    if (ceiling !== undefined && !(PERMISSION_MODES as readonly string[]).includes(ceiling)) {
      throw new TypeError(`collab-mcp-bridge: invalid maxPermissionCeiling ${JSON.stringify(ceiling)}`)
    }
    const port = this.port
    const token = randomBytes(32).toString('base64url')
    const key = tokenKey(token)
    const record: TicketRecord = {
      callerSessionId,
      ticketFiles: new Set<string>(),
      revoked: false,
      ...(ceiling !== undefined ? { maxPermissionCeiling: ceiling } : {}),
      ...(options.teamId !== undefined ? { teamId: options.teamId } : {}),
    }
    this.tickets.set(key, record)
    return {
      port,
      endpoint: `http://${LOOPBACK_HOST}:${String(port)}/mcp`,
      token,
      createTicketFile: async (): Promise<string> => {
        if (record.revoked) throw new Error('collab-mcp-bridge: session ticket has been revoked')
        const fileOptions = {
          ...(this.ticketDirectory !== undefined ? { directory: this.ticketDirectory } : {}),
          ...(this.dshHome !== undefined ? { dshHome: this.dshHome } : {}),
        }
        const filePath = await createEphemeralTicketFile(token, fileOptions)
        if (record.revoked) {
          rmSync(filePath, { force: true })
          throw new Error('collab-mcp-bridge: session ticket has been revoked')
        }
        record.ticketFiles.add(filePath)
        return filePath
      },
      revoke: (): void => {
        this.revokeByKey(key)
      },
    }
  }

  /** Number of currently valid session tickets; useful for diagnostics and tests. */
  get activeTicketCount(): number {
    return this.tickets.size
  }

  private revokeByKey(key: string): void {
    const record = this.tickets.get(key)
    if (record === undefined) return
    record.revoked = true
    this.tickets.delete(key)
    for (const filePath of record.ticketFiles) {
      try {
        rmSync(filePath, { force: true })
      } catch {
        // Best-effort cleanup of ephemeral ticket files.
      }
    }
    record.ticketFiles.clear()
  }

  private authenticate(authorization: string | undefined): TicketRecord | undefined {
    if (authorization === undefined) return undefined
    const match = /^Bearer\s+(\S+)\s*$/iu.exec(authorization)
    if (match === null) return undefined
    const token = match[1]
    if (token === undefined) return undefined
    const record = this.tickets.get(tokenKey(token))
    if (record === undefined || record.revoked) return undefined
    return record
  }

  private async shutdown(server: Server): Promise<void> {
    if (this.server === server) {
      this.server = undefined
      this.listenedPort = undefined
    }
    for (const key of [...this.tickets.keys()]) this.revokeByKey(key)
    this.runtime.clear()
    await closeHttpServer(server)
  }

  private async handleHttpRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', `http://${LOOPBACK_HOST}`)
    if (url.pathname !== '/mcp') {
      request.resume()
      sendJson(response, 404, { error: 'not_found' })
      return
    }
    if (request.method !== 'POST') {
      request.resume()
      sendJson(response, 405, { error: 'method_not_allowed' }, { allow: 'POST' })
      return
    }
    const record = this.authenticate(request.headers.authorization)
    if (record === undefined) {
      request.resume()
      sendJson(response, 401, { error: 'unauthorized', message: 'Missing or invalid bearer token' })
      return
    }
    let body: string
    try {
      body = await readRequestBody(request, MAX_BODY_BYTES)
    } catch (error: unknown) {
      if (error instanceof HttpError) {
        sendJson(response, error.status, rpcError(null, -32600, error.message))
        return
      }
      throw error
    }
    let payload: unknown
    try {
      payload = JSON.parse(body)
    } catch {
      sendJson(response, 400, rpcError(null, -32700, 'Parse error'))
      return
    }
    const abort = new AbortController()
    response.once('close', () => {
      if (!response.writableEnded) abort.abort()
    })
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        sendJson(response, 400, rpcError(null, -32600, 'Invalid Request'))
        return
      }
      const responses: JsonRpcResponse[] = []
      for (const item of payload) {
        const result = await this.dispatch(item, record, abort.signal)
        if (result !== undefined) responses.push(result)
      }
      if (responses.length === 0) {
        response.writeHead(202)
        response.end()
        return
      }
      sendJson(response, 200, responses)
      return
    }
    const result = await this.dispatch(payload, record, abort.signal)
    if (result === undefined) {
      response.writeHead(202)
      response.end()
      return
    }
    sendJson(response, 200, result)
  }

  private async dispatch(
    raw: unknown,
    record: TicketRecord,
    signal: AbortSignal,
  ): Promise<JsonRpcResponse | undefined> {
    if (!isRecord(raw)) return rpcError(null, -32600, 'Invalid Request')
    const hasId = Object.hasOwn(raw, 'id')
    const rawId = raw.id
    if (hasId && rawId !== null && typeof rawId !== 'string' && typeof rawId !== 'number') {
      return rpcError(null, -32600, 'Invalid Request')
    }
    if (raw.jsonrpc !== '2.0' || typeof raw.method !== 'string') {
      return rpcError(rawId, -32600, 'Invalid Request')
    }
    const method = raw.method
    if (method.startsWith('notifications/')) {
      if (!hasId) return undefined
      return rpcResult(rawId, {})
    }
    const fail = (code: number, message: string): JsonRpcResponse | undefined => (
      hasId ? rpcError(rawId, code, message) : undefined
    )
    const succeed = (result: unknown): JsonRpcResponse | undefined => (
      hasId ? rpcResult(rawId, result) : undefined
    )
    const params: unknown = raw.params
    switch (method) {
      case 'initialize': {
        const requested = isRecord(params) && typeof params.protocolVersion === 'string'
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION
        return succeed({
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.serverName, version: this.serverVersion },
          instructions: 'Use the collab_* tools to coordinate with other agents and worktree lanes in this workspace.',
        })
      }
      case 'ping':
        return succeed({})
      case 'tools/list':
        return succeed({ tools: COLLAB_TOOL_DEFINITIONS })
      case 'tools/call':
        return await this.dispatchToolCall(params, record, signal, fail, succeed)
      case 'resources/list':
        return succeed({ resources: [] })
      case 'prompts/list':
        return succeed({ prompts: [] })
      default:
        return fail(-32601, `Method not found: ${method}`)
    }
  }

  private async dispatchToolCall(
    params: unknown,
    record: TicketRecord,
    signal: AbortSignal,
    fail: (code: number, message: string) => JsonRpcResponse | undefined,
    succeed: (result: unknown) => JsonRpcResponse | undefined,
  ): Promise<JsonRpcResponse | undefined> {
    if (!isRecord(params) || typeof params.name !== 'string') {
      return fail(-32602, 'Invalid params: "name" must be a string')
    }
    const name: string = params.name
    if (!isCollabToolName(name)) {
      return fail(-32602, `Unknown tool: ${name}`)
    }
    const rawArgs = params.arguments
    if (rawArgs !== undefined && !isRecord(rawArgs)) {
      return fail(-32602, 'Invalid params: "arguments" must be an object')
    }
    const result: ToolCallResult = await this.runtime.call(name, rawArgs ?? {}, {
      callerSessionId: record.callerSessionId,
      ticket: snapshotOf(record),
      signal,
    })
    return succeed(result)
  }
}

export default CollabMcpBridgeService
