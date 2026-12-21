/**
 * Skills & MCP settings plugin, browser half — one access-gated Settings
 * section ("Settings → Skills & MCP") over the `skillManager` Remote namespace,
 * the `mcp-manager` settings namespace, and the `mcpManager` Remote stream.
 */

// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the Remote Access service merge (ctx.remoteAccess).
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
// Type-only: pulls the ctx.remote merge and the mounted namespace endpoint keys.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the renderer's Context merges (slot rendering seats).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the settings shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-skill-manager/types'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { SkillsMcpSection } from './SkillsMcpSection.tsx'
import { SkillsMcpController } from './skills-mcp-store.ts'
import type { SkillsMcpInjected } from './skills-mcp-store.ts'
import { en, ja, es, fr, de, ru, pt, zh, type SkillsMcpLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Skills & MCP settings section copy. */
    'settings.skillsMcp': SkillsMcpLocaleKey
  }
}

export type { SkillsMcpSectionProps } from './SkillsMcpSection.tsx'
export type {
  McpJsonValue, McpProbeSummary, McpServerConfigDraft, McpTransport, SkillsMcpInjected, SkillsMcpState,
  SkillsTab,
} from './skills-mcp-store.ts'
export type { SkillsMcpLocaleKey } from './locales.ts'

/** Dictionary namespace owned by this plugin. */
export const NS = 'settings.skillsMcp'

/** Required services: settings section slots, locale, the `skillManager`, `mcpManager`, and `settings` Remotes, and the access gate. */
export const inject = ['slots', 'locale', 'remote', 'remote.skillManager', 'remote.mcpManager', 'remote.settings', 'remoteAccess']

/**
 * Register the Settings → Skills & MCP section behind access to
 * `skillManager/listSkills`; the row appears and leaves with that access grant.
 * The MCP runtime stream is subscribed when the optional namespace is mounted.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const controller = new SkillsMcpController(ctx)
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-settings-skills: section dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.effect(() => controller.watchMcpRuntime(), 'ui-settings-skills: mcp runtime watch')
  ctx.effect(() => () => { controller.dispose() }, 'ui-settings-skills: controller')
  ctx.remoteAccess.whenAccess('skillManager/listSkills', () => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'skills-mcp',
    order: 35,
    label: () => t('nav'),
    locale: NS,
    inject: (): SkillsMcpInjected => controller.inject(),
  }, SkillsMcpSection)))
}
