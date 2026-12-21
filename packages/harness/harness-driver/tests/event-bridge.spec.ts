/** Event bridge: streamed thinking/text settlement, tool calls/results, terminal settlement, and interaction relay. */
import { expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { HarnessEventBridge } from '../src/event-bridge.ts'
import { HarnessInteractionRelay } from '../src/interaction-relay.ts'
import { mountDriver } from './harness.ts'

async function until(condition: () => boolean): Promise<void> {
  for (let index = 0; index < 200; index += 1) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('condition was not reached')
}

it('streams thinking and text into an assistant message with provider harness:<id> and step boundaries', async () => {
  const harness = await mountDriver()
  const agent = await harness.ctx.agentLoop.create(
    brandString<SessionId>('bridge-text'),
    { provider: 'mock', model: 'mock' },
    { cwd: harness.root },
  )
  agent.session.append('turn/start', { turn: 1 })
  const frames: AssistantStreamFrame[] = []
  const bridge = new HarnessEventBridge({
    session: agent.session,
    turn: 1,
    harnessId: 'antigravity',
    model: '@default',
    emitAssistantStream: (frame) => { frames.push(frame) },
  })
  bridge.push({ type: 'reasoning-delta', text: 'Think ' })
  bridge.push({ type: 'reasoning-delta', text: 'hard' })
  bridge.push({ type: 'text-delta', text: 'Hello ' })
  bridge.push({ type: 'text-delta', text: 'world' })
  bridge.finish('completed')

  const events = await agent.session.readEvents()
  const types = events.map(event => event.type)
  expect(types).toContain('step/start')
  expect(types).toContain('step/end')
  const assistant = events.find(event => event.type === 'assistant/message')
  expect(assistant?.type).toBe('assistant/message')
  if (assistant?.type !== 'assistant/message') throw new Error('missing assistant message')
  expect(assistant.data.message.source).toMatchObject({ provider: 'harness:antigravity', model: 'default' })
  expect(assistant.data.message.content).toEqual([
    { type: 'reasoning', text: 'Think hard' },
    { type: 'text', text: 'Hello world' },
  ])
  expect(frames[0]?.type).toBe('start')
  const chunks = frames.filter(frame => frame.type === 'chunk')
  expect(chunks.length).toBeGreaterThan(0)
  const last = frames.at(-1)
  expect(last?.type).toBe('end')
  if (last?.type === 'end') {
    expect(last.outcome).toEqual({ kind: 'committed', eventType: 'assistant/message', seq: assistant.seq })
  }
})

it('maps a tool call and result into assistant tool_use, tool/call, and tool/result events', async () => {
  const harness = await mountDriver()
  const agent = await harness.ctx.agentLoop.create(
    brandString<SessionId>('bridge-tool'),
    { provider: 'mock', model: 'mock' },
    { cwd: harness.root },
  )
  agent.session.append('turn/start', { turn: 1 })
  const frames: AssistantStreamFrame[] = []
  const bridge = new HarnessEventBridge({
    session: agent.session,
    turn: 1,
    harnessId: 'codex',
    model: 'gpt-5.3-codex',
    emitAssistantStream: (frame) => { frames.push(frame) },
  })
  bridge.push({ type: 'text-delta', text: 'Running a command' })
  bridge.push({ type: 'tool-call-started', callId: 'call-1', name: 'Bash', arguments: '{"command":"echo hi"}' })
  bridge.push({ type: 'tool-call-ended', callId: 'call-1', output: 'hi', isError: false })
  bridge.finish('completed')

  const events = await agent.session.readEvents()
  const assistant = events.find(event => event.type === 'assistant/message')
  if (assistant?.type !== 'assistant/message') throw new Error('missing assistant message')
  expect(assistant.data.message.content).toEqual([
    { type: 'text', text: 'Running a command' },
    { type: 'tool-call', id: 'call-1', name: 'Bash', arguments: '{"command":"echo hi"}' },
  ])
  const call = events.find(event => event.type === 'tool/call')
  expect(call?.type === 'tool/call' && call.data).toMatchObject({ callId: 'call-1', name: 'Bash', arguments: '{"command":"echo hi"}' })
  const result = events.find(event => event.type === 'tool/result')
  if (result?.type !== 'tool/result') throw new Error('missing tool result')
  expect(result.data.message.isError).toBe(false)
  expect(result.data.message.content).toContainEqual({ type: 'text', text: 'hi' })
  expect(events.map(event => event.type).filter(type => type === 'step/end')).toHaveLength(1)
  expect(frames.some(frame => frame.type === 'end' && frame.outcome.kind === 'committed')).toBe(true)
})

it('settles dangling tool calls with isError results when the turn aborts', async () => {
  const harness = await mountDriver()
  const agent = await harness.ctx.agentLoop.create(
    brandString<SessionId>('bridge-settle'),
    { provider: 'mock', model: 'mock' },
    { cwd: harness.root },
  )
  agent.session.append('turn/start', { turn: 1 })
  const bridge = new HarnessEventBridge({
    session: agent.session,
    turn: 1,
    harnessId: 'antigravity',
    model: 'gemini-2.5-pro',
    emitAssistantStream: () => {},
  })
  bridge.push({ type: 'tool-call-started', callId: 'call-9', name: 'Write', arguments: '{"path":"a.ts"}' })
  bridge.finish('aborted')

  const events = await agent.session.readEvents()
  const call = events.find(event => event.type === 'tool/call')
  expect(call?.type === 'tool/call' && call.data.callId).toBe('call-9')
  const results = events.filter(event => event.type === 'tool/result')
  expect(results).toHaveLength(1)
  const result = results[0]
  if (result?.type !== 'tool/result') throw new Error('missing tool result')
  expect(result.data.message.isError).toBe(true)
  expect(result.data.error?.code).toBe('HARNESS_INTERRUPTED')
  expect(events.filter(event => event.type === 'step/end')).toHaveLength(1)
})

it('relays approvals through ctx.approval and returns the native optionId', async () => {
  const harness = await mountDriver()
  await harness.ctx.plugin(ApprovalService)
  await harness.ctx.plugin(UserQuestionService)
  const agent = await harness.ctx.agentLoop.create(
    brandString<SessionId>('bridge-approval'),
    { provider: 'mock', model: 'mock' },
    { cwd: harness.root },
  )
  agent.session.append('turn/start', { turn: 1 })
  harness.ctx.on('approval/request', async () => 'allowed-once')
  harness.ctx.on('user-questions/request', async () => ({
    answers: [{ id: 'q1', selected: ['Blue'], custom: 'preferred' }],
  }))
  const relay = new HarnessInteractionRelay({ ctx: harness.ctx, agent })
  const bridge = new HarnessEventBridge({
    session: agent.session,
    turn: 1,
    harnessId: 'antigravity',
    model: 'default',
    emitAssistantStream: () => {},
    relay,
  })
  let selected: string | undefined
  bridge.push({
    type: 'approval',
    requestId: 'perm-1',
    toolName: 'Bash',
    reason: 'run command',
    options: [
      { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_always', label: 'Always allow', kind: 'allow_always' },
      { optionId: 'reject_once', label: 'Reject', kind: 'reject_once' },
    ],
    respond: (optionId) => { selected = optionId },
  })
  await until(() => selected !== undefined)
  expect(selected).toBe('allow_once')

  let answer: unknown
  bridge.push({
    type: 'question',
    requestId: 'q-1',
    questions: [{
      id: 'q1',
      question: 'Which color?',
      options: [{ label: 'Red' }, { label: 'Blue' }],
    }],
    respond: (value) => { answer = value },
  })
  await until(() => answer !== undefined)
  expect(answer).toEqual({ answers: [{ id: 'q1', selected: ['Blue'], custom: 'preferred' }] })

  const events = await agent.session.readEvents()
  expect(events.some(event => event.type === 'approval/asked')).toBe(true)
  expect(events.some(event => event.type === 'approval/decided')).toBe(true)
})

it('attaches usage to assistant/message, records request/context, and flushes trailing usage as assistant/attempt', async () => {
  const harness = await mountDriver()
  const agent = await harness.ctx.agentLoop.create(
    brandString<SessionId>('bridge-usage'),
    { provider: 'mock', model: 'mock' },
    { cwd: harness.root },
  )
  agent.session.append('turn/start', { turn: 1 })
  const bridge = new HarnessEventBridge({
    session: agent.session,
    turn: 1,
    harnessId: 'claude',
    model: '@default',
    emitAssistantStream: () => {},
  })
  bridge.push({ type: 'context-window', contextWindow: 200_000 })
  bridge.push({ type: 'text-delta', text: 'Done' })
  bridge.push({
    type: 'usage',
    model: 'claude-sonnet-4-6',
    usage: { inputTokens: 400, outputTokens: 120, cacheReadTokens: 1200, cacheWriteTokens: 100, totalTokens: 1820 },
  })
  bridge.push({ type: 'tool-call-started', callId: 'c1', name: 'Bash', arguments: '{"command":"ls"}' })
  bridge.push({ type: 'tool-call-ended', callId: 'c1', output: 'ok', isError: false })
  // Trailing usage after tool settlement with no following text message.
  bridge.push({
    type: 'usage',
    usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 500, totalTokens: 630 },
  })
  bridge.finish('completed')

  const events = await agent.session.readEvents()
  const reqCtx = events.find(event => event.type === 'request/context')
  expect(reqCtx?.type === 'request/context' && reqCtx.data).toMatchObject({
    provider: 'harness:claude',
    contextWindow: 200_000,
  })
  const assistant = events.find(event => event.type === 'assistant/message')
  expect(assistant?.type).toBe('assistant/message')
  if (assistant?.type !== 'assistant/message') throw new Error('missing assistant message')
  expect(assistant.data.message.source).toMatchObject({ provider: 'harness:claude', model: 'claude-sonnet-4-6' })
  expect(assistant.data.usage).toEqual({
    inputTokens: 400,
    outputTokens: 120,
    cacheReadTokens: 1200,
    cacheWriteTokens: 100,
    totalTokens: 1820,
  })
  const attempt = events.find(event => event.type === 'assistant/attempt')
  expect(attempt?.type).toBe('assistant/attempt')
  if (attempt?.type !== 'assistant/attempt') throw new Error('missing trailing assistant attempt')
  expect(attempt.data.stream.some(record => record.type === 'chunk' && record.chunk.type === 'usage')).toBe(true)
})
