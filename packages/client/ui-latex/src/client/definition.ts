/** Static right-Sidebar tab type and guide entry for the LaTeX workspace. */

import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { IconFilesDiffOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { NS } from './locales.ts'

/** Right-Sidebar tab kind owned by the LaTeX UI. */
export const LATEX_KIND = 'latex'

/** Implementation identity and keyed Slot dispatch key for the LaTeX tab. */
export const LATEX_ID = '@deepseek-ai/dsh-client-ui-latex'

/**
 * Build the LaTeX right-Sidebar tab definition with locale-live copy.
 * @param t - namespace-bound translate function.
 * @returns the tab definition to register.
 */
export function latexDefinition(t: TranslateNS<typeof NS>): SidebarRightTabDefinition {
  return {
    id: LATEX_ID,
    kind: LATEX_KIND,
    priority: 'builtin',
    title: () => t('tab.title'),
    guide: [{
      id: 'latex',
      order: 55,
      title: () => t('guide.title'),
      description: () => t('guide.description'),
      icon: IconFilesDiffOutlineRegular,
    }],
  }
}
