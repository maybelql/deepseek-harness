/**
 * Agent governance UI plugin, browser half:
 * Registers the `agent-governance` page into Settings → Plugins (`plugins.item`)
 * for managing toggleable cross-session Memory, ExecPolicy & AI Guardian,
 * external Lifecycle Hooks, and the External Agent Importer.
 */

import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { GovernancePanel, type GovernanceFace } from './GovernancePanel.tsx'
import { en, zh, type AgentGovernanceLocaleKey } from './locales.ts'
import { createGovernanceAdapters, type RemoteServiceLookup } from './remotes.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Agent governance settings page copy. */
    agentGovernance: AgentGovernanceLocaleKey
  }
}

export type { GovernanceFace, GovernancePanelProps } from './GovernancePanel.tsx'
export type { AgentGovernanceLocaleKey } from './locales.ts'
export { createGovernanceAdapters } from './remotes.ts'

const NS = 'agentGovernance' as const

/** Required browser services. */
export const inject = ['slots', 'locale', 'remote']

/**
 * Mount the Agent Governance settings page under Settings → Plugins.
 * @param ctx - browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, {
    zh, en, ja: en, es: en, fr: en, de: en, ru: en, pt: en,
  }), 'ui-agent-governance: dictionaries')
  const t = ctx.locale.bind(NS)

  const lookup: RemoteServiceLookup = {
    get: (name: string): unknown => {
      const fromCtx = (ctx as unknown as { get?: (key: string) => unknown }).get?.(name)
      if (fromCtx !== undefined) return fromCtx
      if (name.startsWith('remote.')) {
        const key = name.slice('remote.'.length)
        const remote = (ctx as unknown as { remote?: Record<string, unknown> }).remote
        return remote?.[key]
      }
      return undefined
    },
  }
  const adapters = createGovernanceAdapters(lookup)

  ctx.effect(() => ctx.slots.inject('plugins.item', () => ctx.slots.register({
    name: 'plugins.item',
    id: 'agent-governance',
    order: 66,
    label: () => t('settings.title'),
    locale: NS,
    inject: (): GovernanceFace => ({ adapters }),
  }, GovernancePanel)), 'ui-agent-governance: settings page')
}
