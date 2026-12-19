/**
 * Registration: the Harnesses row waits for the settings.section declaration
 * and installs only through the `harnesses/list` access gate. Its inject face
 * hands the section one controller's store and all six actions. Disposing the
 * plugin removes the row, and the host half stays inert.
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { StaticRemoteAccess, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-harness-hub/client'
import type { HarnessHubInjected } from '../src/client/HarnessHubSection.tsx'
import { HarnessHubSection } from '../src/client/HarnessHubSection.tsx'
import { apply as hostApply } from '../src/index.ts'

/** The `harnesses` namespace face this spec scripts; `roster` is mutable per test. */
function harnessesFace() {
  let roster: readonly unknown[] = []
  return {
    setRoster: (rows: readonly unknown[]): void => { roster = rows },
    list: () => Promise.resolve({ ok: true as const, value: roster }),
    refreshAll: () => Promise.resolve({ ok: true as const, value: roster }),
    refresh: (harnessId: string) => Promise.resolve({ ok: true as const, value: { id: harnessId, order: 99 } }),
    updateConfig: (harnessId: string, patch: unknown) => Promise.resolve({ ok: true as const, value: { id: harnessId, patch } }),
    checkConnectivity: () => Promise.resolve({ ok: true as const, value: { ok: true, detail: 'handshake', durationMs: 1 } }),
    provision: (harnessId: string) => (async function* () {
      yield { harnessId, stage: 'done', message: 'installed' }
    })(),
    login: (harnessId: string) => (async function* () {
      yield { kind: 'done', text: harnessId }
    })(),
  }
}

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
  const harnesses = harnessesFace()
  new TestRemote(ctx, { harnesses })
  new StaticRemoteAccess(ctx)
  return { ctx, slots: ctx.get('slots') as SlotRegistry, harnesses }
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
    // The inject face carries the store hook and the six actions.
    const face = (row.inject as () => Record<string, unknown>)()
    expect(Object.keys(face).sort()).toEqual([
      'check', 'hooks', 'load', 'login', 'provision', 'refresh', 'refreshAll', 'saveBinaryPath', 'savePermissionMode',
    ])
    expect(face.hooks).toHaveProperty('harnessHub')
  })

  it('hands the section one controller store and all six actions', async () => {
    const { ctx, slots, harnesses } = await bench()
    declareRoot(slots)
    harnesses.setRoster([{ id: 'dsh', order: 10, displayName: 'DeepSeek CLI' }])
    await ctx.plugin({ inject: [...inject], apply }).await()

    const face = (slots.entries('settings.section')[0]!.inject as unknown as () => HarnessHubInjected)()

    expect(face.hooks.harnessHub.getSnapshot().status).toBe('idle')
    await face.load()
    expect(face.hooks.harnessHub.getSnapshot()).toMatchObject({
      status: 'ready', error: null, harnesses: [{ id: 'dsh', order: 10, displayName: 'DeepSeek CLI' }],
    })
    await face.refreshAll()
    expect(face.hooks.harnessHub.getSnapshot().status).toBe('ready')
    await face.check('dsh')
    expect(face.hooks.harnessHub.getSnapshot().checks.dsh).toEqual({ ok: true, detail: 'handshake', durationMs: 1 })
    await face.refresh('dsh')
    expect(face.hooks.harnessHub.getSnapshot().harnesses[0]).toMatchObject({ id: 'dsh', order: 99 })
    await face.saveBinaryPath('dsh', '/custom/dsh')
    await face.savePermissionMode('dsh', 'plan')
    await face.provision('dsh')
    expect(face.hooks.harnessHub.getSnapshot().provisioning.dsh).toMatchObject({ stage: 'done', message: 'installed' })
    await face.login('dsh')
    expect(face.hooks.harnessHub.getSnapshot().logins.dsh).toMatchObject({ done: true })
    expect(face.hooks.harnessHub.getSnapshot().busy).toEqual([])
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
