import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createEphemeralTicketFile,
  getStdioBridgeScriptPath,
  removeEphemeralTicketFile,
  resolveDshHome,
} from '../src/index.ts'

const TOKEN = 'token-abc'

interface BridgeHarness {
  readonly child: ChildProcessWithoutNullStreams
  send(message: unknown): void
  raw(line: string): void
  nextLine(): Promise<string>
  waitForExit(): Promise<number | null>
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-stdio-'))
  cleanups.push(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  return dir
}

function startBridge(scriptPath: string, args: readonly string[]): BridgeHarness {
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
  const exit = new Promise<number | null>((resolveExit) => {
    child.once('exit', (code) => { resolveExit(code) })
  })
  cleanups.push(async () => {
    reader.close()
    if (child.exitCode === null) child.kill()
    await exit.catch(() => undefined)
  })
  const nextLine = (): Promise<string> => {
    const buffered = lines.shift()
    if (buffered !== undefined) return Promise.resolve(buffered)
    return new Promise<string>((resolveLine) => {
      waiters.push(resolveLine)
      child.once('exit', () => { resolveLine(`__EXIT__:${stderr.join('')}`) })
    })
  }
  return {
    child,
    send(message: unknown) { child.stdin.write(`${JSON.stringify(message)}\n`) },
    raw(line: string) { child.stdin.write(`${line}\n`) },
    nextLine,
    async waitForExit() {
      child.stdin.end()
      return await exit
    },
  }
}

async function startFakeMcpServer(): Promise<{ server: Server; port: number; requests: Record<string, unknown>[]; authHeaders: string[] }> {
  const requests: Record<string, unknown>[] = []
  const authHeaders: string[] = []
  const respond = (response: ServerResponse, status: number, body: unknown): void => {
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(text)
  }
  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    if (request.method !== 'POST' || request.url !== '/mcp') {
      response.writeHead(404).end()
      return
    }
    const authorization = request.headers.authorization ?? ''
    authHeaders.push(authorization)
    if (authorization !== `Bearer ${TOKEN}`) {
      request.resume()
      respond(response, 401, { error: 'unauthorized' })
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      requests.push(parsed)
      const id = parsed.id ?? null
      const method = parsed.method
      if (method === 'notifications/initialized') {
        response.writeHead(202).end()
        return
      }
      if (method === 'initialize') {
        respond(response, 200, {
          jsonrpc: '2.0',
          id,
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
        })
        return
      }
      if (method === 'tools/list') {
        respond(response, 200, { jsonrpc: '2.0', id, result: { tools: [{ name: 'collab_capabilities' }] } })
        return
      }
      if (method === 'tools/call') {
        respond(response, 200, {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
        })
        return
      }
      if (method === 'failing') {
        respond(response, 500, 'boom')
        return
      }
      respond(response, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
    })
  }
  const server = createServer(handler)
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolveListen()
    })
  })
  cleanups.push(async () => {
    await new Promise<void>((resolveClose) => {
      server.close(() => { resolveClose() })
      server.closeAllConnections()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fake server did not bind')
  return { server, port: address.port, requests, authHeaders }
}

describe('harness-mcp-stdio-bridge helpers', () => {
  it('locates the bridge script and creates owner-only ephemeral ticket files', async () => {
    const scriptPath = getStdioBridgeScriptPath()
    expect(scriptPath.replaceAll('\\', '/').endsWith('bin/dsh-collab-mcp-stdio.mjs')).toBe(true)
    expect(existsSync(scriptPath)).toBe(true)

    const dir = await tempDir()
    const home = resolve(dir, 'home')
    expect(resolveDshHome({ DSH_HOME: home })).toBe(home)
    expect(resolveDshHome({})).toBe(resolveDshHome({}))

    const direct = await createEphemeralTicketFile('secret-1', { directory: resolve(dir, 'tickets'), fileName: 'one' })
    expect(direct).toBe(join(resolve(dir, 'tickets'), 'one'))
    expect(await readFile(direct, 'utf8')).toBe('secret-1')

    const viaHome = await createEphemeralTicketFile('secret-2', { dshHome: home })
    expect(viaHome.startsWith(join(home, 'run', 'tickets'))).toBe(true)
    expect(await readFile(viaHome, 'utf8')).toBe('secret-2')

    const viaRequest = await createEphemeralTicketFile({ token: 'secret-3', dir: resolve(dir, 'other') })
    expect(await readFile(viaRequest, 'utf8')).toBe('secret-3')

    await removeEphemeralTicketFile(viaRequest)
    await removeEphemeralTicketFile(viaRequest)
    expect(existsSync(viaRequest)).toBe(false)
  })
})

describe('dsh-collab-mcp-stdio bridge script', () => {
  it('forwards newline-delimited JSON-RPC messages with the ticket bearer token and returns responses on stdout', async () => {
    const fake = await startFakeMcpServer()
    const dir = await tempDir()
    const ticketFile = await createEphemeralTicketFile(TOKEN, { directory: dir, fileName: 'ticket' })
    const bridge = startBridge(getStdioBridgeScriptPath(), ['--port', String(fake.port), '--ticket-file', ticketFile])

    bridge.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    const initialize = JSON.parse(await bridge.nextLine()) as Record<string, unknown>
    expect(initialize.id).toBe(1)
    expect(initialize.result).toMatchObject({ protocolVersion: '2025-06-18' })

    bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    bridge.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const list = JSON.parse(await bridge.nextLine()) as Record<string, unknown>
    expect(list.id).toBe(2)
    expect((list.result as { tools: unknown[] }).tools).toHaveLength(1)

    bridge.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'collab_capabilities', arguments: {} } })
    const call = JSON.parse(await bridge.nextLine()) as { id: number; result: { content: Array<{ text: string }> } }
    expect(call.id).toBe(3)
    expect(JSON.parse(call.result.content[0]?.text ?? '{}')).toEqual({ ok: true })
    expect(fake.authHeaders.every(header => header === `Bearer ${TOKEN}`)).toBe(true)
    expect(fake.requests.map(request => request.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])

    expect(await bridge.waitForExit()).toBe(0)
  })

  it('handles malformed input, HTTP errors, and missing ticket files without crashing', async () => {
    const fake = await startFakeMcpServer()
    const dir = await tempDir()
    const ticketFile = await createEphemeralTicketFile(TOKEN, { directory: dir, fileName: 'ticket' })
    const bridge = startBridge(getStdioBridgeScriptPath(), ['--port', String(fake.port), '--ticket-file', ticketFile])

    bridge.raw('{not json')
    const parseError = JSON.parse(await bridge.nextLine()) as { id: unknown; error: { code: number } }
    expect(parseError.id).toBeNull()
    expect(parseError.error.code).toBe(-32700)

    bridge.send({ jsonrpc: '2.0', id: 5, method: 'failing' })
    const failing = JSON.parse(await bridge.nextLine()) as { id: number; error: { code: number; message: string } }
    expect(failing.id).toBe(5)
    expect(failing.error.code).toBe(-32000)
    expect(failing.error.message).toContain('500')

    await writeFile(ticketFile, 'wrong-token')
    bridge.send({ jsonrpc: '2.0', id: 6, method: 'ping' })
    const unauthorized = JSON.parse(await bridge.nextLine()) as { id: number; error: { message: string } }
    expect(unauthorized.id).toBe(6)
    expect(unauthorized.error.message).toContain('401')

    await unlink(ticketFile)
    bridge.send({ jsonrpc: '2.0', id: 7, method: 'ping' })
    const missingTicket = JSON.parse(await bridge.nextLine()) as { id: number; error: { code: number } }
    expect(missingTicket.id).toBe(7)
    expect(missingTicket.error.code).toBe(-32000)

    await writeFile(ticketFile, TOKEN)
    bridge.send({ jsonrpc: '2.0', id: 8, method: 'tools/list' })
    const recovered = JSON.parse(await bridge.nextLine()) as { id: number; result: { tools: unknown[] } }
    expect(recovered.id).toBe(8)
    expect(recovered.result.tools).toHaveLength(1)

    expect(await bridge.waitForExit()).toBe(0)
  })

  it('exits nonzero when required command-line arguments are missing', async () => {
    const child = spawn(process.execPath, [getStdioBridgeScriptPath(), '--port', '1234'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const code = await new Promise<number | null>((resolveExit) => { child.once('exit', resolveExit) })
    expect(code).toBe(1)
    expect(stderr).toContain('missing --ticket-file')
  })
})
