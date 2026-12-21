import { describe, expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { createGovernanceAdapters } from '../src/client/remotes.ts'

describe('@deepseek-ai/dsh-client-ui-agent-governance', () => {
  it('provides complete matching zh and en locale dictionaries', () => {
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    expect(enKeys).toEqual(zhKeys)
    for (const key of zhKeys) {
      expect(zh[key as keyof typeof zh].trim().length).toBeGreaterThan(0)
      expect(en[key as keyof typeof en].trim().length).toBeGreaterThan(0)
    }
  })

  it('reports unavailable gracefully when optional Host remotes are absent', async () => {
    const adapters = createGovernanceAdapters({ get: () => undefined })
    const mem = await adapters.memory.status()
    expect(mem.ok).toBe(false)
    if (!mem.ok) expect(mem.unavailable).toBe(true)

    const pol = await adapters.execPolicy.listRules()
    expect(pol.ok).toBe(false)
    if (!pol.ok) expect(pol.unavailable).toBe(true)

    const hooks = await adapters.hooks.listHooks()
    expect(hooks.ok).toBe(false)
    if (!hooks.ok) expect(hooks.unavailable).toBe(true)

    const imp = await adapters.importer.detect()
    expect(imp.ok).toBe(false)
    if (!imp.ok) expect(imp.unavailable).toBe(true)
  })

  it('normalizes toggleable memory responses from mounted remote', async () => {
    let enabled = false
    const adapters = createGovernanceAdapters({
      get: (name: string) => name !== 'remote.memory' ? undefined : {
        getStatus: async () => ({
          ok: true,
          value: { enabled, globalEnabled: enabled, globalEntryCount: 2, projectEntryCount: 1, pendingJobs: 0 },
        }),
        setEnabled: async (req: { enabled: boolean }) => {
          enabled = req.enabled
          return {
            ok: true,
            value: { enabled, globalEnabled: enabled, globalEntryCount: 2, projectEntryCount: 1, pendingJobs: 0 },
          }
        },
      },
    })

    const before = await adapters.memory.status()
    expect(before.ok).toBe(true)
    if (before.ok) expect(before.value.enabled).toBe(false)

    const after = await adapters.memory.setEnabled(true)
    expect(after.ok).toBe(true)
    if (after.ok) expect(after.value.enabled).toBe(true)
  })
})
