/**
 * Skills & MCP settings store and controller over the `skillManager` Remote
 * namespace, the `mcp-manager` settings namespace, and the `mcpManager` Remote.
 *
 * Skills state covers global and project listings, the applied project
 * directory, skill creation, and the Markdown editor lifecycle. MCP state
 * merges durable settings entries with the live runtime server stream, caches
 * probe results, and persists enable/disable, edit, delete, and JSON import
 * operations through settings with revision checks.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.remote merge and the namespace faces into this program.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ClientRemote, McpManagedServerView, SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the settings slot declarations used by this surface.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {
  ManagedSkillEntry, SkillManagerCreateRequest, SkillRootInfo,
} from '@deepseek-ai/dsh-skill-manager/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'

/** Settings namespace owned by the composed `mcp-manager` Loader row. */
export const MCP_MANAGER_NS = 'mcp-manager'

/** Allowed MCP server key grammar enforced by mcp-client. */
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/** Active tab of the Skills & MCP settings section. */
export type SkillsTab = 'global-skills' | 'project-skills' | 'mcp'

/** Local JSON value type matching the wire JSON vocabulary. */
export type McpJsonValue =
  | null
  | boolean
  | number
  | string
  | McpJsonValue[]
  | { [key: string]: McpJsonValue }

/** Transport supported by a managed MCP server. */
export type McpTransport = 'stdio' | 'streamable-http'

/** Editable MCP server configuration preserving unrecognized fields. */
export interface McpServerConfigDraft {
  /** Wire transport. */
  readonly transport: McpTransport
  /** stdio executable. */
  readonly command: string
  /** stdio arguments. */
  readonly args: readonly string[]
  /** stdio child environment. */
  readonly env: Readonly<Record<string, string>>
  /** stdio working directory. */
  readonly cwd: string
  /** streamable-http endpoint URL. */
  readonly url: string
  /** streamable-http request headers. */
  readonly headers: Readonly<Record<string, string>>
  /** Durable enable intent. */
  readonly enabled: boolean
  /** Startup attempt budget in milliseconds. */
  readonly startupTimeoutMs: number
  /** Tool loading policy. */
  readonly toolLoading: 'eager' | 'on-demand'
  /** Original entry fields retained when saving (for example oauth or reconnect). */
  readonly raw: Readonly<Record<string, McpJsonValue>>
}

/** Cached summary of the latest probe of one MCP server. */
export interface McpProbeSummary {
  /** Whether the probe connected and listed tools. */
  readonly ok: boolean
  /** Advertised tool names (possibly truncated). */
  readonly toolNames: readonly string[]
  /** Whether the advertised tool list was longer than the returned names. */
  readonly truncated: boolean
  /** Probe duration in milliseconds. */
  readonly durationMs: number
  /** Failure stage when the probe failed. */
  readonly stage?: string
  /** Failure diagnostic when the probe failed. */
  readonly message?: string
  /** Server identity reported by initialize, when available. */
  readonly serverName?: string
  /** Server version reported by initialize, when available. */
  readonly serverVersion?: string
}

/** Snapshot rendered by the Skills & MCP settings section. */
export interface SkillsMcpState {
  /** Initial load state. */
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  /** Latest skills load or action failure. */
  readonly error: string | null
  /** Selected tab. */
  readonly activeTab: SkillsTab
  /** Search query filtering skill and MCP lists. */
  readonly searchQuery: string
  /** Free-text project directory input. */
  readonly projectDirInput: string
  /** Applied project directory sent to the host. */
  readonly projectDir: string
  /** Global skill roots from the host. */
  readonly globalRoots: readonly SkillRootInfo[]
  /** Project skill roots from the host. */
  readonly projectRoots: readonly SkillRootInfo[]
  /** Resolved applied project directory from the host. */
  readonly resolvedProjectDir: string | null
  /** Known workspace directories reported by the host. */
  readonly knownWorkspaces: readonly string[]
  /** Skills discovered under global roots. */
  readonly globalSkills: readonly ManagedSkillEntry[]
  /** Skills discovered under the project roots. */
  readonly projectSkills: readonly ManagedSkillEntry[]
  /** Whether a skill list read is in flight. */
  readonly skillsLoading: boolean
  /** Skill currently open in the editor, if any. */
  readonly editingSkill: ManagedSkillEntry | null
  /** Editor buffer content. */
  readonly editorContent: string
  /** Whether the editor buffer differs from the saved content. */
  readonly editorDirty: boolean
  /** Whether a skill save is in flight. */
  readonly savingSkill: boolean
  /** Live MCP server views from `mcpManager/watch`. */
  readonly mcpRuntime: readonly McpManagedServerView[]
  /** Durable MCP server configurations from the `mcp-manager` settings namespace. */
  readonly mcpConfigs: Readonly<Record<string, McpServerConfigDraft>>
  /** Revision of the MCP settings namespace read with the configurations. */
  readonly mcpRevision: number | null
  /** Whether the settings document accepts writes. */
  readonly mcpWritable: boolean
  /** Whether an MCP configuration read is in flight. */
  readonly mcpLoading: boolean
  /** Latest MCP configuration or action failure. */
  readonly mcpError: string | null
  /** Whether an MCP settings write is in flight. */
  readonly savingMcp: boolean
  /** Server names with a restart in flight. */
  readonly restarting: readonly string[]
  /** Server names with a probe in flight. */
  readonly probing: readonly string[]
  /** Probe results keyed by server name. */
  readonly probeResults: Readonly<Record<string, McpProbeSummary | undefined>>
}

/** Slot-injected store and actions for the Skills & MCP section. */
export interface SkillsMcpInjected {
  /** Observable section snapshot. */
  readonly hooks: {
    /** Snapshot store rendered by the section. */
    readonly skillsMcp: SnapshotStore<SkillsMcpState>
  }
  /** Load skills and MCP configuration. */
  readonly load: () => Promise<void>
  /** Reload both skill lists and MCP configuration. */
  readonly refresh: () => Promise<void>
  /** Select the active tab. */
  readonly setActiveTab: (tab: SkillsTab) => void
  /** Update the shared search query. */
  readonly setSearchQuery: (query: string) => void
  /** Update the free-text project directory input. */
  readonly setProjectDirInput: (value: string) => void
  /** Apply the project directory input and reload skills. */
  readonly applyProjectDir: () => Promise<void>
  /** Create a new skill and reload the lists. */
  readonly createSkill: (input: SkillManagerCreateRequest) => Promise<ManagedSkillEntry | null>
  /** Read one skill into the editor. */
  readonly readSkill: (entry: ManagedSkillEntry) => Promise<boolean>
  /** Close the editor and drop the buffer. */
  readonly closeEditor: () => void
  /** Replace the editor buffer. */
  readonly setEditorContent: (content: string) => void
  /** Save the editor buffer. */
  readonly saveSkill: () => Promise<boolean>
  /** Delete one skill and reload the lists. */
  readonly deleteSkill: (entry: ManagedSkillEntry) => Promise<boolean>
  /** Reload durable MCP configuration from the settings namespace. */
  readonly loadMcp: () => Promise<void>
  /** Create or update one MCP server configuration. */
  readonly saveMcpServer: (name: string, draft: McpServerConfigDraft) => Promise<boolean>
  /** Delete one configured MCP server. */
  readonly deleteMcpServer: (name: string) => Promise<boolean>
  /** Enable or disable one configured MCP server. */
  readonly toggleMcpServer: (name: string, enabled: boolean) => Promise<boolean>
  /** Restart one managed MCP server. */
  readonly restartMcpServer: (name: string) => Promise<boolean>
  /** Probe one managed MCP server and cache the result. */
  readonly probeMcpServer: (name: string) => Promise<boolean>
  /** Parse and import MCP JSON, persisting the merged servers. */
  readonly importMcpJson: (raw: string) => Promise<boolean>
}

const INITIAL_STATE: SkillsMcpState = {
  status: 'idle',
  error: null,
  activeTab: 'global-skills',
  searchQuery: '',
  projectDirInput: '',
  projectDir: '',
  globalRoots: [],
  projectRoots: [],
  resolvedProjectDir: null,
  knownWorkspaces: [],
  globalSkills: [],
  projectSkills: [],
  skillsLoading: false,
  editingSkill: null,
  editorContent: '',
  editorDirty: false,
  savingSkill: false,
  mcpRuntime: [],
  mcpConfigs: {},
  mcpRevision: null,
  mcpWritable: true,
  mcpLoading: false,
  mcpError: null,
  savingMcp: false,
  restarting: [],
  probing: [],
  probeResults: {},
}

const MCP_EDITABLE_KEYS: ReadonlySet<string> = new Set([
  'transport', 'command', 'args', 'env', 'cwd', 'url', 'headers', 'enabled', 'startupTimeoutMs', 'toolLoading',
])

/** Message of a caught value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Runtime check for a plain JSON object.
 * @param value - Value to inspect.
 * @returns Whether the value is a non-array object.
 */
export function isMcpObject(value: unknown): value is Record<string, McpJsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read a string field with a fallback. */
function stringField(record: Readonly<Record<string, McpJsonValue>>, key: string, fallback = ''): string {
  const value = record[key]
  return typeof value === 'string' ? value : fallback
}

/** Read a finite number field with a fallback. */
function numberField(record: Readonly<Record<string, McpJsonValue>>, key: string, fallback: number): number {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Read a string array field, ignoring non-string items. */
function stringArrayField(record: Readonly<Record<string, McpJsonValue>>, key: string): string[] {
  const value = record[key]
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const item of value) {
    if (typeof item === 'string') result.push(item)
  }
  return result
}

/** Read a string-valued record field, stringifying primitive values. */
function stringRecordField(record: Readonly<Record<string, McpJsonValue>>, key: string): Record<string, string> {
  const value = record[key]
  if (!isMcpObject(value)) return {}
  return stringMap(value)
}

/** Convert a JSON object into a string map. */
function stringMap(value: Readonly<Record<string, McpJsonValue>>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') result[key] = entry
    else if (typeof entry === 'number' || typeof entry === 'boolean') result[key] = String(entry)
  }
  return result
}

/** Normalize one configured server entry from the settings namespace. */
function parseConfiguredServer(entry: Readonly<Record<string, McpJsonValue>>): McpServerConfigDraft {
  const transport: McpTransport = entry.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
  const toolLoading = entry.toolLoading === 'on-demand' ? 'on-demand' : 'eager'
  const enabled = entry.enabled !== false
  const raw: Record<string, McpJsonValue> = { ...entry }
  return {
    transport,
    command: stringField(entry, 'command'),
    args: stringArrayField(entry, 'args'),
    env: stringRecordField(entry, 'env'),
    cwd: stringField(entry, 'cwd'),
    url: stringField(entry, 'url'),
    headers: stringRecordField(entry, 'headers'),
    enabled,
    startupTimeoutMs: numberField(entry, 'startupTimeoutMs', 30_000),
    toolLoading,
    raw,
  }
}

/** Parse the configured `servers` map from a namespace value. */
function parseConfiguredServers(value: McpJsonValue | undefined): Record<string, McpServerConfigDraft> {
  if (!isMcpObject(value)) return {}
  const result: Record<string, McpServerConfigDraft> = {}
  for (const [name, entry] of Object.entries(value)) {
    if (!isMcpObject(entry)) continue
    result[name] = parseConfiguredServer(entry)
  }
  return result
}

/**
 * Serialize one editable draft into an MCP server entry, preserving non-editable
 * fields from the original configuration.
 * @param config - Editable server draft.
 * @returns JSON entry accepted by the `mcp-manager` settings schema.
 */
export function serializeMcpServerConfig(config: McpServerConfigDraft): Record<string, McpJsonValue> {
  const preserved: Record<string, McpJsonValue> = {}
  for (const [key, value] of Object.entries(config.raw)) {
    if (MCP_EDITABLE_KEYS.has(key)) continue
    if (config.transport === 'stdio' && key === 'oauth') continue
    preserved[key] = value
  }
  return {
    ...preserved,
    transport: config.transport,
    command: config.transport === 'stdio' ? config.command : '',
    args: config.transport === 'stdio' ? [...config.args] : [],
    env: config.transport === 'stdio' ? { ...config.env } : {},
    cwd: config.transport === 'stdio' ? config.cwd : '',
    url: config.transport === 'streamable-http' ? config.url : '',
    headers: config.transport === 'streamable-http' ? { ...config.headers } : {},
    enabled: config.enabled,
    startupTimeoutMs: config.startupTimeoutMs,
    toolLoading: config.toolLoading,
  }
}

/** Serialize every configured server map for a settings update. */
function serializeMcpServers(configs: Readonly<Record<string, McpServerConfigDraft>>): Record<string, McpJsonValue> {
  const result: Record<string, McpJsonValue> = {}
  for (const [name, config] of Object.entries(configs)) {
    result[name] = serializeMcpServerConfig(config)
  }
  return result
}

/** Parse one imported server entry from a Claude Desktop/Cursor/Windsurf style JSON object. */
function parseImportedServer(entry: Readonly<Record<string, McpJsonValue>>): McpServerConfigDraft {
  const command = typeof entry.command === 'string' ? entry.command.trim() : undefined
  const url = typeof entry.url === 'string' ? entry.url.trim() : undefined
  const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : ''
  const httpType = type === 'http' || type === 'sse' || type === 'streamable-http'
  const disabled = entry.disabled === true
  const enabled = entry.enabled === false ? false : !disabled
  const startupTimeoutMs = numberField(entry, 'startupTimeoutMs', 30_000)
  const toolLoading = entry.toolLoading === 'on-demand' ? 'on-demand' : 'eager'
  if (url !== undefined || httpType) {
    if (url === undefined || url.length === 0) throw new Error('HTTP server entry requires a URL.')
    return {
      transport: 'streamable-http',
      command: '',
      args: [],
      env: {},
      cwd: '',
      url,
      headers: stringRecordField(entry, 'headers'),
      enabled,
      startupTimeoutMs,
      toolLoading,
      raw: {},
    }
  }
  if (command === undefined || command.length === 0) {
    throw new Error('stdio server entry requires a command.')
  }
  return {
    transport: 'stdio',
    command,
    args: stringArrayField(entry, 'args'),
    env: stringRecordField(entry, 'env'),
    cwd: typeof entry.cwd === 'string' ? entry.cwd : '',
    url: '',
    headers: {},
    enabled,
    startupTimeoutMs,
    toolLoading,
    raw: {},
  }
}

/**
 * Parse JSON copied from Claude Desktop, Cursor, Windsurf, or a direct server map.
 * Supports `{ "mcpServers": { ... } }`, `{ "servers": { ... } }`, and direct
 * `{ "name": { "command": "..." } }` shapes, mapping `type: "http" | "sse" |
 * "streamable-http"` or a `url` to the streamable HTTP transport and
 * `disabled: true` to `enabled: false`.
 * @param rawJson - JSON text to parse.
 * @returns Server drafts keyed by server name.
 * @throws {Error} when the JSON is invalid or does not contain valid server entries.
 */
export function parseMcpJsonImport(rawJson: string): Record<string, McpServerConfigDraft> {
  let parsed: McpJsonValue
  try {
    parsed = JSON.parse(rawJson) as McpJsonValue
  } catch (error) {
    throw new Error(`invalid JSON: ${errorMessage(error)}`)
  }
  if (!isMcpObject(parsed)) throw new Error('MCP configuration must be a JSON object.')
  let container: Record<string, McpJsonValue> = parsed
  if (isMcpObject(parsed.mcpServers)) container = parsed.mcpServers
  else if (isMcpObject(parsed.servers)) container = parsed.servers
  const drafts: Record<string, McpServerConfigDraft> = {}
  for (const [name, value] of Object.entries(container)) {
    if (name === 'mcpServers' || name === 'servers') continue
    if (!isMcpObject(value)) throw new Error(`MCP server "${name}" must be an object.`)
    drafts[name] = parseImportedServer(value)
  }
  if (Object.keys(drafts).length === 0) throw new Error('MCP configuration contains no servers.')
  return drafts
}

/**
 * Parse MCP argument text as a JSON array, line list, or whitespace-separated list.
 * @param input - Raw argument text.
 * @returns Parsed argument strings.
 */
export function parseArgsInput(input: string): string[] {
  const trimmed = input.trim()
  if (trimmed.length === 0) return []
  if (trimmed.startsWith('[')) {
    let parsed: McpJsonValue | undefined
    try {
      parsed = JSON.parse(trimmed) as McpJsonValue
    } catch (_error) {
      parsed = undefined
    }
    if (Array.isArray(parsed)) {
      const result: string[] = []
      for (const item of parsed) {
        if (typeof item === 'string') result.push(item)
      }
      return result
    }
  }
  if (input.includes('\n')) {
    return input.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0)
  }
  return trimmed.split(/\s+/u).filter(part => part.length > 0)
}

/**
 * Render arguments into one-per-line form text.
 * @param args - Argument strings.
 * @returns Newline-separated argument text.
 */
export function formatArgsInput(args: readonly string[]): string {
  return args.join('\n')
}

/**
 * Parse `KEY=VALUE` env lines.
 * @param input - Raw environment text.
 * @returns Parsed environment map.
 */
export function parseEnvInput(input: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of input.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const separator = line.indexOf('=')
    if (separator <= 0) continue
    const key = line.slice(0, separator).trim()
    if (key.length === 0) continue
    result[key] = line.slice(separator + 1).trim()
  }
  return result
}

/**
 * Render env entries into `KEY=VALUE` lines.
 * @param env - Environment map.
 * @returns Newline-separated environment text.
 */
export function formatEnvInput(env: Readonly<Record<string, string>>): string {
  return Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n')
}

/**
 * Parse `Key: Value` header lines.
 * @param input - Raw header text.
 * @returns Parsed header map.
 */
export function parseHeadersInput(input: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of input.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    const key = line.slice(0, separator).trim()
    if (key.length === 0) continue
    result[key] = line.slice(separator + 1).trim()
  }
  return result
}

/**
 * Render header entries into `Key: Value` lines.
 * @param headers - Header map.
 * @returns Newline-separated header text.
 */
export function formatHeadersInput(headers: Readonly<Record<string, string>>): string {
  return Object.entries(headers).map(([key, value]) => `${key}: ${value}`).join('\n')
}

/** Controller for the Skills & MCP settings section. */
export class SkillsMcpController {
  /** Section snapshot store. */
  readonly store: SnapshotStore<SkillsMcpState> = createSnapshotStore(INITIAL_STATE)
  private editorBaseline = ''
  private watchAbort: AbortController | undefined

  /**
   * Create the section controller over the browser plugin context.
   * @param ctx - Browser plugin context carrying the remote namespaces.
   */
  constructor(private readonly ctx: ClientContext) {}

  private set(patch: Partial<SkillsMcpState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }

  private optionalRemote(): Partial<ClientRemote> {
    const remote: Partial<ClientRemote> = this.ctx.remote
    return remote
  }

  /**
   * Load both skills and MCP configuration.
   * @returns Settlement after both reads finish.
   */
  async load(): Promise<void> {
    if (this.store.getSnapshot().status === 'loading') return
    this.set({ status: 'loading', error: null })
    await Promise.all([this.listSkills(), this.loadMcp()])
    const snapshot = this.store.getSnapshot()
    this.set({ status: snapshot.error === null ? 'ready' : 'error' })
  }

  /**
   * Reload both skill lists and MCP configuration.
   * @returns Settlement after both reads finish.
   */
  async refresh(): Promise<void> {
    await Promise.all([this.listSkills(), this.loadMcp()])
  }

  /**
   * Select the active tab.
   * @param tab - Tab to activate.
   */
  setActiveTab(tab: SkillsTab): void {
    this.set({ activeTab: tab })
  }

  /**
   * Update the shared search query.
   * @param query - New search text.
   */
  setSearchQuery(query: string): void {
    this.set({ searchQuery: query })
  }

  /**
   * Update the free-text project directory input.
   * @param value - New path text.
   */
  setProjectDirInput(value: string): void {
    this.set({ projectDirInput: value })
  }

  /**
   * Apply the project directory input and reload skills.
   * @returns Settlement after the list read finishes.
   */
  async applyProjectDir(): Promise<void> {
    await this.listSkills(this.store.getSnapshot().projectDirInput)
  }

  /**
   * Read global and project skill listings.
   * @param projectDirOverride - Project directory to apply and list; omission uses the applied directory.
   * @returns Settlement after the list read finishes.
   */
  async listSkills(projectDirOverride?: string): Promise<void> {
    const snapshot = this.store.getSnapshot()
    const projectDir = projectDirOverride === undefined ? snapshot.projectDir : projectDirOverride.trim()
    const request = projectDir.length > 0 ? { projectDir } : {}
    this.set({
      skillsLoading: true,
      error: null,
      ...(projectDirOverride !== undefined ? { projectDir, projectDirInput: projectDirOverride } : {}),
    })
    try {
      const response = await this.ctx.remote.skillManager.listSkills(request)
      if (!response.ok) throw new Error(response.error.message)
      const value = response.value
      this.set({
        skillsLoading: false,
        globalRoots: value.globalRoots,
        projectRoots: value.projectRoots,
        resolvedProjectDir: value.resolvedProjectDir,
        knownWorkspaces: value.knownWorkspaces,
        globalSkills: value.globalSkills,
        projectSkills: value.projectSkills,
      })
    } catch (error) {
      this.set({ skillsLoading: false, error: errorMessage(error) })
    }
  }

  /**
   * Create a skill and reload the listings.
   * @param input - Create request sent to the host.
   * @returns The created entry, or null when creation failed.
   */
  async createSkill(input: SkillManagerCreateRequest): Promise<ManagedSkillEntry | null> {
    this.set({ error: null })
    try {
      const response = await this.ctx.remote.skillManager.createSkill(input)
      if (!response.ok) throw new Error(response.error.message)
      await this.listSkills()
      return response.value.skill
    } catch (error) {
      this.set({ error: errorMessage(error) })
      return null
    }
  }

  /**
   * Read one skill file into the editor.
   * @param entry - Skill entry to open.
   * @returns Whether the read succeeded.
   */
  async readSkill(entry: ManagedSkillEntry): Promise<boolean> {
    this.set({ error: null })
    try {
      const response = await this.ctx.remote.skillManager.readSkill({ filePath: entry.filePath })
      if (!response.ok) throw new Error(response.error.message)
      this.editorBaseline = response.value.content
      this.set({
        editingSkill: entry,
        editorContent: response.value.content,
        editorDirty: false,
      })
      return true
    } catch (error) {
      this.set({ error: errorMessage(error) })
      return false
    }
  }

  /** Close the editor and discard the buffer. */
  closeEditor(): void {
    this.editorBaseline = ''
    this.set({ editingSkill: null, editorContent: '', editorDirty: false })
  }

  /**
   * Replace the editor buffer and recompute dirtiness.
   * @param content - New editor text.
   */
  setEditorContent(content: string): void {
    this.set({ editorContent: content, editorDirty: content !== this.editorBaseline })
  }

  /**
   * Save the editor buffer to its file.
   * @returns Whether the save succeeded.
   */
  async saveSkill(): Promise<boolean> {
    const snapshot = this.store.getSnapshot()
    const skill = snapshot.editingSkill
    if (skill === null || snapshot.savingSkill) return false
    this.set({ savingSkill: true, error: null })
    try {
      const response = await this.ctx.remote.skillManager.saveSkill({
        filePath: skill.filePath,
        content: snapshot.editorContent,
      })
      if (!response.ok) throw new Error(response.error.message)
      this.editorBaseline = snapshot.editorContent
      this.set({ savingSkill: false, editorDirty: false })
      await this.listSkills()
      return true
    } catch (error) {
      this.set({ savingSkill: false, error: errorMessage(error) })
      return false
    }
  }

  /**
   * Delete one skill and reload the listings.
   * @param entry - Skill entry to delete.
   * @returns Whether the deletion succeeded.
   */
  async deleteSkill(entry: ManagedSkillEntry): Promise<boolean> {
    this.set({ error: null })
    try {
      const response = await this.ctx.remote.skillManager.deleteSkill({
        filePath: entry.filePath,
        isDirectoryBundle: entry.isDirectoryBundle,
      })
      if (!response.ok) throw new Error(response.error.message)
      const snapshot = this.store.getSnapshot()
      if (snapshot.editingSkill?.filePath === entry.filePath) this.closeEditor()
      await this.listSkills()
      return true
    } catch (error) {
      this.set({ error: errorMessage(error) })
      return false
    }
  }

  /** Apply one settings namespace view onto MCP state. */
  private applyMcpView(view: SettingsNamespaceView, writable: boolean): void {
    const value = view.value
    let configs: Record<string, McpServerConfigDraft> = {}
    if (isMcpObject(value)) configs = parseConfiguredServers(value.servers)
    this.set({
      mcpConfigs: configs,
      mcpRevision: view.revision,
      mcpWritable: writable,
      mcpLoading: false,
      mcpError: null,
    })
  }

  /**
   * Reload durable MCP server configuration from the settings namespace.
   * @returns Settlement after the settings read finishes.
   */
  async loadMcp(): Promise<void> {
    const settings = this.optionalRemote().settings
    if (settings === undefined) {
      this.set({ mcpLoading: false, mcpConfigs: {} })
      return
    }
    this.set({ mcpLoading: true, mcpError: null })
    try {
      const response = await settings.describe()
      if (!response.ok) throw new Error(response.error.message)
      const view = response.value.namespaces.find(row => row.ns === MCP_MANAGER_NS)
      if (view === undefined) {
        this.set({ mcpConfigs: {}, mcpRevision: null, mcpWritable: response.value.writable, mcpLoading: false })
        return
      }
      this.applyMcpView(view, response.value.writable)
    } catch (error) {
      this.set({ mcpLoading: false, mcpError: errorMessage(error) })
    }
  }

  /** Persist a complete servers map through the settings namespace. */
  private async persistMcpServers(next: Readonly<Record<string, McpServerConfigDraft>>): Promise<boolean> {
    const settings = this.optionalRemote().settings
    if (settings === undefined) {
      this.set({ mcpError: 'MCP settings are unavailable.' })
      return false
    }
    this.set({ savingMcp: true, mcpError: null })
    try {
      const revision = this.store.getSnapshot().mcpRevision
      const response = await settings.update(
        MCP_MANAGER_NS,
        { servers: serializeMcpServers(next) },
        revision === null ? undefined : revision,
      )
      if (!response.ok) throw new Error(response.error.message)
      this.applyMcpView(response.value, this.store.getSnapshot().mcpWritable)
      this.set({ savingMcp: false })
      return true
    } catch (error) {
      this.set({ savingMcp: false, mcpError: errorMessage(error) })
      return false
    }
  }

  /**
   * Create or replace one MCP server configuration.
   * @param name - Server key.
   * @param draft - Editable configuration.
   * @returns Whether the write succeeded.
   */
  async saveMcpServer(name: string, draft: McpServerConfigDraft): Promise<boolean> {
    if (!MCP_SERVER_NAME_PATTERN.test(name)) {
      this.set({ mcpError: `Invalid MCP server name "${name}".` })
      return false
    }
    if (draft.transport === 'stdio' && draft.command.trim().length === 0) {
      this.set({ mcpError: `stdio server "${name}" requires a command.` })
      return false
    }
    if (draft.transport === 'streamable-http' && draft.url.trim().length === 0) {
      this.set({ mcpError: `HTTP server "${name}" requires a URL.` })
      return false
    }
    const configs = this.store.getSnapshot().mcpConfigs
    return await this.persistMcpServers({ ...configs, [name]: draft })
  }

  /**
   * Delete one configured MCP server.
   * @param name - Server key to remove.
   * @returns Whether the write succeeded.
   */
  async deleteMcpServer(name: string): Promise<boolean> {
    const configs = this.store.getSnapshot().mcpConfigs
    if (!Object.hasOwn(configs, name)) return true
    const next: Record<string, McpServerConfigDraft> = {}
    for (const [key, value] of Object.entries(configs)) {
      if (key !== name) next[key] = value
    }
    return await this.persistMcpServers(next)
  }

  /**
   * Enable or disable one configured MCP server.
   * @param name - Server key.
   * @param enabled - Desired durable enable state.
   * @returns Whether the write succeeded.
   */
  async toggleMcpServer(name: string, enabled: boolean): Promise<boolean> {
    const configs = this.store.getSnapshot().mcpConfigs
    const current = configs[name]
    if (current === undefined) return false
    return await this.persistMcpServers({ ...configs, [name]: { ...current, enabled } })
  }

  /**
   * Restart one managed MCP server.
   * @param name - Server key.
   * @returns Whether the restart succeeded.
   */
  async restartMcpServer(name: string): Promise<boolean> {
    const manager = this.optionalRemote().mcpManager
    if (manager === undefined) {
      this.set({ mcpError: 'MCP manager is unavailable.' })
      return false
    }
    const snapshot = this.store.getSnapshot()
    if (snapshot.restarting.includes(name)) return false
    this.set({ restarting: [...snapshot.restarting, name], mcpError: null })
    try {
      const response = await manager.restart(name)
      if (!response.ok) throw new Error(response.error.message)
      return true
    } catch (error) {
      this.set({ mcpError: errorMessage(error) })
      return false
    } finally {
      const after = this.store.getSnapshot()
      this.set({ restarting: after.restarting.filter(item => item !== name) })
    }
  }

  /**
   * Probe one managed MCP server and cache its summary.
   * @param name - Server key.
   * @returns Whether the probe call completed.
   */
  async probeMcpServer(name: string): Promise<boolean> {
    const manager = this.optionalRemote().mcpManager
    if (manager === undefined) {
      this.set({ mcpError: 'MCP manager is unavailable.' })
      return false
    }
    const snapshot = this.store.getSnapshot()
    if (snapshot.probing.includes(name)) return false
    this.set({ probing: [...snapshot.probing, name], mcpError: null })
    try {
      const response = await manager.probe(name)
      if (!response.ok) throw new Error(response.error.message)
      const result = response.value
      let summary: McpProbeSummary
      if (result.ok) {
        summary = {
          ok: true,
          toolNames: [...result.toolNames],
          truncated: result.truncated,
          durationMs: result.durationMs,
          ...result.serverInfo === undefined
            ? {}
            : { serverName: result.serverInfo.name, serverVersion: result.serverInfo.version },
        }
      } else {
        summary = {
          ok: false,
          toolNames: [],
          truncated: false,
          durationMs: result.durationMs,
          stage: result.stage,
          message: result.message,
        }
      }
      const after = this.store.getSnapshot()
      this.set({ probeResults: { ...after.probeResults, [name]: summary } })
      return true
    } catch (error) {
      this.set({ mcpError: errorMessage(error) })
      return false
    } finally {
      const after = this.store.getSnapshot()
      this.set({ probing: after.probing.filter(item => item !== name) })
    }
  }

  /**
   * Parse imported MCP JSON and persist the merged server configurations.
   * @param raw - Raw JSON text.
   * @returns Whether parsing and saving succeeded.
   */
  async importMcpJson(raw: string): Promise<boolean> {
    let imported: Record<string, McpServerConfigDraft>
    try {
      imported = parseMcpJsonImport(raw)
    } catch (error) {
      this.set({ mcpError: errorMessage(error) })
      return false
    }
    return await this.persistMcpServers({ ...this.store.getSnapshot().mcpConfigs, ...imported })
  }

  /**
   * Subscribe to the live MCP server stream when the namespace is available.
   * @returns Disposer that aborts the subscription.
   */
  watchMcpRuntime(): () => void {
    const manager = this.optionalRemote().mcpManager
    if (manager === undefined) return () => {}
    const abort = new AbortController()
    this.watchAbort = abort
    const consume = async (): Promise<void> => {
      try {
        for await (const views of manager.watch(abort.signal)) {
          if (abort.signal.aborted) return
          this.set({ mcpRuntime: views })
        }
      } catch (error) {
        if (!abort.signal.aborted) this.set({ mcpError: errorMessage(error) })
      }
    }
    void consume()
    return () => {
      abort.abort()
      if (this.watchAbort === abort) this.watchAbort = undefined
    }
  }

  /** Stop the live MCP runtime subscription. */
  dispose(): void {
    this.watchAbort?.abort()
    this.watchAbort = undefined
  }

  /**
   * Build the inject face handed to the section slot.
   * @returns Store and actions for the section component.
   */
  inject(): SkillsMcpInjected {
    return {
      hooks: { skillsMcp: this.store },
      load: () => this.load(),
      refresh: () => this.refresh(),
      setActiveTab: tab => { this.setActiveTab(tab) },
      setSearchQuery: query => { this.setSearchQuery(query) },
      setProjectDirInput: value => { this.setProjectDirInput(value) },
      applyProjectDir: () => this.applyProjectDir(),
      createSkill: input => this.createSkill(input),
      readSkill: entry => this.readSkill(entry),
      closeEditor: () => { this.closeEditor() },
      setEditorContent: content => { this.setEditorContent(content) },
      saveSkill: () => this.saveSkill(),
      deleteSkill: entry => this.deleteSkill(entry),
      loadMcp: () => this.loadMcp(),
      saveMcpServer: (name, draft) => this.saveMcpServer(name, draft),
      deleteMcpServer: name => this.deleteMcpServer(name),
      toggleMcpServer: (name, enabled) => this.toggleMcpServer(name, enabled),
      restartMcpServer: name => this.restartMcpServer(name),
      probeMcpServer: name => this.probeMcpServer(name),
      importMcpJson: raw => this.importMcpJson(raw),
    }
  }
}

/**
 * Build a default editable draft for a new MCP server.
 * @returns Empty stdio server draft with manager defaults.
 */
export function blankMcpServerDraft(): McpServerConfigDraft {
  return {
    transport: 'stdio',
    command: '',
    args: [],
    env: {},
    cwd: '',
    url: '',
    headers: {},
    enabled: true,
    startupTimeoutMs: 30_000,
    toolLoading: 'eager',
    raw: {},
  }
}
