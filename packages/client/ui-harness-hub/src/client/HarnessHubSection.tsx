/** The Harnesses settings section: the placeholder face the harness cards extend in a later task. */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './HarnessHubSection.module.css'

/** Props assembled by the settings renderer. */
export type HarnessHubSectionProps = PropsRuntime<'settings.section'> & PropsLocale<'settings.harnessHub'>

/**
 * Render the section's title and intro. The per-harness cards (install,
 * sign-in, model, and connectivity state) land in a later task; this
 * placeholder only proves the row's slot, locale namespace, and access gate.
 * @param props - the framework shares: owner props, standard seats, and the namespace translate.
 * @returns the section element.
 */
export function HarnessHubSection({ t }: HarnessHubSectionProps) {
  return <section className={css.section}>
    <h2 className={css.title}>{t('nav')}</h2>
    <p className={css.intro}>{t('sectionIntro')}</p>
  </section>
}
