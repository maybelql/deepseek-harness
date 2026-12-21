/**
 * Typed client adapters over the optional Host Remote namespaces the Agent
 * governance page drives: `memory`, `execPolicy`, `hooks`, and
 * `externalAgentImporter`. Every namespace is looked up at call time, so a
 * profile that does not mount one Host plugin reports that capability as
 * unavailable instead of failing the page.
 */

/** Minimal service lookup used to reach mounted Remote namespaces by their service key. */
export interface RemoteServiceLookup {
  /**
   * Read one registered service.
   * @param name - service key, such as `remote.memory`.
   * @returns the service value, or undefined when it is not mounted.
   */
  get(name: string): unknown
}

/** Outcome of one adapter call, carrying either the normalized value or a failure. */
export type GovernanceOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
    readonly ok: false
    /** True when the Host capability or method is absent rather than merely failing. */
    readonly unavailable: boolean
    /** Stable failure code, or `unavailable` for a missing namespace or method. */
    readonly code: string
    /** Human-readable diagnostic detail. */
    readonly message: string
  }

/** Directory-level ownership of a memory entry. */
export type MemoryScope = 'global' | 'project'

/** Semantic category recorded in each memory entry. */
export type MemoryEntryType = 'user' | 'feedback' | 'project' | 'reference'

/** One durable cross-session memory entry returned by the memory Remote. */
export interface MemoryEntry {
  /** Stable entry identity used by delete requests. */
  readonly id: string
  /** Display name shown in the memory index. */
  readonly name: string
  /** One-line summary shown in the memory index. */
  readonly description: string
  /** Semantic category. */
  readonly type: MemoryEntryType
  /** Whether the entry belongs to global or project memory. */
  readonly scope: MemoryScope
  /** Markdown body stored below the frontmatter block. */
  readonly content: string
  /** Absolute path of the Markdown file backing this entry. */
  readonly filePath: string
  /** ISO-8601 timestamp of the last update. */
  readonly updatedAt: string
  /** Session that originally contributed the entry, when known. */
  readonly sourceSessionId?: string
  /** Optional searchable tags. */
  readonly tags?: readonly string[]
}

/** Effective memory toggle state and inventory counts. */
export interface MemoryStatus {
  /** Effective state for the requested workspace, or the global state. */
  readonly enabled: boolean
  /** Persisted global ON/OFF state. */
  readonly globalEnabled: boolean
  /** Effective project state when a workspace was requested. */
  readonly projectEnabled?: boolean
  /** Number of entries stored in global memory. */
  readonly globalEntryCount: number
  /** Number of entries stored in project memory. */
  readonly projectEntryCount: number
  /** Number of memory jobs pending or leased. */
  readonly pendingJobs: number
}

/** Input accepted when creating a global memory entry from the settings page. */
export interface NewMemoryEntry {
  /** Display name. */
  readonly name: string
  /** Markdown body. */
  readonly content: string
  /** Optional one-line summary. */
  readonly description?: string
  /** Optional semantic category. */
  readonly type?: MemoryEntryType
}

/** Outcome of evaluating one tool call against policy rules. */
export type PolicyDecision = 'allow' | 'deny' | 'ask'

/** Layer a persisted or in-memory rule belongs to. */
export type PolicyRuleScope = 'global' | 'project' | 'session'

/** Matcher kind used by a policy rule. */
export type PolicyRuleKind = 'command-prefix' | 'path-glob' | 'network-host' | 'tool-pattern'

/** Where a rule originated. */
export type PolicyRuleSource = 'user' | 'preset' | 'imported'

/** One declarative execution policy rule. */
export interface ExecPolicyRule {
  /** Stable rule identifier. */
  readonly id: string
  /** Matcher kind. */
  readonly kind: PolicyRuleKind
  /** Precedence layer and persistence target. */
  readonly scope: PolicyRuleScope
  /** Decision when the rule matches. */
  readonly decision: PolicyDecision
  /** Tool name filter; `'*'` or omission matches every tool. */
  readonly tool?: string
  /** Command token prefix for `command-prefix` rules. */
  readonly prefix?: readonly string[]
  /** Glob pattern for `tool-pattern`, `path-glob`, or `network-host` rules. */
  readonly pattern?: string
  /** Human-readable explanation recorded when the rule decides a call. */
  readonly reason?: string
  /** ISO-8601 creation timestamp. */
  readonly createdAt: string
  /** Rule origin. */
  readonly source: PolicyRuleSource
}

/** Input accepted when adding a declarative rule from the settings page. */
export interface NewExecPolicyRule {
  /** Matcher kind. */
  readonly kind: PolicyRuleKind
  /** Persistence layer and precedence scope. */
  readonly scope: PolicyRuleScope
  /** Decision when the rule matches. */
  readonly decision: PolicyDecision
  /** Tool name filter; `'*'` or omission matches every tool. */
  readonly tool?: string
  /** Command token prefix for `command-prefix` rules. */
  readonly prefix?: readonly string[]
  /** Glob pattern for `tool-pattern`, `path-glob`, or `network-host` rules. */
  readonly pattern?: string
  /** Human-readable explanation recorded when the rule decides a call. */
  readonly reason?: string
}

/** Who reviews calls that no rule explicitly allows or denies. */
export type GuardianReviewerMode = 'user' | 'guardian'

/** Deterministic risk classification produced for a tool call. */
export type GuardianRiskLevel = 'low' | 'medium' | 'high' | 'critical'

/** Guardian decision for a reviewed call. */
export type GuardianDecision = 'allow' | 'deny' | 'escalate'

/** One Guardian assessment recorded in the audit history. */
export interface GuardianReviewRecord {
  /** Stable audit identifier passed to `overrideGuardianDenial`. */
  readonly id: string
  /** Session that requested the tool call when known. */
  readonly sessionId?: string
  /** Tool name being reviewed. */
  readonly toolName: string
  /** Short human-readable call summary. */
  readonly summary: string
  /** Assessed risk level. */
  readonly riskLevel: GuardianRiskLevel
  /** Guardian decision for the reviewed call. */
  readonly decision: GuardianDecision
  /** Explanation of the risk classification and decision. */
  readonly rationale: string
  /** Whether a user manually overrode this decision. */
  readonly overridden?: boolean
  /** ISO-8601 creation timestamp. */
  readonly createdAt: string
}

/** Effective reviewer mode and the configured auto-allow risk ceiling. */
export interface ReviewerModeState {
  /** Effective reviewer mode. */
  readonly mode: GuardianReviewerMode
  /** Highest risk level the Guardian may auto-allow. */
  readonly maxAutoAllowRisk: 'low' | 'medium'
}

/** Outcome of overriding one Guardian denial or escalation. */
export interface GuardianOverrideResult {
  /** Whether a matching review was found and marked overridden. */
  readonly overridden: boolean
  /** Updated review record when found. */
  readonly review?: GuardianReviewRecord
}

/** Every lifecycle event an external hook can subscribe to. */
export type HookEventName = 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'SessionStart' | 'SessionEnd' | 'PreCompact'

/** One external command hook configured globally or by a trusted project. */
export interface HookDefinition {
  /** Unique hook identifier. */
  readonly id: string
  /** Lifecycle event that triggers this hook. */
  readonly event: HookEventName
  /** Regex or exact tool name; omission or `'*'` matches every target. */
  readonly matcher?: string
  /** Executable spawned without a shell. */
  readonly command: string
  /** Arguments passed to the executable. */
  readonly args?: readonly string[]
  /** Per-hook timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Whether a crash or timeout allows or denies continuation. */
  readonly failPolicy?: 'open' | 'closed'
  /** Whether this hook runs. */
  readonly enabled?: boolean
  /** Source that defined this hook. */
  readonly scope: 'global' | 'project'
}

/** Structured decision parsed from a hook's JSON stdout. */
export interface HookDecisionOutput {
  /** Decision to apply; omission means no opinion. */
  readonly decision?: 'allow' | 'deny' | 'block'
  /** Human-readable reason for a denial or block. */
  readonly reason?: string
  /** Model-facing feedback for a PostToolUse block. */
  readonly feedback?: string
  /** Extra context a caller may surface to the model. */
  readonly additionalContext?: string
}

/** Recorded outcome of one hook command execution. */
export interface HookExecutionRecord {
  /** Unique execution identifier. */
  readonly id: string
  /** Configured hook identifier that ran. */
  readonly hookId: string
  /** Lifecycle event that triggered the hook. */
  readonly event: HookEventName
  /** Tool name for tool events. */
  readonly toolName?: string
  /** Whether the process completed with exit code `0` or the blocking exit code `2`. */
  readonly ok: boolean
  /** Process exit code, or `null` for spawn failure, timeout, abort, or signal termination. */
  readonly exitCode: number | null
  /** Wall-clock execution time in milliseconds. */
  readonly durationMs: number
  /** Parsed decision, when the hook supplied one. */
  readonly decision?: HookDecisionOutput
  /** Failure description for spawn failures, timeouts, aborts, and unexpected exit codes. */
  readonly error?: string
  /** ISO-8601 timestamp when the execution started. */
  readonly timestamp: string
}

/** Effective hooks and project trust state for one workspace. */
export interface HooksSnapshot {
  /** Active hook definitions in global-then-project order. */
  readonly hooks: readonly HookDefinition[]
  /** Whether the workspace's project hooks are trusted to run. */
  readonly workspaceTrusted: boolean
  /** Alias of `workspaceTrusted`. */
  readonly trusted: boolean
  /** Normalized workspace root, when the request named one. */
  readonly workspaceRoot?: string
  /** SHA-256 fingerprint of the workspace `.dsh/hooks.json` bytes, when present. */
  readonly fingerprint?: string
}

/** Workspace trust state after an approval or revocation. */
export interface WorkspaceTrustState {
  /** Normalized workspace root. */
  readonly workspaceRoot: string
  /** Whether the workspace is now trusted. */
  readonly trusted: boolean
  /** SHA-256 fingerprint recorded when trusted. */
  readonly fingerprint?: string
  /** ISO-8601 approval timestamp recorded when trusted. */
  readonly trustedAt?: string
}

/** One external agent configuration item detected by the importer. */
export interface ImporterItem {
  /** Stable item identifier passed to `importItems`. */
  readonly id: string
  /** External agent source, such as `claude-code` or `codex`. */
  readonly source: string
  /** Item kind, such as skill, rule, memory, or MCP server. */
  readonly kind: string
  /** Display name. */
  readonly name: string
  /** Human-readable description. */
  readonly description: string
  /** Path of the source configuration entry. */
  readonly sourcePath: string
  /** Secret labels detected and redacted in the item. */
  readonly redactedSecrets: readonly string[]
  /** Number of secrets detected and redacted in the item. */
  readonly redactedSecretCount: number
  /** Whether an equivalent item was already imported. */
  readonly alreadyImported: boolean
}

/** Options accepted when importing selected external agent items. */
export interface ImportItemsOptions {
  /** Workspace receiving imported items; omission uses the Host default. */
  readonly targetWorkspace?: string
  /** Preview the import without writing files. */
  readonly dryRun?: boolean
}

/** One item's result within an import run. */
export interface ImporterResultEntry {
  /** Item identifier. */
  readonly id: string
  /** Item kind. */
  readonly kind: string
  /** Display name. */
  readonly name: string
  /** Import status reported by the Host. */
  readonly status: string
  /** Written target path when the item was imported. */
  readonly targetPath?: string
  /** Failure detail when the item was not imported. */
  readonly error?: string
}

/** One import run, whether a dry run or an actual write. */
export interface ImporterRun {
  /** Stable import run identifier. */
  readonly importId: string
  /** ISO-8601 timestamp of the run. */
  readonly importedAt: string
  /** Whether the run was a preview only. */
  readonly dryRun: boolean
  /** Per-item results. */
  readonly results: readonly ImporterResultEntry[]
}

/** Adapter over the optional `memory` Remote namespace. */
export interface MemoryAdapter {
  /** Whether the `memory` namespace is currently mounted. */
  readonly available: boolean
  /**
   * Read effective toggle state and inventory counts.
   * @returns normalized status, or a failure outcome.
   */
  status(): Promise<GovernanceOutcome<MemoryStatus>>
  /**
   * Toggle global memory.
   * @param enabled - desired global ON/OFF state.
   * @returns the status after the persisted toggle.
   */
  setEnabled(enabled: boolean): Promise<GovernanceOutcome<MemoryStatus>>
  /**
   * List every global memory entry.
   * @returns normalized global entries.
   */
  listEntries(): Promise<GovernanceOutcome<readonly MemoryEntry[]>>
  /**
   * Search global memory entries by keyword.
   * @param query - case-insensitive keywords.
   * @returns matching entries ordered by relevance.
   */
  searchEntries(query: string): Promise<GovernanceOutcome<readonly MemoryEntry[]>>
  /**
   * Create or update one global memory entry.
   * @param input - entry fields.
   * @returns the stored entry.
   */
  saveEntry(input: NewMemoryEntry): Promise<GovernanceOutcome<MemoryEntry>>
  /**
   * Delete one global memory entry.
   * @param id - entry identity.
   * @returns whether an entry was removed.
   */
  deleteEntry(id: string): Promise<GovernanceOutcome<boolean>>
}

/** Adapter over the optional `execPolicy` Remote namespace. */
export interface ExecPolicyAdapter {
  /** Whether the `execPolicy` namespace is currently mounted. */
  readonly available: boolean
  /**
   * List stored declarative rules.
   * @returns normalized rules.
   */
  listRules(): Promise<GovernanceOutcome<readonly ExecPolicyRule[]>>
  /**
   * Add one declarative rule.
   * @param input - rule definition.
   * @returns the stored rule.
   */
  addRule(input: NewExecPolicyRule): Promise<GovernanceOutcome<ExecPolicyRule>>
  /**
   * Remove one rule by identifier.
   * @param id - rule identifier.
   * @returns whether a rule was removed.
   */
  removeRule(id: string): Promise<GovernanceOutcome<boolean>>
  /**
   * Read the effective reviewer mode.
   * @returns reviewer mode and auto-allow risk ceiling.
   */
  getReviewerMode(): Promise<GovernanceOutcome<ReviewerModeState>>
  /**
   * Set the default reviewer mode.
   * @param mode - desired reviewer mode.
   * @returns the effective reviewer mode after the change.
   */
  setReviewerMode(mode: GuardianReviewerMode): Promise<GovernanceOutcome<ReviewerModeState>>
  /**
   * List Guardian audit records.
   * @param limit - optional cap on the most recent records.
   * @returns normalized audit records in chronological order.
   */
  listGuardianAudit(limit?: number): Promise<GovernanceOutcome<readonly GuardianReviewRecord[]>>
  /**
   * Mark a Guardian denial or escalation as manually overridden.
   * @param reviewId - audit review identifier.
   * @param reason - optional override reason recorded with the review.
   * @returns whether a matching record was found and the updated record.
   */
  overrideGuardianDenial(reviewId: string, reason?: string): Promise<GovernanceOutcome<GuardianOverrideResult>>
}

/** Adapter over the optional `hooks` Remote namespace. */
export interface HooksAdapter {
  /** Whether the `hooks` namespace is currently mounted. */
  readonly available: boolean
  /**
   * List global hooks plus trusted workspace project hooks.
   * @param workspaceRoot - optional workspace root to include project hooks for.
   * @returns effective hooks and trust state.
   */
  listHooks(workspaceRoot?: string): Promise<GovernanceOutcome<HooksSnapshot>>
  /**
   * Approve or revoke project hook execution for one workspace.
   * @param workspaceRoot - workspace containing `.dsh/hooks.json`.
   * @param trusted - desired trust state.
   * @returns normalized workspace trust state.
   */
  setWorkspaceTrust(workspaceRoot: string, trusted: boolean): Promise<GovernanceOutcome<WorkspaceTrustState>>
  /**
   * List recorded hook executions.
   * @param limit - optional cap on the most recent records.
   * @returns normalized execution records in chronological order.
   */
  listHookRuns(limit?: number): Promise<GovernanceOutcome<readonly HookExecutionRecord[]>>
}

/** Adapter over the optional `externalAgentImporter` Remote namespace. */
export interface ImporterAdapter {
  /** Whether the `externalAgentImporter` namespace is currently mounted. */
  readonly available: boolean
  /**
   * Detect importable Claude Code and Codex configuration items.
   * @param workspaceRoot - optional workspace root to scan.
   * @returns normalized detected items.
   */
  detect(workspaceRoot?: string): Promise<GovernanceOutcome<readonly ImporterItem[]>>
  /**
   * Preview or perform an import of selected items.
   * @param itemIds - detected item identifiers to import.
   * @param options - optional target workspace and dry-run flag.
   * @returns the import run with per-item results.
   */
  importItems(itemIds: readonly string[], options?: ImportItemsOptions): Promise<GovernanceOutcome<ImporterRun>>
  /**
   * List previous import runs.
   * @returns import history in chronological order.
   */
  listHistory(): Promise<GovernanceOutcome<readonly ImporterRun[]>>
}

/** All adapters the Agent governance page binds to one Client context. */
export interface GovernanceAdapters {
  /** Memory adapter. */
  readonly memory: MemoryAdapter
  /** Execution policy and Guardian adapter. */
  readonly execPolicy: ExecPolicyAdapter
  /** Lifecycle hooks adapter. */
  readonly hooks: HooksAdapter
  /** External agent importer adapter. */
  readonly importer: ImporterAdapter
}

type UnknownRecord = Record<string, unknown>

type RawRemoteResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown }

interface MemorySaveRequest {
  readonly name: string
  readonly content: string
  readonly scope: MemoryScope
  readonly description?: string
  readonly type?: MemoryEntryType
}

interface ExecPolicyAddRuleRequest {
  readonly kind: PolicyRuleKind
  readonly scope: PolicyRuleScope
  readonly decision: PolicyDecision
  readonly tool?: string
  readonly prefix?: readonly string[]
  readonly pattern?: string
  readonly reason?: string
}

interface WorkspaceScopedRequest {
  readonly workspaceRoot?: string
}

interface LimitRequest {
  readonly limit?: number
}

interface ImporterImportRequest {
  readonly itemIds: readonly string[]
  readonly targetWorkspace?: string
  readonly dryRun?: boolean
}

const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'gateway/invocation-unavailable',
  'gateway/service-unavailable',
  'gateway/method-unavailable',
  'gateway/definition-unavailable',
  'gateway/context-unavailable',
  'gateway/lookup-unavailable',
])

/**
 * Whether a value is a plain record.
 * @param value - value to inspect.
 * @returns true for non-null, non-array objects.
 */
function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a value has the `ok` discriminator of a Remote result.
 * @param value - value to inspect.
 * @returns true when the value narrows to a raw Remote result.
 */
function isRawRemoteResult(value: unknown): value is RawRemoteResult {
  return isRecord(value) && typeof value['ok'] === 'boolean'
}

/**
 * Read one optional Remote namespace service.
 * @param source - service lookup.
 * @param name - namespace name.
 * @returns the namespace record, or undefined when it is not mounted.
 */
function readNamespace(source: RemoteServiceLookup, name: string): UnknownRecord | undefined {
  let candidate: unknown
  try {
    candidate = source.get(`remote.${name}`)
  } catch {
    return undefined
  }
  return isRecord(candidate) ? candidate : undefined
}

/**
 * Build the failure outcome for a Remote namespace or method that is not mounted.
 * @param namespaceName - namespace name.
 * @param methodName - method name.
 * @returns an unavailable failure outcome.
 */
function missingOutcome<T>(namespaceName: string, methodName: string): GovernanceOutcome<T> {
  return {
    ok: false,
    unavailable: true,
    code: 'unavailable',
    message: `Remote namespace "${namespaceName}" does not provide "${methodName}".`,
  }
}

/**
 * Build a failure outcome for one Remote failure code.
 * @param code - stable failure code.
 * @param detail - diagnostic detail.
 * @returns a failure outcome classified by gateway availability codes.
 */
function failureOutcome<T>(code: string, detail: string): GovernanceOutcome<T> {
  return { ok: false, unavailable: UNAVAILABLE_CODES.has(code), code, message: detail }
}

/**
 * Extract a diagnostic string from a thrown value.
 * @param reason - thrown value.
 * @returns the Error message or string form.
 */
function thrownDetail(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/**
 * Invoke one Remote method through its mounted namespace service and normalize its result.
 * @param source - service lookup.
 * @param namespaceName - namespace name.
 * @param methodName - method name.
 * @param args - positional arguments passed to the generated Client method.
 * @param normalize - converts the Remote value into the adapter's normalized shape.
 * @returns the normalized value or a failure outcome.
 */
async function callRemote<Result>(
  source: RemoteServiceLookup,
  namespaceName: string,
  methodName: string,
  args: readonly unknown[],
  normalize: (value: unknown) => Result,
): Promise<GovernanceOutcome<Result>> {
  const namespace = readNamespace(source, namespaceName)
  if (namespace === undefined) return missingOutcome(namespaceName, methodName)
  const method = Reflect.get(namespace, methodName)
  if (typeof method !== 'function') return missingOutcome(namespaceName, methodName)
  let raw: unknown
  try {
    raw = await Reflect.apply(method, namespace, [...args])
  } catch (reason) {
    return failureOutcome('gateway/internal', thrownDetail(reason))
  }
  if (!isRawRemoteResult(raw)) {
    return failureOutcome('invalid-response', `Remote method "${namespaceName}/${methodName}" returned an unexpected result.`)
  }
  if (!raw.ok) {
    const error = raw.error
    const code = isRecord(error) && typeof error['code'] === 'string' ? error['code'] : 'gateway/internal'
    const detail = isRecord(error) && typeof error['message'] === 'string'
      ? error['message']
      : `Remote method "${namespaceName}/${methodName}" failed.`
    return failureOutcome(code, detail)
  }
  try {
    return { ok: true, value: normalize(raw.value) }
  } catch (reason) {
    return failureOutcome('invalid-response', thrownDetail(reason))
  }
}

/**
 * Read a string field with a fallback.
 * @param value - raw field value.
 * @param fallback - value used when the field is not a string.
 * @returns the string field or the fallback.
 */
function textOf(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

/**
 * Read an optional string field.
 * @param value - raw field value.
 * @returns the string when present, otherwise undefined.
 */
function optionalTextOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * Read a boolean field with a fallback.
 * @param value - raw field value.
 * @param fallback - value used when the field is not a boolean.
 * @returns the boolean field or the fallback.
 */
function boolOf(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Read a non-negative integer count field.
 * @param value - raw field value.
 * @returns the truncated count, or zero when invalid.
 */
function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/**
 * Read an array of records, dropping non-record entries.
 * @param value - raw array field.
 * @returns the record entries, or an empty array.
 */
function recordsOf(value: unknown): readonly UnknownRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

/**
 * Read an array of strings.
 * @param value - raw array field.
 * @returns the string entries, or undefined when the field is not an array.
 */
function stringsOf(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string')
}

/**
 * Normalize one memory entry type.
 * @param value - raw type value.
 * @returns a known memory entry type.
 */
function memoryTypeOf(value: unknown): MemoryEntryType {
  switch (value) {
    case 'user': return 'user'
    case 'feedback': return 'feedback'
    case 'reference': return 'reference'
    default: return 'project'
  }
}

/**
 * Normalize one memory scope.
 * @param value - raw scope value.
 * @returns the global or project scope.
 */
function memoryScopeOf(value: unknown): MemoryScope {
  return value === 'project' ? 'project' : 'global'
}

/**
 * Normalize one memory entry.
 * @param value - raw entry value.
 * @returns the normalized entry.
 */
function normalizeMemoryEntry(value: unknown): MemoryEntry {
  const record = isRecord(value) ? value : {}
  const tags = stringsOf(record['tags'])
  const sourceSessionId = optionalTextOf(record['sourceSessionId'])
  return {
    id: textOf(record['id']),
    name: textOf(record['name']),
    description: textOf(record['description']),
    type: memoryTypeOf(record['type']),
    scope: memoryScopeOf(record['scope']),
    content: textOf(record['content']),
    filePath: textOf(record['filePath']),
    updatedAt: textOf(record['updatedAt']),
    ...(sourceSessionId === undefined ? {} : { sourceSessionId }),
    ...(tags === undefined ? {} : { tags }),
  }
}

/**
 * Normalize a list of memory entries.
 * @param value - raw entries array.
 * @returns normalized entries.
 */
function normalizeMemoryEntries(value: unknown): readonly MemoryEntry[] {
  return recordsOf(value).map(normalizeMemoryEntry)
}

/**
 * Normalize a memory status response.
 * @param value - raw status value.
 * @returns normalized status.
 */
function normalizeMemoryStatus(value: unknown): MemoryStatus {
  const record = isRecord(value) ? value : {}
  const enabled = boolOf(record['enabled'])
  const globalEnabled = boolOf(record['globalEnabled'], enabled)
  const projectEnabled = record['projectEnabled']
  const status: MemoryStatus = {
    enabled,
    globalEnabled,
    globalEntryCount: countOf(record['globalEntryCount']),
    projectEntryCount: countOf(record['projectEntryCount']),
    pendingJobs: countOf(record['pendingJobs']),
  }
  return typeof projectEnabled === 'boolean' ? { ...status, projectEnabled } : status
}

/**
 * Normalize one policy rule kind.
 * @param value - raw kind value.
 * @returns a known rule kind.
 */
function ruleKindOf(value: unknown): PolicyRuleKind {
  switch (value) {
    case 'command-prefix': return 'command-prefix'
    case 'path-glob': return 'path-glob'
    case 'network-host': return 'network-host'
    default: return 'tool-pattern'
  }
}

/**
 * Normalize one policy rule scope.
 * @param value - raw scope value.
 * @returns a known rule scope.
 */
function ruleScopeOf(value: unknown): PolicyRuleScope {
  switch (value) {
    case 'project': return 'project'
    case 'session': return 'session'
    default: return 'global'
  }
}

/**
 * Normalize one policy decision.
 * @param value - raw decision value.
 * @returns a known policy decision.
 */
function ruleDecisionOf(value: unknown): PolicyDecision {
  switch (value) {
    case 'allow': return 'allow'
    case 'deny': return 'deny'
    default: return 'ask'
  }
}

/**
 * Normalize one policy rule source.
 * @param value - raw source value.
 * @returns a known rule source.
 */
function ruleSourceOf(value: unknown): PolicyRuleSource {
  switch (value) {
    case 'preset': return 'preset'
    case 'imported': return 'imported'
    default: return 'user'
  }
}

/**
 * Normalize one declarative policy rule.
 * @param value - raw rule value.
 * @returns the normalized rule.
 */
function normalizeExecPolicyRule(value: unknown): ExecPolicyRule {
  const record = isRecord(value) ? value : {}
  const tool = optionalTextOf(record['tool'])
  const prefix = stringsOf(record['prefix'])
  const pattern = optionalTextOf(record['pattern'])
  const reason = optionalTextOf(record['reason'])
  return {
    id: textOf(record['id']),
    kind: ruleKindOf(record['kind']),
    scope: ruleScopeOf(record['scope']),
    decision: ruleDecisionOf(record['decision']),
    createdAt: textOf(record['createdAt']),
    source: ruleSourceOf(record['source']),
    ...(tool === undefined ? {} : { tool }),
    ...(prefix === undefined ? {} : { prefix }),
    ...(pattern === undefined ? {} : { pattern }),
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * Normalize a `listRules` response.
 * @param value - raw response value.
 * @returns normalized rules.
 */
function normalizeRulesResponse(value: unknown): readonly ExecPolicyRule[] {
  const record = isRecord(value) ? value : {}
  return recordsOf(record['rules']).map(normalizeExecPolicyRule)
}

/**
 * Normalize an `addRule` response.
 * @param value - raw response value.
 * @returns the normalized stored rule.
 */
function normalizeRuleResponse(value: unknown): ExecPolicyRule {
  const record = isRecord(value) ? value : {}
  return normalizeExecPolicyRule(record['rule'])
}

/**
 * Normalize a `removeRule` response.
 * @param value - raw response value.
 * @returns whether a rule was removed.
 */
function normalizeRemovedResponse(value: unknown): boolean {
  return isRecord(value) && value['removed'] === true
}

/**
 * Normalize one reviewer mode.
 * @param value - raw mode value.
 * @returns the guardian or user mode.
 */
function reviewerModeOf(value: unknown): GuardianReviewerMode {
  return value === 'guardian' ? 'guardian' : 'user'
}

/**
 * Normalize one auto-allow risk ceiling.
 * @param value - raw risk ceiling value.
 * @returns the low or medium ceiling.
 */
function maxAutoAllowRiskOf(value: unknown): 'low' | 'medium' {
  return value === 'medium' ? 'medium' : 'low'
}

/**
 * Normalize a reviewer mode response.
 * @param value - raw response value.
 * @returns normalized mode and risk ceiling.
 */
function normalizeReviewerMode(value: unknown): ReviewerModeState {
  const record = isRecord(value) ? value : {}
  return {
    mode: reviewerModeOf(record['mode']),
    maxAutoAllowRisk: maxAutoAllowRiskOf(record['maxAutoAllowRisk']),
  }
}

/**
 * Normalize one Guardian risk level.
 * @param value - raw risk value.
 * @returns a known risk level.
 */
function riskLevelOf(value: unknown): GuardianRiskLevel {
  switch (value) {
    case 'low': return 'low'
    case 'medium': return 'medium'
    case 'critical': return 'critical'
    default: return 'high'
  }
}

/**
 * Normalize one Guardian review decision.
 * @param value - raw decision value.
 * @returns a known review decision.
 */
function guardianDecisionOf(value: unknown): GuardianDecision {
  switch (value) {
    case 'allow': return 'allow'
    case 'deny': return 'deny'
    default: return 'escalate'
  }
}

/**
 * Normalize one Guardian audit record.
 * @param value - raw record value.
 * @returns the normalized record.
 */
function normalizeGuardianRecord(value: unknown): GuardianReviewRecord {
  const record = isRecord(value) ? value : {}
  const sessionId = optionalTextOf(record['sessionId'])
  const overridden = record['overridden']
  return {
    id: textOf(record['id']),
    toolName: textOf(record['toolName']),
    summary: textOf(record['summary']),
    riskLevel: riskLevelOf(record['riskLevel']),
    decision: guardianDecisionOf(record['decision']),
    rationale: textOf(record['rationale']),
    createdAt: textOf(record['createdAt']),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(typeof overridden === 'boolean' ? { overridden } : {}),
  }
}

/**
 * Normalize a `listGuardianAudit` response.
 * @param value - raw response value.
 * @returns normalized audit records.
 */
function normalizeGuardianAudit(value: unknown): readonly GuardianReviewRecord[] {
  const record = isRecord(value) ? value : {}
  return recordsOf(record['records']).map(normalizeGuardianRecord)
}

/**
 * Normalize an `overrideGuardianDenial` response.
 * @param value - raw response value.
 * @returns the normalized override result.
 */
function normalizeOverrideResponse(value: unknown): GuardianOverrideResult {
  const record = isRecord(value) ? value : {}
  const overridden = record['overridden'] === true
  if (!overridden) return { overridden: false }
  const review = record['review']
  return isRecord(review)
    ? { overridden: true, review: normalizeGuardianRecord(review) }
    : { overridden: true }
}

/**
 * Normalize one hook event name.
 * @param value - raw event value.
 * @returns a known hook event name.
 */
function hookEventOf(value: unknown): HookEventName {
  switch (value) {
    case 'PostToolUse': return 'PostToolUse'
    case 'UserPromptSubmit': return 'UserPromptSubmit'
    case 'SessionStart': return 'SessionStart'
    case 'SessionEnd': return 'SessionEnd'
    case 'PreCompact': return 'PreCompact'
    default: return 'PreToolUse'
  }
}

/**
 * Normalize one hook definition.
 * @param value - raw hook value.
 * @returns the normalized hook definition.
 */
function normalizeHookDefinition(value: unknown): HookDefinition {
  const record = isRecord(value) ? value : {}
  const matcher = optionalTextOf(record['matcher'])
  const args = stringsOf(record['args'])
  const timeoutRaw = record['timeoutMs']
  const timeoutMs = typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw) ? timeoutRaw : undefined
  const failPolicyRaw = record['failPolicy']
  const failPolicy = failPolicyRaw === 'closed' ? 'closed' : failPolicyRaw === 'open' ? 'open' : undefined
  const enabledRaw = record['enabled']
  return {
    id: textOf(record['id']),
    event: hookEventOf(record['event']),
    command: textOf(record['command']),
    scope: record['scope'] === 'project' ? 'project' : 'global',
    ...(matcher === undefined ? {} : { matcher }),
    ...(args === undefined ? {} : { args }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(failPolicy === undefined ? {} : { failPolicy }),
    ...(typeof enabledRaw === 'boolean' ? { enabled: enabledRaw } : {}),
  }
}

/**
 * Normalize a hook decision payload.
 * @param value - raw decision value.
 * @returns the normalized decision, or undefined when empty.
 */
function normalizeHookDecision(value: unknown): HookDecisionOutput | undefined {
  if (!isRecord(value)) return undefined
  const decisionRaw = value['decision']
  const decision = decisionRaw === 'allow' || decisionRaw === 'deny' || decisionRaw === 'block' ? decisionRaw : undefined
  const reason = optionalTextOf(value['reason'])
  const feedback = optionalTextOf(value['feedback'])
  const additionalContext = optionalTextOf(value['additionalContext'])
  const result: HookDecisionOutput = {
    ...(decision === undefined ? {} : { decision }),
    ...(reason === undefined ? {} : { reason }),
    ...(feedback === undefined ? {} : { feedback }),
    ...(additionalContext === undefined ? {} : { additionalContext }),
  }
  return Object.keys(result).length === 0 ? undefined : result
}

/**
 * Normalize one hook execution record.
 * @param value - raw execution record.
 * @returns the normalized record.
 */
function normalizeHookRun(value: unknown): HookExecutionRecord {
  const record = isRecord(value) ? value : {}
  const toolName = optionalTextOf(record['toolName'])
  const exitRaw = record['exitCode']
  const exitCode = typeof exitRaw === 'number' && Number.isFinite(exitRaw) ? exitRaw : null
  const decision = normalizeHookDecision(record['decision'])
  const error = optionalTextOf(record['error'])
  return {
    id: textOf(record['id']),
    hookId: textOf(record['hookId']),
    event: hookEventOf(record['event']),
    ok: record['ok'] === true,
    exitCode,
    durationMs: countOf(record['durationMs']),
    timestamp: textOf(record['timestamp']),
    ...(toolName === undefined ? {} : { toolName }),
    ...(decision === undefined ? {} : { decision }),
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * Normalize a `listHooks` response.
 * @param value - raw response value.
 * @returns normalized hooks and trust state.
 */
function normalizeHooksSnapshot(value: unknown): HooksSnapshot {
  const record = isRecord(value) ? value : {}
  const trusted = boolOf(record['trusted'], boolOf(record['workspaceTrusted']))
  const workspaceTrusted = boolOf(record['workspaceTrusted'], trusted)
  const workspaceRoot = optionalTextOf(record['workspaceRoot'])
  const fingerprint = optionalTextOf(record['fingerprint'])
  return {
    hooks: recordsOf(record['hooks']).map(normalizeHookDefinition),
    workspaceTrusted,
    trusted,
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    ...(fingerprint === undefined ? {} : { fingerprint }),
  }
}

/**
 * Normalize a `setWorkspaceTrust` response.
 * @param value - raw response value.
 * @returns normalized workspace trust state.
 */
function normalizeWorkspaceTrustState(value: unknown): WorkspaceTrustState {
  const record = isRecord(value) ? value : {}
  const fingerprint = optionalTextOf(record['fingerprint'])
  const trustedAt = optionalTextOf(record['trustedAt'])
  return {
    workspaceRoot: textOf(record['workspaceRoot']),
    trusted: record['trusted'] === true,
    ...(fingerprint === undefined ? {} : { fingerprint }),
    ...(trustedAt === undefined ? {} : { trustedAt }),
  }
}

/**
 * Normalize a `listHookRuns` response.
 * @param value - raw response value.
 * @returns normalized execution records.
 */
function normalizeHookRuns(value: unknown): readonly HookExecutionRecord[] {
  const record = isRecord(value) ? value : {}
  return recordsOf(record['runs']).map(normalizeHookRun)
}

/**
 * Normalize the redacted-secret summary of one importer item.
 * @param value - raw `redactedSecrets` field.
 * @returns secret labels and their count.
 */
function normalizeSecretSummary(value: unknown): { readonly names: readonly string[]; readonly count: number } {
  if (Array.isArray(value)) {
    const names = value.map(item => typeof item === 'string' ? item : String(item))
    return { names, count: names.length }
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return { names: [], count: Math.trunc(value) }
  }
  return { names: [], count: 0 }
}

/**
 * Normalize one detected external agent item.
 * @param value - raw item value.
 * @returns the normalized item.
 */
function normalizeImporterItem(value: unknown): ImporterItem {
  const record = isRecord(value) ? value : {}
  const secrets = normalizeSecretSummary(record['redactedSecrets'])
  return {
    id: textOf(record['id']),
    source: textOf(record['source']),
    kind: textOf(record['kind']),
    name: textOf(record['name']),
    description: textOf(record['description']),
    sourcePath: textOf(record['sourcePath']),
    redactedSecrets: secrets.names,
    redactedSecretCount: secrets.count,
    alreadyImported: record['alreadyImported'] === true,
  }
}

/**
 * Normalize a `detect` response.
 * @param value - raw response value.
 * @returns normalized detected items.
 */
function normalizeImporterItems(value: unknown): readonly ImporterItem[] {
  let list: unknown
  if (Array.isArray(value)) list = value
  else if (isRecord(value)) list = value['items']
  return recordsOf(list).map(normalizeImporterItem)
}

/**
 * Normalize one per-item import result.
 * @param value - raw result value.
 * @returns the normalized result entry.
 */
function normalizeImporterResultEntry(value: unknown): ImporterResultEntry {
  const record = isRecord(value) ? value : {}
  const targetPath = optionalTextOf(record['targetPath'])
  const error = optionalTextOf(record['error'])
  return {
    id: textOf(record['id']),
    kind: textOf(record['kind']),
    name: textOf(record['name']),
    status: textOf(record['status'], 'unknown'),
    ...(targetPath === undefined ? {} : { targetPath }),
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * Normalize one import run.
 * @param value - raw run value.
 * @returns the normalized run.
 */
function normalizeImporterRun(value: unknown): ImporterRun {
  const record = isRecord(value) ? value : {}
  return {
    importId: textOf(record['importId']),
    importedAt: textOf(record['importedAt']),
    dryRun: record['dryRun'] === true,
    results: recordsOf(record['results']).map(normalizeImporterResultEntry),
  }
}

/**
 * Normalize a `listHistory` response.
 * @param value - raw response value.
 * @returns normalized import runs.
 */
function normalizeImportHistory(value: unknown): readonly ImporterRun[] {
  const record = isRecord(value) ? value : {}
  return recordsOf(record['records']).map(normalizeImporterRun)
}

/**
 * Create the memory adapter over the optional `memory` namespace.
 * @param source - service lookup.
 * @returns the memory adapter.
 */
function createMemoryAdapter(source: RemoteServiceLookup): MemoryAdapter {
  return {
    get available(): boolean { return readNamespace(source, 'memory') !== undefined },
    status: () => callRemote(source, 'memory', 'getStatus', [{}], normalizeMemoryStatus),
    setEnabled: enabled => callRemote(source, 'memory', 'setEnabled', [{ enabled }], normalizeMemoryStatus),
    listEntries: () => callRemote(source, 'memory', 'listEntries', [{ scope: 'global' }], normalizeMemoryEntries),
    searchEntries: query => callRemote(source, 'memory', 'searchEntries', [{ query, scope: 'global' }], normalizeMemoryEntries),
    saveEntry: (input) => {
      const request: MemorySaveRequest = {
        name: input.name,
        content: input.content,
        scope: 'global',
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.type === undefined ? {} : { type: input.type }),
      }
      return callRemote(source, 'memory', 'saveEntry', [request], normalizeMemoryEntry)
    },
    deleteEntry: id => callRemote(source, 'memory', 'deleteEntry', [{ id, scope: 'global' }], value => value === true),
  }
}

/**
 * Create the execution policy adapter over the optional `execPolicy` namespace.
 * @param source - service lookup.
 * @returns the execution policy adapter.
 */
function createExecPolicyAdapter(source: RemoteServiceLookup): ExecPolicyAdapter {
  return {
    get available(): boolean { return readNamespace(source, 'execPolicy') !== undefined },
    listRules: () => callRemote(source, 'execPolicy', 'listRules', [{}], normalizeRulesResponse),
    addRule: (input) => {
      const request: ExecPolicyAddRuleRequest = {
        kind: input.kind,
        scope: input.scope,
        decision: input.decision,
        ...(input.tool === undefined ? {} : { tool: input.tool }),
        ...(input.prefix === undefined ? {} : { prefix: [...input.prefix] }),
        ...(input.pattern === undefined ? {} : { pattern: input.pattern }),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      }
      return callRemote(source, 'execPolicy', 'addRule', [request], normalizeRuleResponse)
    },
    removeRule: id => callRemote(source, 'execPolicy', 'removeRule', [{ id }], normalizeRemovedResponse),
    getReviewerMode: () => callRemote(source, 'execPolicy', 'getReviewerMode', [{}], normalizeReviewerMode),
    setReviewerMode: mode => callRemote(source, 'execPolicy', 'setReviewerMode', [{ mode }], normalizeReviewerMode),
    listGuardianAudit: (limit) => {
      const request: LimitRequest = limit === undefined ? {} : { limit }
      return callRemote(source, 'execPolicy', 'listGuardianAudit', [request], normalizeGuardianAudit)
    },
    overrideGuardianDenial: (reviewId, reason) => {
      const request: { readonly reviewId: string; readonly reason?: string } = reason === undefined
        ? { reviewId }
        : { reviewId, reason }
      return callRemote(source, 'execPolicy', 'overrideGuardianDenial', [request], normalizeOverrideResponse)
    },
  }
}

/**
 * Create the hooks adapter over the optional `hooks` namespace.
 * @param source - service lookup.
 * @returns the hooks adapter.
 */
function createHooksAdapter(source: RemoteServiceLookup): HooksAdapter {
  return {
    get available(): boolean { return readNamespace(source, 'hooks') !== undefined },
    listHooks: (workspaceRoot) => {
      const request: WorkspaceScopedRequest = workspaceRoot === undefined || workspaceRoot.trim() === ''
        ? {}
        : { workspaceRoot }
      return callRemote(source, 'hooks', 'listHooks', [request], normalizeHooksSnapshot)
    },
    setWorkspaceTrust: (workspaceRoot, trusted) =>
      callRemote(source, 'hooks', 'setWorkspaceTrust', [{ workspaceRoot, trusted }], normalizeWorkspaceTrustState),
    listHookRuns: (limit) => {
      const request: LimitRequest = limit === undefined ? {} : { limit }
      return callRemote(source, 'hooks', 'listHookRuns', [request], normalizeHookRuns)
    },
  }
}

/**
 * Create the external agent importer adapter over the optional `externalAgentImporter` namespace.
 * @param source - service lookup.
 * @returns the importer adapter.
 */
function createImporterAdapter(source: RemoteServiceLookup): ImporterAdapter {
  return {
    get available(): boolean { return readNamespace(source, 'externalAgentImporter') !== undefined },
    detect: (workspaceRoot) => {
      const request: WorkspaceScopedRequest = workspaceRoot === undefined || workspaceRoot.trim() === ''
        ? {}
        : { workspaceRoot }
      return callRemote(source, 'externalAgentImporter', 'detect', [request], normalizeImporterItems)
    },
    importItems: (itemIds, options) => {
      const targetWorkspace = options?.targetWorkspace
      const dryRun = options?.dryRun
      const request: ImporterImportRequest = {
        itemIds: [...itemIds],
        ...(targetWorkspace === undefined || targetWorkspace.trim() === '' ? {} : { targetWorkspace }),
        ...(dryRun === undefined ? {} : { dryRun }),
      }
      return callRemote(source, 'externalAgentImporter', 'importItems', [request], normalizeImporterRun)
    },
    listHistory: () => callRemote(source, 'externalAgentImporter', 'listHistory', [{}], normalizeImportHistory),
  }
}

/**
 * Bind typed adapters to the optional Remote namespace services of one Client context.
 * @param source - service lookup, normally wrapped around `ctx.get`.
 * @returns adapters for memory, execution policy, hooks, and the external agent importer.
 */
export function createGovernanceAdapters(source: RemoteServiceLookup): GovernanceAdapters {
  return {
    memory: createMemoryAdapter(source),
    execPolicy: createExecPolicyAdapter(source),
    hooks: createHooksAdapter(source),
    importer: createImporterAdapter(source),
  }
}
