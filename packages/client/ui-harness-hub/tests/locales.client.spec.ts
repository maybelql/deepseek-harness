/** Every shipped dictionary carries exactly the section's key set with non-empty text. */

import { describe, expect, it } from 'vitest'
import { en, ja, es, fr, de, ru, pt, zh, type HarnessHubKey } from '../src/client/locales.ts'

const KEYS: readonly HarnessHubKey[] = ['nav', 'sectionIntro']
const DICTIONARIES: readonly [string, Record<HarnessHubKey, string>][] = [
  ['en', en], ['zh', zh], ['ja', ja], ['es', es], ['fr', fr], ['de', de], ['ru', ru], ['pt', pt],
]

describe('harness hub dictionaries', () => {
  it.each(DICTIONARIES)('carries exactly the declared keys with non-empty text: %s', (_language, dictionary) => {
    expect(Object.keys(dictionary).sort()).toEqual([...KEYS].sort())
    for (const key of KEYS) expect(dictionary[key].length).toBeGreaterThan(0)
  })
})
