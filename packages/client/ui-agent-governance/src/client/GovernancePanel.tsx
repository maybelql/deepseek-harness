/**
 * Agent governance settings page: four tabs over optional Host Remote
 * namespaces, covering the toggleable memory panel, AI Guardian execution
 * policy, lifecycle hooks, and the external agent importer.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import {
  Button, Checkbox, Input, Pill, SegmentedControl, Switch, Tag,
  type SegmentedControlOption, type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { AgentGovernanceLocaleKey } from './locales.ts'
import type {
  ExecPolicyAdapter, ExecPolicyRule, GovernanceAdapters, GuardianDecision, GuardianReviewRecord, GuardianReviewerMode,
  GuardianRiskLevel, HookDefinition, HookExecutionRecord, HooksAdapter, HooksSnapshot, ImporterAdapter, ImporterItem,
  ImporterRun, MemoryAdapter, MemoryEntry, MemoryEntryType, MemoryStatus, NewExecPolicyRule, PolicyDecision,
  PolicyRuleKind, PolicyRuleScope, PolicyRuleSource,
} from './remotes.ts'
import styles from './GovernancePanel.module.css'

/** Registration-side face the governance page's slot entry injects. */
export interface GovernanceFace {
  /** Optional Remote adapters bound to this Client context. */
  readonly adapters: GovernanceAdapters
}

/** Props the renderer binds for the Agent governance page. */
export type GovernancePanelProps =
  PropsRuntime<'plugins.item'>
  & PropsLocale<'agentGovernance'>
  & InjectFace<GovernanceFace>

type T = GovernancePanelProps['t']

type GovernanceTab = 'memory' | 'execPolicy' | 'hooks' | 'importer'

const TAB_IDS: readonly GovernanceTab[] = ['memory', 'execPolicy', 'hooks', 'importer']

const TAB_KEYS: Record<GovernanceTab, AgentGovernanceLocaleKey> = {
  memory: 'tab.memory',
  execPolicy: 'tab.policy',
  hooks: 'tab.hooks',
  importer: 'tab.importer',
}

const MEMORY_TYPE_KEYS: Record<MemoryEntryType, AgentGovernanceLocaleKey> = {
  user: 'memory.type.user',
  feedback: 'memory.type.feedback',
  project: 'memory.type.project',
  reference: 'memory.type.reference',
}

const RULE_KIND_KEYS: Record<PolicyRuleKind, AgentGovernanceLocaleKey> = {
  'command-prefix': 'policy.kind.command-prefix',
  'path-glob': 'policy.kind.path-glob',
  'network-host': 'policy.kind.network-host',
  'tool-pattern': 'policy.kind.tool-pattern',
}

const DECISION_KEYS: Record<PolicyDecision, AgentGovernanceLocaleKey> = {
  allow: 'policy.decision.allow',
  deny: 'policy.decision.deny',
  ask: 'policy.decision.ask',
}

const DECISION_TONES: Record<PolicyDecision, TagTone> = {
  allow: 'success',
  deny: 'danger',
  ask: 'warning',
}

const SCOPE_KEYS: Record<PolicyRuleScope, AgentGovernanceLocaleKey> = {
  global: 'policy.scope.global',
  project: 'policy.scope.project',
  session: 'policy.scope.session',
}

const RULE_SOURCE_KEYS: Record<PolicyRuleSource, AgentGovernanceLocaleKey> = {
  user: 'policy.source.user',
  preset: 'policy.source.preset',
  imported: 'policy.source.imported',
}

const RISK_KEYS: Record<GuardianRiskLevel, AgentGovernanceLocaleKey> = {
  low: 'policy.risk.low',
  medium: 'policy.risk.medium',
  high: 'policy.risk.high',
  critical: 'policy.risk.critical',
}

const RISK_TONES: Record<GuardianRiskLevel, TagTone> = {
  low: 'success',
  medium: 'warning',
  high: 'danger',
  critical: 'danger',
}

const REVIEW_DECISION_KEYS: Record<GuardianDecision, AgentGovernanceLocaleKey> = {
  allow: 'policy.recordDecision.allow',
  deny: 'policy.recordDecision.deny',
  escalate: 'policy.recordDecision.escalate',
}

const REVIEW_DECISION_TONES: Record<GuardianDecision, TagTone> = {
  allow: 'success',
  deny: 'danger',
  escalate: 'warning',
}

interface FailureState {
  readonly unavailable: boolean
  readonly message: string
}

interface ImporterGroup {
  readonly source: string
  readonly kind: string
  readonly items: readonly ImporterItem[]
}

function cx(...names: readonly (string | false | undefined)[]): string {
  return names.filter((name): name is string => typeof name === 'string' && name !== '').join(' ')
}

function useAlive() {
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  return alive
}

function failureFrom(outcome: { readonly unavailable: boolean; readonly message: string }): FailureState {
  return { unavailable: outcome.unavailable, message: outcome.message }
}

function parseMemoryType(value: string): MemoryEntryType {
  switch (value) {
    case 'user': return 'user'
    case 'feedback': return 'feedback'
    case 'reference': return 'reference'
    default: return 'project'
  }
}

function parseRuleKind(value: string): PolicyRuleKind {
  switch (value) {
    case 'command-prefix': return 'command-prefix'
    case 'path-glob': return 'path-glob'
    case 'network-host': return 'network-host'
    default: return 'tool-pattern'
  }
}

function parsePolicyDecision(value: string): PolicyDecision {
  switch (value) {
    case 'allow': return 'allow'
    case 'deny': return 'deny'
    default: return 'ask'
  }
}

function parseRuleScope(value: string): PolicyRuleScope {
  return value === 'project' ? 'project' : 'global'
}

function hookCommand(hook: HookDefinition): string {
  return hook.args === undefined || hook.args.length === 0
    ? hook.command
    : `${hook.command} ${hook.args.join(' ')}`
}

function hookDecisionLabel(t: T, decision: string): string {
  switch (decision) {
    case 'allow': return t('hooks.decision.allow')
    case 'deny': return t('hooks.decision.deny')
    case 'block': return t('hooks.decision.block')
    default: return decision
  }
}

function sourceLabel(t: T, source: string): string {
  if (source === 'claude-code') return t('importer.source.claude-code')
  if (source === 'codex') return t('importer.source.codex')
  return source === '' ? t('importer.source.other') : source
}

function kindLabel(t: T, kind: string): string {
  switch (kind) {
    case 'skill': return t('importer.kind.skill')
    case 'rule': return t('importer.kind.rule')
    case 'memory': return t('importer.kind.memory')
    case 'mcp': return t('importer.kind.mcp')
    default: return kind === '' ? t('importer.kind.other') : kind
  }
}

function importStatusLabel(t: T, status: string): string {
  switch (status) {
    case 'imported': return t('importer.status.imported')
    case 'created': return t('importer.status.created')
    case 'planned':
    case 'dry-run': return t('importer.status.planned')
    case 'skipped':
    case 'already-exists': return t('importer.status.skipped')
    case 'failed':
    case 'error': return t('importer.status.failed')
    default: return status
  }
}

function importStatusTone(status: string): TagTone {
  if (status === 'failed' || status === 'error') return 'danger'
  if (status === 'skipped' || status === 'already-exists') return 'neutral'
  if (status === 'planned' || status === 'dry-run') return 'info'
  return 'success'
}

function groupImporterItems(items: readonly ImporterItem[]): readonly ImporterGroup[] {
  const groups = new Map<string, { source: string; kind: string; items: ImporterItem[] }>()
  for (const item of items) {
    const key = `${item.source}\u0000${item.kind}`
    const group = groups.get(key)
    if (group === undefined) groups.set(key, { source: item.source, kind: item.kind, items: [item] })
    else group.items.push(item)
  }
  return [...groups.values()]
}

function secretDetail(item: ImporterItem): string | undefined {
  return item.redactedSecrets.length === 0 ? undefined : item.redactedSecrets.join(', ')
}

function UnavailableNotice({ t, service, detail, onRetry }: {
  readonly t: T
  readonly service: string
  readonly detail: string | undefined
  readonly onRetry: () => void
}): ReactNode {
  return (
    <div className={styles.notice} role="status">
      <div className={styles.noticeTitle}>{t('common.notLoaded')}</div>
      <p className={styles.noticeBody}>{t('common.serviceUnavailable', { service })}</p>
      {detail === undefined ? null : <code className={styles.detail}>{detail}</code>}
      <div className={styles.buttonRow}>
        <Button variant="outline" size="sm" onClick={onRetry}>{t('common.retry')}</Button>
      </div>
    </div>
  )
}

function ErrorBanner({ t, message }: { readonly t: T; readonly message: string }): ReactNode {
  return <div className={styles.error} role="alert">{t('common.error', { message })}</div>
}

function MemoryTab({ t, adapter }: { readonly t: T; readonly adapter: MemoryAdapter }): ReactNode {
  const alive = useAlive()
  const [status, setStatus] = useState<MemoryStatus | undefined>(undefined)
  const [entries, setEntries] = useState<readonly MemoryEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<FailureState | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [content, setContent] = useState('')
  const [entryType, setEntryType] = useState<MemoryEntryType>('project')
  const [formError, setFormError] = useState<string | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void (async () => {
      const outcome = await adapter.status()
      if (cancelled) return
      setLoading(false)
      if (!outcome.ok) {
        setFailure(failureFrom(outcome))
        return
      }
      setFailure(undefined)
      setStatus(outcome.value)
    })()
    return () => { cancelled = true }
  }, [adapter, refresh])

  useEffect(() => {
    let cancelled = false
    const trimmed = query.trim()
    void (async () => {
      const outcome = trimmed === '' ? await adapter.listEntries() : await adapter.searchEntries(trimmed)
      if (cancelled) return
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setActionError(outcome.message)
        return
      }
      setEntries(outcome.value)
    })()
    return () => { cancelled = true }
  }, [adapter, query, refresh])

  const enabled = status?.enabled === true

  const retry = (): void => { setRefresh(value => value + 1) }

  const toggleMemory = (next: boolean): void => {
    if (busy) return
    setBusy(true)
    setActionError(undefined)
    void (async () => {
      const outcome = await adapter.setEnabled(next)
      if (!alive.current) return
      setBusy(false)
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setActionError(outcome.message)
        return
      }
      setFailure(undefined)
      setStatus(outcome.value)
      setRefresh(value => value + 1)
    })()
  }

  const submitMemory = (): void => {
    if (busy) return
    const trimmedName = name.trim()
    if (trimmedName === '' || content.trim() === '') {
      setFormError(t('memory.formRequired'))
      return
    }
    setFormError(undefined)
    setBusy(true)
    setActionError(undefined)
    const trimmedDescription = description.trim()
    void (async () => {
      const outcome = await adapter.saveEntry({
        name: trimmedName,
        content,
        type: entryType,
        ...(trimmedDescription === '' ? {} : { description: trimmedDescription }),
      })
      if (!alive.current) return
      setBusy(false)
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setFormError(t('common.error', { message: outcome.message }))
        return
      }
      setName('')
      setDescription('')
      setContent('')
      setEntryType('project')
      setRefresh(value => value + 1)
    })()
  }

  const removeEntry = (entry: MemoryEntry): void => {
    if (busy) return
    setBusy(true)
    setActionError(undefined)
    void (async () => {
      const outcome = await adapter.deleteEntry(entry.id)
      if (!alive.current) return
      setBusy(false)
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setActionError(outcome.message)
        return
      }
      setRefresh(value => value + 1)
    })()
  }

  if (!adapter.available || failure?.unavailable === true) {
    return (
      <UnavailableNotice
        t={t}
        service={t('service.memory')}
        detail={failure?.message}
        onRetry={retry}
      />
    )
  }

  return (
    <div className={styles.stack}>
      {failure === undefined ? null : <ErrorBanner t={t} message={failure.message} />}
      {actionError === undefined ? null : <ErrorBanner t={t} message={actionError} />}

      <section className={cx(styles.card, styles.toggleCard)} data-state={enabled ? 'on' : 'off'}>
        <div className={styles.toggleInfo}>
          <div className={styles.headingRow}>
            <h3 className={styles.cardTitle}>{t('memory.toggleTitle')}</h3>
            <Pill active={enabled}>{enabled ? t('memory.statusOn') : t('memory.statusOff')}</Pill>
          </div>
          <p className={styles.hint}>{t('memory.toggleHint')}</p>
          {status === undefined
            ? null
            : (
              <p className={styles.meta}>
                {t('memory.countSummary', {
                  global: status.globalEntryCount,
                  project: status.projectEntryCount,
                  pending: status.pendingJobs,
                })}
              </p>
            )}
        </div>
        <div className={styles.toggleControl}>
          <Switch
            checked={enabled}
            onChange={toggleMemory}
            label={t('memory.switchLabel')}
            disabled={busy || status === undefined}
          />
          <span className={enabled ? styles.stateOn : styles.stateOff}>
            {enabled ? t('memory.statusOn') : t('memory.statusOff')}
          </span>
        </div>
      </section>

      {loading && status === undefined
        ? <p className={styles.loading}>{t('common.loading')}</p>
        : enabled
          ? <div className={cx(styles.notice, styles.noticeOn)} role="status">{t('memory.enabledNotice')}</div>
          : <div className={cx(styles.notice, styles.noticeWarn)} role="status">{t('memory.disabledNotice')}</div>}

      <section className={styles.card}>
        <div className={styles.sectionHead}>
          <h3 className={styles.cardTitle}>{t('memory.listTitle')}</h3>
          <div className={styles.searchRow}>
            <Input
              className={styles.searchInput ?? ''}
              aria-label={t('memory.searchLabel')}
              placeholder={t('memory.searchPlaceholder')}
              value={query}
              onChange={(event) => { setQuery(event.target.value) }}
            />
          </div>
        </div>
        {entries.length === 0
          ? <p className={styles.empty}>{enabled ? t('memory.listEmpty') : t('memory.listEmptyDisabled')}</p>
          : (
            <ul className={styles.list}>
              {entries.map(entry => (
                <li key={entry.id} className={styles.row}>
                  <div className={styles.rowHead}>
                    <div className={styles.rowTitleRow}>
                      <span className={styles.rowTitle}>{entry.name}</span>
                      <Tag tone="info">{t(MEMORY_TYPE_KEYS[entry.type])}</Tag>
                      <Tag tone="neutral">
                        {entry.scope === 'project' ? t('memory.scope.project') : t('memory.scope.global')}
                      </Tag>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      aria-label={t('memory.deleteLabel', { name: entry.name })}
                      onClick={() => { removeEntry(entry) }}
                    >
                      {t('common.delete')}
                    </Button>
                  </div>
                  {entry.description === '' ? null : <p className={styles.rowDesc}>{entry.description}</p>}
                  {entry.content === '' ? null : <p className={styles.rowBody}>{entry.content}</p>}
                  <div className={styles.rowMetaRow}>
                    {entry.updatedAt === '' ? null : <span>{t('memory.updatedAt', { time: entry.updatedAt })}</span>}
                    {entry.tags === undefined || entry.tags.length === 0
                      ? null
                      : (
                        <span className={styles.tags}>
                          {entry.tags.map(tag => <Tag key={tag} tone="quiet">{tag}</Tag>)}
                        </span>
                      )}
                    {entry.filePath === '' ? null : <code className={styles.path} title={entry.filePath}>{entry.filePath}</code>}
                  </div>
                </li>
              ))}
            </ul>
          )}
      </section>

      <section className={styles.card}>
        <div className={styles.sectionHead}>
          <div>
            <h3 className={styles.cardTitle}>{t('memory.addTitle')}</h3>
            <p className={styles.hint}>{t('memory.addHint')}</p>
          </div>
        </div>
        {enabled ? null : <p className={styles.hintWarn}>{t('memory.addDisabled')}</p>}
        <form className={styles.form} onSubmit={(event) => { event.preventDefault(); submitMemory() }}>
          <div className={styles.formGrid}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('memory.nameLabel')}</span>
              <Input
                className={styles.inputFull ?? ''}
                value={name}
                placeholder={t('memory.namePlaceholder')}
                disabled={!enabled || busy}
                onChange={(event) => { setName(event.target.value) }}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('memory.typeLabel')}</span>
              <select
                className={styles.select}
                value={entryType}
                disabled={!enabled || busy}
                onChange={(event) => { setEntryType(parseMemoryType(event.target.value)) }}
              >
                <option value="user">{t('memory.type.user')}</option>
                <option value="feedback">{t('memory.type.feedback')}</option>
                <option value="project">{t('memory.type.project')}</option>
                <option value="reference">{t('memory.type.reference')}</option>
              </select>
            </label>
            <label className={cx(styles.field, styles.fieldFull)}>
              <span className={styles.fieldLabel}>{t('memory.descriptionLabel')}</span>
              <Input
                className={styles.inputFull ?? ''}
                value={description}
                placeholder={t('memory.descriptionPlaceholder')}
                disabled={!enabled || busy}
                onChange={(event) => { setDescription(event.target.value) }}
              />
            </label>
            <label className={cx(styles.field, styles.fieldFull)}>
              <span className={styles.fieldLabel}>{t('memory.contentLabel')}</span>
              <textarea
                className={styles.textarea}
                rows={4}
                value={content}
                placeholder={t('memory.contentPlaceholder')}
                disabled={!enabled || busy}
                onChange={(event) => { setContent(event.target.value) }}
              />
            </label>
          </div>
          {formError === undefined ? null : <p className={styles.formError} role="alert">{formError}</p>}
          <div className={styles.buttonRow}>
            <Button type="submit" variant="primary" size="sm" disabled={!enabled || busy}>
              {busy ? t('memory.adding') : t('common.add')}
            </Button>
          </div>
        </form>
      </section>
    </div>
  )
}

function PolicyTab({ t, adapter }: { readonly t: T; readonly adapter: ExecPolicyAdapter }): ReactNode {
  const alive = useAlive()
  const [rules, setRules] = useState<readonly ExecPolicyRule[]>([])
  const [mode, setMode] = useState<GuardianReviewerMode>('user')
  const [maxRisk, setMaxRisk] = useState<'low' | 'medium'>('low')
  const [audit, setAudit] = useState<readonly GuardianReviewRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<FailureState | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [kind, setKind] = useState<PolicyRuleKind>('command-prefix')
  const [decision, setDecision] = useState<PolicyDecision>('deny')
  const [scope, setScope] = useState<PolicyRuleScope>('global')
  const [prefixText, setPrefixText] = useState('')
  const [patternText, setPatternText] = useState('')
  const [toolText, setToolText] = useState('')
  const [reasonText, setReasonText] = useState('')
  const [formError, setFormError] = useState<string | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void (async () => {
      const [rulesOutcome, modeOutcome, auditOutcome] = await Promise.all([
        adapter.listRules(),
        adapter.getReviewerMode(),
        adapter.listGuardianAudit(50),
      ])
      if (cancelled) return
      setLoading(false)
      if (!rulesOutcome.ok) {
        setFailure(failureFrom(rulesOutcome))
        return
      }
      if (!modeOutcome.ok) {
        setFailure(failureFrom(modeOutcome))
        return
      }
      if (!auditOutcome.ok) {
        setFailure(failureFrom(auditOutcome))
        return
      }
      setFailure(undefined)
      setRules(rulesOutcome.value)
      setMode(modeOutcome.value.mode)
      setMaxRisk(modeOutcome.value.maxAutoAllowRisk)
      setAudit(auditOutcome.value)
    })()
    return () => { cancelled = true }
  }, [adapter, refresh])

  const retry = (): void => { setRefresh(value => value + 1) }

  const reviewerOptions: readonly SegmentedControlOption<GuardianReviewerMode>[] = [
    { value: 'user', label: t('policy.mode.user') },
    { value: 'guardian', label: t('policy.mode.guardian') },
  ]

  const changeMode = (next: GuardianReviewerMode): void => {
    if (busy) return
    setBusy(true)
    setActionError(undefined)
    void (async () => {
      const outcome = await adapter.setReviewerMode(next)
      if (!alive.current) return
      setBusy(false)
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setActionError(outcome.message)
        return
      }
      setMode(outcome.value.mode)
      setMaxRisk(outcome.value.maxAutoAllowRisk)
    })()
  }

  const addRule = (): void => {
    if (busy) return
    const trimmedTool = toolText.trim()
    const trimmedReason = reasonText.trim()
    let request: NewExecPolicyRule
    if (kind === 'command-prefix') {
      const prefix = prefixText.trim().split(/\s+/).filter(token => token !== '')
      if (prefix.length === 0) {
        setFormError(t('policy.ruleInvalid'))
        return
      }
      request = {
        kind,
        scope,
        decision,
        prefix,
        ...(trimmedTool === '' ? {} : { tool: trimmedTool }),
        ...(trimmedReason === '' ? {} : { reason: trimmedReason }),
      }
    } else {
      const pattern = patternText.trim()
      if (pattern === '') {
        setFormError(t('policy.ruleInvalid'))
        return
      }
      request = {
        kind,
        scope,
        decision,
        pattern,
        ...(trimmedTool === '' ? {} : { tool: trimmedTool }),
        ...(trimmedReason === '' ? {} : { reason: trimmedReason }),
      }
    }
    setFormError(undefined)
    setBusy(true)
    setActionError(undefined)
    void (async () => {
      const outcome = await adapter.addRule(request)
      if (!alive.current) return
      setBusy(false)
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setFormError(t('common.error', { message: outcome.message }))
        return
      }
      setPrefixText('')
      setPatternText('')
      setToolText('')
      setReasonText('')
      setRefresh(value => value + 1)
    })()
  }

  const removeRule = (id: string): void => {
    if (busy) return
    setBusy(true)
    setActionError(undefined)
    void (async () => {
      const outcome = await adapter.removeRule(id)
      if (!alive.current) return
      setBusy(false)
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setActionError(outcome.message)
        return
      }
      setRefresh(value => value + 1)
    })()
  }

  const overrideReview = (reviewId: string): void => {
    if (busy) return
    setBusy(true)
    setActionError(undefined)
    void (async () => {
      const outcome = await adapter.overrideGuardianDenial(reviewId, t('policy.auditOverrideReason'))
      if (!alive.current) return
      setBusy(false)
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setActionError(outcome.message)
        return
      }
      if (!outcome.value.overridden) {
        setActionError(t('policy.auditOverrideFailed'))
        return
      }
      setRefresh(value => value + 1)
    })()
  }

  if (!adapter.available || failure?.unavailable === true) {
    return (
      <UnavailableNotice
        t={t}
        service={t('service.policy')}
        detail={failure?.message}
        onRetry={retry}
      />
    )
  }

  const patternPlaceholder = (): string => {
    switch (kind) {
      case 'path-glob': return t('policy.patternPlaceholder')
      case 'network-host': return t('policy.hostPatternPlaceholder')
      default: return t('policy.toolPatternPlaceholder')
    }
  }

  return (
    <div className={styles.stack}>
      {failure === undefined ? null : <ErrorBanner t={t} message={failure.message} />}
      {actionError === undefined ? null : <ErrorBanner t={t} message={actionError} />}

      <section className={styles.card}>
        <div className={styles.sectionHead}>
          <div>
            <h3 className={styles.cardTitle}>{t('policy.modeTitle')}</h3>
            <p className={styles.hint}>
              {mode === 'guardian'
                ? t('policy.modeDescription.guardian')
                : t('policy.modeDescription.user')}
            </p>
          </div>
        </div>
        <SegmentedControl
          id="agent-governance-reviewer-mode"
          value={mode}
          options={reviewerOptions}
          onChange={changeMode}
          label={t('policy.modeLabel')}
          disabled={busy || loading}
        />
        <p className={cx(styles.notice, mode === 'guardian' ? styles.noticeOn : styles.noticeWarn)} role="status">
          {mode === 'guardian'
            ? t('policy.modeGuardianHint', { risk: t(RISK_KEYS[maxRisk]) })
            : t('policy.modeUserHint')}
        </p>
      </section>

      <section className={styles.card}>
        <div className={styles.sectionHead}>
          <h3 className={styles.cardTitle}>{t('policy.rulesTitle')}</h3>
        </div>
        {rules.length === 0
          ? <p className={styles.empty}>{t('policy.rulesEmpty')}</p>
          : (
            <ul className={styles.list}>
              {rules.map(rule => (
                <li key={rule.id} className={styles.row}>
                  <div className={styles.rowHead}>
                    <div className={styles.rowTitleRow}>
                      <Tag tone="info">{t(RULE_KIND_KEYS[rule.kind])}</Tag>
                      <Tag tone={DECISION_TONES[rule.decision]}>{t(DECISION_KEYS[rule.decision])}</Tag>
                      <Tag tone="neutral">{t(SCOPE_KEYS[rule.scope])}</Tag>
                      {rule.tool === undefined || rule.tool === ''
                        ? null
                        : <Tag tone="quiet">{t('policy.ruleTool', { tool: rule.tool })}</Tag>}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      aria-label={t('policy.removeRuleLabel', { id: rule.id })}
                      onClick={() => { removeRule(rule.id) }}
                    >
                      {t('common.delete')}
                    </Button>
                  </div>
                  <div className={styles.rowBody}>
                    {rule.prefix === undefined || rule.prefix.length === 0
                      ? null
                      : <code className={styles.code}>{rule.prefix.join(' ')}</code>}
                    {rule.pattern === undefined || rule.pattern === ''
                      ? null
                      : <code className={styles.code}>{rule.pattern}</code>}
                  </div>
                  {rule.reason === undefined || rule.reason === '' ? null : <p className={styles.rowDesc}>{rule.reason}</p>}
                  <div className={styles.rowMetaRow}>
                    <span>{t('policy.ruleSource', { source: t(RULE_SOURCE_KEYS[rule.source]) })}</span>
                    {rule.createdAt === '' ? null : <span>{t('policy.ruleCreatedAt', { time: rule.createdAt })}</span>}
                  </div>
                </li>
              ))}
            </ul>
          )}

        <div className={styles.divider} />

        <div className={styles.sectionHead}>
          <div>
            <h4 className={styles.subTitle}>{t('policy.addRuleTitle')}</h4>
          </div>
        </div>
        <form className={styles.form} onSubmit={(event) => { event.preventDefault(); addRule() }}>
          <div className={styles.formGrid}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('policy.ruleKindLabel')}</span>
              <select
                className={styles.select}
                value={kind}
                disabled={busy}
                onChange={(event) => { setKind(parseRuleKind(event.target.value)) }}
              >
                <option value="command-prefix">{t('policy.kind.command-prefix')}</option>
                <option value="path-glob">{t('policy.kind.path-glob')}</option>
                <option value="network-host">{t('policy.kind.network-host')}</option>
                <option value="tool-pattern">{t('policy.kind.tool-pattern')}</option>
              </select>
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('policy.decisionLabel')}</span>
              <select
                className={styles.select}
                value={decision}
                disabled={busy}
                onChange={(event) => { setDecision(parsePolicyDecision(event.target.value)) }}
              >
                <option value="allow">{t('policy.decision.allow')}</option>
                <option value="deny">{t('policy.decision.deny')}</option>
                <option value="ask">{t('policy.decision.ask')}</option>
              </select>
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('policy.scopeLabel')}</span>
              <select
                className={styles.select}
                value={scope}
                disabled={busy}
                onChange={(event) => { setScope(parseRuleScope(event.target.value)) }}
              >
                <option value="global">{t('policy.scope.global')}</option>
                <option value="project">{t('policy.scope.project')}</option>
              </select>
            </label>
            {kind === 'command-prefix'
              ? (
                <label className={cx(styles.field, styles.fieldFull)}>
                  <span className={styles.fieldLabel}>{t('policy.prefixLabel')}</span>
                  <Input
                    className={styles.inputFull ?? ''}
                    value={prefixText}
                    placeholder={t('policy.prefixPlaceholder')}
                    disabled={busy}
                    onChange={(event) => { setPrefixText(event.target.value) }}
                  />
                </label>
              )
              : (
                <label className={cx(styles.field, styles.fieldFull)}>
                  <span className={styles.fieldLabel}>{t('policy.patternLabel')}</span>
                  <Input
                    className={styles.inputFull ?? ''}
                    value={patternText}
                    placeholder={patternPlaceholder()}
                    disabled={busy}
                    onChange={(event) => { setPatternText(event.target.value) }}
                  />
                </label>
              )}
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('policy.toolLabel')}</span>
              <Input
                className={styles.inputFull ?? ''}
                value={toolText}
                placeholder={t('policy.toolPlaceholder')}
                disabled={busy}
                onChange={(event) => { setToolText(event.target.value) }}
              />
            </label>
            <label className={cx(styles.field, styles.fieldFull)}>
              <span className={styles.fieldLabel}>{t('policy.reasonLabel')}</span>
              <Input
                className={styles.inputFull ?? ''}
                value={reasonText}
                placeholder={t('policy.reasonPlaceholder')}
                disabled={busy}
                onChange={(event) => { setReasonText(event.target.value) }}
              />
            </label>
          </div>
          {formError === undefined ? null : <p className={styles.formError} role="alert">{formError}</p>}
          <div className={styles.buttonRow}>
            <Button type="submit" variant="primary" size="sm" disabled={busy}>
              {busy ? t('policy.addingRule') : t('policy.addRule')}
            </Button>
          </div>
        </form>
      </section>

      <section className={styles.card}>
        <div className={styles.sectionHead}>
          <h3 className={styles.cardTitle}>{t('policy.auditTitle')}</h3>
        </div>
        {audit.length === 0
          ? <p className={styles.empty}>{t('policy.auditEmpty')}</p>
          : (
            <ul className={styles.list}>
              {[...audit].reverse().map(review => (
                <li key={review.id} className={styles.row}>
                  <div className={styles.rowHead}>
                    <div className={styles.rowTitleRow}>
                      <span className={styles.rowTitle}>{review.toolName}</span>
                      <Tag tone={RISK_TONES[review.riskLevel]}>{t(RISK_KEYS[review.riskLevel])}</Tag>
                      <Tag tone={REVIEW_DECISION_TONES[review.decision]}>{t(REVIEW_DECISION_KEYS[review.decision])}</Tag>
                      {review.overridden === true ? <Tag tone="neutral">{t('policy.auditOverridden')}</Tag> : null}
                    </div>
                    {review.overridden !== true && review.decision !== 'allow'
                      ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          aria-label={t('policy.auditOverride')}
                          onClick={() => { overrideReview(review.id) }}
                        >
                          {t('policy.auditOverride')}
                        </Button>
                      )
                      : null}
                  </div>
                  {review.summary === '' ? null : <p className={styles.rowDesc}>{review.summary}</p>}
                  {review.rationale === '' ? null : <p className={styles.rowBody}>{review.rationale}</p>}
                  <div className={styles.rowMetaRow}>
                    {review.createdAt === '' ? null : <span>{t('policy.auditTime', { time: review.createdAt })}</span>}
                    {review.sessionId === undefined
                      ? null
                      : <span>{t('policy.auditSession', { session: review.sessionId })}</span>}
                  </div>
                </li>
              ))}
            </ul>
          )}
      </section>
    </div>
  )
}

function HooksTab({ t, adapter }: { readonly t: T; readonly adapter: HooksAdapter }): ReactNode {
  const alive = useAlive()
  const [workspaceDraft, setWorkspaceDraft] = useState('')
  const [workspaceRoot, setWorkspaceRoot] = useState('')
  const [snapshot, setSnapshot] = useState<HooksSnapshot | undefined>(undefined)
  const [runs, setRuns] = useState<readonly HookExecutionRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<FailureState | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void (async () => {
      const [hooksOutcome, runsOutcome] = await Promise.all([
        adapter.listHooks(workspaceRoot === '' ? undefined : workspaceRoot),
        adapter.listHookRuns(50),
      ])
      if (cancelled) return
      setLoading(false)
      if (!hooksOutcome.ok) {
        setFailure(failureFrom(hooksOutcome))
        return
      }
      if (!runsOutcome.ok) {
        setFailure(failureFrom(runsOutcome))
        return
      }
      setFailure(undefined)
      setSnapshot(hooksOutcome.value)
      setRuns(runsOutcome.value)
    })()
    return () => { cancelled = true }
  }, [adapter, workspaceRoot, refresh])

  const retry = (): void => { setRefresh(value => value + 1) }

  const applyWorkspace = (): void => {
    setWorkspaceRoot(workspaceDraft.trim())
    setRefresh(value => value + 1)
  }

  const changeTrust = (trusted: boolean): void => {
    const target = workspaceRoot.trim()
    if (busy || target === '') return
    setBusy(true)
    setActionError(undefined)
    void (async () => {
      const outcome = await adapter.setWorkspaceTrust(target, trusted)
      if (!alive.current) return
      setBusy(false)
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setActionError(outcome.message)
        return
      }
      setRefresh(value => value + 1)
    })()
  }

  if (!adapter.available || failure?.unavailable === true) {
    return (
      <UnavailableNotice
        t={t}
        service={t('service.hooks')}
        detail={failure?.message}
        onRetry={retry}
      />
    )
  }

  const hooks = snapshot?.hooks ?? []
  const trusted = snapshot?.workspaceTrusted === true

  return (
    <div className={styles.stack}>
      {failure === undefined ? null : <ErrorBanner t={t} message={failure.message} />}
      {actionError === undefined ? null : <ErrorBanner t={t} message={actionError} />}

      <section className={styles.card}>
        <div className={styles.sectionHead}>
          <div>
            <h3 className={styles.cardTitle}>{t('hooks.workspaceTitle')}</h3>
            <p className={styles.hint}>{t('hooks.trustHint')}</p>
          </div>
        </div>
        <form
          className={cx(styles.inlineForm, styles.scanRow)}
          onSubmit={(event) => { event.preventDefault(); applyWorkspace() }}
        >
          <label className={cx(styles.field, styles.fieldGrow)}>
            <span className={styles.fieldLabel}>{t('hooks.workspaceLabel')}</span>
            <Input
              className={styles.inputFull ?? ''}
              value={workspaceDraft}
              placeholder={t('hooks.workspacePlaceholder')}
              onChange={(event) => { setWorkspaceDraft(event.target.value) }}
            />
          </label>
          <Button type="submit" variant="outline" size="sm" disabled={loading}>
            {t('hooks.workspaceApply')}
          </Button>
        </form>
        {workspaceRoot === ''
          ? <p className={styles.hint}>{t('hooks.workspaceRequired')}</p>
          : (
            <div className={styles.trustPanel}>
              <div className={styles.badges}>
                <Tag tone={trusted ? 'success' : 'warning'}>
                  {trusted ? t('hooks.trusted') : t('hooks.untrusted')}
                </Tag>
                {snapshot?.fingerprint === undefined
                  ? null
                  : (
                    <code className={styles.code} title={snapshot.fingerprint}>
                      {t('hooks.fingerprint', { fingerprint: snapshot.fingerprint })}
                    </code>
                  )}
              </div>
              <div className={styles.buttonRow}>
                {trusted
                  ? (
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => { changeTrust(false) }}>
                      {t('hooks.revoke')}
                    </Button>
                  )
                  : (
                    <Button variant="primary" size="sm" disabled={busy} onClick={() => { changeTrust(true) }}>
                      {t('hooks.trust')}
                    </Button>
                  )}
              </div>
            </div>
          )}
      </section>

      <section className={styles.card}>
        <div className={styles.sectionHead}>
          <h3 className={styles.cardTitle}>{t('hooks.hooksTitle')}</h3>
        </div>
        {loading && snapshot === undefined
          ? <p className={styles.loading}>{t('common.loading')}</p>
          : hooks.length === 0
            ? <p className={styles.empty}>{t('hooks.empty')}</p>
            : (
              <ul className={styles.list}>
                {hooks.map(hook => (
                  <li key={`${hook.scope}:${hook.id}`} className={styles.row}>
                    <div className={styles.rowHead}>
                      <div className={styles.rowTitleRow}>
                        <span className={styles.rowTitle}>{hook.id}</span>
                        <Tag tone="info">{hook.event}</Tag>
                        <Tag tone={hook.scope === 'project' ? 'warning' : 'neutral'}>
                          {hook.scope === 'project' ? t('hooks.scope.project') : t('hooks.scope.global')}
                        </Tag>
                        <Tag tone={hook.enabled === false ? 'neutral' : 'success'}>
                          {hook.enabled === false ? t('hooks.disabled') : t('hooks.enabled')}
                        </Tag>
                      </div>
                    </div>
                    <div className={styles.rowBody}>
                      <code className={styles.code}>{hookCommand(hook)}</code>
                    </div>
                    {hook.matcher === undefined || hook.matcher === ''
                      ? null
                      : <p className={styles.rowDesc}>{t('hooks.matcherLabel', { matcher: hook.matcher })}</p>}
                    <div className={styles.rowMetaRow}>
                      {hook.timeoutMs === undefined
                        ? null
                        : <span>{t('hooks.timeout', { ms: hook.timeoutMs })}</span>}
                      {hook.failPolicy === undefined
                        ? null
                        : (
                          <span>
                            {t('hooks.failPolicy', {
                              policy: hook.failPolicy === 'closed'
                                ? t('hooks.failPolicy.closed')
                                : t('hooks.failPolicy.open'),
                            })}
                          </span>
                        )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
      </section>

      <section className={styles.card}>
        <div className={styles.sectionHead}>
          <h3 className={styles.cardTitle}>{t('hooks.runsTitle')}</h3>
        </div>
        {runs.length === 0
          ? <p className={styles.empty}>{t('hooks.runsEmpty')}</p>
          : (
            <ul className={styles.list}>
              {[...runs].reverse().map(run => (
                <li key={run.id} className={styles.row}>
                  <div className={styles.rowHead}>
                    <div className={styles.rowTitleRow}>
                      <span className={styles.rowTitle}>{run.hookId}</span>
                      <Tag tone="info">{run.event}</Tag>
                      <Tag tone={run.ok ? 'success' : 'danger'}>
                        {run.ok ? t('hooks.runsOk') : t('hooks.runsFailed')}
                      </Tag>
                    </div>
                  </div>
                  <div className={styles.rowMetaRow}>
                    {run.timestamp === '' ? null : <span>{run.timestamp}</span>}
                    <span>{t('hooks.runDuration', { ms: run.durationMs })}</span>
                    <span>
                      {run.exitCode === null
                        ? t('hooks.runExitNone')
                        : t('hooks.runExit', { code: run.exitCode })}
                    </span>
                    {run.toolName === undefined
                      ? null
                      : <span>{t('hooks.runTool', { tool: run.toolName })}</span>}
                  </div>
                  {run.decision?.decision === undefined
                    ? null
                    : (
                      <p className={styles.rowDesc}>
                        {t('hooks.runDecision', { decision: hookDecisionLabel(t, run.decision.decision) })}
                      </p>
                    )}
                  {run.error === undefined
                    ? null
                    : <p className={styles.formError}>{t('hooks.runError', { error: run.error })}</p>}
                </li>
              ))}
            </ul>
          )}
      </section>
    </div>
  )
}

function ImporterTab({ t, adapter }: { readonly t: T; readonly adapter: ImporterAdapter }): ReactNode {
  const alive = useAlive()
  const [workspace, setWorkspace] = useState('')
  const [items, setItems] = useState<readonly ImporterItem[]>([])
  const [detected, setDetected] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [history, setHistory] = useState<readonly ImporterRun[]>([])
  const [result, setResult] = useState<ImporterRun | undefined>(undefined)
  const [detecting, setDetecting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<FailureState | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const outcome = await adapter.listHistory()
      if (cancelled) return
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setActionError(outcome.message)
        return
      }
      setHistory(outcome.value)
    })()
    return () => { cancelled = true }
  }, [adapter, refresh])

  const retry = (): void => { setRefresh(value => value + 1) }

  const detect = (): void => {
    if (detecting || busy) return
    setDetecting(true)
    setActionError(undefined)
    const target = workspace.trim()
    void (async () => {
      const outcome = await adapter.detect(target === '' ? undefined : target)
      if (!alive.current) return
      setDetecting(false)
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setActionError(outcome.message)
        return
      }
      setItems(outcome.value)
      setDetected(true)
      setSelected(new Set())
    })()
  }

  const toggleSelected = (id: string, checked: boolean): void => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const runImport = (dryRun: boolean): void => {
    if (busy) return
    if (selected.size === 0) {
      setActionError(t('importer.selectFirst'))
      return
    }
    const itemIds = items.filter(item => selected.has(item.id)).map(item => item.id)
    const target = workspace.trim()
    setBusy(true)
    setActionError(undefined)
    void (async () => {
      const outcome = await adapter.importItems(itemIds, {
        dryRun,
        ...(target === '' ? {} : { targetWorkspace: target }),
      })
      if (!alive.current) return
      setBusy(false)
      if (!outcome.ok) {
        if (outcome.unavailable) setFailure(failureFrom(outcome))
        else setActionError(outcome.message)
        return
      }
      setResult(outcome.value)
      if (!dryRun) {
        setRefresh(value => value + 1)
        const refreshed = await adapter.detect(target === '' ? undefined : target)
        if (!alive.current) return
        if (refreshed.ok) setItems(refreshed.value)
        setSelected(new Set())
      }
    })()
  }

  const groups = useMemo(() => groupImporterItems(items), [items])

  if (!adapter.available || failure?.unavailable === true) {
    return (
      <UnavailableNotice
        t={t}
        service={t('service.importer')}
        detail={failure?.message}
        onRetry={retry}
      />
    )
  }

  return (
    <div className={styles.stack}>
      {failure === undefined ? null : <ErrorBanner t={t} message={failure.message} />}
      {actionError === undefined ? null : <ErrorBanner t={t} message={actionError} />}

      <section className={styles.card}>
        <div className={styles.sectionHead}>
          <div>
            <h3 className={styles.cardTitle}>{t('importer.title')}</h3>
            <p className={styles.hint}>{t('importer.description')}</p>
          </div>
        </div>
        <div className={styles.scanRow}>
          <label className={cx(styles.field, styles.fieldGrow)}>
            <span className={styles.fieldLabel}>{t('importer.workspaceLabel')}</span>
            <Input
              className={styles.inputFull ?? ''}
              value={workspace}
              placeholder={t('importer.workspacePlaceholder')}
              onChange={(event) => { setWorkspace(event.target.value) }}
            />
          </label>
          <Button variant="primary" size="sm" disabled={detecting || busy} onClick={detect}>
            {detecting ? t('importer.detecting') : t('importer.detect')}
          </Button>
        </div>

        {detecting ? <p className={styles.loading}>{t('common.loading')}</p> : null}
        {items.length > 0
          ? (
            <>
              <p className={styles.meta}>{t('importer.detected', { count: items.length })}</p>
              {groups.map(group => (
                <div key={`${group.source}:${group.kind}`} className={styles.group}>
                  <div className={styles.groupHead}>
                    <span className={styles.groupTitle}>{sourceLabel(t, group.source)}</span>
                    <Tag tone="info">{kindLabel(t, group.kind)}</Tag>
                  </div>
                  <ul className={styles.list}>
                    {group.items.map((item) => {
                      const secrets = secretDetail(item)
                      return (
                        <li key={item.id} className={styles.row}>
                          <div className={styles.rowHead}>
                            <Checkbox
                              checked={selected.has(item.id)}
                              disabled={item.alreadyImported || busy}
                              label={item.name}
                              onChange={(checked) => { toggleSelected(item.id, checked) }}
                            />
                            <div className={styles.badges}>
                              {item.alreadyImported ? <Tag tone="neutral">{t('importer.alreadyImported')}</Tag> : null}
                              {item.redactedSecretCount > 0
                                ? (
                                  <span title={secrets}>
                                    <Tag tone="warning">
                                      {t('importer.secretBadge', { count: item.redactedSecretCount })}
                                    </Tag>
                                  </span>
                                )
                                : null}
                            </div>
                          </div>
                          {item.description === '' ? null : <p className={styles.rowDesc}>{item.description}</p>}
                          {item.sourcePath === ''
                            ? null
                            : <code className={styles.path} title={item.sourcePath}>{item.sourcePath}</code>}
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ))}
              <div className={styles.buttonRow}>
                <span className={styles.meta}>{t('importer.selectedCount', { count: selected.size })}</span>
                <Button variant="outline" size="sm" disabled={busy || selected.size === 0} onClick={() => { runImport(true) }}>
                  {t('importer.dryRun')}
                </Button>
                <Button variant="primary" size="sm" disabled={busy || selected.size === 0} onClick={() => { runImport(false) }}>
                  {busy ? t('importer.running') : t('importer.import')}
                </Button>
              </div>
            </>
          )
          : detected ? <p className={styles.empty}>{t('importer.empty')}</p> : null}
      </section>

      {result === undefined
        ? null
        : (
          <section className={styles.card}>
            <div className={styles.sectionHead}>
              <div>
                <h3 className={styles.cardTitle}>{t('importer.resultTitle')}</h3>
                <div className={styles.badges}>
                  <Tag tone={result.dryRun ? 'info' : 'success'}>
                    {result.dryRun ? t('importer.resultDryRun') : t('importer.resultImported')}
                  </Tag>
                  <span className={styles.meta}>{t('importer.resultId', { id: result.importId })}</span>
                  <span className={styles.meta}>{t('importer.resultAt', { time: result.importedAt })}</span>
                </div>
              </div>
            </div>
            {result.results.length === 0
              ? <p className={styles.empty}>{t('common.empty')}</p>
              : (
                <ul className={styles.list}>
                  {result.results.map((entry, index) => (
                    <li key={`${entry.id}:${index}`} className={styles.resultRow}>
                      <div className={styles.rowTitleRow}>
                        <span className={styles.rowTitle}>{entry.name}</span>
                        <Tag tone="neutral">{kindLabel(t, entry.kind)}</Tag>
                        <Tag tone={importStatusTone(entry.status)}>{importStatusLabel(t, entry.status)}</Tag>
                      </div>
                      {entry.targetPath === undefined
                        ? null
                        : (
                          <code className={styles.path} title={entry.targetPath}>
                            {t('importer.resultTarget', { path: entry.targetPath })}
                          </code>
                        )}
                      {entry.error === undefined
                        ? null
                        : <p className={styles.formError}>{t('importer.resultError', { error: entry.error })}</p>}
                    </li>
                  ))}
                </ul>
              )}
          </section>
        )}

      <section className={styles.card}>
        <div className={styles.sectionHead}>
          <h3 className={styles.cardTitle}>{t('importer.historyTitle')}</h3>
        </div>
        {history.length === 0
          ? <p className={styles.empty}>{t('importer.historyEmpty')}</p>
          : (
            <ul className={styles.list}>
              {[...history].reverse().map((record) => {
                const succeeded = record.results.filter(entry => entry.status !== 'failed' && entry.status !== 'error').length
                const failed = record.results.length - succeeded
                return (
                  <li key={record.importId} className={styles.row}>
                    <div className={styles.rowTitleRow}>
                      <span className={styles.rowTitle}>{record.importId}</span>
                      <Tag tone={record.dryRun ? 'info' : 'success'}>
                        {record.dryRun ? t('importer.historyDryRun') : t('importer.historyActual')}
                      </Tag>
                    </div>
                    <div className={styles.rowMetaRow}>
                      {record.importedAt === '' ? null : <span>{record.importedAt}</span>}
                      <span>{t('importer.historySummary', { ok: succeeded, failed })}</span>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
      </section>
    </div>
  )
}

/**
 * Render the governance page's one-liner or its tabbed management surface, as the Plugins page asks.
 * @param props - the view asked for, locale copy, and the injected Remote adapters.
 * @returns the one-liner, or the tabbed governance panel.
 */
export function GovernancePanel(props: GovernancePanelProps): ReactNode {
  const { t, view, adapters } = props
  const [tab, setTab] = useState<GovernanceTab>('memory')

  if (view === 'summary') return t('settings.description')

  return (
    <section className={styles.panel} aria-label={t('settings.title')}>
      <div className={styles.tabBar} role="tablist" aria-label={t('tabs.label')}>
        {TAB_IDS.map((id) => {
          const active = id === tab
          return (
            <button
              key={id}
              type="button"
              role="tab"
              id={`agent-governance-tab-${id}`}
              aria-selected={active}
              aria-controls={`agent-governance-panel-${id}`}
              tabIndex={active ? 0 : -1}
              className={cx(styles.tab, active && styles.tabActive)}
              onClick={() => { setTab(id) }}
            >
              {t(TAB_KEYS[id])}
            </button>
          )
        })}
      </div>
      <div
        className={styles.tabPanel}
        role="tabpanel"
        id={`agent-governance-panel-${tab}`}
        aria-labelledby={`agent-governance-tab-${tab}`}
      >
        {tab === 'memory' ? <MemoryTab t={t} adapter={adapters.memory} /> : null}
        {tab === 'execPolicy' ? <PolicyTab t={t} adapter={adapters.execPolicy} /> : null}
        {tab === 'hooks' ? <HooksTab t={t} adapter={adapters.hooks} /> : null}
        {tab === 'importer' ? <ImporterTab t={t} adapter={adapters.importer} /> : null}
      </div>
    </section>
  )
}
