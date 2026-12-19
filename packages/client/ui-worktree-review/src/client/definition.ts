/** Static right-Sidebar tab type and guide entry for Worktree review. */
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { IconBranchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { NS } from './locales.ts'

/** Right-Sidebar tab kind owned by Worktree review. */
export const WORKTREE_REVIEW_KIND = 'worktree-review'

/** Implementation identity and keyed Slot dispatch key for the Worktree review tab. */
export const WORKTREE_REVIEW_ID = '@deepseek-ai/dsh-client-ui-worktree-review'

/**
 * Build the Worktree review right-Sidebar tab definition with locale-live copy.
 * @param t - namespace-bound translate, read fresh on every label call.
 * @returns the definition to register.
 */
export function worktreeReviewDefinition(t: TranslateNS<typeof NS>): SidebarRightTabDefinition {
  return {
    id: WORKTREE_REVIEW_ID,
    kind: WORKTREE_REVIEW_KIND,
    priority: 'builtin',
    title: () => t('tab.title'),
    guide: [{
      id: 'review',
      order: 40,
      title: () => t('guide.title'),
      description: () => t('guide.description'),
      icon: IconBranchOutlineRegular,
    }],
  }
}
