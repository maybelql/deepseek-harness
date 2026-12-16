/**
 * The built-in probes plugin entry: the four probes register in display order
 * through the real registry service, and disposing the plugin removes them.
 */
import { expect, it } from 'vitest'
import * as Probes from '../src/probes.ts'
import { harness } from './harness.ts'

/** The minimal LLM registry face the plugin entry reads through `ctx.llm`. */
const fakeLlm = {
  listProviders: () => [],
  listModels: async () => [],
}

it('the plugin registers the four built-in probes in order and leaves none behind when disposed', async () => {
  const { ctx } = await harness()
  ctx.provide('llm', fakeLlm)
  const plugin = await ctx.plugin(Probes)
  expect(ctx.harnesses.probes().map(probe => probe.id)).toEqual(['dsh', 'antigravity', 'codex', 'claude'])

  await plugin.dispose()
  expect(ctx.harnesses.probes()).toEqual([])
})
