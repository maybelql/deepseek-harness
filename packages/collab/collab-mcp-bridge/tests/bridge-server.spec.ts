import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { getStdioBridgeScriptPath } from '@deepseek-ai/dsh-harness-mcp-stdio-bridge'
import { afterEach, describe, expect, it } from 'vitest'
import CollabMcpBridgeService, { COLLAB_TOOL_NAMES, type Config } from '../src/index.ts'
import {
  asArray,
  asRecord,
  callToolOverHttp,
  parseToolResult,
  postMcp,
  rpc,
  startStdioBridge,
} from './helpers.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function startBridge(config: Config = {}): Promise<{
  readonly ctx: Context
  readonly service: CollabMcpBridgeService
  readonly dir: string
  readonly dispose: () => Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-collab-mcp-'))
  const ctx = new Context()
  await ctx.plugin(CollabMcpBridgeService, { dshHome: dir, ...config })
  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  cleanups.push(dispose)
  return { ctx, service: ctx.collabMcpBridge, dir, dispose }
}

function containsAnyOf(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsAnyOf)
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    if (Object.hasOwn(record, 'anyOf')) return true
    return Object.values(record).some(containsAnyOf)
  }
  return false
}

describe('CollabMcpBridgeService HTTP MCP server', () => {
  it('binds loopback, enforces bearer tickets, and serves initialize, notifications, and tools/list', async () => {
    const { service } = await startBridge()
    expect(service.port).toBeGreaterThan(0)
    const endpoint = service.endpoint
    expect(endpoint).toBe(`http://127.0.0.1:${service.port}/mcp`)

    const noToken = await rpc(endpoint, undefined, 'initialize')
    expect(noToken.status).toBe(401)
    const wrongToken = await rpc(endpoint, 'not-a-real-token', 'initialize')
    expect(wrongToken.status).toBe(401)
    const malformed = await postMcp(endpoint, undefined, { jsonrpc: '2.0', id: 1, method: 'ping' })
    expect(malformed.status).toBe(401)
    const wrongPath = await postMcp(`http://127.0.0.1:${service.port}/other`, 'whatever', {})
    expect(wrongPath.status).toBe(404)
    const getResponse = await fetch(endpoint, { method: 'GET' })
    expect(getResponse.status).toBe(405)
    await getResponse.text()

    const ticket = service.issueSessionTicket('session-a', { maxPermissionCeiling: 'accept-edits', teamId: 'team-a' })
    expect(ticket.port).toBe(service.port)
    expect(ticket.endpoint).toBe(endpoint)
    expect(ticket.token.length).toBeGreaterThan(20)
    expect(typeof ticket.createTicketFile).toBe('function')
    expect(typeof ticket.revoke).toBe('function')

    const initialize = await rpc(endpoint, ticket.token, 'initialize', { protocolVersion: '2025-06-18' })
    expect(initialize.status).toBe(200)
    expect(initialize.body.result).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'dsh_collab' },
      capabilities: { tools: { listChanged: false } },
    })

    const notification = await postMcp(endpoint, ticket.token, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })
    expect(notification.status).toBe(202)
    expect(notification.text).toBe('')

    const ping = await rpc(endpoint, ticket.token, 'ping')
    expect(ping.body.result).toEqual({})

    const list = await rpc(endpoint, ticket.token, 'tools/list')
    expect(list.status).toBe(200)
    const tools = asArray(asRecord(list.body.result).tools)
    expect(tools).toHaveLength(8)
    expect(tools.map(tool => asRecord(tool).name)).toEqual([...COLLAB_TOOL_NAMES])
    for (const tool of tools) {
      const definition = asRecord(tool)
      const schema = asRecord(definition.inputSchema)
      expect(schema.type).toBe('object')
      expect(typeof schema.properties).toBe('object')
      expect(schema.properties).not.toBeNull()
      expect(containsAnyOf(schema)).toBe(false)
      expect(schema.additionalProperties).toBe(false)
    }

    const unknownMethod = await rpc(endpoint, ticket.token, 'unknown/method')
    expect(asRecord(unknownMethod.body.error).code).toBe(-32601)
    const unknownTool = await rpc(endpoint, ticket.token, 'tools/call', { name: 'collab_nope', arguments: {} })
    expect(asRecord(unknownTool.body.error).code).toBe(-32602)

    const parseError = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ticket.token}` },
      body: '{not json',
    })
    expect(parseError.status).toBe(400)
    expect(asRecord(asRecord(await parseError.json() as unknown).error).code).toBe(-32700)

    ticket.revoke()
    expect(service.activeTicketCount).toBe(0)
    const revoked = await rpc(endpoint, ticket.token, 'ping')
    expect(revoked.status).toBe(401)
    await expect(ticket.createTicketFile()).rejects.toThrow('revoked')
  })

  it('creates ephemeral ticket files and removes them on revoke and dispose', async () => {
    const { service, dispose } = await startBridge()
    const first = service.issueSessionTicket('session-file-1')
    const firstFile = await first.createTicketFile()
    expect(existsSync(firstFile)).toBe(true)
    expect(await readFile(firstFile, 'utf8')).toBe(first.token)
    expect(firstFile.replaceAll('\\', '/')).toContain('/run/tickets/')
    first.revoke()
    expect(existsSync(firstFile)).toBe(false)

    const second = service.issueSessionTicket('session-file-2')
    const secondFile = await second.createTicketFile()
    expect(existsSync(secondFile)).toBe(true)
    const endpoint = service.endpoint
    await dispose()
    expect(existsSync(secondFile)).toBe(false)
    await expect(fetch(endpoint, { method: 'POST', body: '{}' })).rejects.toThrow()
  })

  it('binds tool calls to the authenticated caller session and ignores spoofed senderSessionId', async () => {
    const { service, ctx } = await startBridge()
    const captured: { senderId: string; targetId: string; text: string }[] = []
    ctx.provide('agents', {
      get: (id: string) => id === 'session-a' || id === 'session-b'
        ? { id, session: { header: { cwd: '/repo' } }, status: 'idle' }
        : undefined,
    })
    ctx.provide('subagents', {
      sendMessage: (
        sender: { id: string },
        targetId: string,
        content: readonly { type: string; text?: string }[],
      ) => {
        captured.push({ senderId: sender.id, targetId, text: content[0]?.text ?? '' })
        return Promise.resolve('msg-1')
      },
    })
    const ticket = service.issueSessionTicket('session-a', { teamId: 'team-a' })
    const outcome = await callToolOverHttp(service.endpoint, ticket.token, 'collab_send_message', {
      to: 'lead',
      body: 'status update',
      senderSessionId: 'spoofed-session',
    })
    expect(outcome.isError).toBe(false)
    expect(outcome.value).toMatchObject({
      delivered: true,
      senderSessionId: 'session-a',
      messageId: 'msg-1',
    })
    expect(captured).toEqual([{ senderId: 'session-a', targetId: 'team-a', text: 'status update' }])

    const secondTicket = service.issueSessionTicket('session-b', { teamId: 'team-b' })
    const second = await callToolOverHttp(service.endpoint, secondTicket.token, 'collab_send_message', {
      to: 'lead',
      body: 'second',
    })
    expect(second.isError).toBe(false)
    expect(captured[1]).toEqual({ senderId: 'session-b', targetId: 'team-b', text: 'second' })
  })

  it('returns structured isError tool results when optional services such as worktreeReview are unavailable', async () => {
    const { service } = await startBridge()
    const ticket = service.issueSessionTicket('session-review')
    const review = await callToolOverHttp(service.endpoint, ticket.token, 'collab_submit_review', {
      laneId: 'lane-a',
      verdict: 'approve',
      summary: 'looks good',
    })
    expect(review.isError).toBe(true)
    expect(review.value).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', service: 'worktreeReview' },
    })
    const merge = await callToolOverHttp(service.endpoint, ticket.token, 'collab_merge_lane', {
      laneId: 'lane-a',
      strategy: 'squash',
    })
    expect(merge.isError).toBe(true)
    expect(merge.value).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', service: 'worktreeReview' },
    })
  })
})

describe('stdio bridge end-to-end against the HTTP MCP server', () => {
  it('drives initialize, tools/list, and collab_capabilities through bin/dsh-collab-mcp-stdio.mjs', async () => {
    const { service, ctx } = await startBridge()
    ctx.provide('harnesses', {
      list: () => Promise.resolve([
        {
          id: 'codex',
          displayName: 'Codex',
          capabilities: { mcpInjection: 'http' },
          install: { kind: 'ready', binaryPath: 'codex' },
          auth: { kind: 'authenticated', method: 'api-key' },
          models: [{ id: 'gpt-5', displayName: 'GPT-5', isDefault: true }],
        },
        {
          id: 'claude',
          displayName: 'Claude Code',
          capabilities: { mcpInjection: 'http' },
          install: { kind: 'ready', binaryPath: 'claude' },
          auth: { kind: 'unauthenticated', loginAction: 'cli-login' },
          models: [{ id: 'sonnet', displayName: 'Sonnet' }],
        },
      ]),
    })
    const ticket = service.issueSessionTicket('session-stdio')
    const ticketFile = await ticket.createTicketFile()
    const bridge = startStdioBridge(getStdioBridgeScriptPath(), [
      '--port',
      String(ticket.port),
      '--ticket-file',
      ticketFile,
    ])
    cleanups.push(async () => {
      if (bridge.child.exitCode === null) {
        bridge.child.kill()
        await new Promise<void>((resolveExit) => { bridge.child.once('exit', () => { resolveExit() }) })
      }
    })

    bridge.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    const initialize = asRecord(JSON.parse(await bridge.nextLine()) as unknown)
    expect(initialize.id).toBe(1)
    expect(asRecord(initialize.result).protocolVersion).toBe('2025-06-18')

    bridge.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const list = asRecord(JSON.parse(await bridge.nextLine()) as unknown)
    expect(asArray(asRecord(list.result).tools)).toHaveLength(8)

    bridge.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'collab_capabilities', arguments: { taskKind: 'implementation' } },
    })
    const call = asRecord(JSON.parse(await bridge.nextLine()) as unknown)
    expect(call.id).toBe(3)
    const outcome = parseToolResult(call)
    expect(outcome.isError).toBe(false)
    expect(outcome.value).toMatchObject({ taskKind: 'implementation' })
    const harnessesCalled = asArray(asRecord(outcome.value).harnesses)
    expect(harnessesCalled.map(item => asRecord(item).id)).toEqual(['codex'])

    expect(await bridge.waitForExit()).toBe(0)
  })
})
