import { describe, expect, it, vi } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  CrossSessionRoutingError,
  deliverRouteTargets,
  getRosterPreset,
  listRosterPresets,
  parseMention,
  parseMentions,
  pickReadyTasks,
  resolveRouteTargets,
  ROSTER_PRESETS,
  routeMention,
  type RouteAgentLike,
  type RouteDeliveryResult,
  type RouteMember,
} from '../src/index.ts'

function messageText(message: UserMessage): string {
  return message.content.map(block => (block.type === 'text' ? block.text : '')).join('\n')
}

const leadId = SessionId('session-lead')
const codexId = SessionId('session-codex')
const claudeId = SessionId('session-claude')
const dshId = SessionId('session-dsh')

const members: RouteMember[] = [
  { name: 'lead', sessionId: leadId, harnessId: 'antigravity' as never, role: 'lead' },
  { name: 'backend-codex', sessionId: codexId, harnessId: 'codex' as never, role: 'backend' },
  { name: 'frontend-claude', sessionId: claudeId, harnessId: 'claude' as never, role: 'frontend' },
  { name: 'summary-dsh', sessionId: dshId, harnessId: 'dsh' as never, role: 'summary' },
]

interface AgentSpies {
  readonly followups: UserMessage[]
  readonly steers: UserMessage[]
  readonly agent: RouteAgentLike
}

function makeAgents(ids: readonly SessionId[]): { agents: Map<SessionId, RouteAgentLike>; spies: Map<SessionId, AgentSpies> } {
  const agents = new Map<SessionId, RouteAgentLike>()
  const spies = new Map<SessionId, AgentSpies>()
  for (const id of ids) {
    const followups: UserMessage[] = []
    const steers: UserMessage[] = []
    const spy: AgentSpies = {
      followups,
      steers,
      agent: {
        id,
        status: 'idle',
        followup: vi.fn((message: UserMessage) => { followups.push(message) }),
        steer: vi.fn((message: UserMessage) => { steers.push(message) }),
      },
    }
    spies.set(id, spy)
    agents.set(id, spy.agent)
  }
  return { agents, spies }
}

describe('mode A roster presets and DAG readiness', () => {
  it('ships all-star, dual-code, and dsh-native presets with the expected harness roles', () => {
    expect(listRosterPresets().map(preset => preset.id)).toEqual(['all-star', 'dual-code', 'dsh-native'])
    expect(ROSTER_PRESETS).toHaveLength(3)

    const allStar = getRosterPreset('all-star')
    expect(allStar?.roles.find(role => role.role === 'lead')?.harness).toBe('antigravity')
    expect(allStar?.roles.find(role => role.role === 'backend')?.harness).toBe('codex')
    expect(allStar?.roles.find(role => role.role === 'frontend')?.harness).toBe('claude')
    expect(allStar?.roles.find(role => role.role === 'test')?.harness).toBe('claude')
    expect(allStar?.roles.find(role => role.role === 'summary')?.harness).toBe('dsh')

    const dualCode = getRosterPreset('dual-code')
    expect(dualCode?.roles.find(role => role.role === 'lead')?.harness).toBe('claude')
    expect(dualCode?.roles.find(role => role.role === 'worker')?.harness).toBe('codex')

    const dshNative = getRosterPreset('dsh-native')
    expect(dshNative?.roles.every(role => role.harness === 'dsh')).toBe(true)
    expect(getRosterPreset('missing')).toBeUndefined()
  })

  it('picks only pending unblocked tasks and resolves harness by assignment or roster role', () => {
    const tasks = [
      { id: 't1', status: 'pending', blockedBy: [], assignedHarness: 'codex', subject: 'Backend API' },
      { id: 't2', status: 'pending', blockedBy: ['t1'], subject: 'Frontend component' },
      { id: 't3', status: 'completed', blockedBy: [], subject: 'Setup contract' },
      { id: 't4', status: 'pending', blockedBy: ['t3'], subject: 'Build frontend component' },
      { id: 't5', status: 'pending', blockedBy: ['t3'], role: 'backend', subject: 'Implement handler' },
      { id: 't6', status: 'pending', blockedBy: ['missing'], subject: 'Blocked by unknown task' },
      { id: 't7', status: 'in_progress', blockedBy: [], subject: 'Currently running' },
      { id: 't8', status: 'pending', blockedBy: ['t3'], assignedHarness: 'dsh', role: 'backend' },
      { id: 't9', status: 'pending', blockedBy: ['t3'], subject: 'Write documentation summary' },
      { id: 't10', status: 'pending', blockedBy: ['t3'], role: 'test', subject: 'Cover edge cases' },
    ]

    const ready = pickReadyTasks(tasks, 'all-star')
    expect(ready.map(task => task.id)).toEqual(['t1', 't4', 't5', 't8', 't9', 't10'])
    expect(ready.find(task => task.id === 't1')).toMatchObject({
      harness: 'codex',
      harnessId: 'codex',
      assignedHarness: 'codex',
    })
    expect(ready.find(task => task.id === 't4')?.harness).toBe('claude')
    expect(ready.find(task => task.id === 't5')?.harness).toBe('codex')
    expect(ready.find(task => task.id === 't8')?.harness).toBe('dsh')
    expect(ready.find(task => task.id === 't9')?.harness).toBe('dsh')
    expect(ready.find(task => task.id === 't10')?.harness).toBe('claude')
    expect(ready.some(task => task.id === 't2')).toBe(false)

    const preset = getRosterPreset('dual-code')
    expect(preset).toBeDefined()
    const dualReady = pickReadyTasks(
      [{ id: 'w1', status: 'pending', blockedBy: [], role: 'worker', subject: 'Implement route' }],
      preset!,
    )
    expect(dualReady[0]?.harness).toBe('codex')
    expect(pickReadyTasks([], 'dual-code')).toEqual([])
  })
})

describe('mode B cross-session @ routing', () => {
  it('parses @member, @harness:<id>, and @all mentions from tokens and message text', () => {
    expect(parseMention('@backend-codex')).toEqual({
      token: '@backend-codex',
      kind: 'member',
      value: 'backend-codex',
    })
    expect(parseMention('@harness:codex')).toEqual({
      token: '@harness:codex',
      kind: 'harness',
      value: 'codex',
    })
    expect(parseMention('@all')).toEqual({ token: '@all', kind: 'all', value: 'all' })
    expect(parseMention('without-at')).toBeUndefined()
    expect(parseMention('@')).toBeUndefined()

    expect(parseMentions('Ask @backend-codex and @harness:claude, then @all; @all again')).toEqual([
      { token: '@backend-codex', kind: 'member', value: 'backend-codex' },
      { token: '@harness:claude', kind: 'harness', value: 'claude' },
      { token: '@all', kind: 'all', value: 'all' },
    ])
    expect(parseMentions('mail user@codex.example please')).toEqual([])
  })

  it('resolves member, harness, and all mentions while excluding the sender', () => {
    const memberTargets = resolveRouteTargets('@backend-codex please fix the API', members)
    expect(memberTargets).toEqual([
      {
        kind: 'member',
        token: '@backend-codex',
        value: 'backend-codex',
        delivery: 'followup',
        name: 'backend-codex',
        sessionId: codexId,
        harnessId: 'codex',
      },
    ])

    const harnessTargets = resolveRouteTargets('@harness:claude', members, { senderSessionId: leadId })
    expect(harnessTargets).toHaveLength(1)
    expect(harnessTargets[0]).toMatchObject({
      kind: 'harness',
      token: '@harness:claude',
      value: 'claude',
      sessionId: claudeId,
      harnessId: 'claude',
      delivery: 'followup',
    })

    const allTargets = resolveRouteTargets('@all sync up', members, { senderSessionId: leadId })
    expect(allTargets.map(target => target.name)).toEqual(['backend-codex', 'frontend-claude', 'summary-dsh'])
    expect(allTargets.every(target => target.kind === 'all')).toBe(true)

    const steerTargets = resolveRouteTargets('@harness:codex', members, { delivery: 'steer' })
    expect(steerTargets[0]?.delivery).toBe('steer')

    expect(resolveRouteTargets('@unknown-member', members)).toEqual([])
    expect(() => resolveRouteTargets('@unknown-member', members, { strict: true }))
      .toThrow(CrossSessionRoutingError)
  })

  it('delivers routed messages via followup and steer to the resolved agents', () => {
    const { agents, spies } = makeAgents([leadId, codexId, claudeId, dshId])

    const followupResults = routeMention('@backend-codex implement this', members, agents)
    expect(followupResults).toHaveLength(1)
    expect(followupResults[0]).toMatchObject({ sessionId: codexId, mode: 'followup' })
    expect(followupResults[0]?.messageId.length).toBeGreaterThan(0)
    const codexSpy = spies.get(codexId)!
    expect(codexSpy.followups).toHaveLength(1)
    expect(messageText(codexSpy.followups[0]!)).toBe('@backend-codex implement this')

    const steerResults = routeMention(
      { text: '@harness:claude review the diff', members, agents, delivery: 'steer', body: 'review the diff' },
    )
    expect(steerResults).toHaveLength(1)
    expect(steerResults[0]).toMatchObject({ sessionId: claudeId, mode: 'steer' })
    const claudeSpy = spies.get(claudeId)!
    expect(claudeSpy.steers).toHaveLength(1)
    expect(claudeSpy.followups).toHaveLength(0)
    expect(messageText(claudeSpy.steers[0]!)).toBe('review the diff')

    const allResults = routeMention(
      { text: '@all stand ready', members, agents, senderSessionId: leadId },
    )
    expect(allResults.map(result => result.sessionId)).toEqual([codexId, claudeId, dshId])
    expect(spies.get(leadId)!.followups).toHaveLength(0)

    const explicitTargets = resolveRouteTargets('@summary-dsh report', members)
    const delivered = deliverRouteTargets(explicitTargets, agents, 'final report')
    expect(delivered).toHaveLength(1)
    const dshFollowups = spies.get(dshId)!.followups
    expect(dshFollowups).toHaveLength(2)
    expect(messageText(dshFollowups.at(-1)!)).toBe('final report')

    const results: readonly RouteDeliveryResult[] = [...followupResults, ...steerResults, ...delivered]
    expect(results.every(result => result.sessionId !== leadId)).toBe(true)
  })
})
