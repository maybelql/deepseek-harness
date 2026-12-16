/** Driver integration: multi-harness turns through AgentLoop, Portable Context Handoff, native handback, and disposal. */
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { fixtureCli, mountDriver, readLog, sendText, tempDir, waitForIdle, waitForLog } from './harness.ts'

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly replies: string[]) { super() }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const text = this.replies.shift() ?? 'native reply'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function lastEvent(events: readonly { type: string; data: unknown }[], type: string) {
  return events.filter(event => event.type === type).at(-1)
}

it('switches antigravity -> codex -> claude with handoffs, then returns to native with full history', async () => {
  const root = await tempDir('dsh-harness-driver-int-')
  const agy = await fixtureCli(root, 'agy', 'fake-agy.mjs')
  const codex = await fixtureCli(root, 'codex', 'fake-codex.mjs')
  const claude = await fixtureCli(root, 'claude', 'fake-claude.mjs')
  const agyLog = join(root, 'agy.log')
  const codexLog = join(root, 'codex.log')
  const claudeLog = join(root, 'claude.log')
  const mounted = await mountDriver({
    adapters: {
      antigravity: { binaryPath: agy.path, env: { FAKE_HARNESS_LOG: agyLog } },
      codex: { binaryPath: codex.path, env: { FAKE_HARNESS_LOG: codexLog } },
      claude: { binaryPath: claude.path, env: { FAKE_HARNESS_LOG: claudeLog } },
    },
  })
  const native = new ScriptedAdapter(['Native summary of the work'])
  mounted.ctx.llm.registerAdapter(['mock'], native)
  const agent = await mounted.ctx.agentLoop.create(
    brandString<SessionId>('integration-handoffs'),
    { provider: 'harness:antigravity', model: '@default' },
    { cwd: root },
  )

  let idle = waitForIdle(mounted.ctx, agent)
  agent.followup(sendText('Design the feature'))
  await idle
  let events = await agent.session.readEvents()
  let turns = events.filter(event => event.type === 'turn/end')
  expect(turns).toHaveLength(1)
  let binding = lastEvent(events, 'harness/session-bound')
  expect(binding?.data).toMatchObject({ harnessId: 'antigravity', nativeSessionId: 'agy-native-1' })
  expect((binding?.data as { syncedThroughSeq: number }).syncedThroughSeq).toBe(turns[0]?.seq)
  expect(events.filter(event => event.type === 'harness/context-handoff')).toHaveLength(0)
  expect(lastEvent(events, 'assistant/message')?.data).toMatchObject({
    message: { source: { provider: 'harness:antigravity' } },
  })

  agent.model.select({ provider: 'harness:codex', model: 'gpt-5.3-codex' })
  idle = waitForIdle(mounted.ctx, agent)
  agent.followup(sendText('Implement the feature'))
  await idle
  events = await agent.session.readEvents()
  turns = events.filter(event => event.type === 'turn/end')
  expect(turns).toHaveLength(2)
  const handoff1 = lastEvent(events, 'harness/context-handoff')
  expect(handoff1?.data).toMatchObject({
    fromHarnessId: 'antigravity',
    toHarnessId: 'codex',
    coveredThroughSeq: turns[0]?.seq,
  })
  expect((handoff1?.data as { summaryDigest: string }).summaryDigest).toContain('Design the feature')
  expect((handoff1?.data as { summaryDigest: string }).summaryDigest).toContain('Implement the feature')
  binding = lastEvent(events, 'harness/session-bound')
  expect(binding?.data).toMatchObject({ harnessId: 'codex', nativeSessionId: 'codex-thread-1' })
  expect((binding?.data as { syncedThroughSeq: number }).syncedThroughSeq).toBe(turns[1]?.seq)
  expect(lastEvent(events, 'assistant/message')?.data).toMatchObject({
    message: { source: { provider: 'harness:codex', model: 'gpt-5.3-codex' } },
  })
  const codexTurnStart = readLog(codexLog).find(row => row['kind'] === 'turn/start')
  const codexPrompt = ((codexTurnStart?.['params'] as { input?: Array<{ text?: string }> } | undefined)?.input?.[0]?.text)
  expect(codexPrompt).toContain('# Portable Context Handoff')
  expect(codexPrompt).toContain('From: antigravity')
  expect(codexPrompt).toContain('Implement the feature')

  agent.model.select({ provider: 'harness:claude', model: '@default' })
  idle = waitForIdle(mounted.ctx, agent)
  agent.followup(sendText('Add tests'))
  await idle
  events = await agent.session.readEvents()
  turns = events.filter(event => event.type === 'turn/end')
  expect(turns).toHaveLength(3)
  const handoff2 = lastEvent(events, 'harness/context-handoff')
  expect(handoff2?.data).toMatchObject({ fromHarnessId: 'codex', toHarnessId: 'claude' })
  expect((handoff2?.data as { summaryDigest: string }).summaryDigest).toContain('Implement the feature')
  expect((handoff2?.data as { summaryDigest: string }).summaryDigest).toContain('Add tests')
  binding = lastEvent(events, 'harness/session-bound')
  expect(binding?.data).toMatchObject({ harnessId: 'claude' })
  expect((binding?.data as { syncedThroughSeq: number }).syncedThroughSeq).toBe(turns[2]?.seq)
  expect(lastEvent(events, 'assistant/message')?.data).toMatchObject({
    message: { source: { provider: 'harness:claude', model: 'default' } },
  })
  const claudeLogRows = readLog(claudeLog)
  const claudeArgv = claudeLogRows.find(row => row['kind'] === 'spawn')?.['argv'] as string[] | undefined
  expect(claudeArgv).not.toContain('--model')
  expect(JSON.stringify(claudeArgv)).not.toContain('@default')
  const claudePrompt = claudeLogRows.find(row => row['kind'] === 'prompt')?.['text'] as string | undefined
  expect(claudePrompt).toContain('From: codex')
  expect(claudePrompt).toContain('Add tests')

  agent.model.select({ provider: 'mock', model: 'mock-native' })
  idle = waitForIdle(mounted.ctx, agent)
  agent.followup(sendText('Summarize everything'))
  await idle
  events = await agent.session.readEvents()
  turns = events.filter(event => event.type === 'turn/end')
  expect(turns).toHaveLength(4)
  expect(events.filter(event => event.type === 'harness/context-handoff')).toHaveLength(2)
  expect(lastEvent(events, 'assistant/message')?.data).toMatchObject({
    message: { source: { provider: 'mock' } },
  })
  const nativeMessages = native.requests[0]?.messages ?? []
  expect(nativeMessages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('Design the feature'))).toBe(true)
  expect(nativeMessages.some(message => message.role === 'assistant' && message.source.kind === 'model' && message.source.provider === 'harness:claude')).toBe(true)
  expect(mounted.ctx.sessionProjections.snapshot(agent.session, ['harnessState']).values.harnessState)
    .toMatchObject({ activeHarnessId: 'claude' })

  await waitForLog(agyLog, row => row['kind'] === 'exit')
  await waitForLog(codexLog, row => row['kind'] === 'exit')
  await waitForLog(claudeLog, row => row['kind'] === 'exit')
}, 30_000)

it('disposes a live hanging harness turn when the agent handle is disposed', async () => {
  const root = await tempDir('dsh-harness-driver-dispose-')
  const claude = await fixtureCli(root, 'claude', 'fake-claude.mjs')
  const claudeLog = join(root, 'claude-hang.log')
  const mounted = await mountDriver({
    adapters: { claude: { binaryPath: claude.path, env: { FAKE_HARNESS_LOG: claudeLog, FAKE_CLAUDE_HANG: '1' } } },
  })
  const handle = await mounted.ctx.agents.create({
    sessionId: brandString<SessionId>('integration-dispose'),
    agentOptions: { provider: 'harness:claude', model: '@default' },
  })
  handle.agent.followup(sendText('hang forever'))
  await waitForLog(claudeLog, row => row['kind'] === 'prompt')
  await handle.dispose()
  await waitForLog(claudeLog, row => row['kind'] === 'interrupt')
  expect(handle.agent.status).toBe('idle')
}, 20_000)

it('resumes the same harness natively without a handoff when the DSH watermark matches', async () => {
  const root = await tempDir('dsh-harness-driver-same-')
  const agy = await fixtureCli(root, 'agy', 'fake-agy.mjs')
  const agyLog = join(root, 'agy.log')
  const mounted = await mountDriver({
    adapters: { antigravity: { binaryPath: agy.path, env: { FAKE_HARNESS_LOG: agyLog } } },
  })
  const agent = await mounted.ctx.agentLoop.create(
    brandString<SessionId>('integration-same-harness'),
    { provider: 'harness:antigravity', model: '@default' },
    { cwd: root },
  )
  let idle = waitForIdle(mounted.ctx, agent)
  agent.followup(sendText('First antigravity turn'))
  await idle
  idle = waitForIdle(mounted.ctx, agent)
  agent.followup(sendText('Second antigravity turn'))
  await idle
  const events = await agent.session.readEvents()
  expect(events.filter(event => event.type === 'harness/context-handoff')).toHaveLength(0)
  const turns = events.filter(event => event.type === 'turn/end')
  expect(turns).toHaveLength(2)
  const binding = lastEvent(events, 'harness/session-bound')
  expect((binding?.data as { syncedThroughSeq: number }).syncedThroughSeq).toBe(turns[1]?.seq)
  const rows = readLog(agyLog)
  expect(rows.filter(row => row['kind'] === 'session/new')).toHaveLength(1)
  const resumes = rows.filter(row => row['kind'] === 'session/resume')
  expect(resumes).toHaveLength(1)
  expect(resumes[0]?.['params']).toMatchObject({ sessionId: 'agy-native-1' })
  expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(2)
}, 20_000)
