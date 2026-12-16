/** Turn-driver routing, cancellation, live steering, and session cleanup. */
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, type LlmAttemptId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry, {
  type Agent,
  type AgentTurnDriver,
  type AssistantStreamFrame,
  type TurnDriverContext,
  type TurnDriverOutcome,
} from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, textResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function userMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

async function until(condition: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  throw new Error('condition was not reached')
}

describe('AgentTurnDriver routing', () => {
  it('uses the native loop when no registered driver matches the provider', async () => {
    const adapter = new MockAdapter([textResponse('native answer')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('native-route'), { provider: 'mock', model: 'mock' })
    const executeTurn = vi.fn(async (): Promise<TurnDriverOutcome> => ({ stopReason: 'completed' }))
    ctx.agentLoop.registerDriver({
      id: 'harness-only',
      matches: provider => provider.startsWith('harness:'),
      executeTurn,
    })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'hello')
    await idle

    expect(adapter.requests).toHaveLength(1)
    expect(executeTurn).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents().map(event => event.type))
      .toEqual(expect.arrayContaining(['turn/start', 'step/start', 'user/message', 'assistant/message', 'turn/end']))
  })

  it('routes a matching provider to the driver with standard turn events and streaming', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = await ctx.agentLoop.create(
      brandString<SessionId>('driver-route'),
      { provider: 'harness:mock', model: 'mock-model' },
      { cwd: '/repo' },
    )
    const events: string[] = []
    const statuses: string[] = []
    const frames: AssistantStreamFrame[] = []
    let captured: TurnDriverContext | undefined
    ctx.on('session/event', (session, event) => {
      if (session === agent.session) events.push(event.type)
    })
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent) statuses.push(status)
    })
    ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject === agent) frames.push(frame)
    })
    ctx.agentLoop.registerDriver({
      id: 'mock-harness',
      matches: provider => provider.startsWith('harness:'),
      async executeTurn(turnContext) {
        captured = turnContext
        turnContext.emitAssistantStream({
          type: 'start',
          attemptId: brandString<LlmAttemptId>('attempt-1'),
          revision: 1,
          turn: turnContext.turn,
          step: 1,
        })
        return { stopReason: 'completed' }
      },
    })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'run the mock')
    await idle

    expect(captured?.turn).toBe(1)
    expect(captured?.cwd).toBe('/repo')
    expect(captured?.selection).toEqual({ provider: 'harness:mock', model: 'mock-model' })
    expect(captured?.messages.map(message => message.content)).toEqual([[{ type: 'text', text: 'run the mock' }]])
    expect(frames).toHaveLength(1)
    expect(frames[0]?.type).toBe('start')
    expect(statuses).toEqual(['running', 'idle'])
    expect(events.filter(type => ['turn/start', 'user/message', 'turn/end'].includes(type)))
      .toEqual(['turn/start', 'user/message', 'turn/end'])
    const user = agent.session.snapshotEvents().find(event => event.type === 'user/message')
    expect(user?.type === 'user/message' && user.data.content).toEqual([{ type: 'text', text: 'run the mock' }])
    const ending = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(ending?.type === 'turn/end' && ending.data.reason).toEqual({ kind: 'completed' })
  })

  it('switches between native and driver turns as the model selection changes', async () => {
    const adapter = new MockAdapter([textResponse('native-one'), textResponse('native-three')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('turn-switch'), { provider: 'mock', model: 'mock' })
    const driverTurns: number[] = []
    ctx.agentLoop.registerDriver({
      id: 'switch-driver',
      matches: provider => provider === 'harness:mock',
      async executeTurn(turnContext) {
        driverTurns.push(turnContext.turn)
        return { stopReason: 'completed' }
      },
    })

    let idle = waitForIdle(ctx, agent)
    send(agent, 'first native')
    await idle
    expect(adapter.requests).toHaveLength(1)

    agent.model.select({ provider: 'harness:mock', model: 'external-model' })
    idle = waitForIdle(ctx, agent)
    send(agent, 'second external')
    await idle
    expect(driverTurns).toEqual([2])
    expect(adapter.requests).toHaveLength(1)

    agent.model.select({ provider: 'mock', model: 'mock' })
    idle = waitForIdle(ctx, agent)
    send(agent, 'third native')
    await idle
    expect(driverTurns).toEqual([2])
    expect(adapter.requests).toHaveLength(2)
    expect(agent.session.snapshotEvents()
      .flatMap(event => event.type === 'turn/end' ? [event.data.reason.kind] : []))
      .toEqual(['completed', 'completed', 'completed'])
  })

  it('aborts an external turn through the turn signal and records the cancel cause', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = await ctx.agentLoop.create(
      brandString<SessionId>('driver-cancel'),
      { provider: 'harness:mock', model: 'mock-model' },
    )
    const started = Promise.withResolvers<undefined>()
    let observed: AbortSignal | undefined
    ctx.agentLoop.registerDriver({
      id: 'cancel-driver',
      matches: provider => provider.startsWith('harness:'),
      executeTurn(turnContext) {
        observed = turnContext.signal
        started.resolve(undefined)
        return new Promise<TurnDriverOutcome>((resolve) => {
          turnContext.signal.addEventListener('abort', () => { resolve({ stopReason: 'aborted' }) }, { once: true })
        })
      },
    })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'cancel this turn')
    await started.promise
    agent.cancel({ kind: 'user' })
    await idle

    expect(observed?.aborted).toBe(true)
    const ending = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(ending?.type === 'turn/end' && ending.data.reason).toEqual({
      kind: 'aborted',
      reason: { kind: 'user' },
    })
    expect(agent.status).toBe('idle')
  })

  it('injects steering live when the driver accepts it', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = await ctx.agentLoop.create(
      brandString<SessionId>('driver-live-steer'),
      { provider: 'harness:mock', model: 'mock-model' },
    )
    const first = Promise.withResolvers<TurnDriverOutcome>()
    const started = Promise.withResolvers<undefined>()
    const steered: UserMessage[] = []
    const calls: TurnDriverContext[] = []
    const driver: AgentTurnDriver = {
      id: 'live-steer-driver',
      matches: provider => provider.startsWith('harness:'),
      async executeTurn(turnContext) {
        calls.push(turnContext)
        if (calls.length === 1) {
          started.resolve(undefined)
          return await first.promise
        }
        return { stopReason: 'completed' }
      },
      async tryLiveSteer(_agent, message) {
        steered.push(message)
        return true
      },
    }
    ctx.agentLoop.registerDriver(driver)

    const idle = waitForIdle(ctx, agent)
    send(agent, 'start')
    await started.promise
    const steering = userMessage('steer live')
    agent.steer(steering)
    await until(() => steered.length === 1)

    expect(steered).toEqual([steering])
    expect(agent.inbox.nextStep).toEqual([])
    first.resolve({ stopReason: 'completed' })
    await idle
    expect(calls).toHaveLength(1)
  })

  it('keeps steering in the next-step queue when the driver declines live steer', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = await ctx.agentLoop.create(
      brandString<SessionId>('driver-queued-steer'),
      { provider: 'harness:mock', model: 'mock-model' },
    )
    const first = Promise.withResolvers<TurnDriverOutcome>()
    const started = Promise.withResolvers<undefined>()
    const calls: TurnDriverContext[] = []
    ctx.agentLoop.registerDriver({
      id: 'queued-steer-driver',
      matches: provider => provider.startsWith('harness:'),
      async executeTurn(turnContext) {
        calls.push(turnContext)
        if (calls.length === 1) {
          started.resolve(undefined)
          return await first.promise
        }
        return { stopReason: 'completed' }
      },
      async tryLiveSteer() {
        return false
      },
    })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'start')
    await started.promise
    const steering = userMessage('steer queued')
    agent.steer(steering)
    await until(() => agent.inbox.nextStep.length === 1)
    expect(agent.inbox.nextStep).toEqual([steering])

    first.resolve({ stopReason: 'completed' })
    await idle
    expect(calls).toHaveLength(2)
    expect(calls[1]?.messages).toEqual([steering])
  })

  it('releases session resources on matching drivers when the agent is disposed', async () => {
    const ctx = await harness(new MockAdapter([]))
    const disposeSession = vi.fn(async (_sessionId: SessionId) => {})
    ctx.agentLoop.registerDriver({
      id: 'dispose-driver',
      matches: provider => provider.startsWith('harness:'),
      async executeTurn() {
        return { stopReason: 'completed' }
      },
      disposeSession,
    })
    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>('driver-dispose'),
      agentOptions: { provider: 'harness:mock', model: 'mock-model' },
    })

    const idle = waitForIdle(ctx, handle.agent)
    send(handle.agent, 'run once')
    await idle
    await handle.dispose()

    expect(disposeSession).toHaveBeenCalledTimes(1)
    expect(disposeSession).toHaveBeenCalledWith(handle.agent.session.id)
  })

  it('rejects duplicate driver ids and unregisters through the returned disposer', async () => {
    const ctx = await harness(new MockAdapter([]))
    const driver: AgentTurnDriver = {
      id: 'duplicate-driver',
      matches: () => false,
      async executeTurn() {
        return { stopReason: 'completed' }
      },
    }
    const dispose = ctx.agentLoop.registerDriver(driver)
    expect(() => ctx.agentLoop.registerDriver(driver)).toThrow('Duplicate turn driver: duplicate-driver')

    dispose()
    const replacement = ctx.agentLoop.registerDriver({ ...driver })
    replacement()
  })
})
