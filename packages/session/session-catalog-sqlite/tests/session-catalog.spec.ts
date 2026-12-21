import { existsSync } from 'node:fs'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { GoalBudgetGuardError, SessionCatalogSqliteService } from '../src/index.ts'
import type { CatalogSessionRecord, GoalBudgetRecord } from '../src/types.ts'

interface ActiveService {
  ctx: Context
  service: SessionCatalogSqliteService
}

const activeServices: ActiveService[] = []
const temporaryDirectories: string[] = []

afterEach(async () => {
  for (const entry of activeServices.splice(0)) {
    entry.service.dispose()
    await entry.ctx.fiber.dispose()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function createService(): Promise<{ dir: string; service: SessionCatalogSqliteService }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-session-catalog-'))
  temporaryDirectories.push(dir)
  const ctx = new Context()
  const service = new SessionCatalogSqliteService(ctx, { dataDir: dir, enabled: true })
  activeServices.push({ ctx, service })
  return { dir, service }
}

function jsonl(lines: readonly unknown[]): string {
  return `${lines.map(line => JSON.stringify(line)).join('\n')}\n`
}

function sessionRecord(id: string, recencyAtMs: number, extra: Partial<CatalogSessionRecord> = {}): CatalogSessionRecord {
  return {
    id,
    title: `Session ${id}`,
    preview: 'hello',
    cwd: '/workspace',
    archived: false,
    pinned: false,
    tokensUsed: 0,
    createdAtMs: recencyAtMs,
    updatedAtMs: recencyAtMs,
    recencyAtMs,
    ...extra,
  }
}

describe('split-domain SQLite catalog', () => {
  it('creates catalog.sqlite and history-projection.sqlite as separate WAL databases', async () => {
    const { dir, service } = await createService()
    const catalogPath = join(dir, 'catalog.sqlite')
    const historyPath = join(dir, 'history-projection.sqlite')
    expect(existsSync(catalogPath)).toBe(true)
    expect(existsSync(historyPath)).toBe(true)
    service.dispose()

    const catalogDb = new DatabaseSync(catalogPath)
    try {
      const names = (catalogDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
        .map(row => row.name)
      expect(names).toEqual(expect.arrayContaining([
        'sessions', 'session_spawn_edges', 'session_read_receipts', 'queued_items', 'queued_revisions', 'goal_budgets',
      ]))
      expect(names).not.toContain('session_turns')
      const mode = catalogDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
      expect(mode.journal_mode.toLowerCase()).toBe('wal')
    } finally {
      catalogDb.close()
    }

    const historyDb = new DatabaseSync(historyPath)
    try {
      const names = (historyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
        .map(row => row.name)
      expect(names).toEqual(expect.arrayContaining(['projection_cursors', 'session_turns', 'session_items']))
      expect(names).not.toContain('sessions')
      const mode = historyDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
      expect(mode.journal_mode.toLowerCase()).toBe('wal')
    } finally {
      historyDb.close()
    }
  })

  it('lists visible sessions by recency and keeps spawn edges and read receipts in sync', async () => {
    const { service } = await createService()
    service.upsertSession(sessionRecord('older', 100))
    service.upsertSession(sessionRecord('newer', 200, {
      parentSessionId: 'older',
      sectionId: 'section-1',
      firstUnreadTurn: 'turn-3',
      pinned: true,
    }))
    service.upsertSession(sessionRecord('empty-preview', 300, { preview: '' }))
    service.upsertSession(sessionRecord('archived', 400, { archived: true }))

    const visible = service.listCatalog({})
    expect(visible.sessions.map(session => session.id)).toEqual(['newer', 'older'])
    expect(visible.sessions[0]).toMatchObject({
      id: 'newer',
      pinned: true,
      sectionId: 'section-1',
      parentSessionId: 'older',
      firstUnreadTurn: 'turn-3',
    })
    expect(service.listCatalog({ includeEmptyPreview: true }).sessions.map(session => session.id))
      .toEqual(['empty-preview', 'newer', 'older'])
    expect(service.listCatalog({ archived: true }).sessions.map(session => session.id)).toEqual(['archived'])
    expect(service.listCatalog({ sectionId: 'section-1' }).sessions.map(session => session.id)).toEqual(['newer'])
    expect(service.listCatalog({ parentSessionId: 'older' }).sessions.map(session => session.id)).toEqual(['newer'])

    const firstPage = service.listCatalog({ limit: 1 })
    expect(firstPage.sessions.map(session => session.id)).toEqual(['newer'])
    expect(firstPage.nextCursor).toBeDefined()
    const secondPage = service.listCatalog({ limit: 1, ...(firstPage.nextCursor === undefined ? {} : { cursor: firstPage.nextCursor }) })
    expect(secondPage.sessions.map(session => session.id)).toEqual(['older'])
    expect(secondPage.nextCursor).toBeUndefined()
  })

  it('tails only appended JSONL delta bytes and preserves exact turn and item ordinals', async () => {
    const { dir, service } = await createService()
    const jsonlPath = join(dir, 'session.jsonl')
    const firstBatch = [
      { type: 'turn', turnId: 'turn-1', status: 'completed', startedAtMs: 1000, completedAtMs: 1100 },
      { type: 'item', turnId: 'turn-1', itemId: 'item-1', itemType: 'message', payload: { text: 'hello' }, createdAtMs: 1050 },
      { type: 'turn', turnId: 'turn-2', status: 'inProgress', startedAtMs: 1200 },
    ]
    const firstText = jsonl(firstBatch)
    await writeFile(jsonlPath, firstText)
    const firstBytes = Buffer.byteLength(firstText, 'utf8')
    const first = service.syncJsonl({ sessionId: 'session-1', jsonlPath })
    expect(first).toMatchObject({
      sessionId: 'session-1',
      bytesRead: firstBytes,
      pendingTrailingBytes: 0,
      linesProcessed: 3,
      turnsUpserted: 2,
      itemsUpserted: 1,
      nextByteOffset: firstBytes,
      nextOrdinal: 2,
    })
    expect(service.listTurns({ sessionId: 'session-1', direction: 'forward' }).turns.map(turn => [
      turn.turnId, turn.ordinal, turn.status, turn.itemCount,
    ])).toEqual([
      ['turn-1', 0, 'completed', 1],
      ['turn-2', 1, 'inProgress', 0],
    ])

    const secondBatch = [
      { type: 'item', turnId: 'turn-2', itemId: 'item-2', itemType: 'tool', payloadJson: '{"tool":"x"}', createdAtMs: 1250 },
      { type: 'turn', turnId: 'turn-3', status: 'interrupted', startedAtMs: 1300, completedAtMs: 1400 },
    ]
    const secondText = jsonl(secondBatch)
    await appendFile(jsonlPath, secondText)
    const secondBytes = Buffer.byteLength(secondText, 'utf8')
    const second = service.syncJsonl({ sessionId: 'session-1', jsonlPath })
    expect(second).toMatchObject({
      bytesRead: secondBytes,
      pendingTrailingBytes: 0,
      linesProcessed: 2,
      turnsUpserted: 1,
      itemsUpserted: 1,
      nextByteOffset: firstBytes + secondBytes,
      nextOrdinal: 3,
    })
    expect(service.listTurns({ sessionId: 'session-1', direction: 'forward' }).turns.map(turn => [
      turn.turnId, turn.ordinal, turn.status, turn.itemCount,
    ])).toEqual([
      ['turn-1', 0, 'completed', 1],
      ['turn-2', 1, 'inProgress', 1],
      ['turn-3', 2, 'interrupted', 0],
    ])

    const history = new DatabaseSync(join(dir, 'history-projection.sqlite'))
    try {
      const items = history.prepare(
        'SELECT item_id, ordinal, item_type, payload_json FROM session_items WHERE session_id = ? ORDER BY turn_id, ordinal',
      ).all('session-1') as Array<{ item_id: string; ordinal: number; item_type: string; payload_json: string }>
      expect(items).toEqual([
        { item_id: 'item-1', ordinal: 0, item_type: 'message', payload_json: '{"text":"hello"}' },
        { item_id: 'item-2', ordinal: 0, item_type: 'tool', payload_json: '{"tool":"x"}' },
      ])
      const cursor = history.prepare(
        'SELECT next_byte_offset, next_ordinal FROM projection_cursors WHERE session_id = ?',
      ).get('session-1') as { next_byte_offset: number; next_ordinal: number }
      expect(cursor).toEqual({ next_byte_offset: firstBytes + secondBytes, next_ordinal: 3 })
    } finally {
      history.close()
    }
  })

  it('leaves an unterminated trailing JSONL line pending until its newline arrives', async () => {
    const { dir, service } = await createService()
    const jsonlPath = join(dir, 'partial.jsonl')
    const completeLine = `${JSON.stringify({ type: 'turn', turnId: 'turn-1', status: 'inProgress', startedAtMs: 1000 })}\n`
    const pendingLine = '{"type":"item","turnId":"turn-1","itemId":"item-1","itemType":"message"'
    const remainder = ',"payload":{"text":"late"},"createdAtMs":2000}\n'
    await writeFile(jsonlPath, completeLine + pendingLine)
    const completeBytes = Buffer.byteLength(completeLine, 'utf8')
    const pendingBytes = Buffer.byteLength(pendingLine, 'utf8')

    const first = service.syncJsonl({ sessionId: 'session-partial', jsonlPath })
    expect(first).toMatchObject({
      bytesRead: completeBytes,
      pendingTrailingBytes: pendingBytes,
      linesProcessed: 1,
      nextByteOffset: completeBytes,
      nextOrdinal: 1,
    })
    expect(service.listTurns({ sessionId: 'session-partial', direction: 'forward' }).turns[0]?.itemCount).toBe(0)

    await appendFile(jsonlPath, remainder)
    const second = service.syncJsonl({ sessionId: 'session-partial', jsonlPath })
    expect(second).toMatchObject({
      bytesRead: pendingBytes + Buffer.byteLength(remainder, 'utf8'),
      pendingTrailingBytes: 0,
      linesProcessed: 1,
      itemsUpserted: 1,
      nextByteOffset: completeBytes + pendingBytes + Buffer.byteLength(remainder, 'utf8'),
      nextOrdinal: 1,
    })
    const turns = service.listTurns({ sessionId: 'session-partial', direction: 'forward' }).turns
    expect(turns).toHaveLength(1)
    expect(turns[0]?.itemCount).toBe(1)
  })

  it('paginates backwards over turns while re-including the anchor turn', async () => {
    const { dir, service } = await createService()
    const jsonlPath = join(dir, 'turns.jsonl')
    await writeFile(jsonlPath, jsonl([0, 1, 2, 3, 4].map(ordinal => ({
      type: 'turn',
      turnId: `turn-${ordinal}`,
      status: 'completed',
      startedAtMs: 1000 + ordinal,
      completedAtMs: 1001 + ordinal,
    }))))
    service.syncJsonl({ sessionId: 'paged', jsonlPath })

    const pageOne = service.listTurns({ sessionId: 'paged', direction: 'backward', limit: 2 })
    expect(pageOne.turns.map(turn => turn.turnId)).toEqual(['turn-4', 'turn-3'])
    expect(pageOne.hasMore).toBe(true)
    expect(pageOne.nextCursorOrdinal).toBe(3)

    const pageTwo = service.listTurns({
      sessionId: 'paged',
      direction: 'backward',
      cursorOrdinal: pageOne.nextCursorOrdinal,
      limit: 2,
    })
    expect(pageTwo.turns.map(turn => turn.turnId)).toEqual(['turn-3', 'turn-2'])
    expect(pageTwo.hasMore).toBe(true)
    expect(pageTwo.nextCursorOrdinal).toBe(2)

    const pageThree = service.listTurns({
      sessionId: 'paged',
      direction: 'backward',
      cursorOrdinal: pageTwo.nextCursorOrdinal,
      limit: 2,
    })
    expect(pageThree.turns.map(turn => turn.turnId)).toEqual(['turn-2', 'turn-1'])
    expect(pageThree.hasMore).toBe(true)
    expect(pageThree.nextCursorOrdinal).toBe(1)

    const lastPage = service.listTurns({
      sessionId: 'paged',
      direction: 'backward',
      cursorOrdinal: pageThree.nextCursorOrdinal,
      limit: 2,
    })
    expect(lastPage.turns.map(turn => turn.turnId)).toEqual(['turn-1', 'turn-0'])
    expect(lastPage.hasMore).toBe(false)
    expect(lastPage.nextCursorOrdinal).toBeUndefined()

    const forwardOne = service.listTurns({ sessionId: 'paged', direction: 'forward', limit: 2 })
    expect(forwardOne.turns.map(turn => turn.turnId)).toEqual(['turn-0', 'turn-1'])
    expect(forwardOne.nextCursorOrdinal).toBe(1)
    const forwardTwo = service.listTurns({
      sessionId: 'paged',
      direction: 'forward',
      cursorOrdinal: forwardOne.nextCursorOrdinal,
      limit: 2,
    })
    expect(forwardTwo.turns.map(turn => turn.turnId)).toEqual(['turn-2', 'turn-3'])
    expect(forwardTwo.nextCursorOrdinal).toBe(3)
    const forwardLast = service.listTurns({
      sessionId: 'paged',
      direction: 'forward',
      cursorOrdinal: forwardTwo.nextCursorOrdinal,
      limit: 2,
    })
    expect(forwardLast.turns.map(turn => turn.turnId)).toEqual(['turn-4'])
    expect(forwardLast.hasMore).toBe(false)
  })

  it('maintains a global monotonic queue revision through SQLite triggers across enqueue and dequeue', async () => {
    const { service } = await createService()
    expect(service.getQueueRevision('session-a')).toBe(0)
    expect(service.getQueueRevision('never-used')).toBe(0)

    const firstA = service.enqueueMessage({ sessionId: 'session-a', payloadJson: '{"text":"one"}' })
    const secondA = service.enqueueMessage({ sessionId: 'session-a', payloadJson: '{"text":"two"}' })
    const firstB = service.enqueueMessage({ sessionId: 'session-b', payloadJson: '{"text":"three"}' })
    expect(firstA.revision).toBeGreaterThan(0)
    expect(secondA.revision).toBe(firstA.revision + 1)
    expect(firstB.revision).toBe(secondA.revision + 1)
    expect(service.getQueueRevision('session-a')).toBe(secondA.revision)
    expect(service.getQueueRevision('session-b')).toBe(firstB.revision)

    expect(service.dequeueMessage(firstA.id)).toBe(true)
    const afterFirstDequeue = service.getQueueRevision('session-a')
    expect(afterFirstDequeue).toBe(firstB.revision + 1)
    expect(service.dequeueMessage(secondA.id)).toBe(true)
    const afterEmpty = service.getQueueRevision('session-a')
    expect(afterEmpty).toBe(afterFirstDequeue + 1)
    expect(service.dequeueMessage('missing-item')).toBe(false)
    expect(service.getQueueRevision('session-a')).toBe(afterEmpty)

    const firstC = service.enqueueMessage({ sessionId: 'session-c', payloadJson: '{"text":"four"}' })
    expect(firstC.revision).toBe(afterEmpty + 1)
    expect(service.getQueueRevision('session-a')).toBe(afterEmpty)
  })

  it('enforces goal budgets, blocks automatic budget raises, and gates completion on the evaluator', async () => {
    const { service } = await createService()
    const created = service.setGoalBudget({
      sessionId: 'goal-session',
      goalId: 'goal-1',
      objective: 'Ship the catalog',
      status: 'active',
      origin: 'user',
      tokenBudget: 100,
      timeBudgetSec: 60,
    })
    expect(created).toMatchObject({
      sessionId: 'goal-session',
      goalId: 'goal-1',
      status: 'active',
      origin: 'user',
      tokenBudget: 100,
      tokensUsed: 0,
      timeBudgetSec: 60,
      timeUsedSec: 0,
    })
    expect(service.getGoalBudget({ sessionId: 'missing' })).toBeNull()

    expect(() => service.setGoalBudget({
      sessionId: 'goal-session',
      goalId: 'goal-1',
      objective: 'Ship the catalog',
      origin: 'automatic',
      tokenBudget: 101,
    })).toThrow(GoalBudgetGuardError)
    expect(() => service.setGoalBudget({
      sessionId: 'goal-session',
      goalId: 'goal-1',
      objective: 'Ship the catalog',
      origin: 'automatic',
      timeBudgetSec: 61,
    })).toThrow(GoalBudgetGuardError)

    const lowered = service.setGoalBudget({
      sessionId: 'goal-session',
      goalId: 'goal-1',
      objective: 'Ship the catalog',
      origin: 'automatic',
      tokenBudget: 50,
    })
    expect(lowered.tokenBudget).toBe(50)
    expect(lowered.timeBudgetSec).toBe(60)
    expect(lowered.origin).toBe('automatic')
    const equalToUserCeiling = service.setGoalBudget({
      sessionId: 'goal-session',
      goalId: 'goal-1',
      objective: 'Ship the catalog',
      origin: 'automatic',
      tokenBudget: 100,
    })
    expect(equalToUserCeiling.tokenBudget).toBe(100)
    expect(() => service.setGoalBudget({
      sessionId: 'goal-session',
      goalId: 'goal-1',
      objective: 'Ship the catalog',
      origin: 'automatic',
      tokenBudget: 101,
    })).toThrow(GoalBudgetGuardError)

    const narrowed = service.setGoalBudget({
      sessionId: 'goal-session',
      goalId: 'goal-1',
      objective: 'Ship the catalog',
      origin: 'automatic',
      tokenBudget: 50,
    })
    expect(narrowed.tokenBudget).toBe(50)
    const beforeLimit = service.recordGoalUsage({ sessionId: 'goal-session', tokensDelta: 49 })
    expect(beforeLimit.tokensUsed).toBe(49)
    expect(beforeLimit.status).toBe('active')
    const atLimit = service.recordGoalUsage({ sessionId: 'goal-session', tokensDelta: 1 })
    expect(atLimit.tokensUsed).toBe(50)
    expect(atLimit.status).toBe('budget_limited')
    const beyondLimit = service.recordGoalUsage({ sessionId: 'goal-session', tokensUsed: 75 })
    expect(beyondLimit.tokensUsed).toBe(75)
    expect(beyondLimit.status).toBe('budget_limited')

    service.setGoalBudget({
      sessionId: 'time-session',
      goalId: 'goal-time',
      objective: 'Finish in time',
      origin: 'user',
      timeBudgetSec: 10,
    })
    const timedOut = service.recordGoalUsage({ sessionId: 'time-session', timeDeltaSec: 10 })
    expect(timedOut.status).toBe('budget_limited')
    expect(timedOut.timeUsedSec).toBe(10)

    service.setGoalBudget({
      sessionId: 'eval-session',
      goalId: 'goal-eval',
      objective: 'Pass verification',
      origin: 'user',
      tokenBudget: 1000,
    })
    let observed: GoalBudgetRecord | undefined
    const failed = await service.verifyGoalCompletion('eval-session', (goal) => {
      observed = goal
      return { passed: false, reason: 'tests missing', missingCriteria: ['unit tests', 'e2e'] }
    })
    expect(observed?.goalId).toBe('goal-eval')
    expect(failed.status).toBe('active')
    expect(failed.verificationSummary).toContain('tests missing')
    expect(failed.verificationSummary).toContain('unit tests')
    expect(failed.verificationSummary).toContain('e2e')

    const stillActive = await service.verifyGoalCompletion('eval-session', async () => ({
      passed: false,
      reason: 'still missing',
    }))
    expect(stillActive.status).toBe('active')
    expect(stillActive.verificationSummary).toBe('still missing')

    const passed = await service.verifyGoalCompletion('eval-session', async () => ({
      passed: true,
      reason: 'all criteria met',
    }))
    expect(passed.status).toBe('complete')
    expect(passed.verificationSummary).toBe('all criteria met')
  })
})
