/** Collaboration MCP injection: deterministic scoping, per-harness tickets, config files, and cleanup. */
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  getCollabBridgeScriptPath,
  prepareCollabMcpInjection,
  scopeMcpServerName,
  type CollabMcpBridgeLike,
  type CollabMcpInjectionContext,
  type CollabMcpSessionTicket,
} from '../src/mcp-injection.ts'

interface FakeTicketState {
  revoked: number
  createTicketFileCalls: number
}

function fakeBridge(options: {
  readonly dir?: string
  readonly failCreateTicketFile?: boolean
} = {}): { readonly bridge: CollabMcpBridgeLike; readonly state: FakeTicketState; readonly issued: string[] } {
  const issued: string[] = []
  const state: FakeTicketState = { revoked: 0, createTicketFileCalls: 0 }
  const ticket: CollabMcpSessionTicket = {
    port: 45123,
    endpoint: 'http://127.0.0.1:45123/mcp',
    token: 'secret-token',
    async createTicketFile(): Promise<string> {
      state.createTicketFileCalls += 1
      if (options.failCreateTicketFile === true) throw new Error('ticket file failed')
      if (options.dir === undefined) throw new Error('fake bridge needs a directory')
      const ticketPath = join(options.dir, `ticket-${String(state.createTicketFileCalls)}`)
      await writeFile(ticketPath, 'secret-token', { encoding: 'utf8', mode: 0o600 })
      return ticketPath
    },
    revoke(): void {
      state.revoked += 1
    },
  }
  return {
    issued,
    state,
    bridge: {
      issueSessionTicket(sessionId: string): CollabMcpSessionTicket {
        issued.push(sessionId)
        return ticket
      },
    },
  }
}

function fakeContext(bridge?: unknown): CollabMcpInjectionContext {
  return { get: (name: string) => (name === 'collabMcpBridge' ? bridge : undefined) }
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-injection-test-'))
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
  return dir
}

describe('scopeMcpServerName', () => {
  it('deterministically appends an eight-hex-character SHA-256 suffix per session', () => {
    const first = scopeMcpServerName('dsh_collab', 'session-a')
    const again = scopeMcpServerName('dsh_collab', 'session-a')
    const other = scopeMcpServerName('dsh_collab', 'session-b')
    expect(first).toBe(again)
    expect(first).not.toBe(other)
    expect(first).toMatch(/^dsh_collab_[0-9a-f]{8}$/)
    expect(other).toMatch(/^dsh_collab_[0-9a-f]{8}$/)
  })

  it('clamps long base names to 64 characters without losing suffix uniqueness', () => {
    const prefix = 'a'.repeat(70)
    const first = scopeMcpServerName(`${prefix}-one`, 'session-a')
    const second = scopeMcpServerName(`${prefix}-two`, 'session-a')
    expect(first).toHaveLength(64)
    expect(second).toHaveLength(64)
    expect(first).not.toBe(second)
    expect(first).toMatch(/_[0-9a-f]{8}$/)
  })
})

describe('prepareCollabMcpInjection', () => {
  it('resolves the shipped stdio bridge script inside the workspace', () => {
    const scriptPath = getCollabBridgeScriptPath()
    expect(scriptPath.endsWith(join('harness-mcp-stdio-bridge', 'bin', 'dsh-collab-mcp-stdio.mjs'))).toBe(true)
    expect(existsSync(scriptPath)).toBe(true)
  })

  it('returns undefined when the bridge is absent, invalid, or the harness is unsupported', async () => {
    const { bridge, state, issued } = fakeBridge()
    expect(await prepareCollabMcpInjection(fakeContext(), 'antigravity', 'session-a')).toBeUndefined()
    expect(await prepareCollabMcpInjection(fakeContext({}), 'codex', 'session-a')).toBeUndefined()
    expect(await prepareCollabMcpInjection(fakeContext(bridge), 'unknown', 'session-a')).toBeUndefined()
    expect(issued).toEqual([])
    expect(state.revoked).toBe(0)
  })

  it('prepares an ACP stdio server with scoped name, ticket file, and no env or headers', async () => {
    const dir = await makeTempDir()
    const { bridge, state, issued } = fakeBridge({ dir })
    const injection = await prepareCollabMcpInjection(fakeContext(bridge), 'antigravity', 'session-a')
    expect(issued).toEqual(['session-a'])
    if (injection?.kind !== 'acp-stdio') throw new Error('expected acp-stdio injection')
    expect(injection.server.name).toBe(scopeMcpServerName('dsh_collab', 'session-a'))
    expect(injection.server.command).toBe(process.execPath)
    const ticketPath = injection.server.args[injection.server.args.indexOf('--ticket-file') + 1]
    expect(ticketPath).toBeDefined()
    expect(injection.server.args).toEqual([
      getCollabBridgeScriptPath(), '--port', '45123', '--ticket-file', ticketPath,
    ])
    expect(Object.hasOwn(injection.server, 'env')).toBe(false)
    expect(Object.hasOwn(injection.server, 'headers')).toBe(false)
    expect(await readFile(ticketPath ?? '', 'utf8')).toBe('secret-token')

    await injection.cleanup()
    await injection.cleanup()
    expect(state.revoked).toBe(1)
    expect(existsSync(ticketPath ?? '')).toBe(false)
  })

  it('prepares a Codex HTTP server with bearer token and revokes the ticket on cleanup', async () => {
    const { bridge, state, issued } = fakeBridge()
    const injection = await prepareCollabMcpInjection(fakeContext(bridge), 'codex', 'session-b')
    expect(issued).toEqual(['session-b'])
    if (injection?.kind !== 'codex-http') throw new Error('expected codex-http injection')
    expect(injection.mcpServers).toEqual({
      dsh_collab: { url: 'http://127.0.0.1:45123/mcp', bearerToken: 'secret-token' },
    })
    expect(state.createTicketFileCalls).toBe(0)
    await injection.cleanup()
    expect(state.revoked).toBe(1)
  })

  it('writes an owner-only Claude MCP config file and deletes it on cleanup', async () => {
    const { bridge, state, issued } = fakeBridge()
    const injection = await prepareCollabMcpInjection(fakeContext(bridge), 'claude', 'session-c')
    expect(issued).toEqual(['session-c'])
    if (injection?.kind !== 'claude-config-file') throw new Error('expected claude-config-file injection')
    expect(Object.hasOwn(injection, 'env')).toBe(false)
    const payload = JSON.parse(await readFile(injection.configPath, 'utf8')) as unknown
    expect(payload).toEqual({
      mcpServers: {
        dsh_collab: {
          type: 'http',
          url: 'http://127.0.0.1:45123/mcp',
          headers: { Authorization: 'Bearer secret-token' },
        },
      },
    })
    if (process.platform !== 'win32') {
      const mode = (await stat(injection.configPath)).mode & 0o777
      expect(mode).toBe(0o600)
    }
    const tempDirectory = dirname(injection.configPath)
    await injection.cleanup()
    expect(state.revoked).toBe(1)
    expect(existsSync(injection.configPath)).toBe(false)
    expect(existsSync(tempDirectory)).toBe(false)
  })

  it('revokes the ticket and rethrows when cleaning up a failed preparation', async () => {
    const { bridge, state } = fakeBridge({ failCreateTicketFile: true })
    await expect(prepareCollabMcpInjection(fakeContext(bridge), 'antigravity', 'session-d'))
      .rejects.toThrow('ticket file failed')
    expect(state.revoked).toBe(1)
  })
})
