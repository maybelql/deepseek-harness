import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CcSwitchCollector } from '../src/collectors/cc-switch-collector.ts'

const cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) {
    await task()
  }
})

const CREATE_TABLE_SQL = `
  CREATE TABLE proxy_request_logs (
    request_id TEXT,
    provider_id TEXT,
    app_type TEXT,
    model TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_creation_tokens INTEGER,
    session_id TEXT,
    created_at INTEGER,
    latency_ms INTEGER,
    duration_ms INTEGER,
    input_token_semantics INTEGER
  )
`

interface LogRow {
  readonly requestId: string
  readonly providerId: string
  readonly appType: string
  readonly model: string
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
  readonly cacheCreationTokens?: number
  readonly sessionId: string | null
  readonly createdAt: number
  readonly latencyMs?: number
  readonly durationMs?: number
  readonly inputTokenSemantics?: number
}

function insertRows(dbPath: string, rows: readonly LogRow[], createTable = false): void {
  const db = new DatabaseSync(dbPath)
  try {
    if (createTable) db.exec(CREATE_TABLE_SQL)
    const statement = db.prepare(`
      INSERT INTO proxy_request_logs (
        request_id, provider_id, app_type, model, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, session_id, created_at,
        latency_ms, duration_ms, input_token_semantics
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const row of rows) {
      statement.run(
        row.requestId,
        row.providerId,
        row.appType,
        row.model,
        row.inputTokens,
        row.outputTokens,
        row.cacheReadTokens ?? 0,
        row.cacheCreationTokens ?? 0,
        row.sessionId,
        row.createdAt,
        row.latencyMs ?? 0,
        row.durationMs ?? 0,
        row.inputTokenSemantics ?? 2,
      )
    }
  } finally {
    db.close()
  }
}

async function tempDbPath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cc-switch-'))
  cleanup.push(async () => { await rm(root, { recursive: true, force: true }) })
  return join(root, 'cc-switch.db')
}

describe('CcSwitchCollector', () => {
  it('maps CC Switch app types, tokens, timestamps, and deduplicates sessions', async () => {
    const dbPath = await tempDbPath()
    const secondsTimestamp = 1_700_000_000 // 2023-11-14T22:13:20.000Z
    const msTimestamp = 1_730_000_000_000 // 2024-10-27T03:33:20.000Z
    insertRows(dbPath, [
      {
        requestId: 'req-agy',
        providerId: 'google',
        appType: 'agy',
        model: 'gemini-2.5-pro',
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 20,
        cacheCreationTokens: 10,
        sessionId: 'agy-session',
        createdAt: secondsTimestamp,
        inputTokenSemantics: 1,
        durationMs: 1200,
      },
      {
        requestId: 'req-workbuddy',
        providerId: 'deepseek',
        appType: 'workbuddy',
        model: 'deepseek-chat',
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 30,
        cacheCreationTokens: 5,
        sessionId: 'workbuddy-session',
        createdAt: secondsTimestamp,
        inputTokenSemantics: 2,
      },
      {
        requestId: 'req-zcode',
        providerId: 'openai',
        appType: 'zcode',
        model: 'gpt-5',
        inputTokens: 60,
        outputTokens: 10,
        sessionId: null,
        createdAt: msTimestamp,
      },
      {
        requestId: 'req-claude-excluded',
        providerId: 'anthropic',
        appType: 'claude',
        model: 'claude-sonnet-4-5',
        inputTokens: 200,
        outputTokens: 60,
        sessionId: 'claude-excluded',
        createdAt: secondsTimestamp,
      },
      {
        requestId: 'req-claude-kept',
        providerId: 'anthropic',
        appType: 'claude-code',
        model: 'claude-sonnet-4-5',
        inputTokens: 300,
        outputTokens: 70,
        sessionId: 'claude-kept',
        createdAt: secondsTimestamp,
      },
      {
        requestId: 'req-codex-excluded',
        providerId: 'openai',
        appType: 'codex',
        model: 'gpt-5.2-codex',
        inputTokens: 150,
        outputTokens: 30,
        sessionId: 'codex-excluded',
        createdAt: secondsTimestamp,
      },
      {
        requestId: 'req-dsh-skipped',
        providerId: 'deepseek',
        appType: 'dsh',
        model: 'deepseek-chat',
        inputTokens: 500,
        outputTokens: 100,
        sessionId: 'dsh-session',
        createdAt: secondsTimestamp,
      },
    ], true)

    const collector = new CcSwitchCollector({ ccSwitchDbPath: dbPath })
    const result = await collector.collect({
      excludeSessionIdsBySource: {
        'claude-cli': new Set(['claude-excluded']),
        'codex-cli': new Set(['codex-excluded']),
      },
    })

    expect([...result.availableSources].sort()).toEqual([
      'agy', 'claude-cli', 'codex-cli', 'workbuddy', 'zcode',
    ])
    const ids = result.sessions.map(session => session.sessionId)
    expect(ids).toHaveLength(4)
    expect(ids).toContain('agy-session')
    expect(ids).toContain('claude-kept')
    expect(ids).toContain('workbuddy-session')
    expect(ids.some(id => /^cc-switch-zcode-/u.test(id))).toBe(true)

    const agy = result.sessions.find(session => session.sessionId === 'agy-session')
    expect(agy?.source).toBe('agy')
    expect(agy?.canOpenInDsh).toBe(false)
    expect(agy?.events).toHaveLength(1)
    expect(agy?.events[0]).toMatchObject({
      timestampMs: secondsTimestamp * 1000,
      model: 'gemini-2.5-pro',
      provider: 'google',
      durationMs: 1200,
      tokens: {
        uncachedInputTokens: 70,
        cacheReadTokens: 20,
        cacheWriteTokens: 10,
        outputTokens: 50,
        reasoningTokens: 0,
        totalTokens: 150,
      },
    })

    const workbuddy = result.sessions.find(session => session.sessionId === 'workbuddy-session')
    expect(workbuddy?.source).toBe('workbuddy')
    expect(workbuddy?.events[0]?.tokens).toMatchObject({
      uncachedInputTokens: 100,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
      outputTokens: 40,
      totalTokens: 175,
    })

    const zcode = result.sessions.find(session => session.source === 'zcode')
    expect(zcode?.sessionId).toMatch(/^cc-switch-zcode-\d{4}-\d{2}-\d{2}$/u)
    expect(zcode?.events[0]).toMatchObject({
      timestampMs: msTimestamp,
      model: 'gpt-5',
      provider: 'openai',
      tokens: { uncachedInputTokens: 60, outputTokens: 10, totalTokens: 70 },
    })

    const claudeKept = result.sessions.find(session => session.sessionId === 'claude-kept')
    expect(claudeKept?.source).toBe('claude-cli')
    expect(result.sessions.some(session => session.source === 'dsh')).toBe(false)
    expect(result.sessions.some(session => session.sessionId === 'claude-excluded')).toBe(false)
    expect(result.sessions.some(session => session.sessionId === 'codex-excluded')).toBe(false)
  })

  it('caches database snapshots until the file size or mtime changes', async () => {
    const dbPath = await tempDbPath()
    const timestamp = 1_700_000_000_000
    insertRows(dbPath, [{
      requestId: 'req-1',
      providerId: 'google',
      appType: 'agy',
      model: 'gemini-2.5-pro',
      inputTokens: 10,
      outputTokens: 5,
      sessionId: 'agy-1',
      createdAt: timestamp,
    }], true)

    const collector = new CcSwitchCollector({ ccSwitchDbPath: dbPath })
    const first = await collector.collect()
    expect(first.sessions).toHaveLength(1)
    expect(collector.parseStats()).toEqual({ dbReads: 1, cacheHits: 0, cached: true })

    const second = await collector.collect()
    expect(second.sessions).toHaveLength(1)
    expect(collector.parseStats()).toEqual({ dbReads: 1, cacheHits: 1, cached: true })

    insertRows(dbPath, [{
      requestId: 'req-2',
      providerId: 'google',
      appType: 'agy',
      model: 'gemini-2.5-pro',
      inputTokens: 20,
      outputTokens: 8,
      sessionId: 'agy-2',
      createdAt: timestamp,
    }])

    const third = await collector.collect()
    expect(third.sessions).toHaveLength(2)
    expect(collector.parseStats()).toEqual({ dbReads: 2, cacheHits: 1, cached: true })
  })

  it('returns an empty result when the database file does not exist', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cc-switch-missing-'))
    cleanup.push(async () => { await rm(root, { recursive: true, force: true }) })
    const collector = new CcSwitchCollector({ ccSwitchDbPath: join(root, 'missing.db') })
    const result = await collector.collect()
    expect(result.sessions).toEqual([])
    expect(result.availableSources.size).toBe(0)
    expect(collector.parseStats().dbReads).toBe(0)
  })
})
