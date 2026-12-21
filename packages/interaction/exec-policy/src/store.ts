/**
 * Atomic JSON persistence for global and project rules plus in-memory session rules
 * and Guardian audit history.
 * @module @deepseek-ai/dsh-exec-policy/store
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z as zod } from 'zod'
import type { ExecPolicyRule, GuardianReviewRecord, RemoveRuleRequest } from './types.ts'

const RULES_FILE_VERSION = 1

const ruleSchema = zod.object({
  id: zod.string().min(1),
  kind: zod.enum(['command-prefix', 'tool-pattern', 'path-glob', 'network-host']),
  scope: zod.enum(['global', 'project', 'session']),
  decision: zod.enum(['allow', 'deny', 'ask']),
  tool: zod.string().min(1).optional(),
  prefix: zod.array(zod.string()).optional(),
  pattern: zod.string().optional(),
  reason: zod.string().optional(),
  createdAt: zod.string().min(1),
  source: zod.enum(['user', 'preset', 'imported']),
})

const rulesFileSchema = zod.union([
  zod.object({ version: zod.literal(RULES_FILE_VERSION).optional(), rules: zod.array(ruleSchema) }),
  zod.array(ruleSchema),
])

type ParsedRule = zod.infer<typeof ruleSchema>

/** Options for constructing an {@link ExecPolicyStore}. */
export interface ExecPolicyStoreOptions {
  /** Path of the global rules JSON file. */
  readonly globalRulesPath: string
  /** Project root whose `.dsh/exec-policy.json` stores project rules; defaults to `process.cwd()`. */
  readonly projectRoot?: string
  /** Explicit project rules file path, overriding `projectRoot`. */
  readonly projectRulesPath?: string
}

/**
 * Default global rules path: `~/.dsh/exec-policy.json`.
 * @returns absolute path under the current user's home directory.
 */
export function defaultGlobalRulesPath(): string {
  return join(homedir(), '.dsh', 'exec-policy.json')
}

/** Read a Node error code without trusting the error shape. */
function nodeErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

/** Convert a schema-validated rule into the public interface with exact optional fields. */
function toRule(parsed: ParsedRule): ExecPolicyRule {
  return {
    id: parsed.id,
    kind: parsed.kind,
    scope: parsed.scope,
    decision: parsed.decision,
    ...(parsed.tool === undefined ? {} : { tool: parsed.tool }),
    ...(parsed.prefix === undefined ? {} : { prefix: parsed.prefix }),
    ...(parsed.pattern === undefined ? {} : { pattern: parsed.pattern }),
    ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
    createdAt: parsed.createdAt,
    source: parsed.source,
  }
}

/** Load and validate a rules JSON file, returning an empty list when the file is absent. */
async function readRulesFile(path: string): Promise<ExecPolicyRule[]> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (nodeErrorCode(error) === 'ENOENT') return []
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`exec-policy: invalid JSON in rules file ${path}`, { cause: error })
  }
  const result = rulesFileSchema.safeParse(parsed)
  if (!result.success) {
    throw new Error(`exec-policy: invalid rules file ${path}: ${result.error.message}`)
  }
  const rawRules: readonly ParsedRule[] = Array.isArray(result.data) ? result.data : result.data.rules
  return rawRules.map(toRule)
}

/** Atomically replace a rules JSON file through a sibling exclusive temp file and rename. */
async function saveRulesFile(path: string, rules: readonly ExecPolicyRule[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const content = `${JSON.stringify({ version: RULES_FILE_VERSION, rules }, null, 2)}\n`
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch((cleanupError: unknown) => {
      void cleanupError
    })
    throw error
  }
}

/** Closed-union exhaustiveness helper for rule scopes. */
function assertNeverScope(value: never): never {
  throw new Error(`exec-policy: unexpected rule scope ${JSON.stringify(value)}`)
}

/**
 * Rule and Guardian-audit storage. Global and project rules persist as JSON;
 * session rules and Guardian audit records live in memory for this store's lifetime.
 */
export class ExecPolicyStore {
  /** Absolute path of the global rules JSON file. */
  readonly globalRulesPath: string
  /** Absolute path of the project rules JSON file. */
  readonly projectRulesPath: string
  private globalRules: ExecPolicyRule[] = []
  private projectRules: ExecPolicyRule[] = []
  private readonly sessionRules = new Map<string, ExecPolicyRule[]>()
  private readonly guardianAudit: GuardianReviewRecord[] = []

  /**
   * @param options - global rules path and project root or explicit project rules path.
   */
  constructor(options: ExecPolicyStoreOptions) {
    this.globalRulesPath = options.globalRulesPath
    this.projectRulesPath = options.projectRulesPath
      ?? join(options.projectRoot ?? process.cwd(), '.dsh', 'exec-policy.json')
  }

  /**
   * Load persisted global and project rules from disk, replacing the in-memory persisted layers.
   * @returns resolves after both files are read and validated.
   * @throws when a present file is unreadable, invalid JSON, or fails rule validation.
   */
  async load(): Promise<void> {
    const [globalRules, projectRules] = await Promise.all([
      readRulesFile(this.globalRulesPath),
      readRulesFile(this.projectRulesPath),
    ])
    this.globalRules = globalRules
    this.projectRules = projectRules
  }

  /**
   * Rules that apply while evaluating one session: global, project, then that session's rules.
   * @param sessionId - calling session identifier, or undefined for the sessionless key.
   * @returns rules in layer order.
   */
  rulesForEvaluation(sessionId: string | undefined): ExecPolicyRule[] {
    const key = sessionId ?? ''
    return [...this.globalRules, ...this.projectRules, ...(this.sessionRules.get(key) ?? [])]
  }

  /**
   * Every stored rule, optionally limited to one session's in-memory rules.
   * @param sessionId - when defined, includes only that session's rules; when omitted, includes all session rules.
   * @returns rules in global, project, then session order.
   */
  allRules(sessionId?: string): ExecPolicyRule[] {
    const session = sessionId === undefined
      ? [...this.sessionRules.values()].flat()
      : (this.sessionRules.get(sessionId) ?? [])
    return [...this.globalRules, ...this.projectRules, ...session]
  }

  /**
   * Persist and store one rule according to its scope. The in-memory layer changes
   * only after the atomic file write succeeds.
   * @param rule - complete rule to add.
   * @param sessionId - session key for `session`-scoped rules.
   * @returns resolves after the rule is stored.
   */
  async addRule(rule: ExecPolicyRule, sessionId?: string): Promise<void> {
    switch (rule.scope) {
      case 'session': {
        const key = sessionId ?? ''
        const current = this.sessionRules.get(key) ?? []
        this.sessionRules.set(key, [...current, rule])
        return
      }
      case 'global': {
        const next = [...this.globalRules, rule]
        await saveRulesFile(this.globalRulesPath, next)
        this.globalRules = next
        return
      }
      case 'project': {
        const next = [...this.projectRules, rule]
        await saveRulesFile(this.projectRulesPath, next)
        this.projectRules = next
        return
      }
      /* v8 ignore next 2 -- PolicyRuleScope is a closed union */
      default:
        assertNeverScope(rule.scope)
    }
  }

  /** Remove one rule from a persisted layer after saving the replacement file. */
  private async removeFromPersistedLayer(layer: 'global' | 'project', id: string): Promise<boolean> {
    const current = layer === 'global' ? this.globalRules : this.projectRules
    const next = current.filter(rule => rule.id !== id)
    if (next.length === current.length) return false
    await saveRulesFile(layer === 'global' ? this.globalRulesPath : this.projectRulesPath, next)
    if (layer === 'global') this.globalRules = next
    else this.projectRules = next
    return true
  }

  /**
   * Remove a rule by identifier from the requested layer or, when no scope is
   * supplied, from session (for the named session or any session), project, then global.
   * @param request - rule id, optional scope, and optional session key.
   * @returns whether a matching rule was removed.
   */
  async removeRule(request: RemoveRuleRequest): Promise<boolean> {
    const { id, scope, sessionId } = request
    if (scope === undefined || scope === 'session') {
      if (scope === 'session' || sessionId !== undefined) {
        const keys = sessionId === undefined ? [...this.sessionRules.keys()] : [sessionId]
        for (const key of keys) {
          const current = this.sessionRules.get(key)
          if (current === undefined) continue
          const next = current.filter(rule => rule.id !== id)
          if (next.length === current.length) continue
          if (next.length === 0) this.sessionRules.delete(key)
          else this.sessionRules.set(key, next)
          return true
        }
        if (scope === 'session') return false
      }
    }
    if (scope === undefined || scope === 'project') {
      if (await this.removeFromPersistedLayer('project', id)) return true
    }
    if (scope === undefined || scope === 'global') {
      if (await this.removeFromPersistedLayer('global', id)) return true
    }
    return false
  }

  /**
   * Append one Guardian assessment to the in-memory audit history.
   * @param record - audit record to append.
   */
  recordGuardianReview(record: GuardianReviewRecord): void {
    this.guardianAudit.push(record)
  }

  /**
   * Read Guardian audit records in chronological order.
   * @param sessionId - optional session filter.
   * @returns a copy of matching records.
   */
  listGuardianAudit(sessionId?: string): GuardianReviewRecord[] {
    if (sessionId === undefined) return [...this.guardianAudit]
    return this.guardianAudit.filter(record => record.sessionId === sessionId)
  }

  /**
   * Mark one Guardian audit record overridden.
   * @param id - audit record identifier.
   * @returns the updated record when found, otherwise undefined.
   */
  overrideGuardianReview(id: string): GuardianReviewRecord | undefined {
    const index = this.guardianAudit.findIndex(record => record.id === id)
    if (index === -1) return undefined
    const current = this.guardianAudit[index]
    /* v8 ignore next -- findIndex found this index */
    if (current === undefined) return undefined
    const updated: GuardianReviewRecord = { ...current, overridden: true }
    this.guardianAudit[index] = updated
    return updated
  }
}
