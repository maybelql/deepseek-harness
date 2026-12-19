/** Every shipped dictionary carries exactly the section's key set with non-empty text, including the permission-mode labels. */

import { describe, expect, it } from 'vitest'
import { en, ja, es, fr, de, ru, pt, zh, type HarnessHubKey } from '../src/client/locales.ts'

const KEYS: readonly HarnessHubKey[] = [
  'nav', 'sectionIntro',
  'refreshAll', 'refresh', 'selfCheck',
  'loading', 'noHarnesses', 'actionFailed',
  'statusReady', 'statusUnsigned', 'statusOff',
  'executable', 'version', 'unknownVersion',
  'notInstalled', 'installHint', 'installFailed',
  'installNow', 'installing', 'provisionProgress',
  'signedIn', 'signedOut', 'authUnknown',
  'loginCliLogin', 'loginApiKey', 'loginReuseDesktop',
  'signIn', 'signingIn', 'loginUrl', 'loginCode', 'loginDone',
  'quota',
  'models', 'noModels', 'defaultModel',
  'probeNotes',
  'selfCheckOk', 'selfCheckFailed',
  'defaultPermission', 'useDefault',
  'setPath', 'savePath', 'cancel', 'clearPath', 'pathPlaceholder',
  'modeSupervised', 'modeAcceptEdits', 'modePlan', 'modeFullAuto', 'modeReadOnly',
]
const MODE_KEYS: readonly HarnessHubKey[] = [
  'modeSupervised', 'modeAcceptEdits', 'modePlan', 'modeFullAuto', 'modeReadOnly',
]
const DICTIONARIES: readonly [string, Record<HarnessHubKey, string>][] = [
  ['en', en], ['zh', zh], ['ja', ja], ['es', es], ['fr', fr], ['de', de], ['ru', ru], ['pt', pt],
]

describe('harness hub dictionaries', () => {
  it.each(DICTIONARIES)('carries exactly the declared keys with non-empty text: %s', (_language, dictionary) => {
    expect(Object.keys(dictionary).sort()).toEqual([...KEYS].sort())
    for (const key of KEYS) expect(dictionary[key].length).toBeGreaterThan(0)
  })

  it('carries the five permission-mode labels in every dictionary', () => {
    for (const [, dictionary] of DICTIONARIES) {
      for (const key of MODE_KEYS) expect(dictionary[key].length).toBeGreaterThan(0)
    }
  })
})
