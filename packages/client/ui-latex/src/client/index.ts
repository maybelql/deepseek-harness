/**
 * LaTeX UI plugin, browser half:
 * - Registers the right-Sidebar `latex` tab when `latex/status` is accessible.
 * - Registers the Plugins settings page for the `latex-kit` config namespace.
 */

import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { LATEX_ID, latexDefinition } from './definition.ts'
import { LatexWorkspaceController } from './latex-store.ts'
import { LATEX_KIT_NS, LatexSettingsCardController } from './latex-settings-controller.ts'
import { LatexSettingsCard } from './LatexSettingsCard.tsx'
import { LatexView, type LatexInjected } from './LatexView.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh, type LatexLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** LaTeX workspace and settings page copy. */
    latex: LatexLocaleKey
  }
}

export type { LatexInjected, LatexViewProps } from './LatexView.tsx'
export type { LatexAction, LatexPathOverrides, LatexWorkspaceController, LatexWorkspaceState } from './latex-store.ts'
export type { LatexSettings, LatexSettingsCardFace, LatexSettingsCardState } from './latex-settings-controller.ts'
export type { LatexSettingsCardProps } from './LatexSettingsCard.tsx'
export type { LatexLocaleKey } from './locales.ts'

/** Required browser services. */
export const inject = ['slots', 'locale', 'remote', 'remote.latex', 'remoteAccess', 'configForms']

/**
 * Mount the LaTeX right-Sidebar tab and Plugins settings card.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-latex: dictionaries')
  const t = ctx.locale.bind(NS)

  const controllers = new Map<SessionId, LatexWorkspaceController>()
  const controllerOf = (sessionId: SessionId): LatexWorkspaceController => {
    let controller = controllers.get(sessionId)
    if (controller === undefined) {
      controller = new LatexWorkspaceController(ctx, sessionId)
      controllers.set(sessionId, controller)
    }
    return controller
  }
  ctx.effect(() => () => {
    for (const controller of controllers.values()) controller.dispose()
    controllers.clear()
  }, 'ui-latex: controllers')

  const injectLatex = (sessionId: SessionId): LatexInjected => {
    const controller = controllerOf(sessionId)
    return {
      hooks: { latex: controller.store },
      refresh: useOverrides => controller.refresh(useOverrides),
      setOverrides: patch => { controller.setOverrides(patch) },
      openFile: path => controller.openFile(path),
      setContent: content => { controller.setContent(content) },
      saveFile: () => controller.saveFile(),
      compile: () => controller.compile(),
      viewPdf: () => controller.viewPdf(),
      closeEmbeddedPdf: () => { controller.closeEmbeddedPdf() },
      clean: () => controller.clean(),
      jumpToDiagnostic: (file, line) => controller.jumpToDiagnostic(file, line),
    }
  }

  ctx.inject(['sidebarRightTabs'], (scope) => {
    scope.effect(() => scope.remoteAccess.whenAccess('latex/status', () => {
      const disposeType = scope.sidebarRightTabs.register(latexDefinition(t))
      const disposeBody = scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
        name: 'sidebar.right.pane.tab',
        key: LATEX_ID,
        locale: NS,
        inject: injectLatex,
      }, LatexView))
      return () => {
        disposeBody()
        disposeType()
      }
    }), 'ui-latex: sidebar tab')
  })

  const settingsCard = new LatexSettingsCardController(ctx.configForms.get(LATEX_KIT_NS))
  ctx.effect(() => () => { settingsCard.dispose() }, 'ui-latex: settings controller')
  ctx.effect(() => ctx.configForms.whileServed([LATEX_KIT_NS], () => ctx.slots.inject('plugins.item', () => ctx.slots.register({
    name: 'plugins.item',
    id: 'latex',
    order: 65,
    label: () => t('settings.title'),
    locale: NS,
    inject: () => settingsCard.inject(),
  }, LatexSettingsCard))), 'ui-latex: settings page')
}
