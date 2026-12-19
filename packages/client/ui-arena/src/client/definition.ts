/** Static right-Sidebar tab type and guide entry for the multi-harness Arena. */
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { IconHubOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { NS } from './locales.ts'

/** Right-Sidebar tab kind owned by the Arena UI. */
export const ARENA_KIND = 'arena'

/** Implementation identity and keyed Slot dispatch key for the Arena tab. */
export const ARENA_ID = '@deepseek-ai/dsh-client-ui-arena'

/**
 * Build the Arena right-Sidebar tab definition with locale-live copy.
 * @param t - namespace-bound translate, read fresh on every label call.
 * @returns the definition to register.
 */
export function arenaDefinition(t: TranslateNS<typeof NS>): SidebarRightTabDefinition {
  return {
    id: ARENA_ID,
    kind: ARENA_KIND,
    priority: 'builtin',
    title: () => t('tab.title'),
    guide: [{
      id: 'arena',
      order: 50,
      title: () => t('guide.title'),
      description: () => t('guide.description'),
      icon: IconHubOutlineRegular,
    }],
  }
}
