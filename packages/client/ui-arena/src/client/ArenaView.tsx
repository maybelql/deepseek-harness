/** Multi-harness Arena panel: launcher, contestant comparison grid, judge controls, and winner adoption. */
import { useCallback, useEffect, useState } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import type {
  ArenaContestantState, ArenaMergeStrategy, ArenaStatus, ArenaVerifyStatus, HarnessId,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  ArenaLauncher, ARENA_HARNESSES, asHarnessId, HARNESS_LABEL_KEYS,
  type ArenaHarness, type ArenaStartDraft, type ArenaTranslate,
} from './ArenaLauncher.tsx'
import type { ArenaState, PickWinnerInput, RunJudgeInput } from './arena-store.ts'
import { NS, type ArenaKey } from './locales.ts'
import css from './ArenaView.module.css'

/** Merge strategies offered for adopting an Arena winner. */
export const ARENA_MERGE_STRATEGIES = ['squash', 'apply-staged'] as const satisfies readonly ArenaMergeStrategy[]

const STATUS_KEYS = {
  running: 'status.running',
  reviewing: 'status.reviewing',
  completed: 'status.completed',
} satisfies Record<ArenaStatus, ArenaKey>

const STATUS_CLASS = {
  running: 'statusRunning',
  reviewing: 'statusReviewing',
  completed: 'statusCompleted',
} satisfies Record<ArenaStatus, string>

const VERIFY_KEYS = {
  pending: 'verify.pending',
  pass: 'verify.pass',
  fail: 'verify.fail',
} satisfies Record<ArenaVerifyStatus, ArenaKey>

const VERIFY_BADGE_CLASS = {
  pending: 'badgePending',
  pass: 'badgePass',
  fail: 'badgeFail',
} satisfies Record<ArenaVerifyStatus, string>

const STRATEGY_KEYS = {
  squash: 'mergeStrategy.squash',
  'apply-staged': 'mergeStrategy.apply-staged',
} satisfies Record<typeof ARENA_MERGE_STRATEGIES[number], ArenaKey>

const HARNESS_KEY_BY_ID: Readonly<Record<string, ArenaKey>> = HARNESS_LABEL_KEYS

/** Store and actions injected into the Arena panel section. */
export interface ArenaInjected {
  /** Shared controller snapshot bound as `useArena`. */
  readonly hooks: {
    /** Arena list, active contest, focus, busy, and error state. */
    readonly arena: SnapshotStore<ArenaState>
  }
  /** Refresh the Arena list for this Session. */
  readonly refresh: () => Promise<void>
  /** Read one Arena into the active contest slot. */
  readonly getArena: (arenaId: string) => Promise<void>
  /** Start a contest for this Session. */
  readonly start: (draft: ArenaStartDraft) => Promise<void>
  /** Start a judge session for the active Arena. */
  readonly runJudge: (request: RunJudgeInput) => Promise<void>
  /** Adopt a winner and merge its lane. */
  readonly pickWinner: (request: PickWinnerInput) => Promise<void>
  /** Focus one contestant column, or null to compare all columns. */
  readonly focus: (sessionId: SessionId | null) => void
}

/** Optional Session panel owner fields, supplied by the panel section and omitted by the tab body. */
type ArenaSectionOwner = Pick<
  PropsRuntime<'conversation.session.panel.section'>, 'presentation' | 'dismissOverlay'
>

/** Props shared by the Session panel section and the right-Sidebar tab body. */
export type ArenaViewProps =
  Omit<PropsRuntime<'conversation.session.panel.section'>, 'presentation' | 'dismissOverlay'>
  & Partial<ArenaSectionOwner>
  & PropsLocale<typeof NS>
  & InjectFace<ArenaInjected>

function chipClass(base: string | undefined, extra: string | undefined): string {
  return [base, extra].filter(part => part !== undefined && part !== '').join(' ')
}

function harnessLabel(harnessId: HarnessId, t: ArenaTranslate): string {
  const key = HARNESS_KEY_BY_ID[String(harnessId)]
  return key === undefined ? String(harnessId) : t(key)
}

function asArenaHarness(value: string): ArenaHarness {
  return ARENA_HARNESSES.find(candidate => candidate === value) ?? 'codex'
}

function asMergeStrategy(value: string): ArenaMergeStrategy {
  return ARENA_MERGE_STRATEGIES.find(candidate => candidate === value) ?? 'squash'
}

function ContestantCard({
  contestant, winner, focused, pickDisabled, picking, onFocus, onPick, t,
}: {
  readonly contestant: ArenaContestantState
  readonly winner: boolean
  readonly focused: boolean
  readonly pickDisabled: boolean
  readonly picking: boolean
  readonly onFocus: (sessionId: SessionId) => void
  readonly onPick: (sessionId: SessionId) => void
  readonly t: ArenaTranslate
}): ReactNode {
  const verify = contestant.verifyStatus ?? 'pending'
  const handleFocus = useCallback((): void => { onFocus(contestant.sessionId) }, [contestant.sessionId, onFocus])
  const handlePick = useCallback((): void => { onPick(contestant.sessionId) }, [contestant.sessionId, onPick])
  return <li className={chipClass(css.card, focused ? css.cardFocused : undefined)}
    data-contestant-session={contestant.sessionId} data-harness={contestant.harnessId}
    data-focused={focused ? 'true' : undefined} data-winner={winner ? 'true' : undefined}>
    <header className={css.cardHeader}>
      <span className={css.harness}>{harnessLabel(contestant.harnessId, t)}</span>
      <span className={css.model} title={contestant.model}>{contestant.model}</span>
      {winner ? <span className={css.winnerBadge}>{t('winner')}</span> : null}
    </header>
    <div className={css.metaRow}>
      <span className={css.metaLabel}>{t('session')}</span>
      <span className={css.metaValue} title={contestant.sessionId}>{contestant.sessionId}</span>
    </div>
    <div className={css.metaRow}>
      <span className={css.metaLabel}>{t('lane')}</span>
      <span className={css.metaValue} title={contestant.laneId}>{contestant.laneId}</span>
    </div>
    <footer className={css.cardFooter}>
      <span className={chipClass(css.badge, css[VERIFY_BADGE_CLASS[verify]])} data-verify-status={verify}>
        <span className={css.badgeIcon} aria-hidden="true" />
        <span className={css.badgeLabel}>{t(VERIFY_KEYS[verify])}</span>
      </span>
      <span className={css.cardActions}>
        <Button variant="outline" size="sm" onClick={handleFocus}>
          {focused ? t('showAll') : t('focus')}
        </Button>
        <Button variant="primary" size="sm" disabled={pickDisabled} onClick={handlePick}>
          {picking ? t('picking') : t('pickWinner')}
        </Button>
      </span>
    </footer>
  </li>
}

/**
 * Render the Arena Session panel section: launcher, contestant cards, judge form,
 * and winner adoption controls for the Session's active Arena.
 * @param props - Session shares, controller store, actions, and Arena copy.
 * @returns the Arena panel element.
 */
export function ArenaView(props: ArenaViewProps): ReactNode {
  const {
    sessionId, useArena, refresh, start, runJudge, pickWinner, focus, t,
  } = props
  const state = useArena(value => value)
  const [judgeHarness, setJudgeHarness] = useState<ArenaHarness>('codex')
  const [judgeModel, setJudgeModel] = useState('')
  const [judgeCriteria, setJudgeCriteria] = useState('')
  const [mergeStrategy, setMergeStrategy] = useState<ArenaMergeStrategy>('squash')
  const [commitMessage, setCommitMessage] = useState('')
  const [cleanupLosers, setCleanupLosers] = useState(true)

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleRefresh = useCallback((): void => { void refresh() }, [refresh])
  const handleStart = useCallback((draft: ArenaStartDraft): void => { void start(draft) }, [start])
  const handleFocus = useCallback((target: SessionId): void => {
    const current = state.focusedSessionId
    focus(current !== null && String(current) === String(target) ? null : target)
  }, [focus, state.focusedSessionId])
  const handleShowAll = useCallback((): void => { focus(null) }, [focus])
  const handleStrategyChange = useCallback((event: ChangeEvent<HTMLSelectElement>): void => {
    setMergeStrategy(asMergeStrategy(event.target.value))
  }, [])
  const handleCommitMessageChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setCommitMessage(event.target.value)
  }, [])
  const handleCleanupChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setCleanupLosers(event.target.checked)
  }, [])
  const currentArena = state.current
  const handlePick = useCallback((winnerSessionId: SessionId): void => {
    if (currentArena === null) return
    const message = commitMessage.trim()
    void pickWinner({
      arenaId: currentArena.arenaId,
      winnerSessionId,
      mergeStrategy,
      ...(message === '' ? {} : { commitMessage: message }),
      cleanupLosers,
    })
  }, [cleanupLosers, commitMessage, currentArena, mergeStrategy, pickWinner])
  const handleJudgeHarnessChange = useCallback((event: ChangeEvent<HTMLSelectElement>): void => {
    setJudgeHarness(asArenaHarness(event.target.value))
  }, [])
  const handleJudgeModelChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setJudgeModel(event.target.value)
  }, [])
  const handleJudgeCriteriaChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>): void => {
    setJudgeCriteria(event.target.value)
  }, [])
  const handleRunJudge = useCallback((): void => {
    const model = judgeModel.trim()
    const criteria = judgeCriteria.trim()
    void runJudge({
      judgeHarness: asHarnessId(judgeHarness),
      ...(model === '' ? {} : { judgeModel: model }),
      ...(criteria === '' ? {} : { criteria }),
    })
  }, [judgeCriteria, judgeHarness, judgeModel, runJudge])

  const arena = currentArena
  const focusedSessionId = state.focusedSessionId
  const judgeSessionId = state.judgeSessionId ?? arena?.judgeSessionId ?? null
  const starting = state.busy.includes('start')
  const judging = state.busy.includes('runJudge')
  const picking = state.busy.includes('pickWinner')

  return <section className={css.view} data-arena-view="" data-session-id={sessionId}
    data-arena-id={arena?.arenaId} data-arena-status={arena?.status}
    data-focused-session={focusedSessionId ?? undefined}>
    <header className={css.header}>
      <div className={css.heading}>
        <span className={css.eyebrow}>{t('title')}</span>
        {arena === null ? null : <span className={css.prompt} title={arena.prompt}>{arena.prompt}</span>}
      </div>
      <div className={css.stats}>
        {arena === null ? null
          : <span className={[css.badge, css.statusBadge, css[STATUS_CLASS[arena.status]]].join(' ')}
            data-status={arena.status}>
            <span className={css.statusDot} aria-hidden="true" />
            {t(STATUS_KEYS[arena.status])}
          </span>}
        {arena === null ? null : <span className={css.stat}>{t('baseCommit', { commit: arena.baseCommit })}</span>}
        {arena?.verifyCommand === undefined ? null
          : <span className={css.stat}>{`${t('verifyCommand')}: ${arena.verifyCommand}`}</span>}
        <Button variant="outline" size="sm" disabled={state.status === 'loading'} onClick={handleRefresh}>
          {t('refresh')}
        </Button>
      </div>
    </header>
    {state.status === 'loading' && arena === null
      ? <p className={css.status} role="status">{t('loading')}</p>
      : null}
    {state.error !== null
      ? <p className={css.error} role="alert">{t('loadFailed', { message: state.error })}</p>
      : null}
    {state.actionError !== null
      ? <p className={css.error} role="alert">{t('actionFailed', { message: state.actionError })}</p>
      : null}
    <section className={css.panel} data-arena-launcher-panel="">
      <h3 className={css.sectionTitle}>{t('launcher.title')}</h3>
      <ArenaLauncher busy={starting} onStart={handleStart} t={t} />
    </section>
    {arena === null ? <p className={css.status} role="status">{t('empty')}</p> : <div className={css.body}>
      <div className={css.contestantsHeader}>
        <h3 className={css.sectionTitle}>{t('contestants', { count: arena.contestants.length })}</h3>
        {focusedSessionId === null ? null
          : <Button variant="outline" size="sm" onClick={handleShowAll}>{t('showAll')}</Button>}
      </div>
      <ul className={chipClass(css.grid, focusedSessionId === null ? undefined : css.gridFocused)} data-arena-grid="">
        {arena.contestants.map((contestant) => {
          const focused = focusedSessionId !== null
            && String(focusedSessionId) === String(contestant.sessionId)
          const winner = arena.winnerSessionId !== undefined
            && String(arena.winnerSessionId) === String(contestant.sessionId)
          return <ContestantCard key={contestant.sessionId} contestant={contestant}
            winner={winner} focused={focused}
            pickDisabled={picking || arena.status === 'completed'} picking={picking}
            onFocus={handleFocus} onPick={handlePick} t={t} />
        })}
      </ul>
      {arena.winnerSessionId === undefined ? null
        : <p className={css.notice} role="status" data-winner-session={arena.winnerSessionId}>
          {t('picked', { session: arena.winnerSessionId })}
        </p>}
      <div className={css.decisionBar} data-arena-decision="">
        <label className={css.field}>
          <span className={css.fieldLabel}>{t('mergeStrategy')}</span>
          <select className={css.select} aria-label={t('mergeStrategy')} value={mergeStrategy}
            onChange={handleStrategyChange}>
            {ARENA_MERGE_STRATEGIES.map(strategy => <option key={strategy} value={strategy}>
              {t(STRATEGY_KEYS[strategy])}
            </option>)}
          </select>
        </label>
        <label className={css.field}>
          <span className={css.fieldLabel}>{t('commitMessage')}</span>
          <input className={css.input} aria-label={t('commitMessage')} placeholder={t('commitMessagePlaceholder')}
            value={commitMessage} onChange={handleCommitMessageChange} />
        </label>
        <label className={css.checkboxLabel}>
          <input type="checkbox" checked={cleanupLosers} onChange={handleCleanupChange} />
          <span>{t('cleanupLosers')}</span>
        </label>
      </div>
      <section className={[css.panel, css.judgePanel].join(' ')} data-arena-judge="">
        <h3 className={css.sectionTitle}>{t('judge.title')}</h3>
        <div className={css.formGrid}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('judge.harness')}</span>
            <select className={css.select} aria-label={t('judge.harness')} value={judgeHarness}
              onChange={handleJudgeHarnessChange}>
              {ARENA_HARNESSES.map(harness => <option key={harness} value={harness}>
                {t(HARNESS_LABEL_KEYS[harness])}
              </option>)}
            </select>
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('judge.model')}</span>
            <input className={css.input} aria-label={t('judge.model')} placeholder={t('judge.modelPlaceholder')}
              value={judgeModel} onChange={handleJudgeModelChange} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('judge.criteria')}</span>
            <textarea className={css.textarea} aria-label={t('judge.criteria')}
              placeholder={t('judge.criteriaPlaceholder')} value={judgeCriteria}
              onChange={handleJudgeCriteriaChange} />
          </label>
        </div>
        <div className={css.actionRow}>
          <Button variant="outline" size="sm" disabled={judging} onClick={handleRunJudge}>
            {judging ? t('judge.running') : t('judge.action')}
          </Button>
          {judgeSessionId === null ? null
            : <span className={css.notice} role="status" data-judge-session={judgeSessionId}>
              {t('judge.started', { sessionId: judgeSessionId })}
            </span>}
        </div>
      </section>
    </div>}
  </section>
}
