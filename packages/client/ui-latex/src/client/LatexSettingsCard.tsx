/** Plugins page settings card for configuring LaTeX toolchain and default paths. */

import { useCallback } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { SettingsForm, SettingsValueField } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { formLabels } from './locales.ts'
import type { LatexSettingsCardFace } from './latex-settings-controller.ts'

/** Props bound by the slot renderer for the LaTeX settings card. */
export type LatexSettingsCardProps =
  PropsRuntime<'plugins.item'>
  & PropsLocale<'latex'>
  & InjectFace<LatexSettingsCardFace>

/**
 * Render either the summary line or the full LaTeX settings form in Plugins.
 * @param props - view mode, locale translator, form snapshot, and actions.
 * @returns the summary string or settings form element.
 */
export function LatexSettingsCard(props: LatexSettingsCardProps) {
  const { t, edit, resetField } = props
  const state = props.useLatexSettings(snapshot => snapshot)

  const onEditTexBinDir = useCallback((v: string) => { edit('texBinDir', v) }, [edit])
  const onResetTexBinDir = useCallback(() => { resetField('texBinDir') }, [resetField])
  const onEditCompiler = useCallback((v: string) => { edit('compiler', v) }, [edit])
  const onResetCompiler = useCallback(() => { resetField('compiler') }, [resetField])
  const onEditProjectDir = useCallback((v: string) => { edit('projectDir', v) }, [edit])
  const onResetProjectDir = useCallback(() => { resetField('projectDir') }, [resetField])
  const onEditMainFile = useCallback((v: string) => { edit('mainFile', v) }, [edit])
  const onResetMainFile = useCallback(() => { resetField('mainFile') }, [resetField])
  const onEditOutputDir = useCallback((v: string) => { edit('outputDir', v) }, [edit])
  const onResetOutputDir = useCallback(() => { resetField('outputDir') }, [resetField])
  const onEditTimeoutMs = useCallback((v: string) => { edit('timeoutMs', v) }, [edit])
  const onResetTimeoutMs = useCallback(() => { resetField('timeoutMs') }, [resetField])

  if (props.view === 'summary') return t('settings.description')
  const disabled = !state.writable

  return (
    <SettingsForm labels={formLabels(t)} state={state} onSave={props.save} onDiscard={props.discard}>
      <SettingsValueField
        id="plugin-config-latex-tex-bin"
        label={t('settings.texBinDir')}
        hint={t('settings.texBinDirHint')}
        overriddenLabel={t('settings.overridden')}
        resetLabel={t('settings.reset')}
        invalidLabel={t('settings.saveFailed')}
        disabled={disabled}
        {...state.texBinDir}
        onEdit={onEditTexBinDir}
        onReset={onResetTexBinDir}
      />
      <SettingsValueField
        id="plugin-config-latex-compiler"
        label={t('settings.compiler')}
        hint={t('settings.compilerHint')}
        overriddenLabel={t('settings.overridden')}
        resetLabel={t('settings.reset')}
        invalidLabel={t('settings.saveFailed')}
        disabled={disabled}
        {...state.compiler}
        onEdit={onEditCompiler}
        onReset={onResetCompiler}
      />
      <SettingsValueField
        id="plugin-config-latex-project-dir"
        label={t('settings.projectDir')}
        hint={t('settings.projectDirHint')}
        overriddenLabel={t('settings.overridden')}
        resetLabel={t('settings.reset')}
        invalidLabel={t('settings.saveFailed')}
        disabled={disabled}
        {...state.projectDir}
        onEdit={onEditProjectDir}
        onReset={onResetProjectDir}
      />
      <SettingsValueField
        id="plugin-config-latex-main-file"
        label={t('settings.mainFile')}
        hint={t('settings.mainFileHint')}
        overriddenLabel={t('settings.overridden')}
        resetLabel={t('settings.reset')}
        invalidLabel={t('settings.saveFailed')}
        disabled={disabled}
        {...state.mainFile}
        onEdit={onEditMainFile}
        onReset={onResetMainFile}
      />
      <SettingsValueField
        id="plugin-config-latex-output-dir"
        label={t('settings.outputDir')}
        hint={t('settings.outputDirHint')}
        overriddenLabel={t('settings.overridden')}
        resetLabel={t('settings.reset')}
        invalidLabel={t('settings.saveFailed')}
        disabled={disabled}
        {...state.outputDir}
        onEdit={onEditOutputDir}
        onReset={onResetOutputDir}
      />
      <SettingsValueField
        id="plugin-config-latex-timeout"
        label={t('settings.timeoutMs')}
        hint={t('settings.timeoutMsHint')}
        overriddenLabel={t('settings.overridden')}
        resetLabel={t('settings.reset')}
        invalidLabel={t('settings.invalidNumber')}
        numeric
        disabled={disabled}
        {...state.timeoutMs}
        onEdit={onEditTimeoutMs}
        onReset={onResetTimeoutMs}
      />
    </SettingsForm>
  )
}
