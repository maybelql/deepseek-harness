import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as JsonStorage from '@deepseek-ai/dsh-storage-json'
import * as Domains from '@deepseek-ai/dsh-storage-domain'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionPersistence, {
  SessionHandleClosedError,
  SessionPersistenceNotFoundError,
  type SessionAccess,
  type SessionHandle,
  type SessionPersistenceRevision,
  type SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import {
  SESSION_FORMAT_VERSION,
  SessionLogOffset,
  SessionSeq,
  type Session as SessionInterface,
  type SessionEvent,
  type SessionHeader,
  type SessionId as SessionIdType,
} from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createUserMessage, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { HarnessId } from '@deepseek-ai/dsh-harness-registry/types'
import UsageAnalyticsService, { type Config } from '../src/index.ts'

const cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const task of cleanup.splice(0).reverse()) {
    await task()
  }
})

interface StoredEntry {
  readonly meta: SessionHeader
  events: readonly SessionEvent[]
  revision: string
}

class TestPersistence extends SessionPersistence {
  readonly stored = new Map<SessionIdType, StoredEntry>()
  readonly corruptIds = new Set<SessionIdType>()
  readonly openIds: string[] = []
  closeCalls = 0

  async create(header: SessionHeader): Promise<SessionHandle> {
    const entry: StoredEntry = { meta: header, events: [], revision: `rev-${header.id}` }
    this.stored.set(header.id, entry)
    return this.handleFor(entry, 'write')
  }

  async flush(): Promise<void> {}

  async stat(id: SessionIdType): Promise<SessionPersistenceSnapshot | undefined> {
    const entry = this.stored.get(id)
    if (entry === undefined) return undefined
    return { header: entry.meta, revision: brandString<SessionPersistenceRevision>(entry.revision) }
  }

  async list(): Promise<SessionPersistenceSnapshot[]> {
    return [...this.stored.values()].map(entry => ({
      header: entry.meta,
      revision: brandString<SessionPersistenceRevision>(entry.revision),
    }))
  }

  async open(id: SessionIdType, access: SessionAccess): Promise<SessionHandle> {
    if (this.corruptIds.has(id)) throw new Error(`corrupt session ${String(id)}`)
    const entry = this.stored.get(id)
    if (entry === undefined) throw new SessionPersistenceNotFoundError(id)
    this.openIds.push(String(id))
    return this.handleFor(entry, access)
  }

  putStored(id: SessionIdType, meta: SessionHeader, events: readonly SessionEvent[], revision = `rev-${events.length}`): void {
    this.stored.set(id, { meta, events, revision })
  }

  private handleFor(entry: StoredEntry, access: SessionAccess): SessionHandle {
    let closed = false
    const handle: SessionHandle = {
      id: entry.meta.id,
      header: entry.meta,
      inheritedEventCount: SessionLogOffset(0),
      access,
      read: async (offset = 0, length?: number) => {
        if (closed) throw new SessionHandleClosedError(entry.meta.id, 'read')
        const events = entry.events.filter(event => Number(event.seq) >= offset)
        return {
          eventState: 'detached',
          events: structuredClone(length === undefined ? events : events.slice(0, length)),
        }
      },
      append: async () => {
        throw new Error('read-only test handle')
      },
      flush: async () => {
        throw new Error('read-only test handle')
      },
      close: async () => {
        if (closed) return
        closed = true
        this.closeCalls += 1
      },
      [Symbol.asyncDispose]() {
        return handle.close()
      },
    }
    return handle
  }
}

interface ServiceHarness {
  readonly ctx: Context
  readonly root: string
  readonly persistence: TestPersistence
  readonly serviceFiber: Fiber
}

async function setup(configForRoot?: (root: string) => Config): Promise<ServiceHarness> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-usage-service-'))
  cleanup.push(async () => { await rm(root, { recursive: true, force: true }) })
  const ctx = new Context()
  cleanup.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(Storage)
  await ctx.plugin(JsonStorage, { root: join(root, 'storage') })
  await ctx.plugin(Domains, { backend: 'json' })
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(TestPersistence)
  const config = configForRoot === undefined ? { externalLogsEnabled: false } : configForRoot(root)
  const serviceFiber = await ctx.plugin(UsageAnalyticsService, config)
  return { ctx, root, persistence: ctx.sessionPersistence as TestPersistence, serviceFiber }
}

interface StepFixture {
  readonly step: number
  readonly provider: string
  readonly model: string
  readonly usage: TokenUsage
}

function appendTurn(session: SessionInterface, turn: number, steps: readonly StepFixture[], userText = `Solve task ${turn}`): void {
  session.append('turn/start', { turn })
  steps.forEach((fixture, index) => {
    session.append('step/start', { turn, step: fixture.step })
    if (index === 0) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: userText }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
    const message = createAssistantMessage({
      content: [{ type: 'text', text: `Answer ${fixture.step}` }],
      source: { provider: fixture.provider, model: fixture.model },
    })
    session.append('assistant/message', {
      turn,
      step: fixture.step,
      message,
      stream: [],
      usage: fixture.usage,
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: fixture.step })
  })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

async function buildStoredEvents(
  id: SessionIdType,
  cwd: string,
  build: (session: SessionInterface) => void,
): Promise<{ header: SessionHeader; events: readonly SessionEvent[] }> {
  const temp = new Context()
  await temp.plugin(SessionStore)
  await temp.plugin(MemorySessionDataService)
  try {
    const session = await createLiveSession(temp, { id, meta: { cwd } })
    build(session)
    const events = await session.readEvents()
    return { header: session.header, events: [...events] }
  } finally {
    await temp.fiber.dispose()
  }
}

function sessionId(raw: string): SessionIdType {
  return brandString<SessionIdType>(raw)
}

function jsonLine(value: Record<string, unknown>): string {
  return JSON.stringify(value)
}

describe('UsageAnalyticsService pricing settings', () => {
  it('serves the builtin catalog and persists currency settings across restart', async () => {
    const { ctx, serviceFiber } = await setup()
    const service = ctx.usageAnalytics
    const initial = await service.getPricing()
    expect(initial.settings).toEqual({ currency: 'USD', usdToCnyRate: 7.25, customOverrides: {} })
    expect(initial.effectiveCount).toBe(initial.entries.length)
    expect(initial.entries.length).toBeGreaterThanOrEqual(37)
    expect(initial.entries.find(entry => entry.modelPattern === 'deepseek-chat')?.source).toBe('builtin')

    const updated = await service.updatePricingSettings({ currency: 'CNY', usdToCnyRate: 7.6 })
    expect(updated.settings).toEqual({ currency: 'CNY', usdToCnyRate: 7.6, customOverrides: {} })
    await expect(service.updatePricingSettings({ usdToCnyRate: 0 })).rejects.toThrow(/usdToCnyRate/)

    await serviceFiber.dispose()
    const restarted = await ctx.plugin(UsageAnalyticsService, { externalLogsEnabled: false })
    cleanup.push(async () => { await restarted.dispose() })
    const afterRestart = await ctx.usageAnalytics.getPricing()
    expect(afterRestart.settings).toEqual({ currency: 'CNY', usdToCnyRate: 7.6, customOverrides: {} })
  })

  it('upserts, applies, and deletes custom price overrides with durable storage', async () => {
    const { ctx, serviceFiber } = await setup()
    const service = ctx.usageAnalytics
    await expect(service.upsertCustomPrice({
      modelPattern: '  ',
      inputPerMillion: 1,
      outputPerMillion: 2,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
    })).rejects.toThrow(/modelPattern/)
    await expect(service.upsertCustomPrice({
      modelPattern: 'x',
      inputPerMillion: -1,
      outputPerMillion: 2,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
    })).rejects.toThrow(/inputPerMillion/)

    const upserted = await service.upsertCustomPrice({
      modelPattern: 'deepseek-chat',
      provider: 'deepseek',
      inputPerMillion: 1,
      outputPerMillion: 2,
      cacheReadPerMillion: 0.1,
      cacheWritePerMillion: 1,
      contextWindow: 64_000,
    })
    expect(upserted.settings.customOverrides['deepseek-chat']).toMatchObject({
      modelPattern: 'deepseek-chat',
      provider: 'deepseek',
      inputPerMillion: 1,
      outputPerMillion: 2,
      cacheReadPerMillion: 0.1,
      cacheWritePerMillion: 1,
      contextWindow: 64_000,
      source: 'custom',
    })
    expect(upserted.entries.filter(entry => entry.modelPattern === 'deepseek-chat')).toHaveLength(1)
    expect(upserted.entries.find(entry => entry.modelPattern === 'deepseek-chat')?.source).toBe('custom')

    const live = await createLiveSession(ctx, { id: sessionId('live-custom'), meta: { cwd: '/ws/custom' } })
    appendTurn(live, 1, [{
      step: 1,
      provider: 'deepseek',
      model: 'deepseek-chat',
      usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200, cacheWriteTokens: 100 },
    }], 'Custom priced task')

    const customCost = await service.getSessionCost('live-custom')
    expect(customCost?.tokens).toMatchObject({
      uncachedInputTokens: 1000,
      cacheReadTokens: 200,
      cacheWriteTokens: 100,
      outputTokens: 500,
      totalTokens: 1800,
    })
    expect(customCost?.cost.totalCostUsd).toBeCloseTo(0.00212, 12)
    expect(customCost?.cost.cacheSavingsUsd).toBeCloseTo((200 * 0.9) / 1_000_000, 12)
    expect(customCost?.byModel).toHaveLength(1)
    expect(customCost?.byModel[0]).toMatchObject({ provider: 'deepseek', model: 'deepseek-chat' })

    await serviceFiber.dispose()
    const restarted = await ctx.plugin(UsageAnalyticsService, { externalLogsEnabled: false })
    cleanup.push(async () => { await restarted.dispose() })
    const persisted = await ctx.usageAnalytics.getPricing()
    expect(persisted.settings.customOverrides['deepseek-chat']?.source).toBe('custom')

    const deleted = await ctx.usageAnalytics.deleteCustomPrice('deepseek-chat')
    expect(deleted.settings.customOverrides['deepseek-chat']).toBeUndefined()
    expect(deleted.entries.find(entry => entry.modelPattern === 'deepseek-chat')?.source).toBe('builtin')
    const builtinCost = await ctx.usageAnalytics.getSessionCost('live-custom')
    expect(builtinCost?.cost.totalCostUsd).toBeCloseTo(0.0005236, 12)
    await expect(ctx.usageAnalytics.getSessionCost('missing-session')).resolves.toBeNull()
  })

  it('synchronizes LiteLLM pricing, persists the snapshot, and preserves it on failure', async () => {
    const harness = await setup(() => ({
      externalLogsEnabled: false,
      litellmPricingUrl: 'https://pricing.test/feed.json',
      syncTimeoutMs: 500,
    }))
    const fetchSuccess = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        'litellm-model': {
          input_cost_per_token: 0.000002,
          output_cost_per_token: 0.000004,
          cache_read_input_token_cost: 0.0000002,
          mode: 'chat',
        },
        'deepseek-chat': {
          input_cost_per_token: 0.000005,
          output_cost_per_token: 0.000006,
          mode: 'chat',
        },
      }),
    }))
    vi.stubGlobal('fetch', fetchSuccess)
    const synced = await harness.ctx.usageAnalytics.syncLiteLlmPricing()
    expect(synced.ok).toBe(true)
    expect(synced.modelCount).toBe(2)
    expect(synced.syncedAt).toBeGreaterThan(0)
    const pricing = await harness.ctx.usageAnalytics.getPricing()
    expect(pricing.settings.litellmSyncedAt).toBe(synced.syncedAt)
    expect(pricing.settings.litellmModelCount).toBe(2)
    expect(pricing.entries.find(entry => entry.modelPattern === 'litellm-model')?.source).toBe('litellm')
    expect(pricing.entries.find(entry => entry.modelPattern === 'deepseek-chat')?.source).toBe('litellm')

    const live = await createLiveSession(harness.ctx, { id: sessionId('live-litellm'), meta: { cwd: '/ws/litellm' } })
    appendTurn(live, 1, [{
      step: 1,
      provider: 'litellm',
      model: 'litellm-model',
      usage: { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 1000 },
    }], 'LiteLLM priced task')
    const cost = await harness.ctx.usageAnalytics.getSessionCost('live-litellm')
    expect(cost?.cost.inputCostUsd).toBeCloseTo(0.002, 12)
    expect(cost?.cost.outputCostUsd).toBeCloseTo(0.004, 12)
    expect(cost?.cost.cacheReadCostUsd).toBeCloseTo(0.0002, 12)
    expect(cost?.cost.totalCostUsd).toBeCloseTo(0.0062, 12)

    await harness.serviceFiber.dispose()
    const restarted = await harness.ctx.plugin(UsageAnalyticsService, {
      externalLogsEnabled: false,
      litellmPricingUrl: 'https://pricing.test/feed.json',
      syncTimeoutMs: 500,
    })
    cleanup.push(async () => { await restarted.dispose() })
    const afterRestart = await harness.ctx.usageAnalytics.getPricing()
    expect(afterRestart.settings.litellmSyncedAt).toBe(synced.syncedAt)
    expect(afterRestart.entries.find(entry => entry.modelPattern === 'litellm-model')?.source).toBe('litellm')
    expect(await harness.ctx.usageAnalytics.getSessionCost('live-litellm')).not.toBeNull()

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
    const failed = await harness.ctx.usageAnalytics.syncLiteLlmPricing()
    expect(failed).toEqual({
      ok: false,
      syncedAt: synced.syncedAt,
      modelCount: 2,
      error: 'network down',
    })
    const unchanged = await harness.ctx.usageAnalytics.getPricing()
    expect(unchanged.entries.find(entry => entry.modelPattern === 'litellm-model')?.source).toBe('litellm')
  })
})

describe('UsageAnalyticsService dashboard and session collection', () => {
  it('collects live and persisted DSH sessions, caches persisted reads by revision, and skips corrupt logs', async () => {
    const harness = await setup()
    const ctx = harness.ctx
    const live = await createLiveSession(ctx, { id: sessionId('live-1'), meta: { cwd: '/ws/live' } })
    appendTurn(live, 1, [{
      step: 1,
      provider: 'deepseek',
      model: 'deepseek-chat',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30 },
    }], 'Live dashboard task')

    const storedId = sessionId('stored-1')
    const stored = await buildStoredEvents(storedId, '/ws/stored', (session) => {
      appendTurn(session, 1, [{
        step: 1,
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        usage: { inputTokens: 40, outputTokens: 10 },
      }], 'Stored dashboard task')
    })
    harness.persistence.putStored(storedId, stored.header, stored.events)

    const corruptId = sessionId('corrupt-1')
    harness.persistence.corruptIds.add(corruptId)
    harness.persistence.putStored(corruptId, {
      version: SESSION_FORMAT_VERSION,
      id: corruptId,
      createdAt: Date.now(),
      isSeeded: false,
    }, [])

    const first = await ctx.usageAnalytics.getDashboard({ range: 'today' })
    expect(first.kpi.sessionCount).toBe(2)
    expect(first.kpi.tokens.totalTokens).toBe(200)
    expect(first.kpi.tokens.uncachedInputTokens).toBe(140)
    expect(first.kpi.tokens.cacheReadTokens).toBe(30)
    expect(first.kpi.tokens.outputTokens).toBe(30)
    expect(first.sessions.map(row => row.sessionId).sort()).toEqual(['live-1', 'stored-1'])
    expect(first.sessions.find(row => row.sessionId === 'live-1')).toMatchObject({
      title: 'Live dashboard task',
      workspace: '/ws/live',
      source: 'dsh',
      canOpenInDsh: true,
      models: ['deepseek-chat'],
      providers: ['deepseek'],
    })
    expect(first.sessions.find(row => row.sessionId === 'stored-1')).toMatchObject({
      title: 'Stored dashboard task',
      workspace: '/ws/stored',
    })
    expect(first.availableSources).toEqual([
      { source: 'dsh', sessionCount: 2, available: true },
    ])
    expect(harness.persistence.openIds.filter(id => id === 'stored-1')).toHaveLength(1)
    expect(harness.persistence.closeCalls).toBe(1)

    const second = await ctx.usageAnalytics.getDashboard({ range: 'today' })
    expect(second.kpi.sessionCount).toBe(2)
    expect(harness.persistence.openIds.filter(id => id === 'stored-1')).toHaveLength(1)
    expect(harness.persistence.closeCalls).toBe(1)

    const updatedEvents = [...stored.events, ...await (async () => {
      const extra = await buildStoredEvents(storedId, '/ws/stored', (session) => {
        appendTurn(session, 2, [{
          step: 1,
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          usage: { inputTokens: 10, outputTokens: 5 },
        }], 'Second stored task')
      })
      return extra.events
    })()]
    harness.persistence.putStored(storedId, stored.header, updatedEvents, 'rev-updated')
    const third = await ctx.usageAnalytics.getDashboard({ range: 'today' })
    expect(harness.persistence.openIds.filter(id => id === 'stored-1')).toHaveLength(2)
    expect(third.kpi.tokens.uncachedInputTokens).toBe(150)
    expect(harness.persistence.closeCalls).toBe(2)
  })

  it('combines external CLI logs and excludes native sessions bound to DSH', async () => {
    const harness = await setup(root => ({
      externalLogsEnabled: true,
      claudeHomeDir: join(root, 'claude-home'),
      codexHomeDir: join(root, 'codex-home'),
      ccSwitchDbPath: join(root, 'missing-cc-switch.db'),
    }))
    const nowIso = new Date().toISOString()
    const claudeBoundFile = join(harness.root, 'claude-home', 'projects', 'p', 'claude-bound.jsonl')
    const claudeFreeFile = join(harness.root, 'claude-home', 'projects', 'p', 'claude-free.jsonl')
    await mkdir(join(harness.root, 'claude-home', 'projects', 'p'), { recursive: true })
    await writeFile(claudeBoundFile, `${[
      jsonLine({
        type: 'user',
        sessionId: 'claude-bound',
        cwd: '/ws/bound',
        timestamp: nowIso,
        message: { role: 'user', content: [{ type: 'text', text: 'Bound Claude prompt' }] },
      }),
      jsonLine({
        type: 'assistant',
        sessionId: 'claude-bound',
        timestamp: nowIso,
        message: {
          id: 'bound-msg',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 100, output_tokens: 50 },
        },
      }),
    ].join('\n')}\n`, 'utf8')
    await writeFile(claudeFreeFile, `${[
      jsonLine({
        type: 'user',
        sessionId: 'claude-free',
        cwd: '/ws/claude',
        timestamp: nowIso,
        message: { role: 'user', content: [{ type: 'text', text: 'Free Claude prompt' }] },
      }),
      jsonLine({
        type: 'assistant',
        sessionId: 'claude-free',
        timestamp: nowIso,
        message: {
          id: 'free-msg',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 200, output_tokens: 60 },
        },
      }),
    ].join('\n')}\n`, 'utf8')

    const codexFile = join(harness.root, 'codex-home', 'sessions', '2026', '01', '15', 'rollout-codex-free.jsonl')
    await mkdir(join(harness.root, 'codex-home', 'sessions', '2026', '01', '15'), { recursive: true })
    await writeFile(codexFile, `${[
      jsonLine({
        timestamp: nowIso,
        type: 'session_meta',
        payload: { id: 'codex-free', cwd: '/ws/codex', timestamp: nowIso },
      }),
      jsonLine({
        timestamp: nowIso,
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Codex prompt' },
      }),
      jsonLine({
        timestamp: nowIso,
        type: 'turn_context',
        payload: { model: 'gpt-5.2-codex' },
      }),
      jsonLine({
        timestamp: nowIso,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 300,
              cached_input_tokens: 100,
              output_tokens: 80,
              reasoning_output_tokens: 10,
            },
          },
        },
      }),
    ].join('\n')}\n`, 'utf8')

    const dshSession = await createLiveSession(harness.ctx, { id: sessionId('dsh-bound'), meta: { cwd: '/ws/dsh' } })
    appendTurn(dshSession, 1, [{
      step: 1,
      provider: 'deepseek',
      model: 'deepseek-chat',
      usage: { inputTokens: 10, outputTokens: 5 },
    }], 'DSH bound task')
    dshSession.append('harness/session-bound', {
      harnessId: brandString<HarnessId>('claude'),
      nativeSessionId: 'claude-bound',
      cwd: '/ws/dsh',
      permissionMode: 'supervised',
      syncedThroughSeq: SessionSeq(Number(dshSession.seq)),
    })

    const dashboard = await harness.ctx.usageAnalytics.getDashboard({ range: 'today' })
    expect(dashboard.sessions.map(row => row.sessionId).sort()).toEqual(['claude-free', 'codex-free', 'dsh-bound'])
    expect(dashboard.availableSources.find(entry => entry.source === 'dsh')).toEqual({
      source: 'dsh', sessionCount: 1, available: true,
    })
    expect(dashboard.availableSources.find(entry => entry.source === 'claude-cli')).toEqual({
      source: 'claude-cli', sessionCount: 1, available: true,
    })
    expect(dashboard.availableSources.find(entry => entry.source === 'codex-cli')).toEqual({
      source: 'codex-cli', sessionCount: 1, available: true,
    })
    expect(dashboard.availableSources.every(entry => entry.available || entry.sessionCount > 0)).toBe(true)
    expect(dashboard.byProvider.map(row => [row.provider, row.source, row.tokens.totalTokens])).toEqual([
      ['anthropic', 'claude-cli', 260],
      ['openai', 'codex-cli', 380],
      ['deepseek', 'dsh', 15],
    ])

    const boundCost = await harness.ctx.usageAnalytics.getSessionCost('claude-bound')
    expect(boundCost).toBeNull()
    expect((await harness.ctx.usageAnalytics.getSessionCost('claude-free'))?.tokens.totalTokens).toBe(260)
    expect((await harness.ctx.usageAnalytics.getSessionCost('codex-free'))?.tokens.totalTokens).toBe(380)
    expect((await harness.ctx.usageAnalytics.getSessionCost('dsh-bound'))?.tokens.totalTokens).toBe(15)
  })
})
