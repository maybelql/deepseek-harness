/**
 * Domain and Remote wire types for the Claude Code and Codex configuration importer.
 * @module @deepseek-ai/dsh-external-agent-importer/types
 */

/** External agent installation whose configuration is read. */
export type ExternalAgentSource = 'claude-code' | 'codex'

/** Non-secret configuration item families the importer handles. */
export type ExternalImportKind = 'skill' | 'rule' | 'instruction' | 'memory' | 'mcp'

/** JSON value stored in a sanitized MCP server manifest entry. */
export type ExternalJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly ExternalJsonValue[]
  | { readonly [key: string]: ExternalJsonValue }

/** One non-secret item detected in an external agent installation. */
export interface DetectedExternalItem {
  /** Stable identifier derived from the source, kind, name, and source path. */
  id: string
  /** External agent that owns the item. */
  source: ExternalAgentSource
  /** Item family. */
  kind: ExternalImportKind
  /** Display name extracted from the source item. */
  name: string
  /** Short preview text; secret values are never included. */
  description: string
  /** Absolute path of the source file on the importing machine. */
  sourcePath: string
  /** Present and true when secret-like values in the item were replaced with empty strings or omitted. */
  redactedSecrets?: boolean
  /** Present and true when a prior non-dry-run import reported this item as handled. */
  alreadyImported?: boolean
}

/** Outcome of importing one selected item. */
export interface ExternalImportItemResult {
  /** Detected item identifier that was requested. */
  id: string
  /** Item family. */
  kind: ExternalImportKind
  /** Display name. */
  name: string
  /** Import outcome. */
  status: 'imported' | 'skipped' | 'failed'
  /** Destination path the importer wrote or would write. */
  targetPath?: string
  /** Failure description when status is `failed`. */
  error?: string
}

/** One persisted or previewed import operation. */
export interface ExternalImportHistoryRecord {
  /** Unique identifier of this import operation. */
  importId: string
  /** ISO-8601 timestamp of the operation. */
  importedAt: string
  /** Whether the operation was a preview that wrote nothing. */
  dryRun: boolean
  /** Per-item outcomes in request order. */
  results: readonly ExternalImportItemResult[]
}

/** Service configuration pointing at the three configuration roots. */
export interface ExternalImporterConfig {
  /** Claude Code configuration directory, normally `~/.claude`. */
  claudeHome: string
  /** Codex configuration directory, normally `~/.codex`. */
  codexHome: string
  /** DeepSeek Harness home directory, normally `~/.dsh`. */
  dshHome: string
}

/** Request for the `detect` Remote method. */
export interface DetectRequest {
  /** Workspace root whose `CLAUDE.md` and `AGENTS.md` instructions are also scanned. */
  workspaceRoot?: string
  /** Sources to scan; omission scans both Claude Code and Codex. */
  sources?: readonly ExternalAgentSource[]
  /** Item kinds to return; omission returns every kind. */
  kinds?: readonly ExternalImportKind[]
}

/** Response from the `detect` Remote method. */
export interface DetectResponse {
  /** Detected items with `alreadyImported` marked from persisted history. */
  items: DetectedExternalItem[]
}

/** Request for the `importItems` Remote method. */
export interface ImportRequest {
  /** Identifiers returned by `detect` to import. */
  ids: readonly string[]
  /** When true, compute results and target paths without writing to disk. */
  dryRun?: boolean
  /** Workspace root used to re-detect workspace instruction items. */
  workspaceRoot?: string
  /** When set, artifacts are written under `<targetWorkspace>/.dsh` instead of `dshHome`. */
  targetWorkspace?: string
}

/** Response from the `importItems` Remote method. */
export interface ImportResponse {
  /** Unique identifier of this import operation. */
  importId: string
  /** ISO-8601 timestamp of the operation. */
  importedAt: string
  /** Whether this operation was a preview that wrote nothing. */
  dryRun: boolean
  /** Per-item outcomes in request order. */
  results: ExternalImportItemResult[]
}

/** Response from the `listHistory` Remote method. */
export interface ListHistoryResponse {
  /** Persisted import operations in chronological order. */
  records: ExternalImportHistoryRecord[]
}
