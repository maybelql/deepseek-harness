/**
 * Harness hub plugin, browser half — one access-gated Settings section row
 * ("Settings → Harnesses") over the `harnesses` Remote namespace. This
 * skeleton registers the row, its locale namespace, and the access gate only;
 * the section's harness cards are written by a later task.
 */

// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the Remote Access service merge (ctx.remoteAccess) and the
// Remote endpoint keys this gate names.
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
// Type-only: pulls the ctx.remote merge and the `harnesses` namespace's
// endpoint keys (via the assembly's /remote re-export) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the renderer's Context merges (slot rendering seats).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the settings shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { HarnessHubSection } from './HarnessHubSection.tsx'
import { en, ja, es, fr, de, ru, pt, zh, type HarnessHubKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Harness hub section copy. */
    'settings.harnessHub': HarnessHubKey
  }
}

/** Required services: the settings shell's slots, the locale runtime, the `harnesses` Remote namespace, and the access gate. */
export const inject = ['slots', 'locale', 'remote', 'remote.harnesses', 'remoteAccess']

/**
 * Register the Settings → Harnesses section behind access to `harnesses/list`;
 * the row appears and leaves with that access grant.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register('settings.harnessHub', { zh, en, ja, es, fr, de, ru, pt }), 'ui-harness-hub: section dictionaries')
  const t = ctx.locale.bind('settings.harnessHub')
  ctx.remoteAccess.whenAccess('harnesses/list', () => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'harnesses',
    order: 30,
    label: () => t('nav'),
    locale: 'settings.harnessHub',
    inject: () => ({}),
  }, HarnessHubSection)))
}
