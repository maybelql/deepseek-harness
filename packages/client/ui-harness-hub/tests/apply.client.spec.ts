/**
 * Registration: the Harnesses row waits for the settings.section declaration
 * and installs only through the `harnesses/list` access gate. Disposing the
 * plugin removes the row, and the host half stays inert.
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { StaticRemoteAccess, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-harness-hub/client'
import { HarnessHubSection } from '../src/client/HarnessHubSection.tsx'
import { apply as hostApply } from '../src/index.ts'

/**
 * The spec's bench: slots, the locale runtime (zh), the `harnesses` Remote
 * namespace, and an always-granted access gate.
 */
async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('zh')
  ctx.provide('locale', locale)
  new TestRemote(ctx, { harnesses: {} })
  new StaticRemoteAccess(ctx)
  return { ctx, slots: ctx.get('slots') as SlotRegistry }
}

/** The root declaration authorizing the settings.section cell. */
function declareRoot(slots: SlotRegistry): () => void {
  return slots.register({
    name: 'root',
    children: {
      'settings.section': { kind: 'list', scope: 'root' },
    },
  } as never, () => null)
}

describe('ui-harness-hub apply', () => {
  it('registers exactly one access-gated Harnesses settings row', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)

    await ctx.plugin({ inject: [...inject], apply }).await()

    const rows = slots.entries('settings.section')
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.component).toBe(HarnessHubSection)
    expect(row.options).toMatchObject({ id: 'harnesses', order: 30 })
    // The nav label is a locale-following thunk; owners resolve it at read time.
    expect(resolveSlotLabel(row.options.label)).toBe('Harnesses')
    // The section takes no injected face yet; the later UI task fills it.
    expect((row.inject as () => Record<string, unknown>)()).toEqual({})
  })

  it('removes the row when the plugin is disposed', async () => {
    const { ctx, slots } = await bench()
    declareRoot(slots)
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    expect(slots.entries('settings.section')).toHaveLength(1)

    await fiber.dispose()

    expect(slots.entries('settings.section')).toHaveLength(0)
  })

  it('registers the row once the settings.section declaration arrives', async () => {
    const { ctx, slots } = await bench()
    await ctx.plugin({ inject: [...inject], apply }).await()
    expect(slots.entries('settings.section')).toHaveLength(0)

    declareRoot(slots)

    await vi.waitFor(() => { expect(slots.entries('settings.section')).toHaveLength(1) })
  })

  it('keeps the host Loader entry inert', () => {
    hostApply()
  })

  it('declares the services it uses', () => {
    expect(inject).toEqual([
      'slots', 'locale', 'remote', 'remote.harnesses', 'remoteAccess',
    ])
  })
})
