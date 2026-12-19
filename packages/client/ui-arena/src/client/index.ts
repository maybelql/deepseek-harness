/**
 * Arena plugin, browser half — a Session panel section over the `arena` Remote
 * namespace: launch 2-4 harness contestants on one prompt, compare their
 * worktrees and verification status, start a judge harness, and adopt a
 * winner with worktree cleanup.
 */

// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the Remote Access service merge (ctx.remoteAccess) and the
// Remote endpoint keys this gate names.
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
// Type-only: pulls the ctx.remote merge and the `arena` namespace's endpoint
// keys (via the assembly's /remote re-export) into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the renderer's Context merges (slot rendering seats).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the Session standard props and the Session panel slot merge.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
// Type-only: pulls the right-Sidebar tab registry and body seats.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ARENA_ID, arenaDefinition } from './definition.ts'
import { ArenaView, type ArenaInjected } from './ArenaView.tsx'
import { ArenaController } from './arena-store.ts'
import { en, ja, es, fr, de, ru, pt, zh, NS } from './locales.ts'

export type { ArenaInjected, ArenaViewProps } from './ArenaView.tsx'
export type { ArenaAction, ArenaController, ArenaState, PickWinnerInput, RunJudgeInput } from './arena-store.ts'
export type {
  ArenaHarness, ArenaLauncherProps, ArenaStartDraft, ArenaTranslate,
} from './ArenaLauncher.tsx'
export type { ArenaKey } from './locales.ts'

/** Required services: slots, locale, the `arena` Remote namespace, and the access gate. */
export const inject = ['slots', 'locale', 'remote', 'remote.arena', 'remoteAccess']

/**
 * Register the Arena Session panel section and right-Sidebar tab behind access
 * to `arena/start`; both appear and leave with that access grant, and hand each
 * Session's panel one controller's store and actions.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-arena: dictionaries')
  const t = ctx.locale.bind(NS)
  const controllers = new Map<SessionId, ArenaController>()
  const controllerOf = (sessionId: SessionId): ArenaController => {
    let controller = controllers.get(sessionId)
    if (controller === undefined) {
      controller = new ArenaController(ctx)
      controllers.set(sessionId, controller)
    }
    return controller
  }
  ctx.effect(() => () => { controllers.clear() }, 'ui-arena: controllers')
  const injectArena = (sessionId: SessionId): ArenaInjected => {
    const controller = controllerOf(sessionId)
    return {
      hooks: { arena: controller.store },
      refresh: async () => { await controller.refresh(sessionId) },
      getArena: async (arenaId) => { await controller.getArena(arenaId) },
      start: async (draft) => {
        await controller.start({
          parentSessionId: sessionId,
          prompt: draft.prompt,
          contestants: draft.contestants,
          ...(draft.verifyCommand === undefined ? {} : { verifyCommand: draft.verifyCommand }),
        })
      },
      runJudge: async (request) => { await controller.runJudge(request) },
      pickWinner: async (request) => { await controller.pickWinner(request) },
      focus: (target) => { controller.focus(target) },
    }
  }
  ctx.remoteAccess.whenAccess('arena/start', () => ctx.slots.inject(
    'conversation.session.panel.section',
    () => ctx.slots.register({
      name: 'conversation.session.panel.section',
      id: 'arena',
      // After worktree review (260), before background jobs (300).
      order: 270,
      label: () => t('title'),
      locale: NS,
      inject: injectArena,
    }, ArenaView),
  ))
  ctx.inject(['sidebarRightTabs'], (scope) => {
    scope.effect(() => scope.remoteAccess.whenAccess('arena/start', () => {
      const disposeType = scope.sidebarRightTabs.register(arenaDefinition(t))
      const disposeBody = scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
        name: 'sidebar.right.pane.tab',
        key: ARENA_ID,
        locale: NS,
        inject: injectArena,
      }, ArenaView))
      return () => {
        disposeBody()
        disposeType()
      }
    }), 'ui-arena: sidebar tab')
  })
}
