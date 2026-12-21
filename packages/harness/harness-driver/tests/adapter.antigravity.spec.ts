/** Antigravity adapter: ACP handshake, @default model suppression, tool updates, permissions, quota, resume, and cancel. */
import { expect, it } from 'vitest'
import { createAntigravityAdapter } from '../src/adapters/antigravity.ts'
import type { CollabMcpInjection } from '../src/mcp-injection.ts'
import type { ExternalHarnessEvent, HarnessOpenSessionOptions } from '../src/types.ts'
import { adapterDependencies, mountAdapterFixture, readLog, waitForLog } from './harness.ts'

function openOptions(overrides: Partial<HarnessOpenSessionOptions> = {}): HarnessOpenSessionOptions {
  return {
    cwd: process.cwd(),
    permissionMode: 'supervised',
    model: '@default',
    signal: new AbortController().signal,
    ...overrides,
  }
}

it('runs an ACP turn, disables auto-update, emits thinking/text, and never passes @default to the CLI', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  const result = await session.runTurn({
    prompt: 'say hello',
    model: '@default',
    signal: new AbortController().signal,
    emit: (event) => { events.push(event) },
  })
  expect(result).toEqual({ outcome: 'completed' })
  expect(events).toEqual([
    { type: 'reasoning-delta', text: 'Thinking about it' },
    { type: 'text-delta', text: 'Hello ' },
    { type: 'text-delta', text: 'from Antigravity' },
  ])
  expect(session.nativeSessionId).toBe('agy-native-1')
  await session.dispose()

  const log = readLog(fixture.logPath)
  const spawn = log.find(row => row['kind'] === 'spawn')
  expect(spawn).toMatchObject({ autoUpdate: 'true' })
  expect(spawn?.['argv']).toEqual(['acp', '--process-per-session'])
  expect(log.some(row => row['kind'] === 'session/new')).toBe(true)
  expect(log.some(row => row['kind'] === 'session/set_config_option')).toBe(false)
  expect(JSON.stringify(log)).not.toContain('@default')
})

it('passes a concrete model through session/set_config_option and keeps it out of argv', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture))
  const session = await adapter.openSession(openOptions({ model: 'gemini-2.5-pro' }))
  await session.runTurn({
    prompt: 'hi', model: 'gemini-2.5-pro', signal: new AbortController().signal, emit: () => {},
  })
  await session.dispose()
  const log = readLog(fixture.logPath)
  const config = log.find(row => row['kind'] === 'session/set_config_option')
  expect(config?.['params']).toMatchObject({ sessionId: 'agy-native-1', configId: 'model', value: 'gemini-2.5-pro' })
})

it('maps tool_call updates into started and ended events with output', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture, { FAKE_AGY_TOOL: '1' }))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  await session.runTurn({ prompt: 'tool', model: '@default', signal: new AbortController().signal, emit: (event) => { events.push(event) } })
  await session.dispose()
  expect(events).toContainEqual({
    type: 'tool-call-started', callId: 'tc-1', name: 'Bash', arguments: '{"command":"echo hi"}',
  })
  expect(events).toContainEqual({
    type: 'tool-call-ended', callId: 'tc-1', output: 'hi', isError: false,
  })
})

it('relays session/request_permission preserving native optionId', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture, { FAKE_AGY_REQUEST_PERMISSION: '1' }))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  await session.runTurn({
    prompt: 'permission',
    model: '@default',
    signal: new AbortController().signal,
    emit: (event) => {
      events.push(event)
      if (event.type === 'approval') {
        expect(event.options.map(option => option.optionId)).toEqual(['allow_once', 'allow_always', 'reject_once'])
        event.respond('allow_once')
      }
    },
  })
  await session.dispose()
  const log = readLog(fixture.logPath)
  const response = log.find(row => row['kind'] === 'permission-response')
  expect(response).toMatchObject({
    result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
  })
})

it('reports quota_exhausted with a reset timestamp for Individual quota reached notices', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture, { FAKE_AGY_QUOTA: '1' }))
  const session = await adapter.openSession(openOptions())
  const result = await session.runTurn({
    prompt: 'quota', model: '@default', signal: new AbortController().signal, emit: () => {},
  })
  await session.dispose()
  expect(result.outcome).toBe('quota_exhausted')
  expect(result.error).toContain('Individual quota reached')
  expect(result.quotaResetsAt).toBeDefined()
})

it('resumes an existing native session through session/resume', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture))
  const session = await adapter.openSession(openOptions({ resume: { nativeSessionId: 'agy-existing' } }))
  expect(session.nativeSessionId).toBe('agy-existing')
  await session.dispose()
  const log = readLog(fixture.logPath)
  const resume = log.find(row => row['kind'] === 'session/resume')
  expect(resume?.['params']).toMatchObject({ sessionId: 'agy-existing', cwd: process.cwd(), mcpServers: [] })
  expect(log.some(row => row['kind'] === 'session/new')).toBe(false)
})

it('sends session/cancel when the turn is aborted after confirmation', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture, { FAKE_AGY_HANG: '1' }))
  const controller = new AbortController()
  const session = await adapter.openSession(openOptions({ signal: controller.signal }))
  const run = session.runTurn({
    prompt: 'hang', model: '@default', signal: controller.signal, emit: () => {},
  })
  await waitForLog(fixture.logPath, row => row['kind'] === 'prompt')
  controller.abort()
  const result = await run
  expect(result.outcome).toBe('aborted')
  await waitForLog(fixture.logPath, row => row['kind'] === 'session/cancel')
  await session.dispose()
})

it('holds an early cancel until the runtime confirms prompt receipt, then sends session/cancel', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture, { FAKE_AGY_DELAY_MS: '80' }))
  const controller = new AbortController()
  const session = await adapter.openSession(openOptions({ signal: controller.signal }))
  const run = session.runTurn({ prompt: 'early cancel', model: '@default', signal: controller.signal, emit: () => {} })
  await waitForLog(fixture.logPath, row => row['kind'] === 'prompt')
  controller.abort()
  const result = await run
  expect(result.outcome).toBe('aborted')
  await waitForLog(fixture.logPath, row => row['kind'] === 'session/cancel')
  await session.dispose()
})

it('scrubs Google credentials and Crashpad pipes before launching agy', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture, {
    GEMINI_API_KEY: 'explicit-key',
    GOOGLE_CLOUD_PROJECT: 'cloud-project',
    ELECTRON_CRASHPAD_PIPE_NAME: 'electron-pipe',
  }))
  const session = await adapter.openSession(openOptions())
  await session.dispose()
  const spawn = readLog(fixture.logPath).find(row => row['kind'] === 'spawn')
  expect(spawn).toMatchObject({
    autoUpdate: 'true',
    geminiApiKey: null,
    googleCloudProject: null,
    crashpadPipe: null,
  })
})

it('injects the scoped ACP MCP server into session/new and session/resume, cleaning up on dispose', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture))
  const server = {
    name: 'dsh_collab_0123abcd',
    command: process.execPath,
    args: ['bridge.mjs', '--port', '45123', '--ticket-file', 'ticket.txt'],
  }
  let cleaned = 0
  const makeInjection = (): CollabMcpInjection => ({
    kind: 'acp-stdio',
    server,
    async cleanup() { cleaned += 1 },
  })
  const session = await adapter.openSession(openOptions({ mcpInjection: makeInjection() }))
  await session.dispose()
  const resumed = await adapter.openSession(openOptions({
    mcpInjection: makeInjection(),
    resume: { nativeSessionId: 'agy-existing' },
  }))
  await resumed.dispose()
  const log = readLog(fixture.logPath)
  expect(log.find(row => row['kind'] === 'session/new')?.['params']).toMatchObject({ mcpServers: [server] })
  expect(log.find(row => row['kind'] === 'session/resume')?.['params']).toMatchObject({ mcpServers: [server] })
  expect(cleaned).toBe(2)
})

it('emits context-window from usage_update and disjoint usage from session/prompt reply', async () => {
  const fixture = await mountAdapterFixture('agy', 'fake-agy.mjs')
  const adapter = createAntigravityAdapter(adapterDependencies(fixture, { FAKE_AGY_USAGE: '1' }))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  await session.runTurn({ prompt: 'usage', model: '@default', signal: new AbortController().signal, emit: (event) => { events.push(event) } })
  await session.dispose()
  expect(events).toContainEqual({ type: 'context-window', contextWindow: 1000000, usedTokens: 4200 })
  expect(events).toContainEqual({
    type: 'usage',
    usage: { inputTokens: 1000, cacheReadTokens: 3000, outputTokens: 300, reasoningTokens: 90, totalTokens: 4300 },
  })
})
