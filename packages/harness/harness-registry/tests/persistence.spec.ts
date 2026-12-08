/**
 * Durable override semantics of the harness registry: patches persist through
 * the domain storage service and survive a service restart on the same medium.
 */
import { expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import HarnessRegistry from '../src/index.ts'
import { fakeProbe, harness } from './harness.ts'
import type { HarnessId } from '../src/types.ts'

const id = (name: string): HarnessId => brandString<HarnessId>(name)

it('persists overrides across a service restart on the same storage', async () => {
  const { ctx, registry } = await harness()
  const before = fakeProbe({ id: 'restartable', displayName: 'Before restart' })
  ctx.harnesses.register(before.probe)
  await ctx.harnesses.updateConfig(id('restartable'), { binaryPath: '/persisted/bin', defaultPermissionMode: 'accept-edits' })
  expect(before.calls.lastEnvironment?.overrides).toEqual({ binaryPath: '/persisted/bin', defaultPermissionMode: 'accept-edits' })

  await registry.dispose()
  await ctx.plugin(HarnessRegistry)
  const after = fakeProbe({ id: 'restartable', displayName: 'After restart' })
  ctx.harnesses.register(after.probe)

  const rows = await ctx.harnesses.list()
  expect(rows.map(row => row.displayName)).toEqual(['After restart'])
  expect(after.calls.lastEnvironment?.overrides).toEqual({ binaryPath: '/persisted/bin', defaultPermissionMode: 'accept-edits' })
})

it('keeps a stored field when the patch omits it', async () => {
  const { ctx } = await harness()
  const { probe, calls } = fakeProbe({ id: 'partial-patch' })
  ctx.harnesses.register(probe)
  await ctx.harnesses.updateConfig(id('partial-patch'), { binaryPath: '/bin/keep-me' })
  await ctx.harnesses.updateConfig(id('partial-patch'), { defaultPermissionMode: 'read-only' })
  expect(calls.lastEnvironment?.overrides).toEqual({ binaryPath: '/bin/keep-me', defaultPermissionMode: 'read-only' })
})

it('writes a permission mode as the only stored field and clears it without touching the binary path', async () => {
  const { ctx } = await harness()
  const { probe, calls } = fakeProbe({ id: 'mode-only' })
  ctx.harnesses.register(probe)
  await ctx.harnesses.updateConfig(id('mode-only'), { defaultPermissionMode: 'plan' })
  expect(calls.lastEnvironment?.overrides).toEqual({ defaultPermissionMode: 'plan' })

  await ctx.harnesses.updateConfig(id('mode-only'), { defaultPermissionMode: null })
  expect(calls.lastEnvironment?.overrides).toEqual({})
})

it('drops the stored record once every field is cleared', async () => {
  const { ctx } = await harness()
  const { probe, calls } = fakeProbe({ id: 'clearable' })
  ctx.harnesses.register(probe)
  await ctx.harnesses.updateConfig(id('clearable'), { binaryPath: '/bin/temporary' })
  await ctx.harnesses.updateConfig(id('clearable'), { binaryPath: null })
  expect(calls.lastEnvironment?.overrides).toEqual({})
})
