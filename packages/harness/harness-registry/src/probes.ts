/**
 * The built-in harness probes plugin: registers DSH Native, Antigravity,
 * Codex, and Claude Code with the harness registry, so a bundle listing this
 * entry probes all four without further wiring.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from './index.ts'
import { antigravityProbe } from './probes/antigravity.ts'
import { claudeProbe } from './probes/claude.ts'
import { codexProbe } from './probes/codex.ts'
import { createDshProbe } from './probes/dsh.ts'

/** Required services: the harness registry to register with, and the model registry the DSH Native probe lists. */
export const inject = ['harnesses', 'llm']

/**
 * Register the built-in probes; each registration is an effect of this plugin's fiber.
 * @param ctx - the Host context carrying `harnesses` and `llm`.
 */
export function apply(ctx: Context): void {
  ctx.harnesses.register(createDshProbe(ctx.llm))
  ctx.harnesses.register(antigravityProbe)
  ctx.harnesses.register(codexProbe)
  ctx.harnesses.register(claudeProbe)
}
