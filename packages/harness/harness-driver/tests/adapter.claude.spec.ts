/** Claude Code adapter: stream-json flags, resume, @default suppression, tools, control requests, and interrupt. */
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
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

it('runs print-mode stream-json with the required flags, streams thinking/text, and omits @default from --model', async () => {
  const fixture = await mountAdapterFixture('claude', 'fake-claude.mjs')
  const adapter = createClaudeAdapter(adapterDependencies(fixture))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  const result = await session.runTurn({
    prompt: 'hello claude',
    model: '@default',
    signal: new AbortController().signal,
    emit: (event) => { events.push(event) },
  })
  expect(result).toEqual({ outcome: 'completed' })
  expect(events).toEqual([
    { type: 'reasoning-delta', text: 'Let me think' },
    { type: 'text-delta', text: 'Hello ' },
    { type: 'text-delta', text: 'from Claude' },
  ])
  expect(session.nativeSessionId).not.toBe('')
  await session.dispose()

  const log = readLog(fixture.logPath)
  const argv = log.find(row => row['kind'] === 'spawn')?.['argv'] as string[] | undefined
  expect(argv?.slice(0, 9)).toEqual([
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--session-id', session.nativeSessionId,
  ])
  expect(argv).not.toContain('--model')
  expect(JSON.stringify(argv)).not.toContain('@default')
  expect(argv?.slice(argv.indexOf('--permission-mode'), argv.indexOf('--permission-mode') + 2)).toEqual(['--permission-mode', 'default'])
})

it('passes a concrete model and resumes an existing native session with --resume', async () => {
  const fixture = await mountAdapterFixture('claude', 'fake-claude.mjs')
  const adapter = createClaudeAdapter(adapterDependencies(fixture))
  const session = await adapter.openSession(openOptions({
    model: 'sonnet',
    permissionMode: 'accept-edits',
    resume: { nativeSessionId: 'claude-existing' },
  }))
  expect(session.nativeSessionId).toBe('claude-existing')
  await session.dispose()
  const log = readLog(fixture.logPath)
  const argv = log.find(row => row['kind'] === 'spawn')?.['argv'] as string[] | undefined
  expect(argv).toContain('--resume')
  expect(argv?.[argv.indexOf('--resume') + 1]).toBe('claude-existing')
  expect(argv?.[argv.indexOf('--model') + 1]).toBe('sonnet')
  expect(argv).not.toContain('--session-id')
  expect(argv?.[argv.indexOf('--permission-mode') + 1]).toBe('acceptEdits')
})

it('streams tool_use input and tool_result output events', async () => {
  const fixture = await mountAdapterFixture('claude', 'fake-claude.mjs')
  const adapter = createClaudeAdapter(adapterDependencies(fixture, { FAKE_CLAUDE_TOOL: '1' }))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  await session.runTurn({ prompt: 'tool', model: '@default', signal: new AbortController().signal, emit: (event) => { events.push(event) } })
  await session.dispose()
  expect(events).toContainEqual({ type: 'tool-call-started', callId: 'tool-1', name: 'Bash' })
  expect(events).toContainEqual({ type: 'tool-call-input', callId: 'tool-1', arguments: '{"command":"echo hi"}' })
  expect(events).toContainEqual({ type: 'tool-call-ended', callId: 'tool-1', output: 'hi', isError: false })
})

it('relays can_use_tool approval through control_response', async () => {
  const fixture = await mountAdapterFixture('claude', 'fake-claude.mjs')
  const adapter = createClaudeAdapter(adapterDependencies(fixture, { FAKE_CLAUDE_APPROVAL: '1' }))
  const session = await adapter.openSession(openOptions())
  await session.runTurn({
    prompt: 'approve',
    model: '@default',
    signal: new AbortController().signal,
    emit: (event) => {
      if (event.type === 'approval') {
        expect(event.toolName).toBe('Bash')
        expect(event.options.map(option => option.optionId)).toEqual(['allow', 'deny'])
        event.respond('allow')
      }
    },
  })
  await session.dispose()
  const log = readLog(fixture.logPath)
  expect(log.find(row => row['kind'] === 'approval-response')?.['response']).toMatchObject({
    type: 'control_response',
    response: { subtype: 'success', response: { behavior: 'allow', updatedInput: { command: 'echo hi' } } },
  })
})

it('bridges AskUserQuestion control requests into structured question events and updatedInput answers', async () => {
  const fixture = await mountAdapterFixture('claude', 'fake-claude.mjs')
  const adapter = createClaudeAdapter(adapterDependencies(fixture, { FAKE_CLAUDE_QUESTION: '1' }))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  await session.runTurn({
    prompt: 'question',
    model: '@default',
    signal: new AbortController().signal,
    emit: (event) => {
      events.push(event)
      if (event.type === 'question') {
        expect(event.questions[0]).toMatchObject({
          question: 'Which color?',
          header: 'Color',
          options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }],
        })
        event.respond({ answers: [{ id: event.questions[0]?.id ?? '', selected: ['Blue'], custom: 'navy' }] })
      }
    },
  })
  await session.dispose()
  expect(events.some(event => event.type === 'question')).toBe(true)
  const log = readLog(fixture.logPath)
  const response = log.find(row => row['kind'] === 'question-response')?.['response']
  expect(response).toMatchObject({
    type: 'control_response',
    response: {
      response: {
        behavior: 'allow',
        updatedInput: { answers: { 'Which color?': 'Blue, navy' } },
      },
    },
  })
})

it('sends an interrupt control_request when the turn is aborted', async () => {
  const fixture = await mountAdapterFixture('claude', 'fake-claude.mjs')
  const adapter = createClaudeAdapter(adapterDependencies(fixture, { FAKE_CLAUDE_HANG: '1' }))
  const controller = new AbortController()
  const session = await adapter.openSession(openOptions({ signal: controller.signal }))
  const run = session.runTurn({ prompt: 'hang', model: '@default', signal: controller.signal, emit: () => {} })
  await waitForLog(fixture.logPath, row => row['kind'] === 'prompt')
  controller.abort()
  const result = await run
  expect(result.outcome).toBe('aborted')
  await waitForLog(fixture.logPath, row => row['kind'] === 'interrupt')
  await session.dispose()
})

it('passes --mcp-config to Claude and removes the injected config file on dispose', async () => {
  const fixture = await mountAdapterFixture('claude', 'fake-claude.mjs')
  const adapter = createClaudeAdapter(adapterDependencies(fixture))
  const configPath = join(fixture.root, 'mcp-config.json')
  await writeFile(configPath, JSON.stringify({
    mcpServers: {
      dsh_collab: {
        type: 'http',
        url: 'http://127.0.0.1:45123/mcp',
        headers: { Authorization: 'Bearer secret-token' },
      },
    },
  }), { encoding: 'utf8', mode: 0o600 })
  let cleaned = 0
  const injection: CollabMcpInjection = {
    kind: 'claude-config-file',
    configPath,
    async cleanup() {
      cleaned += 1
      await rm(configPath, { force: true })
    },
  }
  const session = await adapter.openSession(openOptions({ mcpInjection: injection }))
  await session.dispose()
  const log = readLog(fixture.logPath)
  const argv = log.find(row => row['kind'] === 'spawn')?.['argv'] as string[] | undefined
  const configFlagIndex = argv?.indexOf('--mcp-config') ?? -1
  expect(configFlagIndex).toBeGreaterThan(-1)
  expect(argv?.[configFlagIndex + 1]).toBe(configPath)
  expect(cleaned).toBe(1)
  expect(existsSync(configPath)).toBe(false)
})

it('emits deduplicated Claude token usage and context window from stream_event and result frames', async () => {
  const fixture = await mountAdapterFixture('claude', 'fake-claude.mjs')
  const adapter = createClaudeAdapter(adapterDependencies(fixture, { FAKE_CLAUDE_USAGE: '1' }))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  await session.runTurn({ prompt: 'usage', model: '@default', signal: new AbortController().signal, emit: (event) => { events.push(event) } })
  await session.dispose()
  const usageEvents = events.filter(event => event.type === 'usage')
  expect(usageEvents).toHaveLength(1)
  expect(usageEvents[0]).toEqual({
    type: 'usage',
    model: 'claude-sonnet-4-6',
    usage: { inputTokens: 400, outputTokens: 120, cacheReadTokens: 1200, cacheWriteTokens: 100, totalTokens: 1820 },
  })
  expect(events).toContainEqual({ type: 'context-window', contextWindow: 200000 })
})

it('falls back to result.usage and total_cost_usd when per-message usage is absent', async () => {
  const fixture = await mountAdapterFixture('claude', 'fake-claude.mjs')
  const adapter = createClaudeAdapter(adapterDependencies(fixture, { FAKE_CLAUDE_USAGE: 'result-only' }))
  const session = await adapter.openSession(openOptions())
  const events: ExternalHarnessEvent[] = []
  await session.runTurn({ prompt: 'usage', model: '@default', signal: new AbortController().signal, emit: (event) => { events.push(event) } })
  await session.dispose()
  const usageEvents = events.filter(event => event.type === 'usage')
  expect(usageEvents).toHaveLength(1)
  expect(usageEvents[0]).toEqual({
    type: 'usage',
    model: 'claude-opus-4-6',
    costUsd: 0.015,
    usage: { inputTokens: 500, outputTokens: 250, cacheReadTokens: 2000, cacheWriteTokens: 300, totalTokens: 3050 },
  })
})
