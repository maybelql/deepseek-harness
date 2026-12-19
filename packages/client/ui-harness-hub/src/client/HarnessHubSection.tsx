/** The Harnesses settings section: title, refresh-all toolbar, and one card per locally installed harness. */
import { useCallback, useEffect } from 'react'
import type { HarnessPermissionMode } from '@deepseek-ai/dsh-api-remotes/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { HarnessCard } from './HarnessCard.tsx'
import type { HarnessHubState } from './hub-store.ts'
import css from './HarnessHubSection.module.css'

/** Settings actions and their shared controller state. */
export interface HarnessHubInjected {
  hooks: {
    /** Roster, busy set, self-check outcomes, and per-harness failures. */
    harnessHub: SnapshotStore<HarnessHubState>
  }
  /** Read the roster; the section calls it once on mount. */
  load: () => Promise<void>
  /** Re-probe every harness. */
  refreshAll: () => Promise<void>
  /** Re-probe one harness. */
  refresh: (id: string) => Promise<void>
  /** Run one harness's connectivity self-check. */
  check: (id: string) => Promise<void>
  /** Persist or clear one harness's custom binary path. */
  saveBinaryPath: (id: string, value: string | null) => Promise<void>
  /** Persist or clear one harness's default permission mode. */
  savePermissionMode: (id: string, mode: HarnessPermissionMode | null) => Promise<void>
  /** Provision one harness executable, streaming stage progress. */
  provision: (id: string) => Promise<void>
  /** Run one harness's interactive sign-in flow, streaming URLs and device codes. */
  login: (id: string) => Promise<void>
}

/** Props assembled by the settings renderer. */
export type HarnessHubSectionProps = PropsRuntime<'settings.section'> & PropsLocale<'settings.harnessHub'> & InjectFace<HarnessHubInjected>

/**
 * Render the Harnesses page: title, intro, toolbar, status lines, and the
 * harness cards in the Host's order.
 * @param props - the framework shares, the injected actions, and the namespace translate.
 * @returns the section element.
 */
export function HarnessHubSection({
  useHarnessHub, load, refreshAll, refresh, check, saveBinaryPath, savePermissionMode, provision, login, t,
}: HarnessHubSectionProps) {
  const state = useHarnessHub(value => value)
  useEffect(() => { void load() }, [load])
  const handleRefreshAll = useCallback(() => { void refreshAll() }, [refreshAll])
  return <section className={css.section}>
    <header className={css.pageHeader}>
      <div className={css.heading}>
        <h2 className={css.title}>{t('nav')}</h2>
        <p className={css.intro}>{t('sectionIntro')}</p>
      </div>
      <div className={css.toolbar}>
        <Button variant="outline" size="sm" disabled={state.status === 'loading'}
          onClick={handleRefreshAll}>{t('refreshAll')}</Button>
      </div>
    </header>
    {state.status === 'loading' ? <p className={css.loading}>{t('loading')}</p> : null}
    {state.error === null ? null : <p className={css.error} role="alert">{state.error}</p>}
    {state.status === 'ready' && state.harnesses.length === 0 ? <p className={css.empty}>{t('noHarnesses')}</p> : null}
    <ul className={css.cards}>
      {state.harnesses.map(descriptor => <HarnessCard key={descriptor.id} descriptor={descriptor}
        busy={state.busy.some(member => member === descriptor.id)} check={state.checks[descriptor.id]}
        provisioning={state.provisioning[descriptor.id]} loginState={state.logins[descriptor.id]}
        actionError={state.actionErrors[descriptor.id]} t={t} refresh={refresh} runCheck={check}
        saveBinaryPath={saveBinaryPath} savePermissionMode={savePermissionMode}
        provision={provision} login={login} />)}
    </ul>
  </section>
}
