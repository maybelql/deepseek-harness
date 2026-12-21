/**
 * Usage analytics plugin, browser half: contributes the Token Usage & Cost
 * dashboard as a left-sidebar global panel and its main-column page while the
 * current Peer may call `usageAnalytics/getDashboard`.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type { RemoteEndpoint } from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { UsageDashboardPage, type UsageDashboardInjected } from './UsageDashboardPage.tsx'
import { UsageIcon } from './UsageIcon.tsx'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'
import { resolveUsageAnalytics, createUsageStoreActions, UsageStore } from './usage-store.ts'

/** Dictionary namespace owned by this plugin. */
export const NS = 'usage.dashboard'

/** The id shared by the sidebar entry and the main panel it opens. */
export const PANEL_ID = 'usage' as MainPanelId

/** Services required by the sidebar registration, dashboard store, and access gate. */
export const inject = ['slots', 'locale', 'remote', 'remote.usageAnalytics', 'remoteAccess', 'uiWorkspace']

/**
 * Access endpoint that gates the panel. Kept as a hoisted constant because the
 * endpoint joins the generated Remote map when `dsh-api-remotes` re-exports
 * the usage analytics namespace.
 */
const DASHBOARD_ACCESS_ACTION = 'usageAnalytics/getDashboard' as unknown as RemoteEndpoint

export type { UsageDashboardInjected, UsageDashboardPageProps } from './UsageDashboardPage.tsx'
export type * from './types.ts'

/**
 * Register the usage dashboard dictionaries, the main panel, and the sidebar
 * entry while the current Peer may read the dashboard.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-usage: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.remoteAccess.whenAccess(DASHBOARD_ACCESS_ACTION, function* () {
    const store = new UsageStore(() => resolveUsageAnalytics(ctx.remote))
    yield () => { store.dispose() }
    yield ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: (): UsageDashboardInjected => ({
        hooks: { usage: store },
        ...createUsageStoreActions(store),
        onOpenSession: (sessionId) => { ctx.uiWorkspace.openSession(sessionId as SessionId) },
      }),
    }, UsageDashboardPage))
    yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: 15,
      locale: NS,
      label: () => t('nav'),
    }, UsageIcon))
  })
}
