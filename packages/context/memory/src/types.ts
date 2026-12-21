/** Public types for the cross-session memory system. @module @deepseek-ai/dsh-memory/types */

/** Directory-level ownership of a memory entry. */
export type MemoryScope = 'global' | 'project'

/** Semantic category recorded in each memory entry's frontmatter. */
export type MemoryEntryType = 'user' | 'feedback' | 'project' | 'reference'

/** One durable cross-session memory stored as a Markdown file with frontmatter. */
export interface MemoryEntry {
  /** Stable entry identity used by delete and update requests. */
  id: string
  /** Display name shown in the generated index. */
  name: string
  /** One-line summary shown in the generated index and search scoring. */
  description: string
  /** Semantic category used for filtering and recall. */
  type: MemoryEntryType
  /** Whether the entry belongs to global or project memory. */
  scope: MemoryScope
  /** Markdown body stored below the frontmatter block. */
  content: string
  /** Absolute path of the Markdown file backing this entry. */
  filePath: string
  /** ISO-8601 timestamp of the last update. */
  updatedAt: string
  /** Session that originally contributed the entry, when known. */
  sourceSessionId?: string
  /** Optional searchable tags persisted in frontmatter. */
  tags?: readonly string[]
}

/** Provenance pointer from a search or consolidation result back to an entry file. */
export interface MemoryCitation {
  /** Entry identity cited by this result. */
  entryId: string
  /** Absolute path of the cited Markdown file. */
  filePath: string
  /** First one-based content line supporting the citation. */
  startLine: number
  /** Last one-based content line supporting the citation. */
  endLine: number
  /** Human-readable explanation of why the entry was cited. */
  note: string
  /** Session that originally contributed the cited entry, when known. */
  sourceSessionId?: string
}

/** Resolved memory configuration. */
export interface MemoryConfig {
  /** Initial global ON/OFF state used when the database has no persisted setting. */
  enabled: boolean
  /** Absolute directory holding global memory entries and `MEMORY.md`. */
  globalDir: string
  /** Absolute SQLite database path holding settings and extraction state. */
  dbPath: string
  /** Maximum entries rendered into `MEMORY.md`. */
  maxIndexEntries: number
  /** Maximum characters rendered into `MEMORY.md`. */
  maxIndexChars: number
}

/** Effective toggle state and inventory reported to Remote clients. */
export interface MemoryStatusResponse {
  /** Effective state for the requested workspace, or the global state when none is named. */
  enabled: boolean
  /** Persisted global ON/OFF state. */
  globalEnabled: boolean
  /** Effective project state when a workspace was requested; omitted otherwise. */
  projectEnabled?: boolean
  /** Number of entries currently stored in global memory. */
  globalEntryCount: number
  /** Number of entries currently stored in the requested project's memory. */
  projectEntryCount: number
  /** Number of memory jobs that are pending or currently leased. */
  pendingJobs: number
}

/** Response returned by `getStatus`. */
export type GetStatusResponse = MemoryStatusResponse

/** Response returned by `setEnabled`. */
export type SetEnabledResponse = MemoryStatusResponse

/** Input accepted by the Markdown store when creating or updating an entry. */
export interface SaveMemoryEntryInput {
  /** Explicit entry identity; omission derives one from the name. */
  id?: string
  /** Display name. */
  name: string
  /** One-line summary; omission stores an empty description. */
  description?: string
  /** Semantic category; omission stores `project`. */
  type?: MemoryEntryType
  /** Markdown body. */
  content: string
  /** Session that contributed this entry. */
  sourceSessionId?: string
  /** Optional searchable tags. */
  tags?: readonly string[]
  /** Explicit ISO-8601 timestamp; omission uses the current time. */
  updatedAt?: string
}

/** Request for effective toggle state and entry counts. */
export interface GetStatusRequest {
  /** Workspace whose project override and entry count are inspected. */
  workspaceRoot?: string
}

/** Request to toggle cross-session memory globally or for one workspace. */
export interface SetEnabledRequest {
  /** Desired ON/OFF state. */
  enabled: boolean
  /** Workspace receiving a project override; omission toggles global memory. */
  workspaceRoot?: string
  /** Explicit scope; `global` ignores a provided workspace root. */
  scope?: MemoryScope
}

/** Request to list stored entries. */
export interface ListEntriesRequest {
  /** Restrict to one scope; omission reads global and, with a workspace, project entries. */
  scope?: MemoryScope
  /** Workspace whose project entries and toggle override apply. */
  workspaceRoot?: string
  /** Restrict to one semantic category. */
  type?: MemoryEntryType
  /** Restrict to entries carrying this tag, case-insensitively. */
  tag?: string
  /** Maximum entries returned after filtering. */
  limit?: number
  /** Number of entries skipped before applying `limit`. */
  offset?: number
}

/** Request to create or update a memory entry. */
export interface SaveEntryRequest {
  /** Explicit entry identity; omission derives one from the name. */
  id?: string
  /** Display name. */
  name: string
  /** One-line summary shown in the index. */
  description?: string
  /** Semantic category; omission stores `project`. */
  type?: MemoryEntryType
  /** Target scope; omission selects project when a workspace root is supplied, else global. */
  scope?: MemoryScope
  /** Workspace root required for project-scoped entries. */
  workspaceRoot?: string
  /** Markdown body. */
  content: string
  /** Session contributing the entry. */
  sourceSessionId?: string
  /** Optional searchable tags. */
  tags?: readonly string[]
  /** Explicit ISO-8601 timestamp. */
  updatedAt?: string
}

/** Request to delete one memory entry. */
export interface DeleteEntryRequest {
  /** Entry identity or file slug to remove. */
  id: string
  /** Restrict the lookup to one scope. */
  scope?: MemoryScope
  /** Workspace root for project-scoped deletion. */
  workspaceRoot?: string
}

/** Request to search memory entries by keywords. */
export interface SearchEntriesRequest {
  /** Case-insensitive search query. */
  query: string
  /** Maximum entries returned. */
  limit?: number
  /** Restrict to one scope. */
  scope?: MemoryScope
  /** Workspace whose project entries are searched. */
  workspaceRoot?: string
  /** Restrict to one semantic category. */
  type?: MemoryEntryType
  /** Restrict to entries carrying this tag. */
  tag?: string
}

/** Response returned by listing entries. */
export interface ListEntriesResponse {
  /** Matching entries in store order. */
  entries: MemoryEntry[]
}

/** Response returned by saving an entry. */
export interface SaveEntryResponse {
  /** Stored entry after writing its Markdown file and refreshing the index. */
  entry: MemoryEntry
}

/** Response returned by deleting an entry. */
export interface DeleteEntryResponse {
  /** Identity that was targeted for deletion. */
  id: string
  /** Whether an entry file existed and was removed. */
  deleted: boolean
}

/** Response returned by search with provenance citations. */
export interface SearchEntriesResponse {
  /** Matching entries ordered by descending relevance. */
  entries: MemoryEntry[]
  /** Citations pointing into each matching entry's content lines. */
  citations: MemoryCitation[]
}

/** Exact model-facing refusal returned by a memory tool while memory is disabled. */
export interface MemoryDisabledResponse {
  /** Always `false` for a refused call. */
  ok: false
  /** Always `true` while cross-session memory is disabled. */
  disabled: true
  /** User-facing explanation. */
  message: string
}

/** Request to record phase-one extraction output for a session. */
export interface QueueExtractionRequest {
  /** Session whose memory is being extracted. */
  sessionId: string
  /** Raw extracted memory text. */
  rawMemory: string
  /** Concise summary used as the consolidated entry description. */
  summary?: string
  /** Watermark of source session content the extraction observed. */
  sourceUpdatedAt?: number
  /** Workspace root whose project toggle is checked. */
  workspaceRoot?: string
}

/** Request to consolidate selected phase-one extraction output into Markdown entries. */
export interface ConsolidateRequest {
  /** Workspace root selecting project storage and toggle state. */
  workspaceRoot?: string
  /** Target scope; omission selects project when a workspace root is supplied, else global. */
  scope?: MemoryScope
  /** Maximum selected stage-one outputs processed in one call. */
  limit?: number
}

/** Result of one consolidation pass. */
export interface ConsolidateResponse {
  /** Number of Markdown entries written. */
  consolidated: number
  /** Entries written during this pass. */
  entries: MemoryEntry[]
  /** Citations proving which stage-one outputs contributed. */
  citations: MemoryCitation[]
}
