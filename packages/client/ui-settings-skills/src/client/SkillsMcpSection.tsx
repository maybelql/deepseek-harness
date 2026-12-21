/** The Skills & MCP settings section: global/project skill management and MCP server management. */

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ChangeEvent, KeyboardEvent, ReactNode } from 'react'
import type { McpManagedServerView } from '@deepseek-ai/dsh-api-remotes/client'
import type { ManagedSkillEntry, SkillManagerCreateRequest, SkillRootKind, SkillScope } from '@deepseek-ai/dsh-skill-manager/types'
import { Button, SegmentedTabs, Switch, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  blankMcpServerDraft, formatArgsInput, formatEnvInput, formatHeadersInput, parseArgsInput, parseEnvInput,
  parseHeadersInput, parseMcpJsonImport, type McpProbeSummary, type McpServerConfigDraft,
  type McpTransport, type SkillsMcpInjected, type SkillsTab,
} from './skills-mcp-store.ts'
import css from './SkillsMcpSection.module.css'

/** Framework-derived props for the Skills & MCP settings section. */
export type SkillsMcpSectionProps = PropsRuntime<'settings.section'>
  & PropsLocale<'settings.skillsMcp'>
  & InjectFace<SkillsMcpInjected>

type Translate = SkillsMcpSectionProps['t']

/** Message of a caught value. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Label of one skill root badge. */
function rootBadgeLabel(scope: SkillScope, rootKind: SkillRootKind, t: Translate): string {
  if (scope === 'project') {
    if (rootKind === 'agents') return t('rootProjectAgents')
    return t('rootProjectDsh')
  }
  if (rootKind === 'agents') return t('rootBadgeGlobalAgents')
  return t('rootBadgeGlobalDsh')
}

/** Case-insensitive skill filter over name, description, and path. */
function filterSkills(skills: readonly ManagedSkillEntry[], query: string): ManagedSkillEntry[] {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return [...skills]
  return skills.filter((skill) => {
    const haystack = `${skill.name} ${skill.description} ${skill.filePath}`.toLowerCase()
    return haystack.includes(needle)
  })
}

/** Display state of one MCP server card. */
interface McpStatusView {
  readonly kind: 'connected' | 'connecting' | 'disabled' | 'failed' | 'waiting'
  readonly label: string
  readonly detail?: string
  readonly toolCount?: number
}

/** Project one live runtime view onto the card's status badge. */
function mcpStatusView(
  runtime: McpManagedServerView | undefined,
  config: McpServerConfigDraft | undefined,
  t: Translate,
): McpStatusView {
  if (runtime === undefined) {
    if (config?.enabled === false) return { kind: 'disabled', label: t('statusDisabled') }
    if (config !== undefined) return { kind: 'connecting', label: t('statusConnecting') }
    return { kind: 'disabled', label: t('statusDisabled') }
  }
  const status = runtime.status
  switch (status.state) {
    case 'connected':
      return { kind: 'connected', label: t('statusConnected'), toolCount: status.toolCount }
    case 'connecting':
      return { kind: 'connecting', label: t('statusConnecting') }
    case 'reconnecting':
      return { kind: 'connecting', label: t('statusReconnecting'), detail: status.lastError }
    case 'waiting-credentials':
    case 'waiting-authorization':
      return { kind: 'waiting', label: t('statusWaiting'), detail: status.lastError }
    case 'closed':
      return { kind: 'disabled', label: t('statusClosed') }
    case 'disabled':
      return { kind: 'disabled', label: t('statusDisabled') }
    case 'failed': {
      if (status.reason === 'cleanup') {
        const detail = status.result.cleanupError
        return { kind: 'failed', label: t('statusFailed'), ...detail === undefined ? {} : { detail } }
      }
      return {
        kind: 'failed',
        label: t('statusFailed'),
        ...status.lastError === undefined ? {} : { detail: status.lastError },
      }
    }
    default:
      return { kind: 'failed', label: t('statusFailed') }
  }
}

/** Render the summary and expandable tool list of one probe result. */
function ProbeResultView({ probe, t }: { readonly probe: McpProbeSummary; readonly t: Translate }): ReactNode {
  if (!probe.ok) {
    return <p className={css.probeError} role="alert">
      {t('probeFailed', { stage: probe.stage ?? '', message: probe.message ?? '' })}
    </p>
  }
  return <div className={css.probeResult}>
    <p className={css.probeLine}>
      {t('probeOk', { count: probe.toolNames.length, ms: Math.round(probe.durationMs) })}
      {probe.truncated ? ` · ${t('probeTruncated')}` : ''}
    </p>
    <details className={css.probeTools}>
      <summary>{t('probeTools', { count: probe.toolNames.length })}</summary>
      {probe.toolNames.length === 0
        ? <p className={css.secondary}>{t('probeNoTools')}</p>
        : <ul className={css.probeList}>
          {probe.toolNames.map(tool => <li key={tool} className={css.probeTool}><code>{tool}</code></li>)}
        </ul>}
    </details>
  </div>
}

interface SkillCardProps {
  readonly skill: ManagedSkillEntry
  readonly t: Translate
  readonly onEdit: (entry: ManagedSkillEntry) => Promise<boolean>
  readonly onDelete: (entry: ManagedSkillEntry) => Promise<boolean>
}

/** Render one skill entry card with its root badge and actions. */
function SkillCard({ skill, t, onEdit, onDelete }: SkillCardProps): ReactNode {
  const handleEdit = useCallback((): void => { void onEdit(skill) }, [onEdit, skill])
  const handleDelete = useCallback((): void => { void onDelete(skill) }, [onDelete, skill])
  return <li className={css.card} data-skill-id={skill.id}>
    <div className={css.cardHead}>
      <span className={css.cardTitle} title={skill.name}>{skill.name}</span>
      <span className={css.badge}>{rootBadgeLabel(skill.scope, skill.rootKind, t)}</span>
    </div>
    {skill.description === '' ? null : <p className={css.description}>{skill.description}</p>}
    <code className={css.path} title={skill.filePath}>{skill.filePath}</code>
    <div className={css.actions}>
      <Button variant="outline" size="sm" onClick={handleEdit}>{t('edit')}</Button>
      <Button variant="ghost" size="sm" onClick={handleDelete}>{t('delete')}</Button>
    </div>
  </li>
}

interface CreateSkillPanelProps {
  readonly scope: SkillScope
  readonly projectDir: string
  readonly t: Translate
  readonly onCreate: (input: SkillManagerCreateRequest) => Promise<ManagedSkillEntry | null>
  readonly onClose: () => void
}

/** Inline form creating a new directory-bundle skill. */
function CreateSkillPanel({ scope, projectDir, t, onCreate, onClose }: CreateSkillPanelProps): ReactNode {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [rootKind, setRootKind] = useState<SkillRootKind>('dsh')
  const [body, setBody] = useState('')
  const needsProjectDir = scope === 'project' && projectDir.trim().length === 0
  const canCreate = name.trim().length > 0 && !needsProjectDir
  const handleCreate = useCallback((): void => {
    if (!canCreate) return
    const trimmedName = name.trim()
    const trimmedDescription = description.trim()
    const content = body.trim().length > 0 ? body : undefined
    const request: SkillManagerCreateRequest = {
      scope,
      rootKind,
      name: trimmedName,
      ...trimmedDescription.length > 0 ? { description: trimmedDescription } : {},
      ...content === undefined ? {} : { content },
      ...scope === 'project' ? { projectDir } : {},
    }
    void (async () => {
      const created = await onCreate(request)
      if (created !== null) onClose()
    })()
  }, [body, canCreate, description, name, onCreate, onClose, projectDir, rootKind, scope])
  const handleCancel = useCallback((): void => { onClose() }, [onClose])
  return <div className={css.formPanel}>
    <h3 className={css.formTitle}>{t('createSkill')}</h3>
    <div className={css.formGrid}>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('name')}</span>
        <input className={css.input} type="text" value={name} placeholder={t('namePlaceholder')}
          onChange={(event) => { setName(event.target.value) }} />
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('root')}</span>
        <select className={css.select} value={rootKind}
          onChange={(event) => { setRootKind(event.target.value === 'agents' ? 'agents' : 'dsh') }}>
          <option value="dsh">{scope === 'project' ? t('rootProjectDsh') : t('rootDsh')}</option>
          <option value="agents">{scope === 'project' ? t('rootProjectAgents') : t('rootAgents')}</option>
        </select>
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('description')}</span>
        <input className={css.input} type="text" value={description} placeholder={t('descriptionPlaceholder')}
          onChange={(event) => { setDescription(event.target.value) }} />
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('skillBody')}</span>
        <textarea className={css.textarea} value={body} placeholder={t('skillBodyPlaceholder')}
          onChange={(event) => { setBody(event.target.value) }} />
      </label>
    </div>
    {needsProjectDir ? <p className={css.hint}>{t('noProjectDir')}</p> : null}
    <div className={css.actions}>
      <Button variant="primary" size="sm" disabled={!canCreate} onClick={handleCreate}>{t('create')}</Button>
      <Button variant="ghost" size="sm" onClick={handleCancel}>{t('cancel')}</Button>
    </div>
  </div>
}

interface McpServerCardProps {
  readonly name: string
  readonly config: McpServerConfigDraft | undefined
  readonly runtime: McpManagedServerView | undefined
  readonly probe: McpProbeSummary | undefined
  readonly probing: boolean
  readonly restarting: boolean
  readonly saving: boolean
  readonly writable: boolean
  readonly t: Translate
  readonly onEdit: (name: string) => void
  readonly onDelete: (name: string) => Promise<boolean>
  readonly onToggle: (name: string, enabled: boolean) => Promise<boolean>
  readonly onProbe: (name: string) => Promise<boolean>
  readonly onRestart: (name: string) => Promise<boolean>
}

/** Render one MCP server card merging durable configuration and live status. */
function McpServerCard({
  name, config, runtime, probe, probing, restarting, saving, writable, t, onEdit, onDelete, onToggle, onProbe, onRestart,
}: McpServerCardProps): ReactNode {
  const status = mcpStatusView(runtime, config, t)
  const handleEdit = useCallback((): void => { onEdit(name) }, [name, onEdit])
  const handleDelete = useCallback((): void => { void onDelete(name) }, [name, onDelete])
  const handleProbe = useCallback((): void => { void onProbe(name) }, [name, onProbe])
  const handleRestart = useCallback((): void => { void onRestart(name) }, [name, onRestart])
  const handleToggle = useCallback((next: boolean): void => { void onToggle(name, next) }, [name, onToggle])
  let summary = ''
  if (config !== undefined) {
    if (config.transport === 'stdio') {
      summary = [config.command, ...config.args].filter(part => part.length > 0).join(' ')
    } else {
      summary = config.url
    }
  }
  let transportLabel: string | undefined
  if (config !== undefined) transportLabel = config.transport === 'stdio' ? t('transportBadgeStdio') : t('transportBadgeHttp')
  let toolCountText: string | undefined
  if (status.toolCount !== undefined) toolCountText = t('statusTools', { count: status.toolCount })
  return <li className={css.card} data-mcp-server={name}>
    <div className={css.cardHead}>
      <span className={css.cardTitle} title={name}>{name}</span>
      {transportLabel === undefined ? null : <span className={css.badge}>{transportLabel}</span>}
      <span className={css.statusPill} data-status={status.kind}>
        <span className={css.statusDot} aria-hidden="true" />
        <span>{status.label}</span>
        {toolCountText === undefined ? null : <span className={css.secondary}>{` · ${toolCountText}`}</span>}
      </span>
    </div>
    {config === undefined
      ? <p className={css.secondary}>{t('registeredByPlugin')}</p>
      : <code className={css.path} title={summary}>{summary}</code>}
    {status.detail === undefined || status.detail === ''
      ? null
      : <p className={css.error} role="alert">{t('statusError', { message: status.detail })}</p>}
    {config === undefined
      ? null
      : <div className={css.switchRow}>
        <span className={css.fieldLabel}>{t('enabled')}</span>
        <Switch checked={config.enabled} onChange={handleToggle} label={t('toggleServer', { name })}
          disabled={saving || !writable} />
      </div>}
    <div className={css.actions}>
      <Button variant="outline" size="sm" disabled={probing} onClick={handleProbe}>
        {probing ? t('probing') : t('probe')}
      </Button>
      <Button variant="outline" size="sm" disabled={restarting} onClick={handleRestart}>
        {restarting ? t('restarting') : t('restart')}
      </Button>
      {config === undefined ? null : <Button variant="outline" size="sm" disabled={saving} onClick={handleEdit}>
        {t('edit')}
      </Button>}
      {config === undefined ? null : <Button variant="ghost" size="sm" disabled={saving || !writable} onClick={handleDelete}>
        {t('delete')}
      </Button>}
    </div>
    {probe === undefined ? null : <ProbeResultView probe={probe} t={t} />}
  </li>
}

interface McpServerFormProps {
  readonly mode: 'add' | 'edit'
  readonly initialName: string
  readonly initial: McpServerConfigDraft
  readonly saving: boolean
  readonly writable: boolean
  readonly t: Translate
  readonly onSubmit: (name: string, draft: McpServerConfigDraft) => Promise<boolean>
  readonly onClose: () => void
}

/** Parse a startup timeout field, falling back to the mcp-manager default. */
function parseTimeout(text: string): number {
  const value = Number.parseInt(text.trim(), 10)
  return Number.isFinite(value) && value >= 1 ? value : 30_000
}

/** Inline add/edit form for one MCP server configuration. */
function McpServerForm({
  mode, initialName, initial, saving, writable, t, onSubmit, onClose,
}: McpServerFormProps): ReactNode {
  const [name, setName] = useState(initialName)
  const [transport, setTransport] = useState<McpTransport>(initial.transport)
  const [enabled, setEnabled] = useState(initial.enabled)
  const [toolLoading, setToolLoading] = useState<'eager' | 'on-demand'>(initial.toolLoading)
  const [startupTimeoutText, setStartupTimeoutText] = useState(String(initial.startupTimeoutMs))
  const [command, setCommand] = useState(initial.command)
  const [argsText, setArgsText] = useState(formatArgsInput(initial.args))
  const [cwd, setCwd] = useState(initial.cwd)
  const [envText, setEnvText] = useState(formatEnvInput(initial.env))
  const [url, setUrl] = useState(initial.url)
  const [headersText, setHeadersText] = useState(formatHeadersInput(initial.headers))
  const handleCancel = useCallback((): void => { onClose() }, [onClose])
  const handleSubmit = useCallback((): void => {
    const resolvedName = mode === 'edit' ? initialName : name.trim()
    const draft: McpServerConfigDraft = {
      transport,
      command: transport === 'stdio' ? command.trim() : '',
      args: transport === 'stdio' ? parseArgsInput(argsText) : [],
      env: transport === 'stdio' ? parseEnvInput(envText) : {},
      cwd: transport === 'stdio' ? cwd.trim() : '',
      url: transport === 'streamable-http' ? url.trim() : '',
      headers: transport === 'streamable-http' ? parseHeadersInput(headersText) : {},
      enabled,
      startupTimeoutMs: parseTimeout(startupTimeoutText),
      toolLoading,
      raw: initial.raw,
    }
    void (async () => { await onSubmit(resolvedName, draft) })()
  }, [
    argsText, command, cwd, enabled, envText, headersText, initial.raw, initialName, mode, name, onSubmit,
    startupTimeoutText, toolLoading, transport, url,
  ])
  return <div className={css.formPanel}>
    <h3 className={css.formTitle}>{mode === 'edit' ? t('editMcpServer') : t('addMcpServer')}</h3>
    <div className={css.formGrid}>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('serverName')}</span>
        <input className={css.input} type="text" value={name} disabled={mode === 'edit'}
          onChange={(event) => { setName(event.target.value) }} />
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('transport')}</span>
        <select className={css.select} value={transport}
          onChange={(event) => { setTransport(event.target.value === 'streamable-http' ? 'streamable-http' : 'stdio') }}>
          <option value="stdio">{t('transportStdio')}</option>
          <option value="streamable-http">{t('transportHttp')}</option>
        </select>
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('toolLoading')}</span>
        <select className={css.select} value={toolLoading}
          onChange={(event) => { setToolLoading(event.target.value === 'on-demand' ? 'on-demand' : 'eager') }}>
          <option value="eager">{t('toolLoadingEager')}</option>
          <option value="on-demand">{t('toolLoadingOnDemand')}</option>
        </select>
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('startupTimeout')}</span>
        <input className={css.input} type="number" min={1} value={startupTimeoutText}
          onChange={(event) => { setStartupTimeoutText(event.target.value) }} />
      </label>
      {transport === 'stdio'
        ? <>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('command')}</span>
            <input className={css.input} type="text" value={command}
              onChange={(event) => { setCommand(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('workingDirectory')}</span>
            <input className={css.input} type="text" value={cwd}
              onChange={(event) => { setCwd(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('arguments')}</span>
            <textarea className={css.textarea} value={argsText} placeholder={t('argsPlaceholder')}
              onChange={(event) => { setArgsText(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('environment')}</span>
            <textarea className={css.textarea} value={envText} placeholder={t('envPlaceholder')}
              onChange={(event) => { setEnvText(event.target.value) }} />
          </label>
        </>
        : <>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('url')}</span>
            <input className={css.input} type="text" value={url}
              onChange={(event) => { setUrl(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('headers')}</span>
            <textarea className={css.textarea} value={headersText} placeholder={t('headersPlaceholder')}
              onChange={(event) => { setHeadersText(event.target.value) }} />
          </label>
        </>}
    </div>
    <label className={css.checkboxRow}>
      <input type="checkbox" checked={enabled} disabled={saving || !writable}
        onChange={(event) => { setEnabled(event.target.checked) }} />
      <span className={css.fieldLabel}>{t('enabled')}</span>
    </label>
    <div className={css.actions}>
      <Button variant="primary" size="sm" disabled={saving || !writable} onClick={handleSubmit}>
        {saving ? t('saving') : t('save')}
      </Button>
      <Button variant="ghost" size="sm" onClick={handleCancel}>{t('cancel')}</Button>
    </div>
  </div>
}

interface ImportJsonPanelProps {
  readonly saving: boolean
  readonly writable: boolean
  readonly t: Translate
  readonly onImport: (raw: string) => Promise<boolean>
  readonly onClose: () => void
}

/** Inline paste-and-import panel for Claude Desktop/Cursor/Windsurf JSON. */
function ImportJsonPanel({ saving, writable, t, onImport, onClose }: ImportJsonPanelProps): ReactNode {
  const [raw, setRaw] = useState('')
  const [parseError, setParseError] = useState<string | null>(null)
  const [names, setNames] = useState<readonly string[]>([])
  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    const next = event.target.value
    setRaw(next)
    if (next.trim().length === 0) {
      setParseError(null)
      setNames([])
      return
    }
    try {
      const drafts = parseMcpJsonImport(next)
      setParseError(null)
      setNames(Object.keys(drafts))
    } catch (error) {
      setNames([])
      setParseError(errorText(error))
    }
  }
  const handleImport = useCallback((): void => {
    void (async () => {
      const ok = await onImport(raw)
      if (ok) onClose()
    })()
  }, [onClose, onImport, raw])
  const handleClose = useCallback((): void => { onClose() }, [onClose])
  return <div className={css.formPanel}>
    <h3 className={css.formTitle}>{t('importJson')}</h3>
    <p className={css.hint}>{t('importJsonHint')}</p>
    <textarea className={css.textarea} value={raw} placeholder={t('importJsonPlaceholder')}
      onChange={handleChange} />
    {parseError === null ? null : <p className={css.error} role="alert">{t('importJsonError', { message: parseError })}</p>}
    {names.length > 0 && parseError === null
      ? <p className={css.hint}>{t('importPreview', { count: names.length, names: names.join(', ') })}</p>
      : null}
    <div className={css.actions}>
      <Button variant="primary" size="sm" disabled={saving || !writable || parseError !== null || raw.trim().length === 0}
        onClick={handleImport}>{saving ? t('saving') : t('import')}</Button>
      <Button variant="ghost" size="sm" onClick={handleClose}>{t('cancel')}</Button>
    </div>
  </div>
}

interface McpFormOpen {
  readonly mode: 'add' | 'edit'
  readonly name: string
  readonly config: McpServerConfigDraft
}

/**
 * Render the Skills & MCP settings page.
 * @param props - Framework shares, injected store and actions, and the namespace translate.
 * @returns The settings section element.
 */
export function SkillsMcpSection(props: SkillsMcpSectionProps): ReactNode {
  const {
    t, load, refresh, setActiveTab, setSearchQuery, setProjectDirInput, applyProjectDir, createSkill, readSkill,
    closeEditor, setEditorContent, saveSkill, deleteSkill, saveMcpServer, deleteMcpServer, toggleMcpServer,
    restartMcpServer, probeMcpServer, importMcpJson,
  } = props
  const state = props.useSkillsMcp(snapshot => snapshot)
  const [creating, setCreating] = useState(false)
  const [mcpForm, setMcpForm] = useState<McpFormOpen | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  useEffect(() => { void load() }, [load])
  const mcpServerCount = useMemo(() => {
    const names = new Set<string>([...Object.keys(state.mcpConfigs), ...state.mcpRuntime.map(view => view.name)])
    return names.size
  }, [state.mcpConfigs, state.mcpRuntime])
  const tabs = useMemo<[SegmentedTab<SkillsTab>, ...SegmentedTab<SkillsTab>[]]>(() => [
    {
      value: 'global-skills',
      id: 'skills-mcp-tab-global',
      panelId: 'skills-mcp-panel-global',
      label: <span className={css.tabLabel}>
        {t('tabGlobal')}
        <span className={css.tabCount}>{String(state.globalSkills.length)}</span>
      </span>,
    },
    {
      value: 'project-skills',
      id: 'skills-mcp-tab-project',
      panelId: 'skills-mcp-panel-project',
      label: <span className={css.tabLabel}>
        {t('tabProject')}
        <span className={css.tabCount}>{String(state.projectSkills.length)}</span>
      </span>,
    },
    {
      value: 'mcp',
      id: 'skills-mcp-tab-mcp',
      panelId: 'skills-mcp-panel-mcp',
      label: <span className={css.tabLabel}>
        {t('tabMcp')}
        <span className={css.tabCount}>{String(mcpServerCount)}</span>
      </span>,
    },
  ], [mcpServerCount, state.globalSkills.length, state.projectSkills.length, t])
  const handleTabChange = useCallback((next: SkillsTab): void => { setActiveTab(next) }, [setActiveTab])
  const handleRefresh = useCallback((): void => { void refresh() }, [refresh])
  const handleApplyProject = useCallback((): void => { void applyProjectDir() }, [applyProjectDir])
  const handleOpenCreate = useCallback((): void => { setCreating(true) }, [])
  const handleCloseCreate = useCallback((): void => { setCreating(false) }, [])
  const handleCloseEditor = useCallback((): void => { closeEditor() }, [closeEditor])
  const handleSaveEditor = useCallback((): void => { void saveSkill() }, [saveSkill])
  const handleEditorKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault()
      void saveSkill()
    }
  }, [saveSkill])
  const handleOpenAddMcp = useCallback((): void => {
    setMcpForm({ mode: 'add', name: '', config: blankMcpServerDraft() })
    setImportOpen(false)
  }, [])
  const handleOpenImport = useCallback((): void => {
    setImportOpen(true)
    setMcpForm(null)
  }, [])
  const handleCloseImport = useCallback((): void => { setImportOpen(false) }, [])
  const handleCloseMcpForm = useCallback((): void => { setMcpForm(null) }, [])
  const handleEditMcp = useCallback((name: string): void => {
    const config = state.mcpConfigs[name]
    if (config === undefined) return
    setMcpForm({ mode: 'edit', name, config })
    setImportOpen(false)
  }, [state.mcpConfigs])
  const handleSubmitMcpForm = useCallback(async (name: string, draft: McpServerConfigDraft): Promise<boolean> => {
    const ok = await saveMcpServer(name, draft)
    if (ok) setMcpForm(null)
    return ok
  }, [saveMcpServer])
  const selectedWorkspace = state.knownWorkspaces.includes(state.projectDirInput) ? state.projectDirInput : ''
  const isProjectTab = state.activeTab === 'project-skills'
  const skillList = filterSkills(isProjectTab ? state.projectSkills : state.globalSkills, state.searchQuery)
  const projectUnset = isProjectTab && state.projectDir.trim().length === 0
  const mcpRows = useMemo(() => {
    const runtimeByName = new Map<string, McpManagedServerView>()
    for (const view of state.mcpRuntime) runtimeByName.set(view.name, view)
    const names = new Set<string>([...Object.keys(state.mcpConfigs), ...runtimeByName.keys()])
    const needle = state.searchQuery.trim().toLowerCase()
    const filtered = [...names].filter((name) => {
      if (needle.length === 0) return true
      const config = state.mcpConfigs[name]
      const parts = [name]
      if (config !== undefined) {
        parts.push(config.command, config.url, ...config.args)
      }
      return parts.join(' ').toLowerCase().includes(needle)
    }).sort((left, right) => left.localeCompare(right))
    return filtered.map(name => ({
      name,
      config: state.mcpConfigs[name],
      runtime: runtimeByName.get(name),
    }))
  }, [state.mcpConfigs, state.mcpRuntime, state.searchQuery])

  let editorPanel: ReactNode = null
  if (state.editingSkill !== null) {
    editorPanel = <div className={css.editor}>
      <div className={css.editorHeader}>
        <div className={css.editorMeta}>
          <span className={css.cardTitle}>{state.editingSkill.name}</span>
          <code className={css.path} title={state.editingSkill.filePath}>{state.editingSkill.filePath}</code>
          {state.editorDirty ? <span className={css.unsaved}>{t('unsaved')}</span> : null}
        </div>
        <Button variant="ghost" size="sm" onClick={handleCloseEditor}>{t('close')}</Button>
      </div>
      <textarea className={css.editorTextarea} value={state.editorContent} placeholder={t('editorPlaceholder')}
        spellCheck={false} onChange={(event) => { setEditorContent(event.target.value) }}
        onKeyDown={handleEditorKeyDown} />
      <div className={css.editorFooter}>
        <Button variant="primary" size="sm" disabled={!state.editorDirty || state.savingSkill} onClick={handleSaveEditor}>
          {state.savingSkill ? t('saving') : t('save')}
        </Button>
      </div>
    </div>
  }

  let skillsBody: ReactNode
  if (projectUnset) {
    skillsBody = <p className={css.empty}>{t('noProjectSkills')}</p>
  } else if (state.skillsLoading && skillList.length === 0) {
    skillsBody = <p className={css.loading}>{t('loading')}</p>
  } else if (skillList.length === 0) {
    skillsBody = <p className={css.empty}>{t('noSkills')}</p>
  } else {
    skillsBody = <ul className={css.list}>
      {skillList.map(skill => <SkillCard key={skill.id} skill={skill} t={t} onEdit={readSkill} onDelete={deleteSkill} />)}
    </ul>
  }

  let mcpBody: ReactNode
  if (state.mcpLoading && mcpRows.length === 0) {
    mcpBody = <p className={css.loading}>{t('loading')}</p>
  } else if (mcpRows.length === 0) {
    mcpBody = <p className={css.empty}>{t('noMcpServers')}</p>
  } else {
    mcpBody = <ul className={css.list}>
      {mcpRows.map(row => <McpServerCard key={row.name} name={row.name} config={row.config} runtime={row.runtime}
        probe={state.probeResults[row.name]} probing={state.probing.includes(row.name)}
        restarting={state.restarting.includes(row.name)} saving={state.savingMcp} writable={state.mcpWritable}
        t={t} onEdit={handleEditMcp} onDelete={deleteMcpServer} onToggle={toggleMcpServer}
        onProbe={probeMcpServer} onRestart={restartMcpServer} />)}
    </ul>
  }

  let skillsPanel: ReactNode
  if (isProjectTab) {
    skillsPanel = <div className={css.panel}>
      <div className={css.projectBar}>
        <label className={css.projectField}>
          <span className={css.fieldLabel}>{t('projectPath')}</span>
          <select className={css.select} value={selectedWorkspace}
            onChange={(event) => { setProjectDirInput(event.target.value) }}>
            <option value="">{t('chooseWorkspace')}</option>
            {state.knownWorkspaces.map(path => <option key={path} value={path}>{path}</option>)}
          </select>
        </label>
        <input className={css.input} type="text" aria-label={t('projectPathPlaceholder')}
          placeholder={t('projectPathPlaceholder')} value={state.projectDirInput}
          onChange={(event) => { setProjectDirInput(event.target.value) }} />
        <Button variant="primary" size="sm" onClick={handleApplyProject}>{t('apply')}</Button>
      </div>
      <div className={css.toolbar}>
        <input className={css.searchInput} type="search" aria-label={t('searchSkillsPlaceholder')}
          placeholder={t('searchSkillsPlaceholder')} value={state.searchQuery}
          onChange={(event) => { setSearchQuery(event.target.value) }} />
        <Button variant="outline" size="sm" disabled={state.skillsLoading} onClick={handleRefresh}>{t('refresh')}</Button>
        <Button variant="primary" size="sm" disabled={projectUnset || creating} onClick={handleOpenCreate}>
          {`+ ${t('newSkill')}`}
        </Button>
      </div>
      {creating
        ? <CreateSkillPanel key={`${state.activeTab}:${state.projectDir}`}
          scope="project" projectDir={state.projectDir} t={t}
          onCreate={createSkill} onClose={handleCloseCreate} />
        : null}
      {editorPanel}
      {skillsBody}
    </div>
  } else {
    skillsPanel = <div className={css.panel}>
      <div className={css.toolbar}>
        <input className={css.searchInput} type="search" aria-label={t('searchSkillsPlaceholder')}
          placeholder={t('searchSkillsPlaceholder')} value={state.searchQuery}
          onChange={(event) => { setSearchQuery(event.target.value) }} />
        <Button variant="outline" size="sm" disabled={state.skillsLoading} onClick={handleRefresh}>{t('refresh')}</Button>
        <Button variant="primary" size="sm" disabled={creating} onClick={handleOpenCreate}>
          {`+ ${t('newSkill')}`}
        </Button>
      </div>
      {creating
        ? <CreateSkillPanel key={`${state.activeTab}:${state.projectDir}`}
          scope="global" projectDir={state.projectDir} t={t}
          onCreate={createSkill} onClose={handleCloseCreate} />
        : null}
      {editorPanel}
      {skillsBody}
    </div>
  }

  let mcpPanel: ReactNode = null
  if (state.activeTab === 'mcp') {
    mcpPanel = <div className={css.panel}>
      <div className={css.toolbar}>
        <input className={css.searchInput} type="search" aria-label={t('searchMcpPlaceholder')}
          placeholder={t('searchMcpPlaceholder')} value={state.searchQuery}
          onChange={(event) => { setSearchQuery(event.target.value) }} />
        <Button variant="primary" size="sm" disabled={state.savingMcp || !state.mcpWritable || mcpForm !== null}
          onClick={handleOpenAddMcp}>{t('addMcpServer')}</Button>
        <Button variant="outline" size="sm" disabled={state.savingMcp || !state.mcpWritable || importOpen}
          onClick={handleOpenImport}>{t('importJson')}</Button>
        <Button variant="outline" size="sm" disabled={state.mcpLoading} onClick={handleRefresh}>{t('refresh')}</Button>
      </div>
      {state.mcpWritable ? null : <p className={css.notice}>{t('mcpReadOnly')}</p>}
      {state.mcpError === null ? null : <p className={css.error} role="alert">{t('actionFailed', { message: state.mcpError })}</p>}
      {mcpForm === null ? null : <McpServerForm key={`${mcpForm.mode}:${mcpForm.name}`} mode={mcpForm.mode}
        initialName={mcpForm.name} initial={mcpForm.config} saving={state.savingMcp} writable={state.mcpWritable}
        t={t} onSubmit={handleSubmitMcpForm} onClose={handleCloseMcpForm} />}
      {importOpen
        ? <ImportJsonPanel key="import-json" saving={state.savingMcp} writable={state.mcpWritable} t={t}
          onImport={importMcpJson} onClose={handleCloseImport} />
        : null}
      {mcpBody}
    </div>
  }

  return <section className={css.section}>
    <header className={css.pageHeader}>
      <div className={css.heading}>
        <h2 className={css.title}>{t('nav')}</h2>
        <p className={css.intro}>{t('sectionIntro')}</p>
      </div>
    </header>
    <SegmentedTabs items={tabs} value={state.activeTab} onChange={handleTabChange} label={t('tabsLabel')} className={css.tabs} />
    {state.error === null ? null : <p className={css.error} role="alert">{t('actionFailed', { message: state.error })}</p>}
    {state.activeTab === 'mcp' ? mcpPanel : skillsPanel}
  </section>
}
