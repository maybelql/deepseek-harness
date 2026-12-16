/**
 * Real-machine handshake smoke for the four built-in probes. The suite skips
 * entirely unless DSH_HARNESS_SMOKE is set; each run logs one line per
 * harness (id, install kind, auth kind, model count) and asserts only that a
 * ready install passes its connectivity self-check.
 */
import { expect, it, describe } from 'vitest'
import { harness } from './harness.ts'
import { antigravityProbe } from '../src/probes/antigravity.ts'
import { claudeProbe } from '../src/probes/claude.ts'
import { codexProbe } from '../src/probes/codex.ts'
import { createDshProbe } from '../src/probes/dsh.ts'

describe.skipIf(process.env.DSH_HARNESS_SMOKE === undefined)('built-in probes against the real machine', () => {
  it('every ready harness passes its connectivity check', async () => {
    const { ctx } = await harness()
    // No model registry is mounted: the DSH Native probe reads an empty provider table.
    ctx.harnesses.register(createDshProbe({ listProviders: () => [], listModels: async () => [] }))
    ctx.harnesses.register(antigravityProbe)
    ctx.harnesses.register(codexProbe)
    ctx.harnesses.register(claudeProbe)
    const descriptors = await ctx.harnesses.refreshAll()
    for (const descriptor of descriptors) {
      console.log(`harness ${String(descriptor.id)}: install=${descriptor.install.kind} auth=${descriptor.auth.kind} models=${descriptor.models.length}`)
      if (descriptor.install.kind !== 'ready') continue
      const result = await ctx.harnesses.checkConnectivity(descriptor.id)
      expect(result.ok).toBe(true)
    }
  })
})
