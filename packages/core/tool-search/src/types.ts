/**
 * Shared deferred-tool catalog, search result, and configuration types.
 *
 * @module @deepseek-ai/dsh-tool-search/types
 */

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

/** One tool kept out of root tool schemas until an Agent searches for and activates it. */
export interface DeferredToolEntry {
  /** Registered tool definition activated on demand for one Agent. */
  readonly definition: ToolDefinition
  /** Logical catalog namespace shown in the prompt catalog and usable as a search filter. */
  readonly namespace: string
  /** Optional keywords that improve search matching and rank. */
  readonly tags?: readonly string[]
  /** Optional one-line summary; defaults to the first line of `definition.description`. */
  readonly summary?: string
}

/** One ranked result returned by {@link ToolSearchService.search}. */
export interface ToolSearchResultItem {
  /** Model-facing tool name. */
  readonly name: string
  /** Catalog namespace that owns the tool. */
  readonly namespace: string
  /** Concise description shown in search results. */
  readonly summary: string
  /** Keywords associated with the tool; empty when none were supplied. */
  readonly tags: readonly string[]
  /** Relevance score for the query; exact selections use a fixed positive score. */
  readonly score: number
  /** Whether the queried Agent currently has this tool activated. */
  readonly activated: boolean
}

/** Resolved configuration for the deferred-tool search service. */
export interface ToolSearchConfig {
  /** Whether the service registers its model-facing tools and prompt catalog. Defaults to `true`. */
  readonly enabled: boolean
  /** Maximum number of deferred tools one Agent may keep activated at once. Defaults to `24`. */
  readonly maxActivatedPerAgent: number
  /** Result limit used when a search omits an explicit limit. Defaults to `8`. */
  readonly defaultSearchLimit: number
}
