/** Codex adapter: app-server initialize/thread open, streaming items, tools, resume, questions, approvals, steer, and interrupt. */
import { expect, it } from 'vitest'
import { createCodexAdapter } from '../src/adapters/codex.ts'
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

it('initializes app-server, runs a turn stream, and omits @default from thread/start', async () => {
  const fixture = await mountAdapterFixture('codex', 'fake-codex.mjs')
  const adapter = createCodexAdapter(adapterDependencies(fixture))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  const result = await session.runTurn({
    prompt: 'hello codex',
    model: '@default',
    signal: new AbortController().signal,
    emit: (event) => { events.push(event) },
  })
  expect(result).toEqual({ outcome: 'completed' })
  expect(events).toContainEqual({ type: 'reasoning-delta', text: 'Planning' })
  expect(events.filter(event => event.type === 'text-delta').map(event => event.type === 'text-delta' ? event.text : '')).toEqual(['Hello ', 'from Codex'])
  expect(session.nativeSessionId).toBe('codex-thread-1')
  await session.dispose()

  const log = readLog(fixture.logPath)
  expect(log.find(row => row['kind'] === 'spawn')?.['argv']).toEqual(
    expect.arrayContaining(['app-server', '--listen', 'stdio://']),
  )
  expect(log.some(row => row['kind'] === 'initialize')).toBe(true)
  expect(log.some(row => row['kind'] === 'initialized')).toBe(true)
  const threadStart = log.find(row => row['kind'] === 'thread/start')
  expect(threadStart?.['params']).toMatchObject({ cwd: process.cwd(), approvalPolicy: 'on-request', sandbox: 'workspace-write' })
  expect(threadStart?.['params']).not.toHaveProperty('model')
  expect(JSON.stringify(log)).not.toContain('@default')
})

it('passes a concrete model to thread/start and maps permission presets', async () => {
  const fixture = await mountAdapterFixture('codex', 'fake-codex.mjs')
  const adapter = createCodexAdapter(adapterDependencies(fixture))
  const session = await adapter.openSession(openOptions({
    model: 'gpt-5.3-codex',
    permissionMode: 'read-only',
  }))
  await session.dispose()
  const log = readLog(fixture.logPath)
  const threadStart = log.find(row => row['kind'] === 'thread/start')
  expect(threadStart?.['params']).toMatchObject({
    model: 'gpt-5.3-codex',
    approvalPolicy: 'never',
    sandbox: 'read-only',
  })
})

it('resumes a thread through thread/resume and emits tool call events', async () => {
  const fixture = await mountAdapterFixture('codex', 'fake-codex.mjs')
  const adapter = createCodexAdapter(adapterDependencies(fixture, { FAKE_CODEX_TOOL: '1' }))
  const session = await adapter.openSession(openOptions({ resume: { nativeSessionId: 'codex-existing' } }))
  expect(session.nativeSessionId).toBe('codex-existing')
  const events: ExternalHarnessEvent[] = []
  await session.runTurn({ prompt: 'tool', model: '@default', signal: new AbortController().signal, emit: (event) => { events.push(event) } })
  await session.dispose()
  expect(events).toContainEqual({
    type: 'tool-call-started', callId: 'cmd-1', name: 'commandExecution', arguments: '{"command":["node","-v"]}',
  })
  expect(events).toContainEqual({
    type: 'tool-call-progress', callId: 'cmd-1', output: 'v1\n',
  })
  expect(events).toContainEqual({
    type: 'tool-call-ended', callId: 'cmd-1', output: 'v1\n', exitCode: 0,
  })
  const log = readLog(fixture.logPath)
  const resume = log.find(row => row['kind'] === 'thread/resume')
  expect(resume?.['params']).toMatchObject({ threadId: 'codex-existing' })
  expect(log.some(row => row['kind'] === 'thread/start')).toBe(false)
})

it('relays requestUserInput through a question event and returns Codex answers', async () => {
  const fixture = await mountAdapterFixture('codex', 'fake-codex.mjs')
  const adapter = createCodexAdapter(adapterDependencies(fixture, { FAKE_CODEX_QUESTION: '1' }))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  await session.runTurn({
    prompt: 'ask',
    model: '@default',
    signal: new AbortController().signal,
    emit: (event) => {
      events.push(event)
      if (event.type === 'question') {
        expect(event.questions).toEqual([{
          id: 'color',
          question: 'Which color?',
          header: 'Color',
          options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }],
        }])
        event.respond({ answers: [{ id: 'color', selected: ['Blue'] }] })
      }
    },
  })
  await session.dispose()
  expect(events.some(event => event.type === 'question')).toBe(true)
  const log = readLog(fixture.logPath)
  const response = log.find(row => row['kind'] === 'question-response')
  expect(response).toMatchObject({
    result: { answers: { color: { answers: ['Blue'] } } },
  })
})

it('relays command execution approval with the selected native option id', async () => {
  const fixture = await mountAdapterFixture('codex', 'fake-codex.mjs')
  const adapter = createCodexAdapter(adapterDependencies(fixture, { FAKE_CODEX_APPROVAL: '1' }))
  const session = await adapter.openSession(openOptions())
  await session.runTurn({
    prompt: 'approve',
    model: '@default',
    signal: new AbortController().signal,
    emit: (event) => {
      if (event.type === 'approval') {
        expect(event.toolName).toBe('command_execution')
        expect(event.options.map(option => option.optionId)).toEqual(['accept', 'acceptForSession', 'decline'])
        event.respond('accept')
      }
    },
  })
  await session.dispose()
  const log = readLog(fixture.logPath)
  expect(log.find(row => row['kind'] === 'approval-response')).toMatchObject({
    result: { decision: 'accept' },
  })
})

it('steers a live turn through turn/steer and interrupts it through turn/interrupt on abort', async () => {
  const fixture = await mountAdapterFixture('codex', 'fake-codex.mjs')
  const adapter = createCodexAdapter(adapterDependencies(fixture, { FAKE_CODEX_HANG: '1' }))
  const controller = new AbortController()
  const session = await adapter.openSession(openOptions({ signal: controller.signal }))
  const run = session.runTurn({ prompt: 'hang', model: '@default', signal: controller.signal, emit: () => {} })
  await waitForLog(fixture.logPath, row => row['kind'] === 'turn/start')
  let steered = false
  for (let attempt = 0; attempt < 100 && !steered; attempt += 1) {
    steered = await session.steer?.('focus on tests') ?? false
    if (!steered) await new Promise(resolve => setTimeout(resolve, 5))
  }
  expect(steered).toBe(true)
  const steerRow = await waitForLog(fixture.logPath, row => row['kind'] === 'turn/steer')
  expect(steerRow['params']).toMatchObject({
    threadId: 'codex-thread-1',
    expectedTurnId: 'turn-1',
    input: [{ type: 'text', text: 'focus on tests' }],
  })
  controller.abort()
  const result = await run
  expect(result.outcome).toBe('aborted')
  await waitForLog(fixture.logPath, row => row['kind'] === 'turn/interrupt')
  await session.dispose()
})

it('reports a failed turn from turn/completed status', async () => {
  const fixture = await mountAdapterFixture('codex', 'fake-codex.mjs')
  const adapter = createCodexAdapter(adapterDependencies(fixture, { FAKE_CODEX_FAIL_TURN: '1' }))
  const session = await adapter.openSession(openOptions())
  const result = await session.runTurn({
    prompt: 'fail', model: '@default', signal: new AbortController().signal, emit: () => {},
  })
  await session.dispose()
  expect(result).toEqual({ outcome: 'failed', error: 'codex failure' })
})

it('injects config.mcp_servers into thread/start and thread/resume and cleans up on dispose', async () => {
  const fixture = await mountAdapterFixture('codex', 'fake-codex.mjs')
  const adapter = createCodexAdapter(adapterDependencies(fixture))
  const mcpServers = {
    dsh_collab: { url: 'http://127.0.0.1:45123/mcp', bearerToken: 'secret-token' },
  }
  let cleaned = 0
  const makeInjection = (): CollabMcpInjection => ({
    kind: 'codex-http',
    mcpServers,
    async cleanup() { cleaned += 1 },
  })
  const session = await adapter.openSession(openOptions({ mcpInjection: makeInjection() }))
  await session.dispose()
  const resumed = await adapter.openSession(openOptions({
    mcpInjection: makeInjection(),
    resume: { nativeSessionId: 'codex-existing' },
  }))
  await resumed.dispose()
  const log = readLog(fixture.logPath)
  expect(log.find(row => row['kind'] === 'thread/start')?.['params']).toMatchObject({
    config: { mcp_servers: mcpServers },
  })
  expect(log.find(row => row['kind'] === 'thread/resume')?.['params']).toMatchObject({
    config: { mcp_servers: mcpServers },
  })
  expect(cleaned).toBe(2)
})

it('emits incremental disjoint Codex token usage and context window without double-counting repeated totals', async () => {
  const fixture = await mountAdapterFixture('codex', 'fake-codex.mjs')
  const adapter = createCodexAdapter(adapterDependencies(fixture, { FAKE_CODEX_USAGE: '1' }))
  const session = await adapter.openSession(openOptions({ model: 'gpt-5.3-codex' }))
  const events: ExternalHarnessEvent[] = []
  await session.runTurn({ prompt: 'usage', model: 'gpt-5.3-codex', signal: new AbortController().signal, emit: (event) => { events.push(event) } })
  await session.dispose()
  const usageEvents = events.filter(event => event.type === 'usage')
  expect(usageEvents).toEqual([
    {
      type: 'usage',
      model: 'gpt-5.3-codex',
      usage: { inputTokens: 500, cacheReadTokens: 1500, outputTokens: 200, reasoningTokens: 60, totalTokens: 2200 },
    },
    {
      type: 'usage',
      model: 'gpt-5.3-codex',
      usage: { inputTokens: 200, cacheReadTokens: 1000, outputTokens: 150, reasoningTokens: 50, totalTokens: 1350 },
    },
  ])
  expect(events).toContainEqual({ type: 'context-window', contextWindow: 200000 })
})
