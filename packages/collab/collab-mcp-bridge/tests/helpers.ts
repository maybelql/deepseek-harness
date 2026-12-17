import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { CollabMcpToolRuntime } from '../src/index.ts'
import type { HarnessPermissionMode, SessionTicketSnapshot } from '../src/types.ts'

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`expected object, got ${JSON.stringify(value)}`)
  }
  return value as Record<string, unknown>
}

export function asArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`expected array, got ${JSON.stringify(value)}`)
  return value
}

export async function postMcp(
  url: string,
  token: string | undefined,
  payload: unknown,
): Promise<{ readonly status: number; readonly text: string; readonly body: unknown }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) })
  const text = await response.text()
  let body: unknown
  if (text.length === 0) {
    body = undefined
  } else {
    try {
      body = JSON.parse(text) as unknown
    } catch {
      body = text
    }
  }
  return { status: response.status, text, body }
}

export async function rpc(
  endpoint: string,
  token: string | undefined,
  method: string,
  params?: unknown,
  id: unknown = 1,
): Promise<{ readonly status: number; readonly text: string; readonly body: Record<string, unknown> }> {
  const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method }
  if (params !== undefined) payload.params = params
  const response = await postMcp(endpoint, token, payload)
  return { status: response.status, text: response.text, body: response.body === undefined ? {} : asRecord(response.body) }
}

export interface ToolCallOutcome {
  readonly isError: boolean
  readonly value: unknown
}

export function parseToolResult(body: Record<string, unknown>): ToolCallOutcome {
  const result = asRecord(body.result)
  const content = asArray(result.content)
  const first = asRecord(content[0])
  const text = first.text
  if (typeof text !== 'string') throw new Error('tool result content is missing text')
  return { isError: result.isError === true, value: JSON.parse(text) as unknown }
}

export async function callToolOverHttp(
  endpoint: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCallOutcome> {
  const response = await rpc(endpoint, token, 'tools/call', { name, arguments: args })
  if (response.status !== 200) throw new Error(`unexpected HTTP ${response.status}: ${response.text}`)
  return parseToolResult(response.body)
}

export async function runtimeCall(
  runtime: CollabMcpToolRuntime,
  name: Parameters<CollabMcpToolRuntime['call']>[0],
  args: Record<string, unknown>,
  callerSessionId = 'caller-1',
  options: { maxPermissionCeiling?: HarnessPermissionMode; teamId?: string } = {},
): Promise<ToolCallOutcome> {
  const ticket: SessionTicketSnapshot = {
    callerSessionId,
    ...(options.maxPermissionCeiling !== undefined ? { maxPermissionCeiling: options.maxPermissionCeiling } : {}),
    ...(options.teamId !== undefined ? { teamId: options.teamId } : {}),
  }
  const result = await runtime.call(name, args, {
    callerSessionId,
    ticket,
    signal: new AbortController().signal,
  })
  return parseToolResult({ result })
}

export interface StdioBridgeHarness {
  readonly child: ChildProcessWithoutNullStreams
  send(message: unknown): void
  nextLine(): Promise<string>
  waitForExit(): Promise<number | null>
}

export function startStdioBridge(scriptPath: string, args: readonly string[]): StdioBridgeHarness {
  const child = spawn(process.execPath, [scriptPath, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
  const lines: string[] = []
  const waiters: ((line: string) => void)[] = []
  const stderr: string[] = []
  child.stderr.on('data', (chunk: Buffer) => { stderr.push(chunk.toString('utf8')) })
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
  reader.on('line', (line) => {
    const waiter = waiters.shift()
    if (waiter !== undefined) waiter(line)
    else lines.push(line)
  })
  return {
    child,
    send(message: unknown) { child.stdin.write(`${JSON.stringify(message)}\n`) },
    nextLine(): Promise<string> {
      const buffered = lines.shift()
      if (buffered !== undefined) return Promise.resolve(buffered)
      return new Promise<string>((resolveLine) => {
        waiters.push(resolveLine)
        child.once('exit', () => { resolveLine(`__EXIT__:${stderr.join('')}`) })
      })
    },
    async waitForExit(): Promise<number | null> {
      child.stdin.end()
      return await new Promise<number | null>((resolveExit) => { child.once('exit', resolveExit) })
    },
  }
}
