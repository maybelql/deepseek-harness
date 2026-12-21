/**
 * Framework-wide deferred-tool catalog with keyword search and per-agent
 * on-demand activation. Deferred tools stay out of root tool schemas until an
 * Agent activates them in its own isolated scope.
 *
 * @module @deepseek-ai/dsh-tool-search
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {
  DeferredToolEntry,
  ToolSearchConfig,
  ToolSearchResultItem,
} from './types.ts'

export type {
  DeferredToolEntry,
  ToolSearchConfig,
  ToolSearchResultItem,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Unified deferred-tool registry, search, and per-agent activation service. */
    toolSearch: ToolSearchService
  }
}

/** Default configuration applied for omitted fields. */
export const DEFAULT_TOOL_SEARCH_CONFIG: ToolSearchConfig = Object.freeze({
  enabled: true,
  maxActivatedPerAgent: 24,
  defaultSearchLimit: 8,
})

/** Prompt section name for the compact deferred-tools catalog. */
const CATALOG_SECTION = 'tool-search:catalog'

/** One Agent's activated tools and their scope-owned registrations. */
interface AgentActivation {
  readonly scope: Scope
  readonly registered: Map<string, { readonly dispose: () => void }>
}

/** Search options accepted by {@link ToolSearchService.search}. */
export interface ToolSearchOptions {
  /** Restrict results to one exact catalog namespace. */
  readonly namespace?: string
  /** Maximum number of results; defaults to the resolved `defaultSearchLimit`. */
  readonly limit?: number
  /** Agent whose activation state marks result items. */
  readonly agent?: Agent
}

/** Result fields returned by {@link ToolSearchService.activate}. */
export interface ToolSearchActivationResult {
  /** Requested tool names that are active for the Agent after the call. */
  readonly activated: string[]
  /** Requested names absent from the deferred catalog. */
  readonly notFound: string[]
  /** Requested names rejected because the per-agent activation budget is full. */
  readonly budgetExceeded: string[]
}

/** Resolve and validate configuration defaults. */
function resolveConfig(config: Partial<ToolSearchConfig>): ToolSearchConfig {
  const enabled = config.enabled ?? DEFAULT_TOOL_SEARCH_CONFIG.enabled
  if (typeof enabled !== 'boolean') {
    throw new Error('tool-search: enabled must be a boolean')
  }
  const maxActivatedPerAgent = config.maxActivatedPerAgent ?? DEFAULT_TOOL_SEARCH_CONFIG.maxActivatedPerAgent
  if (!Number.isInteger(maxActivatedPerAgent) || maxActivatedPerAgent < 0) {
    throw new Error('tool-search: maxActivatedPerAgent must be a non-negative integer')
  }
  const defaultSearchLimit = config.defaultSearchLimit ?? DEFAULT_TOOL_SEARCH_CONFIG.defaultSearchLimit
  if (!Number.isInteger(defaultSearchLimit) || defaultSearchLimit <= 0) {
    throw new Error('tool-search: defaultSearchLimit must be a positive integer')
  }
  return Object.freeze({ enabled, maxActivatedPerAgent, defaultSearchLimit })
}

/** Concise search summary, preferring an explicit summary over the description. */
function summaryOf(entry: DeferredToolEntry): string {
  const explicit = entry.summary?.trim()
  if (explicit !== undefined && explicit.length > 0) return explicit
  const firstLine = entry.definition.description.trim().split('\n', 1)[0] ?? ''
  return firstLine.replace(/\s+/g, ' ').trim()
}

/** Split a query into lowercase keyword tokens, preserving name separators. */
function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter(token => token.length > 0)
}

/** Split a tool name or namespace into lowercase word pieces. */
function wordParts(value: string): string[] {
  return value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(part => part.length > 0)
}

/** Normalize a configured or supplied result limit. */
function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.floor(value))
}

/**
 * Score one catalog entry against a normalized query and its keyword tokens.
 * @param entry - catalog entry being ranked.
 * @param normalizedQuery - trimmed lowercase whole query.
 * @param tokens - keyword tokens derived from the query.
 * @returns relevance score and number of query tokens matched.
 */
function scoreEntry(entry: DeferredToolEntry, normalizedQuery: string, tokens: readonly string[]): { score: number; matchedTokens: number } {
  const name = entry.definition.name.toLowerCase()
  const namespace = entry.namespace.toLowerCase()
  const summary = summaryOf(entry).toLowerCase()
  const tags = (entry.tags ?? []).map(tag => tag.toLowerCase())
  const nameParts = wordParts(name)
  const namespaceParts = wordParts(namespace)
  let score = 0
  let matchedTokens = 0
  if (normalizedQuery.length > 0) {
    if (name === normalizedQuery) score += 120
    else if (name.startsWith(normalizedQuery)) score += 60
    else if (name.includes(normalizedQuery)) score += 40
    if (namespace === normalizedQuery) score += 40
    else if (namespace.includes(normalizedQuery)) score += 20
    if (tags.includes(normalizedQuery)) score += 35
    else if (tags.some(tag => tag.includes(normalizedQuery))) score += 18
    if (summary.includes(normalizedQuery)) score += 10
  }
  for (const token of tokens) {
    let matched = false
    if (name === token || nameParts.includes(token)) {
      score += 32
      matched = true
    } else if (name.startsWith(token)) {
      score += 24
      matched = true
    } else if (name.includes(token)) {
      score += 16
      matched = true
    }
    if (namespace === token || namespaceParts.includes(token)) {
      score += 14
      matched = true
    } else if (namespace.includes(token)) {
      score += 6
      matched = true
    }
    if (tags.includes(token)) {
      score += 18
      matched = true
    } else if (tags.some(tag => tag.includes(token))) {
      score += 7
      matched = true
    }
    if (summary.includes(token)) {
      score += 3
      matched = true
    }
    if (matched) matchedTokens += 1
  }
  if (tokens.length > 0 && matchedTokens === tokens.length) score += 25
  return { score, matchedTokens }
}

/**
 * Owns the deferred tool catalog, ranks searches, and activates deferred tools
 * in each Agent's isolated scope under a per-Agent schema budget.
 */
export class ToolSearchService extends Service {
  /** Resolved immutable configuration. */
  readonly config: ToolSearchConfig

  private readonly owner: Context
  private readonly deferred = new Map<string, DeferredToolEntry>()
  private readonly activations = new Map<Agent, AgentActivation>()
  private readonly searchTool: ToolDefinition
  private readonly activateTool: ToolDefinition

  /**
   * Create the service and register model-facing search/activation tools when
   * the tools service is available.
   * @param ctx - plugin context owning the service lifecycle.
   * @param config - partial configuration; omitted fields use defaults.
   */
  constructor(ctx: Context, config: Partial<ToolSearchConfig> = {}) {
    super(ctx, 'toolSearch')
    this.owner = ctx
    this.config = resolveConfig(config)
    this.searchTool = this.createSearchTool()
    this.activateTool = this.createActivateTool()
    this.owner.on('agent/disposed', ({ agent }) => {
      this.disposeAgent(agent)
    })
    this.owner.effect(() => () => {
      for (const agent of [...this.activations.keys()]) this.disposeAgent(agent)
      this.deferred.clear()
    }, 'tool-search: lifecycle')
    if (this.config.enabled) {
      if (this.owner.get('tools') !== undefined) {
        this.installModelTools(this.owner)
      } else {
        this.owner.inject(['tools'], (scope) => {
          this.installModelTools(scope)
        })
      }
    }
  }

  /**
   * Add one deferred tool to the catalog without registering it in root tool schemas.
   * @param entry - deferred definition, namespace, and optional tags or summary.
   * @returns an idempotent disposer that removes the tool and deactivates it for every Agent.
   * @throws when another deferred tool already uses the definition's name.
   */
  registerDeferred(entry: DeferredToolEntry): () => void {
    const name = entry.definition.name
    if (name.length === 0) throw new Error('tool-search: deferred tool name must be non-empty')
    if (this.deferred.has(name)) {
      throw new Error(`tool-search: deferred tool "${name}" is already registered`)
    }
    const snapshot: DeferredToolEntry = Object.freeze({
      definition: entry.definition,
      namespace: entry.namespace,
      ...entry.tags === undefined ? {} : { tags: Object.freeze([...entry.tags]) },
      ...entry.summary === undefined ? {} : { summary: entry.summary },
    })
    this.deferred.set(name, snapshot)
    let active = true
    const remove = (): void => {
      if (!active) return
      active = false
      if (this.deferred.get(name) === snapshot) this.deferred.delete(name)
      this.deactivateEverywhere(name)
    }
    const caller = this.ctx
    try {
      const disposeEffect = caller.effect(() => remove, `tool-search: deferred ${name}`)
      return () => {
        remove()
        void disposeEffect()
      }
    } catch (error: unknown) {
      remove()
      throw error
    }
  }

  /**
   * Search deferred tools by keyword, tag, namespace, or exact `select:` names.
   * @param query - search text, or `select:name1,name2` for exact selection.
   * @param options - optional namespace filter, result limit, and Agent for activation flags.
   * @returns ranked result items; exact selection preserves requested order.
   */
  search(query: string, options: ToolSearchOptions = {}): ToolSearchResultItem[] {
    const trimmed = query.trim()
    if (/^select:/i.test(trimmed)) {
      return this.selectExact(trimmed.slice('select:'.length), options)
    }
    const normalizedQuery = trimmed.toLowerCase()
    const tokens = tokenizeQuery(trimmed)
    const namespaceFilter = options.namespace
    const limit = normalizeLimit(options.limit, this.config.defaultSearchLimit)
    if (limit === 0) return []
    const items: Array<{ item: ToolSearchResultItem; matchedTokens: number }> = []
    for (const entry of this.deferred.values()) {
      if (namespaceFilter !== undefined && entry.namespace !== namespaceFilter) continue
      const name = entry.definition.name
      const tags = entry.tags === undefined ? [] : [...entry.tags]
      const summary = summaryOf(entry)
      if (normalizedQuery.length === 0) {
        items.push({
          item: {
            name,
            namespace: entry.namespace,
            summary,
            tags,
            score: 0,
            activated: this.isActivated(options.agent, name),
          },
          matchedTokens: 0,
        })
        continue
      }
      const { score, matchedTokens } = scoreEntry(entry, normalizedQuery, tokens)
      if (score <= 0 || matchedTokens === 0) continue
      items.push({
        item: {
          name,
          namespace: entry.namespace,
          summary,
          tags,
          score,
          activated: this.isActivated(options.agent, name),
        },
        matchedTokens,
      })
    }
    items.sort((left, right) => (
      right.item.score - left.item.score
      || right.matchedTokens - left.matchedTokens
      || left.item.namespace.localeCompare(right.item.namespace)
      || left.item.name.localeCompare(right.item.name)
    ))
    return items.slice(0, limit).map(result => result.item)
  }

  /**
   * Activate deferred tools in one Agent's isolated scope, enforcing the schema budget.
   * @param names - deferred tool names to activate.
   * @param agent - Agent whose scope receives the active tools and owns their disposal.
   * @returns activated, unknown, and budget-rejected names.
   * @throws when the tools service is unavailable or a registration conflicts.
   */
  activate(names: readonly string[], agent: Agent): ToolSearchActivationResult {
    const activated: string[] = []
    const notFound: string[] = []
    const budgetExceeded: string[] = []
    const seen = new Set<string>()
    for (const rawName of names) {
      const name = rawName.trim()
      if (name.length === 0 || seen.has(name)) continue
      seen.add(name)
      const entry = this.deferred.get(name)
      if (entry === undefined) {
        notFound.push(name)
        continue
      }
      const existing = this.activations.get(agent)
      if (existing?.registered.has(name) === true) {
        activated.push(name)
        continue
      }
      const activeCount = existing?.registered.size ?? 0
      if (activeCount >= this.config.maxActivatedPerAgent) {
        budgetExceeded.push(name)
        continue
      }
      if (this.owner.get('tools') === undefined) {
        throw new Error('tool-search: cannot activate deferred tools without the tools service')
      }
      const activation = this.ensureActivation(agent)
      const tools = activation.scope.ctx.get('tools')
      if (tools === undefined) {
        throw new Error('tool-search: cannot activate deferred tools without the tools service')
      }
      let dispose: () => void
      try {
        dispose = tools.register(entry.definition)
      } catch (error: unknown) {
        this.disposeEmptyActivation(agent, activation)
        throw error
      }
      activation.registered.set(name, { dispose })
      activated.push(name)
    }
    return { activated, notFound, budgetExceeded }
  }

  /**
   * Render the compact system-prompt catalog of deferred namespaces and counts.
   * @returns the catalog text, or an empty string when disabled or empty.
   */
  catalog(): string {
    if (!this.config.enabled || this.deferred.size === 0) return ''
    const namespaces = new Map<string, string[]>()
    for (const entry of this.deferred.values()) {
      const names = namespaces.get(entry.namespace) ?? []
      names.push(entry.definition.name)
      namespaces.set(entry.namespace, names)
    }
    const lines = [...namespaces.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([namespace, names]) => {
        const sorted = [...names].sort((left, right) => left.localeCompare(right))
        const noun = sorted.length === 1 ? 'tool' : 'tools'
        const shown = sorted.slice(0, 6)
        const more = sorted.length > shown.length ? `, +${sorted.length - shown.length} more` : ''
        return `- ${namespace} (${sorted.length} ${noun}): ${shown.join(', ')}${more}`
      })
    return [
      '### Deferred tools',
      'These tools are not in your active tool list. Use search_tools to find one, then activate_tools to add it to your own tools before calling it.',
      lines.join('\n'),
    ].join('\n\n')
  }

  /** Build the model-facing `search_tools` definition. */
  private createSearchTool(): ToolDefinition {
    return defineTool({
      name: 'search_tools',
      description: 'Search deferred tools that are not currently in your tool list. Use keywords, tags, a namespace filter, or exact syntax select:name1,name2. Activate a result with activate_tools before calling it.',
      guidance: {
        section: CATALOG_SECTION,
        order: 'MCP_SERVERS',
        text: () => this.catalog(),
      },
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: 'Keywords to search for, or select:name1,name2 to look up exact tool names.',
        },
        namespace: {
          type: 'string',
          description: 'Optional exact namespace filter from the deferred tools catalog.',
        },
        limit: {
          type: 'integer',
          description: 'Optional maximum number of results to return.',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: (args, exec) => Promise.resolve(this.renderSearch(
        args.query,
        {
          ...args.namespace === undefined ? {} : { namespace: args.namespace },
          ...args.limit === undefined ? {} : { limit: args.limit },
          ...exec.agent === undefined ? {} : { agent: exec.agent },
        },
      )),
    })
  }

  /** Build the model-facing `activate_tools` definition. */
  private createActivateTool(): ToolDefinition {
    return defineTool({
      name: 'activate_tools',
      description: 'Activate deferred tools for your own session scope so they enter your tool list. Names come from search_tools results or the deferred tools catalog.',
      parameters: {
        names: {
          type: 'array',
          required: true,
          items: { type: 'string' },
          description: 'Exact deferred tool names to activate.',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: (args, exec) => {
        if (exec.agent === undefined) throw new Error('activate_tools requires an agent')
        return Promise.resolve(this.renderActivation(this.activate(args.names, exec.agent)))
      },
    })
  }

  /** Register the model-facing tools in the given context's tools service. */
  private installModelTools(scope: Context): void {
    const tools = scope.get('tools')
    if (tools === undefined) return
    tools.register(this.searchTool)
    tools.register(this.activateTool)
  }

  /** Render search results as compact model-facing text. */
  private renderSearch(query: string, options: ToolSearchOptions): string {
    const results = this.search(query, options)
    if (results.length === 0) {
      return `No deferred tools matched "${query}". Try different keywords or check the deferred tools catalog.`
    }
    const lines = results.map((item) => {
      const status = item.activated ? 'activated' : 'not activated'
      const tags = item.tags.length > 0 ? ` [tags: ${item.tags.join(', ')}]` : ''
      return `- ${item.name} (namespace: ${item.namespace}, score: ${item.score}, ${status})${tags}: ${item.summary}`
    })
    return [
      `Found ${results.length} deferred tool${results.length === 1 ? '' : 's'}. Activate before calling:`,
      ...lines,
    ].join('\n')
  }

  /** Render an activation result as compact model-facing text. */
  private renderActivation(result: ToolSearchActivationResult): string {
    const lines: string[] = []
    if (result.activated.length > 0) lines.push(`Active: ${result.activated.join(', ')}.`)
    if (result.notFound.length > 0) lines.push(`Not found: ${result.notFound.join(', ')}.`)
    if (result.budgetExceeded.length > 0) {
      lines.push(
        `Not activated because the per-agent limit of ${this.config.maxActivatedPerAgent} active deferred tools is reached: `
        + `${result.budgetExceeded.join(', ')}.`,
      )
    }
    if (lines.length === 0) lines.push('No tools were activated.')
    return lines.join('\n')
  }

  /** Handle exact `select:` lookup queries. */
  private selectExact(selection: string, options: ToolSearchOptions): ToolSearchResultItem[] {
    const requested = selection.split(',').map(name => name.trim()).filter(name => name.length > 0)
    const namespaceFilter = options.namespace
    const limit = options.limit === undefined ? requested.length : normalizeLimit(options.limit, requested.length)
    if (limit === 0) return []
    const results: ToolSearchResultItem[] = []
    const seen = new Set<string>()
    for (const name of requested) {
      if (seen.has(name)) continue
      seen.add(name)
      if (results.length >= limit) break
      const entry = this.deferred.get(name)
      if (entry === undefined) continue
      if (namespaceFilter !== undefined && entry.namespace !== namespaceFilter) continue
      results.push({
        name: entry.definition.name,
        namespace: entry.namespace,
        summary: summaryOf(entry),
        tags: entry.tags === undefined ? [] : [...entry.tags],
        score: 100,
        activated: this.isActivated(options.agent, entry.definition.name),
      })
    }
    return results
  }

  /** Whether one Agent has activated a deferred tool name. */
  private isActivated(agent: Agent | undefined, name: string): boolean {
    if (agent === undefined) return false
    return this.activations.get(agent)?.registered.has(name) === true
  }

  /** Return the Agent's activation record, creating its isolated scope on first use. */
  private ensureActivation(agent: Agent): AgentActivation {
    const existing = this.activations.get(agent)
    if (existing !== undefined) return existing
    const activation: AgentActivation = {
      scope: createScope(this.owner, agent),
      registered: new Map(),
    }
    this.activations.set(agent, activation)
    return activation
  }

  /** Release an activation record that failed before registering any tool. */
  private disposeEmptyActivation(agent: Agent, activation: AgentActivation): void {
    if (activation.registered.size > 0) return
    if (this.activations.get(agent) === activation) this.activations.delete(agent)
    void activation.scope.dispose()
  }

  /** Remove one deferred name's live registrations from every Agent. */
  private deactivateEverywhere(name: string): void {
    for (const activation of this.activations.values()) {
      const registered = activation.registered.get(name)
      if (registered === undefined) continue
      activation.registered.delete(name)
      this.safeDispose(registered.dispose)
    }
  }

  /** Dispose one Agent's activated tools and scope-owned registrations. */
  private disposeAgent(agent: Agent): void {
    const activation = this.activations.get(agent)
    if (activation === undefined) return
    this.activations.delete(agent)
    for (const registered of activation.registered.values()) {
      this.safeDispose(registered.dispose)
    }
    activation.registered.clear()
    void activation.scope.dispose()
  }

  /** Dispose one registration while containing cleanup failures. */
  private safeDispose(dispose: () => void): void {
    try {
      dispose()
    } catch (error: unknown) {
      this.owner.logger.warn(`tool-search: tool registration cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export default ToolSearchService
