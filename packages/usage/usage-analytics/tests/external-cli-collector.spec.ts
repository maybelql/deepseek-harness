import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExternalCliCollector } from '../src/collectors/external-cli-collector.ts'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-usage-cli-'))
  roots.push(root)
  return root
}

async function writeLines(path: string, lines: readonly string[]): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8')
}

function jsonLine(value: Record<string, unknown>): string {
  return JSON.stringify(value)
}

function claudeFixtureLines(sessionId = 'claude-sess-1'): string[] {
  const lines: string[] = [
    jsonLine({
      type: 'user',
      sessionId: 'claude-sess-1',
      cwd: '/repo/a',
      timestamp: '2025-01-02T03:04:05.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Fix the login bug' }] },
    }),
    jsonLine({
      type: 'assistant',
      sessionId: 'claude-sess-1',
      cwd: '/repo/a',
      timestamp: '2025-01-02T03:04:06.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 40, cache_creation_input_tokens: 20 },
      },
    }),
    '{ malformed json line',
    jsonLine({
      type: 'assistant',
      sessionId: 'claude-sess-1',
      cwd: '/repo/a',
      timestamp: '2025-01-02T03:04:07.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 50, cache_creation_input_tokens: 20 },
      },
    }),
    jsonLine({
      type: 'assistant',
      sessionId: 'claude-sess-1',
      cwd: '/repo/a',
      timestamp: '2025-01-02T03:04:08.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 100, output_tokens: 15, cache_read_input_tokens: 99, cache_creation_input_tokens: 20 },
      },
    }),
    jsonLine({
      type: 'assistant',
      sessionId: 'claude-sess-1',
      cwd: '/repo/a',
      timestamp: '2025-01-02T03:04:09.000Z',
      message: {
        id: 'msg_2',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 200, output_tokens: 30, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
      },
    }),
    jsonLine({
      type: 'assistant',
      sessionId: 'claude-sess-1',
      cwd: '/repo/a',
      timestamp: '2025-01-02T03:04:10.000Z',
      message: {
        id: 'msg_bad',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 'not-a-number', output_tokens: 5 },
      },
    }),
  ]
  return lines.map(line => line.replaceAll('claude-sess-1', sessionId))
}

function codexFixtureLines(): string[] {
  return [
    jsonLine({
      timestamp: '2025-02-03T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'codex-sess-1', cwd: '/repo/b', timestamp: '2025-02-03T00:00:00.000Z' },
    }),
    jsonLine({
      timestamp: '2025-02-03T00:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Refactor parser' },
    }),
    jsonLine({
      timestamp: '2025-02-03T00:00:02.000Z',
      type: 'turn_context',
      payload: { model: 'gpt-5.2-codex', cwd: '/repo/b' },
    }),
    jsonLine({
      timestamp: '2025-02-03T00:00:03.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 40,
            output_tokens: 20,
            reasoning_output_tokens: 5,
            total_tokens: 120,
          },
        },
      },
    }),
    'not json at all',
    jsonLine({
      timestamp: '2025-02-03T00:00:04.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 40,
            output_tokens: 20,
            reasoning_output_tokens: 5,
            total_tokens: 120,
          },
        },
      },
    }),
    jsonLine({
      timestamp: '2025-02-03T00:00:05.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 150,
            cached_input_tokens: 60,
            output_tokens: 35,
            reasoning_output_tokens: 8,
            total_tokens: 185,
          },
        },
      },
    }),
    jsonLine({
      timestamp: '2025-02-03T00:00:06.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 10,
            cached_input_tokens: 4,
            output_tokens: 6,
            reasoning_output_tokens: 1,
            total_tokens: 16,
          },
        },
      },
    }),
  ]
}

describe('ExternalCliCollector', () => {
  it('parses Claude JSONL, deduplicates message snapshots, and caches unchanged files', async () => {
    const root = await tempRoot()
    const claudeProjects = join(root, 'claude', 'projects')
    const codexSessions = join(root, 'codex', 'sessions')
    const file = join(claudeProjects, 'project-a', 'claude-sess-1.jsonl')
    await writeLines(file, claudeFixtureLines())

    const collector = new ExternalCliCollector({ claudeProjectsDir: claudeProjects, codexSessionsDir: codexSessions })
    const first = await collector.collect()
    expect(first.claudeAvailable).toBe(true)
    expect(first.codexAvailable).toBe(false)
    expect(first.sessions).toHaveLength(1)
    const session = first.sessions[0]
    expect(session).toMatchObject({
      sessionId: 'claude-sess-1',
      source: 'claude-cli',
      title: 'Fix the login bug',
      workspace: '/repo/a',
      canOpenInDsh: false,
    })
    expect(session?.events).toHaveLength(2)
    expect(session?.events[0]).toMatchObject({
      timestampMs: Date.parse('2025-01-02T03:04:07.000Z'),
      model: 'claude-sonnet-4-5-20250929',
      provider: 'anthropic',
      turn: 1,
      step: 1,
      tokens: {
        uncachedInputTokens: 100,
        cacheReadTokens: 50,
        cacheWriteTokens: 20,
        outputTokens: 25,
        reasoningTokens: 0,
        totalTokens: 195,
      },
    })
    expect(session?.events[1]?.tokens).toMatchObject({
      uncachedInputTokens: 200,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      outputTokens: 30,
      totalTokens: 330,
    })
    expect(session?.createdAt).toBe(Date.parse('2025-01-02T03:04:05.000Z'))
    expect(session?.updatedAt).toBe(Date.parse('2025-01-02T03:04:09.000Z'))

    expect(collector.parseStats()).toEqual({ parsedFiles: 1, cacheHits: 0, cachedFiles: 1 })
    const second = await collector.collect()
    expect(second.sessions).toHaveLength(1)
    expect(collector.parseStats()).toEqual({ parsedFiles: 1, cacheHits: 1, cachedFiles: 1 })

    await appendFile(file, `${jsonLine({
      type: 'assistant',
      sessionId: 'claude-sess-1',
      timestamp: '2025-01-02T03:04:11.000Z',
      message: {
        id: 'msg_3',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 5, output_tokens: 5 },
      },
    })}\n`, 'utf8')
    const third = await collector.collect()
    expect(third.sessions[0]?.events).toHaveLength(3)
    expect(collector.parseStats()).toEqual({ parsedFiles: 2, cacheHits: 1, cachedFiles: 1 })
  })

  it('excludes Claude sessions bound to DSH', async () => {
    const root = await tempRoot()
    const claudeProjects = join(root, 'claude', 'projects')
    const codexSessions = join(root, 'codex', 'sessions')
    await writeLines(join(claudeProjects, 'p', 'claude-sess-1.jsonl'), claudeFixtureLines())
    await writeLines(join(claudeProjects, 'p', 'claude-sess-2.jsonl'), claudeFixtureLines('claude-sess-2'))
    const collector = new ExternalCliCollector({ claudeProjectsDir: claudeProjects, codexSessionsDir: codexSessions })
    const result = await collector.collect({
      excludeClaudeSessionIds: new Set(['claude-sess-1']),
      excludeCodexSessionIds: new Set(),
    })
    expect(result.sessions.map(session => session.sessionId)).toEqual(['claude-sess-2'])
  })

  it('parses Codex JSONL deltas, subtracts cached input, and falls back to last_token_usage', async () => {
    const root = await tempRoot()
    const claudeProjects = join(root, 'claude', 'projects')
    const codexSessions = join(root, 'codex', 'sessions')
    const file = join(codexSessions, '2025', '01', '02', 'rollout-codex-sess-1.jsonl')
    await writeLines(file, codexFixtureLines())

    const collector = new ExternalCliCollector({ claudeProjectsDir: claudeProjects, codexSessionsDir: codexSessions })
    const result = await collector.collect()
    expect(result.codexAvailable).toBe(true)
    expect(result.claudeAvailable).toBe(false)
    expect(result.sessions).toHaveLength(1)
    const session = result.sessions[0]
    expect(session).toMatchObject({
      sessionId: 'codex-sess-1',
      source: 'codex-cli',
      title: 'Refactor parser',
      workspace: '/repo/b',
      canOpenInDsh: false,
    })
    expect(session?.events).toHaveLength(3)
    expect(session?.events.map(event => event.tokens)).toEqual([
      {
        uncachedInputTokens: 60,
        cacheReadTokens: 40,
        cacheWriteTokens: 0,
        outputTokens: 20,
        reasoningTokens: 5,
        totalTokens: 120,
      },
      {
        uncachedInputTokens: 30,
        cacheReadTokens: 20,
        cacheWriteTokens: 0,
        outputTokens: 15,
        reasoningTokens: 3,
        totalTokens: 65,
      },
      {
        uncachedInputTokens: 6,
        cacheReadTokens: 4,
        cacheWriteTokens: 0,
        outputTokens: 6,
        reasoningTokens: 1,
        totalTokens: 16,
      },
    ])
    expect(session?.events.every(event => event.model === 'gpt-5.2-codex')).toBe(true)
    expect(session?.events.every(event => event.provider === 'openai')).toBe(true)
    expect(session?.events.map(event => event.step)).toEqual([1, 2, 3])

    const excluded = await collector.collect({
      excludeCodexSessionIds: new Set(['codex-sess-1']),
      excludeClaudeSessionIds: new Set(),
    })
    expect(excluded.sessions).toEqual([])
  })

  it('returns unavailable flags and no sessions when both log roots are missing', async () => {
    const root = await tempRoot()
    const collector = new ExternalCliCollector({
      claudeProjectsDir: join(root, 'missing-claude'),
      codexSessionsDir: join(root, 'missing-codex'),
    })
    const result = await collector.collect()
    expect(result).toEqual({ sessions: [], claudeAvailable: false, codexAvailable: false })
    expect(collector.parseStats()).toEqual({ parsedFiles: 0, cacheHits: 0, cachedFiles: 0 })
  })
})
