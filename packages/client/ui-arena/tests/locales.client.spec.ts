/** Every shipped dictionary carries exactly the Arena key set with non-empty text and matching placeholders. */

import { describe, expect, it } from 'vitest'
import { de, en, es, fr, ja, NS, pt, ru, zh, type ArenaKey } from '../src/client/locales.ts'

const KEYS: readonly ArenaKey[] = [
  'title', 'tab.title', 'guide.title', 'guide.description',
  'refresh', 'loading', 'loadFailed', 'actionFailed', 'empty',
  'launcher.title', 'prompt', 'promptPlaceholder', 'verifyCommand', 'verifyCommandPlaceholder',
  'contestants', 'contestantsHint',
  'harness.antigravity', 'harness.codex', 'harness.claude', 'harness.dsh',
  'start', 'starting',
  'status.running', 'status.reviewing', 'status.completed',
  'baseCommit', 'verify.pending', 'verify.pass', 'verify.fail',
  'model', 'session', 'lane', 'winner', 'focus', 'showAll',
  'pickWinner', 'picking', 'picked',
  'mergeStrategy', 'mergeStrategy.squash', 'mergeStrategy.apply-staged',
  'commitMessage', 'commitMessagePlaceholder', 'cleanupLosers',
  'judge.title', 'judge.harness', 'judge.model', 'judge.modelPlaceholder',
  'judge.criteria', 'judge.criteriaPlaceholder', 'judge.action', 'judge.running', 'judge.started',
]

const DICTIONARIES: readonly [string, Record<ArenaKey, string>][] = [
  ['en', en], ['zh', zh], ['ja', ja], ['es', es], ['fr', fr], ['de', de], ['ru', ru], ['pt', pt],
]

function tokens(text: string): string[] {
  return (text.match(/\{\w+\}/gu) ?? []).sort()
}

describe('arena dictionaries', () => {
  it('uses the declared locale namespace', () => {
    expect(NS).toBe('arena')
  })

  it.each(DICTIONARIES)('carries exactly the declared keys with non-empty text: %s', (_language, dictionary) => {
    expect(Object.keys(dictionary).sort()).toEqual([...KEYS].sort())
    for (const key of KEYS) expect(dictionary[key].length).toBeGreaterThan(0)
  })

  it.each(DICTIONARIES)('keeps the English placeholder tokens in every message: %s', (_language, dictionary) => {
    for (const key of KEYS) expect(tokens(dictionary[key]), key).toEqual(tokens(en[key]))
  })
})
