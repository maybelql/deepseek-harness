/** Portable Context Handoff packing: anchors, workspace facts, recent budget, folding, and delta coverage. */
import { expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  buildPortableHandoff, collectHandoffEntries, estimateTokens, parseStatusFiles,
  type HandoffEntry, type WorkspaceFacts,
} from '../src/handoff.ts'

const workspace: WorkspaceFacts = {
  branch: 'feature/handoff',
  baseCommit: 'abc1234',
  status: [' M src/a.ts', '?? tests/new.spec.ts'],
  diffStat: ' src/a.ts | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)',
  changedFiles: ['src/a.ts', 'tests/new.spec.ts'],
}

it('builds a handoff digest with anchor, workspace facts, recent turns, provider tags, and untruncated instruction', () => {
  const entries: HandoffEntry[] = [
    { turn: 1, role: 'user', text: 'Build the unified harness driver' },
    { turn: 1, role: 'assistant', provider: 'harness:antigravity', text: 'Architecture ready.' },
    { turn: 2, role: 'user', text: 'Implement it in Codex' },
    { turn: 2, role: 'assistant', provider: 'harness:codex', text: 'Implementation landed.' },
  ]
  const instruction = 'Now add thorough unit tests for every adapter and never truncate this sentence.'
  const handoff = buildPortableHandoff({
    fromHarnessId: 'antigravity',
    toHarnessId: 'codex',
    entries,
    currentPrompt: instruction,
    workspaceFacts: workspace,
    budgetTokens: 20_000,
    coveredFromSeq: SessionSeq(0),
    coveredThroughSeq: SessionSeq(42),
  })
  expect(handoff.summaryDigest).toContain('# Portable Context Handoff')
  expect(handoff.summaryDigest).toContain('From: antigravity')
  expect(handoff.summaryDigest).toContain('To: codex')
  expect(handoff.summaryDigest).toContain('Covered DSH seq: 0..42')
  expect(handoff.summaryDigest).toContain('## Initial request\nBuild the unified harness driver')
  expect(handoff.summaryDigest).toContain('Branch: feature/handoff')
  expect(handoff.summaryDigest).toContain('git status --short')
  expect(handoff.summaryDigest).toContain('src/a.ts')
  expect(handoff.summaryDigest).toContain('git diff --stat')
  expect(handoff.summaryDigest).toContain('Assistant (@harness:antigravity): Architecture ready.')
  expect(handoff.summaryDigest).toContain('Assistant (@harness:codex): Implementation landed.')
  expect(handoff.summaryDigest.endsWith(`## Current instruction\n${instruction}`)).toBe(true)
  expect(handoff.changedFiles).toEqual(['src/a.ts', 'tests/new.spec.ts'])
  expect(handoff.estimatedTokens).toBe(estimateTokens(handoff.summaryDigest))
  expect(handoff.hadToFold).toBe(false)
})

it('folds older turns under a tight budget while preserving the anchor and current instruction', () => {
  const entries: HandoffEntry[] = []
  for (let turn = 1; turn <= 12; turn += 1) {
    entries.push({ turn, role: 'user', text: `User turn ${String(turn)} ${'detail '.repeat(30)}` })
    entries.push({ turn, role: 'assistant', provider: 'harness:antigravity', text: `Assistant turn ${String(turn)} ${'reply '.repeat(30)}` })
  }
  const instruction = 'Current instruction that must remain verbatim even under extreme budget pressure.'
  const handoff = buildPortableHandoff({
    fromHarnessId: 'antigravity',
    toHarnessId: 'claude',
    entries,
    currentPrompt: instruction,
    workspaceFacts: workspace,
    budgetTokens: 700,
    coveredFromSeq: SessionSeq(0),
    coveredThroughSeq: SessionSeq(100),
  })
  expect(handoff.hadToFold).toBe(true)
  expect(handoff.foldedTurnCount).toBeGreaterThan(0)
  expect(handoff.summaryDigest).toContain('## Earlier turns')
  expect(handoff.summaryDigest).toContain('collab_read_session_history')
  expect(handoff.summaryDigest).toContain('## Initial request')
  expect(handoff.summaryDigest).toContain('User turn 1')
  expect(handoff.summaryDigest).toContain('Turn 12')
  expect(handoff.summaryDigest.endsWith(`## Current instruction\n${instruction}`)).toBe(true)
})

it('marks a delta range when coveredFromSeq is after the first event', () => {
  const handoff = buildPortableHandoff({
    fromHarnessId: 'codex',
    toHarnessId: 'antigravity',
    entries: [{ turn: 2, role: 'user', text: 'delta turn' }],
    currentPrompt: 'continue',
    budgetTokens: 4_000,
    coveredFromSeq: SessionSeq(10),
    coveredThroughSeq: SessionSeq(20),
  })
  expect(handoff.summaryDigest).toContain('Mode: delta handoff after event 9')
  expect(handoff.coveredFromSeq).toBe(SessionSeq(10))
  expect(handoff.coveredThroughSeq).toBe(SessionSeq(20))
  expect(handoff.hadToFold).toBe(false)
})

it('parses git status --short paths including renames and quoted paths', () => {
  expect(parseStatusFiles([
    ' M src/a.ts',
    'R  src/old.ts -> src/new.ts',
    '?? "dir/sp ace.txt"',
    '',
  ])).toEqual(['src/a.ts', 'src/new.ts', 'dir/sp ace.txt'])
})

it('collects user, assistant, and tool result entries from committed session events', () => {
  const events: SessionEvent[] = [
    {
      type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 },
    },
    {
      type: 'user/message', seq: SessionSeq(1), time: 2, surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' } }),
    },
    {
      type: 'assistant/message', seq: SessionSeq(2), time: 3, surfaceOp: 'append',
      data: {
        turn: 1, step: 1,
        message: createAssistantMessage({ content: [{ type: 'text', text: 'first reply' }], source: { provider: 'harness:antigravity', model: 'default' } }),
        stream: [],
      },
    },
    {
      type: 'tool/call', seq: SessionSeq(3), time: 4,
      data: { turn: 1, step: 1, callId: brandString<ToolCallId>('call-1'), name: 'Bash', arguments: '{}' },
    },
    {
      type: 'turn/end', seq: SessionSeq(4), time: 5, data: { turn: 1, reason: { kind: 'completed' } },
    },
  ]
  const entries = collectHandoffEntries(events, SessionSeq(0), SessionSeq(4))
  expect(entries.map(entry => [entry.turn, entry.role, entry.text])).toEqual([
    [1, 'user', 'first prompt'],
    [1, 'assistant', 'first reply'],
  ])
  expect(entries[1]?.provider).toBe('harness:antigravity')
})
