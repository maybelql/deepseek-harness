/**
 * Worktree review plugin, browser half — a Session panel section over the
 * `worktreeReview` Remote namespace: one drawer per lane-bound Session showing
 * the lane diff, file filters, turn checkpoints, line comments, human and
 * model review actions, conflict resolution, and merge controls.
 */

// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the Remote Access service merge (ctx.remoteAccess) and the
// Remote endpoint keys this gate names.
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
// Type-only: pulls the ctx.remote merge and the `worktreeReview` namespace's
// endpoint keys (via the assembly's /remote re-export) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the renderer's Context merges (slot rendering seats).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the Session standard props and the Session panel slot merge.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
// Type-only: pulls the right-Sidebar tab registry and body seats.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
// Type-only: pulls the `worktreeLane` Session projection key merge.
import type {} from '@deepseek-ai/dsh-collab-worktree-lanes/types'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WORKTREE_REVIEW_ID, worktreeReviewDefinition } from './definition.ts'
import { WorktreeReviewDrawer, type WorktreeReviewInjected } from './WorktreeReviewDrawer.tsx'
import { WorktreeReviewController } from './review-store.ts'
import { en, ja, es, fr, de, ru, pt, zh, NS } from './locales.ts'

export type { WorktreeReviewInjected, WorktreeReviewDrawerProps } from './WorktreeReviewDrawer.tsx'
export type { WorktreeReviewState, WorktreeReviewController, ReviewAction } from './review-store.ts'
export type { WorktreeReviewKey } from './locales.ts'
export type { DiffFile, DiffHunk, DiffLine, DiffLineSelection, DiffViewerProps } from './DiffViewer.tsx'

/** Required services: slots, locale, the `worktreeReview` Remote namespace, and the access gate. */
export const inject = ['slots', 'locale', 'remote', 'remote.worktreeReview', 'remoteAccess']

/**
 * Register the Worktree review Session panel section and right-Sidebar tab
 * behind access to `worktreeReview/inspectLane`; both appear and leave with
 * that access grant, and hand each Session's drawer one controller's store and
 * actions.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-worktree-review: dictionaries')
  const t = ctx.locale.bind(NS)
  const controllers = new Map<SessionId, WorktreeReviewController>()
  const controllerOf = (sessionId: SessionId): WorktreeReviewController => {
    let controller = controllers.get(sessionId)
    if (controller === undefined) {
      controller = new WorktreeReviewController(ctx)
      controllers.set(sessionId, controller)
    }
    return controller
  }
  ctx.effect(() => () => { controllers.clear() }, 'ui-worktree-review: controllers')
  const injectDrawer = (sessionId: SessionId): WorktreeReviewInjected => {
    const controller = controllerOf(sessionId)
    return {
      hooks: { worktreeReview: controller.store },
      load: async (laneId) => { await controller.load(laneId) },
      refresh: async () => { await controller.refresh() },
      readDiff: async (options) => { await controller.readDiff(options) },
      selectFile: async (file) => { await controller.selectFile(file) },
      setTurnRange: async (fromTurn, toTurn) => { await controller.setTurnRange(fromTurn, toTurn) },
      submitReview: async (request) => { await controller.submitReview(request) },
      requestModelReview: async (request) => { await controller.requestModelReview(request) },
      mergeLane: async (request) => { await controller.mergeLane(request) },
      dispatchConflictResolution: async () => { await controller.dispatchConflictResolution() },
      restoreCheckpoint: async (turn) => { await controller.restoreCheckpoint(turn) },
    }
  }
  ctx.remoteAccess.whenAccess('worktreeReview/inspectLane', () => ctx.slots.inject(
    'conversation.session.panel.section',
    () => ctx.slots.register({
      name: 'conversation.session.panel.section',
      id: 'worktree-review',
      // After shared tasks (250), before background jobs (300).
      order: 260,
      label: () => t('title'),
      locale: NS,
      inject: injectDrawer,
    }, WorktreeReviewDrawer),
  ))
  ctx.inject(['sidebarRightTabs'], (scope) => {
    scope.effect(() => scope.remoteAccess.whenAccess('worktreeReview/inspectLane', () => {
      const disposeType = scope.sidebarRightTabs.register(worktreeReviewDefinition(t))
      const disposeBody = scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
        name: 'sidebar.right.pane.tab',
        key: WORKTREE_REVIEW_ID,
        locale: NS,
        inject: injectDrawer,
      }, WorktreeReviewDrawer))
      return () => {
        disposeBody()
        disposeType()
      }
    }), 'ui-worktree-review: sidebar tab')
  })
}
