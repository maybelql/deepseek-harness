/** Arena launcher: choose 2-4 contestant harnesses, a shared prompt, and an optional verify command. */
import { useCallback, useState } from 'react'
import type { ChangeEvent, ReactNode, SubmitEvent } from 'react'
import type { ArenaContestantRequest, HarnessId } from '@deepseek-ai/dsh-api-remotes/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ARENA_MAX_CONTESTANTS, ARENA_MIN_CONTESTANTS } from './arena-store.ts'
import { NS, type ArenaKey } from './locales.ts'
import css from './ArenaLauncher.module.css'

/** Harnesses offered as Arena contestants, in display order. */
export const ARENA_HARNESSES = ['antigravity', 'codex', 'claude', 'dsh'] as const

/** One selectable Arena contestant harness. */
export type ArenaHarness = typeof ARENA_HARNESSES[number]

/** Dictionary keys for the displayed harness names. */
export const HARNESS_LABEL_KEYS = {
  antigravity: 'harness.antigravity',
  codex: 'harness.codex',
  claude: 'harness.claude',
  dsh: 'harness.dsh',
} satisfies Record<ArenaHarness, ArenaKey>

/** Translation seat for the Arena dictionaries. */
export type ArenaTranslate = TranslateNS<typeof NS>

/** The launcher's committed contest request before the parent Session is attached. */
export interface ArenaStartDraft {
  /** Prompt sent to every contestant. */
  readonly prompt: string
  /** Chosen contestant harnesses in display order. */
  readonly contestants: readonly ArenaContestantRequest[]
  /** Optional verification command run in each contestant worktree. */
  readonly verifyCommand?: string
}

/** Props of the Arena launch form. */
export interface ArenaLauncherProps {
  /** Whether a start request is already in flight. */
  readonly busy?: boolean
  /** Called with the validated contest request. */
  readonly onStart: (draft: ArenaStartDraft) => void | Promise<void>
  /** Arena dictionaries. */
  readonly t: ArenaTranslate
}

/** Cast a listed harness id to the branded wire id. */
export function asHarnessId(harness: ArenaHarness): HarnessId {
  return harness as HarnessId
}

function HarnessOption({
  harness, checked, disabled, onToggle, t,
}: {
  readonly harness: ArenaHarness
  readonly checked: boolean
  readonly disabled: boolean
  readonly onToggle: (harness: ArenaHarness) => void
  readonly t: ArenaTranslate
}): ReactNode {
  const handleChange = useCallback((): void => { onToggle(harness) }, [harness, onToggle])
  const className = [css.option, checked ? css.optionChecked : undefined, disabled ? css.optionDisabled : undefined]
    .filter(part => part !== undefined && part !== '').join(' ')
  return <label className={className} data-harness-option={harness} data-selected={checked ? 'true' : undefined}>
    <input className={css.checkbox} type="checkbox" checked={checked} disabled={disabled} onChange={handleChange} />
    <span className={css.optionLabel}>{t(HARNESS_LABEL_KEYS[harness])}</span>
  </label>
}

/**
 * Render the Arena launch form: harness checkboxes, prompt, verify command, and start control.
 * @param props - busy flag, start callback, and Arena copy.
 * @returns the launch form element.
 */
export function ArenaLauncher({ busy = false, onStart, t }: ArenaLauncherProps): ReactNode {
  const [selected, setSelected] = useState<readonly ArenaHarness[]>(['antigravity', 'codex'])
  const [prompt, setPrompt] = useState('')
  const [verifyCommand, setVerifyCommand] = useState('')

  const handlePromptChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>): void => {
    setPrompt(event.target.value)
  }, [])
  const handleVerifyChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setVerifyCommand(event.target.value)
  }, [])
  const handleToggle = useCallback((harness: ArenaHarness): void => {
    setSelected((current) => {
      if (current.includes(harness)) return current.filter(item => item !== harness)
      if (current.length >= ARENA_MAX_CONTESTANTS) return current
      return ARENA_HARNESSES.filter(candidate => candidate === harness || current.includes(candidate))
    })
  }, [])

  const trimmedPrompt = prompt.trim()
  const trimmedVerify = verifyCommand.trim()
  const countValid = selected.length >= ARENA_MIN_CONTESTANTS && selected.length <= ARENA_MAX_CONTESTANTS
  const canStart = !busy && countValid && trimmedPrompt.length > 0
  const atMax = selected.length >= ARENA_MAX_CONTESTANTS

  const handleSubmit = useCallback((event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!canStart) return
    const contestants = ARENA_HARNESSES
      .filter(harness => selected.includes(harness))
      .map(harness => ({ harnessId: asHarnessId(harness) }))
    void onStart({
      prompt: trimmedPrompt,
      contestants,
      ...(trimmedVerify === '' ? {} : { verifyCommand: trimmedVerify }),
    })
  }, [canStart, onStart, selected, trimmedPrompt, trimmedVerify])

  return <form className={css.launcher} onSubmit={handleSubmit} data-arena-launcher="">
    <div className={css.harnesses}>
      <span className={css.fieldLabel}>{t('contestants', { count: selected.length })}</span>
      <div className={css.options}>
        {ARENA_HARNESSES.map(harness => <HarnessOption key={harness} harness={harness}
          checked={selected.includes(harness)} disabled={atMax && !selected.includes(harness)}
          onToggle={handleToggle} t={t} />)}
      </div>
      <p className={css.hint}>{t('contestantsHint')}</p>
    </div>
    <label className={css.field}>
      <span className={css.fieldLabel}>{t('prompt')}</span>
      <textarea className={css.textarea} aria-label={t('prompt')} placeholder={t('promptPlaceholder')}
        value={prompt} onChange={handlePromptChange} />
    </label>
    <label className={css.field}>
      <span className={css.fieldLabel}>{t('verifyCommand')}</span>
      <input className={css.input} aria-label={t('verifyCommand')} placeholder={t('verifyCommandPlaceholder')}
        value={verifyCommand} onChange={handleVerifyChange} />
    </label>
    <div className={css.actionRow}>
      <Button type="submit" variant="primary" size="sm" disabled={!canStart}>
        {busy ? t('starting') : t('start')}
      </Button>
    </div>
  </form>
}
