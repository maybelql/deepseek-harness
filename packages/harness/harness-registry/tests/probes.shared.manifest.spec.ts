/**
 * The `harnessVersion` manifest-read edge case in its own file: `node:fs` is
 * mocked file-wide, so a manifest whose `version` is empty is skipped in
 * favor of the real manifest one directory up.
 */
import { expect, it, vi } from 'vitest'
import { harnessVersion } from '../src/probes/shared.ts'

vi.mock('node:fs', async (importActual) => {
  const actual = await importActual<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const path = String(args[0])
      // The `../package.json` candidate beside `src/probes/shared.ts` reads as an empty version.
      return path.includes('/src/') || path.includes('\\src\\') ? '{"version":""}' : actual.readFileSync(...args)
    },
  }
})

it('harnessVersion skips a manifest whose version is empty and keeps reading up the tree', () => {
  expect(harnessVersion()).toMatch(/^\d+\.\d+\.\d+/u)
})
