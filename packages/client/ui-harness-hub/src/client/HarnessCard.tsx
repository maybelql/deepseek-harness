/** One harness card: install, sign-in, models, probe notes, self-check outcome, and the harness's own actions. */
import { useCallback, useState, type ReactNode, type SubmitEvent } from 'react'
import type {
  HarnessConnectivityResult, HarnessDescriptor, HarnessPermissionMode, HarnessProvisionProgress,
} from '@deepseek-ai/dsh-api-remotes/client'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HarnessLoginState } from './hub-store.ts'
import type { HarnessHubKey } from './locales.ts'
import type { HarnessHubSectionProps } from './HarnessHubSection.tsx'
import css from './HarnessHubSection.module.css'

/** Locale key of each unauthenticated sign-in hint. */
const LOGIN_HINT_KEYS: Record<'cli-login' | 'api-key' | 'reuse-desktop', HarnessHubKey> = {
  'cli-login': 'loginCliLogin',
  'api-key': 'loginApiKey',
  'reuse-desktop': 'loginReuseDesktop',
}

/** Locale key of each permission mode a harness may report. */
const MODE_KEYS: Record<HarnessPermissionMode, HarnessHubKey> = {
  supervised: 'modeSupervised',
  'accept-edits': 'modeAcceptEdits',
  plan: 'modePlan',
  'full-auto': 'modeFullAuto',
  'read-only': 'modeReadOnly',
}

/** The descriptor, its per-card store slices, and the actions one card renders. */
export interface HarnessCardProps {
  /** The harness this card shows. */
  descriptor: HarnessDescriptor
  /** Whether an action for this harness is in flight. */
  busy: boolean
  /** The last self-check outcome, when one ran. */
  check: HarnessConnectivityResult | undefined
  /** Latest provisioning progress, when an install is running or settled. */
  provisioning: HarnessProvisionProgress | undefined
  /** Latest interactive sign-in output, when a login flow ran. */
  loginState: HarnessLoginState | undefined
  /** Message of the harness's last failed action, when it failed. */
  actionError: string | undefined
  /** The namespace translate. */
  t: HarnessHubSectionProps['t']
  /** Re-probe the harness. */
  refresh: (id: string) => Promise<void>
  /** Run the harness's connectivity self-check. */
  runCheck: (id: string) => Promise<void>
  /** Persist or clear the harness's custom binary path. */
  saveBinaryPath: (id: string, value: string | null) => Promise<void>
  /** Persist or clear the harness's default permission mode. */
  savePermissionMode: (id: string, mode: HarnessPermissionMode | null) => Promise<void>
  /** Provision the harness executable, streaming stage progress. */
  provision: (id: string) => Promise<void>
  /** Start the harness's interactive sign-in flow. */
  login: (id: string) => Promise<void>
}

/**
 * Render one harness: identity with a status dot, executable and version,
 * sign-in state with quota, the model list, probe notes, and the refresh,
 * self-check, permission, and binary-path actions.
 * @param props - the descriptor, its state slices, the actions, and the translate.
 * @returns the card element.
 */
export function HarnessCard({
  descriptor, busy, check, provisioning, loginState, actionError, t, refresh, runCheck, saveBinaryPath,
  savePermissionMode, provision, login,
}: HarnessCardProps): ReactNode {
  const [pathFormOpen, setPathFormOpen] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const install = descriptor.install
  const auth = descriptor.auth
  const quota = descriptor.quota
  const statusKind = install.kind === 'error'
    ? 'error'
    : install.kind === 'not-installed'
      ? 'not-installed'
      : auth.kind === 'authenticated' ? 'ready' : 'unsigned'
  const dotName = install.kind === 'error'
    ? t('statusOff')
    : install.kind === 'ready' && auth.kind === 'authenticated' ? t('statusReady') : t('statusUnsigned')
  const dotClass = install.kind === 'error'
    ? css.dotError
    : install.kind === 'ready' && auth.kind === 'authenticated' ? css.dotReady : css.dotIdle
  const statusText = statusKind === 'ready'
    ? t('statusReady')
    : statusKind === 'not-installed'
      ? t('notInstalled')
      : statusKind === 'error' ? t('statusOff') : t('statusUnsigned')
  // The default model leads; a stable sort keeps the Host's order otherwise.
  const models = [...descriptor.models]
    .sort((left, right) => Number(right.isDefault === true) - Number(left.isDefault === true))
  const checkLine = check === undefined
    ? null
    : check.ok
      ? `${t('selfCheckOk')} · ${check.detail} · ${String(check.durationMs)} ms`
      : `${t('selfCheckFailed')} · ${check.reason}`
  const canAutoProvision = install.kind === 'not-installed' && install.canAutoProvision
  const canCliLogin = auth.kind === 'unauthenticated' && auth.loginAction === 'cli-login'
  const provisionRunning = provisioning !== undefined && provisioning.stage !== 'done' && provisioning.stage !== 'failed'
  const loginRunning = loginState !== undefined && !loginState.done && loginState.error === undefined
  let provisionText = ''
  let provisionPercent: string | undefined
  if (provisioning !== undefined) {
    provisionPercent = provisioning.percent === undefined ? undefined : String(provisioning.percent)
    const percentSuffix = provisionPercent === undefined ? '' : ` · ${provisionPercent}%`
    provisionText = `${t('provisionProgress', { stage: provisioning.stage, message: provisioning.message })}${percentSuffix}`
  }
  const openPathForm = useCallback((): void => {
    setPathDraft(descriptor.overrides.binaryPath ?? '')
    setPathFormOpen(true)
  }, [descriptor.overrides.binaryPath])
  const closePathForm = useCallback((): void => {
    setPathFormOpen(false)
  }, [])
  const handleRefresh = useCallback((): void => {
    void refresh(descriptor.id)
  }, [descriptor.id, refresh])
  const handleCheck = useCallback((): void => {
    void runCheck(descriptor.id)
  }, [descriptor.id, runCheck])
  const handleProvision = useCallback((): void => {
    void provision(descriptor.id)
  }, [descriptor.id, provision])
  const handleLogin = useCallback((): void => {
    void login(descriptor.id)
  }, [descriptor.id, login])
  const handleClearPath = useCallback((): void => {
    void saveBinaryPath(descriptor.id, null)
  }, [descriptor.id, saveBinaryPath])
  const submitPath = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault()
    setPathFormOpen(false)
    const trimmed = pathDraft.trim()
    void saveBinaryPath(descriptor.id, trimmed === '' ? null : trimmed)
  }
  return <li className={css.card} data-harness-id={descriptor.id}>
    <div className={css.head}>
      <span className={css.badge} aria-hidden="true">{descriptor.displayName.slice(0, 1)}</span>
      <span className={css.name} title={descriptor.displayName}>{descriptor.displayName}</span>
      <span className={css.statusPill} data-status={statusKind}>
        <span className={[css.dot, dotClass].join(' ')} role="img" aria-label={dotName} />
        <span className={css.statusText}>{statusText}</span>
      </span>
    </div>
    <div className={css.body}>
      {install.kind === 'ready' ? <p className={css.line}>
        <span className={css.lineLabel}>{t('executable')}</span>
        <code className={css.path} title={install.binaryPath}>{install.binaryPath}</code>
        <span className={css.secondary}>
          {install.version === undefined ? t('unknownVersion') : `${t('version')}: ${install.version}`}
        </span>
      </p>
        : install.kind === 'not-installed' ? <p className={css.line}>
          <span className={css.secondary}>{`${t('installHint')} ${install.provisionHint}`}</span>
          {canAutoProvision && <Button variant="outline" size="sm" disabled={busy} onClick={handleProvision}>
            {provisionRunning ? t('installing') : t('installNow')}
          </Button>}
        </p>
          : <p className={css.line}>
            <span className={css.lineLabel}>{t('installFailed')}</span>
            <span className={css.secondary}>{install.message}</span>
          </p>}
      {auth.kind === 'authenticated' ? <p className={css.line}>
        <span className={css.lineLabel}>{t('signedIn')}</span>
        {auth.accountLabel === undefined ? null : <span className={css.secondary}>{auth.accountLabel}</span>}
        {auth.method === undefined ? null : <span className={css.secondary}>{auth.method}</span>}
        {quota === undefined ? null : <>
          <span className={css.secondary}>{t('quota')}</span>
          {quota.remainingPercent === undefined ? null
            : <span className={css.secondary} title={quota.resetsAt}>{`${String(quota.remainingPercent)}%`}</span>}
          {quota.note === undefined ? null : <span className={css.note}>{quota.note}</span>}
        </>}
      </p>
        : auth.kind === 'unauthenticated' ? <p className={css.line}>
          <span className={css.lineLabel}>{t('signedOut')}</span>
          <span className={css.secondary}>{t(LOGIN_HINT_KEYS[auth.loginAction])}</span>
          {canCliLogin && <Button variant="outline" size="sm" disabled={busy} onClick={handleLogin}>
            {loginRunning ? t('signingIn') : t('signIn')}
          </Button>}
        </p>
          : <p className={css.line}><span className={css.lineLabel}>{t('authUnknown')}</span></p>}
      {provisioning !== undefined && <p className={css.statusLine} role="status"
        data-provision-progress={provisioning.stage} data-provision-percent={provisionPercent}>
        {provisionText}
      </p>}
      {loginState !== undefined && <div className={css.loginPanel} data-harness-login="">
        {loginState.url !== undefined && <p className={css.line}>
          <span className={css.lineLabel}>{t('loginUrl')}</span>
          <code className={css.path}>{loginState.url}</code>
        </p>}
        {loginState.code !== undefined && <p className={css.line}>
          <span className={css.lineLabel}>{t('loginCode')}</span>
          <code className={css.path}>{loginState.code}</code>
        </p>}
        {loginState.done && <p className={css.statusLine} role="status">{t('loginDone')}</p>}
      </div>}
      <details className={css.models}>
        <summary className={css.modelsSummary} title={`${t('models')}: ${String(models.length)}`}>
          {`${t('models')}: ${String(models.length)}`}
        </summary>
        {models.length === 0 ? <p className={css.secondary}>{t('noModels')}</p> : (
          <ul className={css.modelList}>
            {models.map(model => <li key={model.id} className={css.modelRow}>
              <span className={css.modelName} title={model.displayName}>{model.displayName}</span>
              {model.isDefault === true ? <Tag tone="solid">{t('defaultModel')}</Tag> : null}
              <code className={css.modelId} title={model.id}>{model.id}</code>
              {model.effortLevels === undefined ? null
                : <span className={css.secondary}>{model.effortLevels.join(' / ')}</span>}
            </li>)}
          </ul>
        )}
      </details>
      {descriptor.errors.length === 0 ? null : <div className={css.notes}>
        <span className={css.lineLabel}>{t('probeNotes')}</span>
        {descriptor.errors.map(probeError => <p key={`${probeError.stage}: ${probeError.message}`} className={css.note}>
          {`${probeError.stage}: ${probeError.message}`}
        </p>)}
      </div>}
    </div>
    <div className={css.actions}>
      <Button variant="outline" size="sm" disabled={busy}
        onClick={handleRefresh}>{t('refresh')}</Button>
      <Button variant="outline" size="sm" disabled={busy || install.kind !== 'ready'}
        onClick={handleCheck}>{t('selfCheck')}</Button>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('defaultPermission')}</span>
        <select className={css.select}
          value={descriptor.overrides.defaultPermissionMode ?? ''}
          disabled={busy || descriptor.capabilities.permissionModes.length === 0}
          onChange={(event) => {
            const value = event.target.value
            void savePermissionMode(descriptor.id, value === '' ? null : value as HarnessPermissionMode)
          }}>
          {descriptor.overrides.defaultPermissionMode === undefined
            ? <option value="">{t('useDefault')}</option>
            : null}
          {descriptor.capabilities.permissionModes.map(mode => <option key={mode} value={mode}>{t(MODE_KEYS[mode])}</option>)}
        </select>
      </label>
      <Button variant="ghost" size="sm" disabled={busy} onClick={openPathForm}>{t('setPath')}</Button>
      {descriptor.overrides.binaryPath === undefined ? null
        : <Button variant="ghost" size="sm" disabled={busy}
          onClick={handleClearPath}>{t('clearPath')}</Button>}
    </div>
    {pathFormOpen ? <form className={css.pathForm} onSubmit={submitPath}>
      <input className={css.pathInput} type="text" value={pathDraft} placeholder={t('pathPlaceholder')}
        onChange={(event) => { setPathDraft(event.target.value) }} />
      <Button variant="primary" size="sm" type="submit">{t('savePath')}</Button>
      <Button variant="ghost" size="sm" onClick={closePathForm}>{t('cancel')}</Button>
    </form> : null}
    {checkLine === null ? null : <p className={css.statusLine} role="status">{checkLine}</p>}
    {actionError === undefined ? null : <p className={css.actionError} role="alert">{`${t('actionFailed')}: ${actionError}`}</p>}
  </li>
}
