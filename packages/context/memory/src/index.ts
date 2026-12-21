/** Toggleable cross-session persistent memory service, Remote API, and model-facing tools. @module @deepseek-ai/dsh-memory */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext, ToolsService, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  createMemoryCitation,
  deleteEntry as deleteMarkdownEntry,
  loadEntries,
  MEMORY_ENTRY_TYPES,
  projectMemoryDir,
  renderMemoryIndex,
  saveEntry as saveMarkdownEntry,
  searchMemoryEntries,
  slugifyMemoryId,
} from './markdown-store.ts'
import {
  DEFAULT_MEMORY_JOB_KIND,
  MemorySqlitePipeline,
} from './sqlite-pipeline.ts'
import type {
  ConsolidateRequest,
  ConsolidateResponse,
  DeleteEntryRequest,
  GetStatusRequest,
  ListEntriesRequest,
  MemoryCitation,
  MemoryConfig,
  MemoryEntry,
  MemoryEntryType,
  MemoryScope,
  MemoryStatusResponse,
  QueueExtractionRequest,
  SaveEntryRequest,
  SearchEntriesRequest,
  SearchEntriesResponse,
  SetEnabledRequest,
} from './types.ts'

export type * from './types.ts'
export {
  createMemoryCitation,
  deleteEntry,
  DEFAULT_MAX_INDEX_CHARS,
  DEFAULT_MAX_INDEX_ENTRIES,
  isMemoryEntryType,
  loadEntries,
  MEMORY_ENTRY_TYPES,
  MEMORY_INDEX_FILENAME,
  parseFrontmatter,
  parseMemoryEntry,
  parseMemoryFile,
  parseMemoryMarkdown,
  projectMemoryDir,
  renderMemoryIndex,
  saveEntry,
  scoreMemoryEntry,
  searchMemoryEntries,
  serializeFrontmatter,
  serializeMemoryEntry,
  serializeMemoryMarkdown,
  slugifyMemoryId,
} from './markdown-store.ts'
export type { MarkdownStoreOptions, ParsedFrontmatter } from './markdown-store.ts'
export {
  DEFAULT_JOB_LEASE_MS,
  DEFAULT_JOB_RETRY_LIMIT,
  DEFAULT_MEMORY_JOB_KIND,
  MemorySqlitePipeline,
  SqliteMemoryPipeline,
  SqlitePipeline,
  MemoryPipeline,
} from './sqlite-pipeline.ts'
export type {
  ClaimJobRequest,
  ClaimedMemoryJob,
  CompleteJobRequest,
  EnqueueJobRequest,
  FailJobRequest,
  MemoryJobRecord,
  MemoryJobStatus,
  MemoryPipelineOptions,
  Stage1OutputInput,
  Stage1OutputRecord,
} from './sqlite-pipeline.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Toggleable cross-session persistent memory store and extraction pipeline. */
    memory: MemoryService
  }
}

/** Identity and storage configuration accepted by the memory plugin. */
export type Config = Partial<MemoryConfig>

/** Exact model-facing refusal returned by memory tools while memory is disabled. */
export const MEMORY_DISABLED_MESSAGE = 'Cross-session memory is currently disabled.'

/** Failure raised by service mutation methods while cross-session memory is disabled. */
export class MemoryDisabledError extends Error {
  readonly code = 'MEMORY_DISABLED'
  readonly disabled = true

  constructor(message: string = MEMORY_DISABLED_MESSAGE) {
    super(message)
    this.name = 'MemoryDisabledError'
  }
}

const DEFAULT_MAX_INDEX_ENTRIES = 100
const DEFAULT_MAX_INDEX_CHARS = 8000

function defaultDshHome(): string {
  const configured = process.env['DSH_HOME']
  return configured !== undefined && configured.trim() !== ''
    ? resolve(configured)
    : join(homedir(), '.dsh')
}

function defaultGlobalDir(): string {
  return join(defaultDshHome(), 'memory')
}

function defaultDbPath(): string {
  return join(defaultGlobalDir(), 'memories.sqlite')
}

/** Schemastery schema for {@link Config}. */
export const Config: z<Partial<MemoryConfig>, MemoryConfig> = z.object({
  enabled: z.boolean().default(true),
  globalDir: z.string().min(1).default(defaultGlobalDir()),
  dbPath: z.string().min(1).default(defaultDbPath()),
  maxIndexEntries: z.natural().default(DEFAULT_MAX_INDEX_ENTRIES),
  maxIndexChars: z.natural().default(DEFAULT_MAX_INDEX_CHARS),
})

const MEMORY_TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    disabled: { type: 'boolean' },
    message: { type: 'string' },
    entries: { type: 'array', items: { type: 'json' } },
    citations: { type: 'array', items: { type: 'json' } },
    entry: { type: 'json' },
    id: { type: 'string' },
    deleted: { type: 'boolean' },
  },
} as const satisfies ValueSchemaSpec

function normalizeWorkspaceRoot(workspaceRoot: string): string {
  return resolve(workspaceRoot)
}

function projectSettingScope(workspaceRoot: string): string {
  return `project:${normalizeWorkspaceRoot(workspaceRoot)}`
}

function deriveSummary(rawMemory: string): string {
  const line = rawMemory.split(/\r?\n/, 1)[0]?.trim() ?? ''
  return line.length > 200 ? `${line.slice(0, 197)}...` : line
}

function memoryEntryToJson(entry: MemoryEntry): Record<string, string | string[]> {
  const record: Record<string, string | string[]> = {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    type: entry.type,
    scope: entry.scope,
    content: entry.content,
    filePath: entry.filePath,
    updatedAt: entry.updatedAt,
  }
  if (entry.sourceSessionId !== undefined) record['sourceSessionId'] = entry.sourceSessionId
  if (entry.tags !== undefined) record['tags'] = [...entry.tags]
  return record
}

function memoryCitationToJson(citation: MemoryCitation): Record<string, string | number> {
  const record: Record<string, string | number> = {
    entryId: citation.entryId,
    filePath: citation.filePath,
    startLine: citation.startLine,
    endLine: citation.endLine,
    note: citation.note,
  }
  if (citation.sourceSessionId !== undefined) record['sourceSessionId'] = citation.sourceSessionId
  return record
}

function disabledToolResult() {
  return { ok: false as const, disabled: true as const, message: MEMORY_DISABLED_MESSAGE }
}

/**
 * Host cross-session memory service. Persists ON/OFF state in SQLite, stores
 * readable Markdown entries, exposes the `memory` Remote namespace, and
 * registers model-facing memory tools when a tool registry is available.
 */
export class MemoryService extends TypertRemoteService {
  static Config = Config

  /** Absolute directory holding global entries and `MEMORY.md`. */
  readonly globalDir: string
  /** Absolute SQLite database path holding settings and extraction state. */
  readonly dbPath: string
  private readonly config: MemoryConfig
  private readonly pipeline: MemorySqlitePipeline
  private disposed = false
  private toolUnregister: (() => void) | undefined

  /**
   * @param ctx - Owning Cordis context.
   * @param config - Partial or resolved memory configuration; omitted fields use defaults.
   */
  constructor(ctx: Context, config: Partial<MemoryConfig> = {}) {
    super(ctx, 'memory')
    const globalDir = resolve(config.globalDir ?? defaultGlobalDir())
    const dbPath = config.dbPath === undefined
      ? join(globalDir, 'memories.sqlite')
      : config.dbPath === ':memory:' ? ':memory:' : resolve(config.dbPath)
    const maxIndexEntries = config.maxIndexEntries ?? DEFAULT_MAX_INDEX_ENTRIES
    const maxIndexChars = config.maxIndexChars ?? DEFAULT_MAX_INDEX_CHARS
    if (!Number.isSafeInteger(maxIndexEntries) || maxIndexEntries < 0) {
      throw new TypeError('memory: maxIndexEntries must be a non-negative safe integer.')
    }
    if (!Number.isSafeInteger(maxIndexChars) || maxIndexChars < 0) {
      throw new TypeError('memory: maxIndexChars must be a non-negative safe integer.')
    }
    this.config = {
      enabled: config.enabled ?? true,
      globalDir,
      dbPath,
      maxIndexEntries,
      maxIndexChars,
    }
    this.globalDir = globalDir
    this.dbPath = dbPath
    this.pipeline = new MemorySqlitePipeline(dbPath)
    if (this.pipeline.getStoredEnabled('global') === undefined) {
      this.pipeline.setEnabled('global', this.config.enabled)
    }
    ctx.effect(() => () => this.dispose(), 'memory.dispose()')
    const existingTools = ctx.get('tools')
    if (existingTools !== undefined) {
      ctx.effect(() => this.attachTools(existingTools), 'memory.tools()')
    } else {
      ctx.inject(['tools'], (toolCtx) => {
        toolCtx.effect(() => this.attachTools(toolCtx.tools), 'memory.tools()')
      })
    }
  }

  private attachTools(tools: ToolsService): () => void {
    const disposers: (() => void)[] = []
    const register = (definition: ToolDefinition): void => {
      const dispose: unknown = tools.register(definition)
      disposers.push(typeof dispose === 'function' ? dispose as () => void : () => undefined)
    }
    register(this.createSearchTool())
    register(this.createSaveTool())
    register(this.createDeleteTool())
    const unregister = (): void => {
      while (disposers.length > 0) {
        const dispose = disposers.pop()
        if (dispose !== undefined) dispose()
      }
    }
    this.toolUnregister = unregister
    return () => {
      if (this.toolUnregister === unregister) this.toolUnregister = undefined
      unregister()
    }
  }

  private globalEnabled(): boolean {
    return this.pipeline.getStoredEnabled('global') ?? this.config.enabled
  }

  /**
   * Resolve whether memory is active for a workspace.
   * Global disablement always wins; an explicit project override then applies;
   * otherwise memory is enabled.
   * @param workspaceRoot - Optional workspace whose project override is consulted.
   * @returns True when memory operations are active.
   */
  isEnabled(workspaceRoot?: string): boolean {
    if (!this.globalEnabled()) return false
    if (workspaceRoot === undefined || workspaceRoot.trim() === '') return true
    return this.pipeline.getEnabled(projectSettingScope(workspaceRoot))
  }

  private requestEnabled(request: { scope?: MemoryScope; workspaceRoot?: string }): boolean {
    if (request.scope === 'global') return this.isEnabled()
    if (request.scope === 'project') {
      return request.workspaceRoot === undefined ? this.isEnabled() : this.isEnabled(request.workspaceRoot)
    }
    return this.isEnabled(request.workspaceRoot)
  }

  private resolveScope(request: { scope?: MemoryScope; workspaceRoot?: string }): MemoryScope {
    return request.scope ?? (request.workspaceRoot === undefined ? 'global' : 'project')
  }

  private directoryForScope(scope: MemoryScope, workspaceRoot?: string): string {
    if (scope === 'global') return this.config.globalDir
    if (workspaceRoot === undefined || workspaceRoot.trim() === '') {
      throw new TypeError('memory: workspaceRoot is required for project-scoped operations.')
    }
    return projectMemoryDir(workspaceRoot)
  }

  private entriesFor(request: { scope?: MemoryScope; workspaceRoot?: string }): MemoryEntry[] {
    const scope = request.scope
    if (scope === 'global') return loadEntries(this.config.globalDir, 'global')
    if (scope === 'project') {
      if (request.workspaceRoot === undefined) return []
      return loadEntries(projectMemoryDir(request.workspaceRoot), 'project')
    }
    if (request.workspaceRoot === undefined) return loadEntries(this.config.globalDir, 'global')
    return [
      ...loadEntries(this.config.globalDir, 'global'),
      ...loadEntries(projectMemoryDir(request.workspaceRoot), 'project'),
    ]
  }

  private filterEntries(
    entries: readonly MemoryEntry[],
    filters: { type?: MemoryEntryType; tag?: string },
  ): MemoryEntry[] {
    let filtered = [...entries]
    if (filters.type !== undefined) filtered = filtered.filter(entry => entry.type === filters.type)
    if (filters.tag !== undefined) {
      const tag = filters.tag.toLowerCase()
      filtered = filtered.filter(entry => entry.tags?.some(candidate => candidate.toLowerCase() === tag) ?? false)
    }
    return filtered
  }

  /**
   * Read effective toggle state and inventory counts.
   * @param request - Optional workspace whose project state and entries are inspected.
   * @returns Current ON/OFF state, entry counts, and pending job count.
   */
  @Remote
  getStatus(request?: GetStatusRequest): MemoryStatusResponse {
    const workspaceRoot = request?.workspaceRoot
    const globalEnabled = this.globalEnabled()
    const enabled = this.isEnabled(workspaceRoot)
    const globalEntries = loadEntries(this.config.globalDir, 'global')
    const projectEntries = workspaceRoot === undefined
      ? []
      : loadEntries(projectMemoryDir(workspaceRoot), 'project')
    return {
      enabled,
      globalEnabled,
      ...(workspaceRoot === undefined ? {} : { projectEnabled: enabled }),
      globalEntryCount: globalEntries.length,
      projectEntryCount: projectEntries.length,
      pendingJobs: this.pipeline.countPendingJobs(),
    }
  }

  /**
   * Toggle memory globally or override one workspace's state.
   * @param request - Desired state and optional workspace root.
   * @returns Status after the persisted toggle is applied.
   */
  @Remote
  setEnabled(request: SetEnabledRequest): MemoryStatusResponse {
    if (typeof request.enabled !== 'boolean') {
      throw new TypeError('memory.setEnabled: enabled must be a boolean.')
    }
    const workspaceRoot = request.workspaceRoot
    if (request.scope === 'project' && (workspaceRoot === undefined || workspaceRoot.trim() === '')) {
      throw new TypeError('memory.setEnabled: workspaceRoot is required for project scope.')
    }
    if (request.scope === 'global' || workspaceRoot === undefined || workspaceRoot.trim() === '') {
      this.pipeline.setEnabled('global', request.enabled)
      return this.getStatus()
    }
    this.pipeline.setEnabled(projectSettingScope(workspaceRoot), request.enabled)
    return this.getStatus({ workspaceRoot })
  }

  /**
   * List stored entries with optional scope, type, tag, and page filters.
   * @param request - Listing filters; omitted scope reads global memory, plus project memory when a workspace is named.
   * @returns Matching entries, or an empty list while memory is disabled for the requested scope.
   */
  @Remote
  listEntries(request?: ListEntriesRequest): MemoryEntry[] {
    const resolvedRequest = request ?? {}
    if (!this.requestEnabled(resolvedRequest)) return []
    let entries = this.filterEntries(this.entriesFor(resolvedRequest), resolvedRequest)
    const offset = Math.max(0, Math.floor(resolvedRequest.offset ?? 0))
    if (resolvedRequest.limit !== undefined) {
      const limit = Math.max(0, Math.floor(resolvedRequest.limit))
      entries = entries.slice(offset, offset + limit)
    } else if (offset > 0) {
      entries = entries.slice(offset)
    }
    return entries
  }

  /**
   * Create or update one Markdown memory entry.
   * @param request - Entry fields, scope, and optional workspace root.
   * @returns The stored entry.
   * @throws {MemoryDisabledError} While memory is disabled for the target scope.
   */
  @Remote
  saveEntry(request: SaveEntryRequest): MemoryEntry {
    const scope = this.resolveScope(request)
    const enabled = scope === 'global' ? this.isEnabled() : this.isEnabled(request.workspaceRoot)
    if (!enabled) throw new MemoryDisabledError()
    if (scope === 'project' && (request.workspaceRoot === undefined || request.workspaceRoot.trim() === '')) {
      throw new TypeError('memory.saveEntry: workspaceRoot is required for project scope.')
    }
    const dir = this.directoryForScope(scope, request.workspaceRoot)
    return saveMarkdownEntry(dir, scope, {
      ...(request.id === undefined ? {} : { id: request.id }),
      name: request.name,
      ...(request.description === undefined ? {} : { description: request.description }),
      ...(request.type === undefined ? {} : { type: request.type }),
      content: request.content,
      ...(request.sourceSessionId === undefined ? {} : { sourceSessionId: request.sourceSessionId }),
      ...(request.tags === undefined ? {} : { tags: request.tags }),
      ...(request.updatedAt === undefined ? {} : { updatedAt: request.updatedAt }),
    }, {
      maxIndexEntries: this.config.maxIndexEntries,
      maxIndexChars: this.config.maxIndexChars,
    })
  }

  /**
   * Delete one memory entry and refresh its directory index.
   * @param request - Entry identity, optional scope, and workspace root.
   * @returns True when an entry was removed, false when nothing matched.
   * @throws {MemoryDisabledError} While memory is disabled for the target scope.
   */
  @Remote
  deleteEntry(request: DeleteEntryRequest): boolean {
    const id = request.id.trim()
    if (id === '') return false
    const options = { maxIndexEntries: this.config.maxIndexEntries, maxIndexChars: this.config.maxIndexChars }
    if (request.scope === 'global') {
      if (!this.isEnabled()) throw new MemoryDisabledError()
      return deleteMarkdownEntry(this.config.globalDir, id, options)
    }
    if (request.scope === 'project') {
      if (!this.isEnabled(request.workspaceRoot)) throw new MemoryDisabledError()
      return deleteMarkdownEntry(this.directoryForScope('project', request.workspaceRoot), id, options)
    }
    if (request.workspaceRoot !== undefined) {
      if (!this.isEnabled(request.workspaceRoot)) throw new MemoryDisabledError()
      const projectDir = projectMemoryDir(request.workspaceRoot)
      if (deleteMarkdownEntry(projectDir, id, options)) return true
    }
    if (!this.isEnabled()) throw new MemoryDisabledError()
    return deleteMarkdownEntry(this.config.globalDir, id, options)
  }

  /**
   * Search memory entries by case-insensitive keywords.
   * @param request - Query, optional limit, scope, workspace root, type, and tag filters.
   * @returns Matching entries ordered by descending relevance, or empty while disabled.
   */
  @Remote
  searchEntries(request: SearchEntriesRequest): MemoryEntry[] {
    return [...this.searchEntriesWithCitations(request).entries]
  }

  /**
   * Search memory entries and include content-line provenance citations.
   * @param request - Query, optional limit, scope, workspace root, type, and tag filters.
   * @returns Matching entries and one citation per entry.
   */
  searchEntriesWithCitations(request: SearchEntriesRequest): SearchEntriesResponse {
    if (!this.requestEnabled(request)) return { entries: [], citations: [] }
    const filtered = this.filterEntries(this.entriesFor(request), request)
    const entries = searchMemoryEntries(filtered, request.query, request.limit)
    const citations = entries.map(entry => createMemoryCitation(entry, request.query))
    return { entries, citations }
  }

  /**
   * Render the prompt-injectable memory index for global and optional project memory.
   * @param workspaceRootOrRequest - Optional workspace root, or a request object naming one.
   * @returns The rendered index, or undefined while disabled or when no entries exist.
   */
  buildPromptIndex(workspaceRootOrRequest?: string | { workspaceRoot?: string }): string | undefined {
    const workspaceRoot = typeof workspaceRootOrRequest === 'string'
      ? workspaceRootOrRequest
      : workspaceRootOrRequest?.workspaceRoot
    if (!this.isEnabled(workspaceRoot)) return undefined
    const entries = [
      ...loadEntries(this.config.globalDir, 'global'),
      ...(workspaceRoot === undefined ? [] : loadEntries(projectMemoryDir(workspaceRoot), 'project')),
    ]
    if (entries.length === 0) return undefined
    const index = renderMemoryIndex(entries, this.config.maxIndexEntries, this.config.maxIndexChars)
    return index === '' ? undefined : index
  }

  /**
   * Record one phase-one extraction output; a strict no-op while memory is disabled.
   * @param request - Structured extraction output, or positional arguments
   *   `(sessionId, rawMemory, summary, sourceUpdatedAt?)` or `(sessionId, sourceUpdatedAt, rawMemory, summary)`.
   * @returns True when recorded, false when the watermark was stale, or undefined when disabled.
   */
  queueExtraction(request: QueueExtractionRequest): boolean | undefined
  queueExtraction(sessionId: string, rawMemory: string, summary: string, sourceUpdatedAt?: number): boolean | undefined
  queueExtraction(sessionId: string, sourceUpdatedAt: number, rawMemory: string, summary: string): boolean | undefined
  queueExtraction(
    input: QueueExtractionRequest | string,
    second?: string | number,
    third?: string,
    fourth?: number | string,
  ): boolean | undefined {
    let request: QueueExtractionRequest
    if (typeof input === 'string') {
      if (typeof second === 'number') {
        request = {
          sessionId: input,
          sourceUpdatedAt: second,
          rawMemory: typeof third === 'string' ? third : '',
          ...(typeof fourth === 'string' ? { summary: fourth } : {}),
        }
      } else {
        request = {
          sessionId: input,
          rawMemory: typeof second === 'string' ? second : '',
          ...(typeof third === 'string' ? { summary: third } : {}),
          ...(typeof fourth === 'number' ? { sourceUpdatedAt: fourth } : {}),
        }
      }
    } else if (input !== null && typeof input === 'object') {
      request = input
    } else {
      request = { sessionId: '', rawMemory: '' }
    }
    const enabled = request.workspaceRoot === undefined ? this.isEnabled() : this.isEnabled(request.workspaceRoot)
    if (!enabled) return undefined
    return this.pipeline.recordStage1Output({
      sessionId: request.sessionId,
      sourceUpdatedAt: request.sourceUpdatedAt ?? Date.now(),
      rawMemory: request.rawMemory,
      summary: request.summary ?? deriveSummary(request.rawMemory),
    })
  }

  /**
   * Consolidate selected phase-one outputs into Markdown entries; a strict no-op while memory is disabled.
   * @param request - Optional workspace root, target scope, and selection limit, or a workspace root string.
   * @returns Consolidation counts, entries, and citations, or undefined when disabled.
   */
  consolidate(request: ConsolidateRequest | string = {}): ConsolidateResponse | undefined {
    const normalized: ConsolidateRequest = typeof request === 'string' ? { workspaceRoot: request } : request
    const enabled = normalized.workspaceRoot === undefined ? this.isEnabled() : this.isEnabled(normalized.workspaceRoot)
    if (!enabled) return undefined
    const scope = this.resolveScope(normalized)
    const dir = this.directoryForScope(scope, normalized.workspaceRoot)
    const selected = this.pipeline.selectStaleOrPendingForPhase2(normalized.limit ?? 100)
    const entries: MemoryEntry[] = []
    const citations: MemoryCitation[] = []
    for (const output of selected) {
      const entry = saveMarkdownEntry(dir, scope, {
        id: `session-${slugifyMemoryId(output.sessionId)}`,
        name: `Session ${output.sessionId}`,
        description: output.summary,
        type: 'project',
        content: output.rawMemory,
        sourceSessionId: output.sessionId,
        tags: ['session'],
      }, {
        maxIndexEntries: this.config.maxIndexEntries,
        maxIndexChars: this.config.maxIndexChars,
      })
      const claimed = this.pipeline.claimJob({
        kind: DEFAULT_MEMORY_JOB_KIND,
        jobKey: output.sessionId,
        workerId: 'memory-service',
      })
      if (claimed !== undefined) {
        this.pipeline.completeJob({
          kind: claimed.kind,
          jobKey: claimed.jobKey,
          ownershipToken: claimed.ownershipToken,
          watermark: output.sourceUpdatedAt,
        })
      }
      entries.push(entry)
      citations.push(createMemoryCitation(entry, output.summary))
    }
    return { consolidated: entries.length, entries, citations }
  }

  /**
   * Close the SQLite handle and unregister tools; safe to call repeatedly.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const unregister = this.toolUnregister
    this.toolUnregister = undefined
    unregister?.()
    this.pipeline.close()
  }

  private toolWorkspaceRoot(exec: ToolRunContext, explicit: string | undefined): string | undefined {
    if (explicit !== undefined && explicit.trim() !== '') return explicit
    if (exec.agent === undefined) return undefined
    const session: unknown = Reflect.get(exec.agent, 'session')
    if (session === null || typeof session !== 'object') return undefined
    const header: unknown = Reflect.get(session, 'header')
    if (header === null || typeof header !== 'object') return undefined
    const cwd: unknown = Reflect.get(header, 'cwd')
    return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : undefined
  }

  private toolSessionId(exec: ToolRunContext): string | undefined {
    return exec.agent === undefined ? undefined : String(exec.agent.id)
  }

  private createSearchTool(): ToolDefinition {
    return defineTool({
      name: 'memory_search',
      environment: 'independent',
      description: 'Search durable cross-session memories stored as Markdown entries. Returns matching entries with provenance citations.',
      parameters: {
        query: { type: 'string', required: true, description: 'Case-insensitive keywords describing what to recall.' },
        limit: { type: 'number', description: 'Maximum number of entries to return.' },
        scope: { type: 'string', enum: ['global', 'project'], description: 'Memory scope to search; omit to search global memory and project memory when a workspace is known.' },
        type: { type: 'string', enum: [...MEMORY_ENTRY_TYPES], description: 'Restrict results to one memory category.' },
        tag: { type: 'string', description: 'Restrict results to entries carrying this tag.' },
        workspaceRoot: { type: 'string', description: 'Workspace root whose project memories and toggle override apply.' },
      },
      output: {
        schema: MEMORY_TOOL_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) ?? '' }],
      },
      execute: async (args, exec) => {
        const workspaceRoot = this.toolWorkspaceRoot(exec, args.workspaceRoot)
        if (!this.isEnabled(workspaceRoot)) return disabledToolResult()
        const request: SearchEntriesRequest = {
          query: args.query,
          ...(args.limit === undefined ? {} : { limit: args.limit }),
          ...(args.scope === undefined ? {} : { scope: args.scope }),
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
          ...(args.type === undefined ? {} : { type: args.type }),
          ...(args.tag === undefined ? {} : { tag: args.tag }),
        }
        const result = this.searchEntriesWithCitations(request)
        return {
          ok: true as const,
          entries: result.entries.map(memoryEntryToJson),
          citations: result.citations.map(memoryCitationToJson),
        }
      },
    })
  }

  private createSaveTool(): ToolDefinition {
    return defineTool({
      name: 'memory_save',
      environment: 'independent',
      description: 'Create or update one durable cross-session memory entry with a name, description, category, and Markdown content.',
      parameters: {
        id: { type: 'string', description: 'Stable entry identity; omit to derive one from the name.' },
        name: { type: 'string', required: true, description: 'Short display name for the memory.' },
        description: { type: 'string', description: 'One-line summary shown in the memory index.' },
        type: { type: 'string', enum: [...MEMORY_ENTRY_TYPES], description: 'Semantic category of the memory.' },
        content: { type: 'string', required: true, description: 'Markdown body to remember.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional searchable tags.' },
        scope: { type: 'string', enum: ['global', 'project'], description: 'Target scope; defaults to project when a workspace is known, else global.' },
        workspaceRoot: { type: 'string', description: 'Workspace root whose project memories and toggle override apply.' },
        sourceSessionId: { type: 'string', description: 'Session contributing this memory.' },
      },
      output: {
        schema: MEMORY_TOOL_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) ?? '' }],
      },
      execute: async (args, exec) => {
        const workspaceRoot = this.toolWorkspaceRoot(exec, args.workspaceRoot)
        if (!this.isEnabled(workspaceRoot)) return disabledToolResult()
        const scope = args.scope ?? (workspaceRoot === undefined ? 'global' : 'project')
        const sourceSessionId = args.sourceSessionId ?? this.toolSessionId(exec)
        const entry = this.saveEntry({
          ...(args.id === undefined ? {} : { id: args.id }),
          name: args.name,
          ...(args.description === undefined ? {} : { description: args.description }),
          ...(args.type === undefined ? {} : { type: args.type }),
          content: args.content,
          scope,
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
          ...(sourceSessionId === undefined ? {} : { sourceSessionId }),
          ...(args.tags === undefined ? {} : { tags: args.tags }),
        })
        return { ok: true as const, entry: memoryEntryToJson(entry) }
      },
    })
  }

  private createDeleteTool(): ToolDefinition {
    return defineTool({
      name: 'memory_delete',
      environment: 'independent',
      description: 'Delete one durable cross-session memory entry by identity and refresh the memory index.',
      parameters: {
        id: { type: 'string', required: true, description: 'Entry identity or file slug to delete.' },
        scope: { type: 'string', enum: ['global', 'project'], description: 'Scope containing the entry.' },
        workspaceRoot: { type: 'string', description: 'Workspace root whose project memories and toggle override apply.' },
      },
      output: {
        schema: MEMORY_TOOL_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) ?? '' }],
      },
      execute: async (args, exec) => {
        const workspaceRoot = this.toolWorkspaceRoot(exec, args.workspaceRoot)
        if (!this.isEnabled(workspaceRoot)) return disabledToolResult()
        const deleted = this.deleteEntry({
          id: args.id,
          ...(args.scope === undefined ? {} : { scope: args.scope }),
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        })
        return { ok: true as const, id: args.id, deleted }
      },
    })
  }
}

export default MemoryService
