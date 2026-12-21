/**
 * Cordis Host service for declarative execution policy rules, layered persistence,
 * and Guardian risk review on the `tools/pre-execute` waterfall.
 * @module @deepseek-ai/dsh-exec-policy
 */

import { randomUUID } from 'node:crypto'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { evaluateWithGuardian, isRiskWithinLimit } from './guardian.ts'
import type { GuardianEvaluator, GuardianRiskAssessment } from './guardian.ts'
import { evaluateRules } from './matcher.ts'
import { ExecPolicyStore, defaultGlobalRulesPath } from './store.ts'
import type {
  AddRuleRequest,
  AddRuleResponse,
  ExecPolicyConfig,
  ExecPolicyEvaluateInput,
  ExecPolicyEvaluation,
  ExecPolicyRule,
  GetReviewerModeRequest,
  GuardianReviewerMode,
  GuardianReviewRecord,
  ListGuardianAuditRequest,
  ListGuardianAuditResponse,
  ListRulesRequest,
  ListRulesResponse,
  OverrideGuardianRequest,
  OverrideGuardianResponse,
  RemoveRuleRequest,
  RemoveRuleResponse,
  ReviewerModeResponse,
  SetReviewerModeRequest,
} from './types.ts'

export * from './types.ts'
export * from './matcher.ts'
export * from './guardian.ts'
export * from './store.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Declarative execution policy, persistent rules, and Guardian risk review. */
    execPolicy: ExecPolicyService
  }
}

/** Construction options for injecting a custom store, project root, or Guardian evaluator. */
export interface ExecPolicyServiceOptions {
  /** Custom store; overrides `globalRulesPath` and `projectRoot` store construction. */
  readonly store?: ExecPolicyStore
  /** Project root used to locate `.dsh/exec-policy.json` when no store is supplied. */
  readonly projectRoot?: string
  /** Optional custom Guardian evaluator. */
  readonly guardianEvaluator?: GuardianEvaluator
}

const ALLOWED_RISK_LIMITS = new Set(['low', 'medium'])

/**
 * Resolve explicit defaults for a partial execution-policy configuration.
 * @param config - deployment fields, each optional when omitted by the loader.
 * @returns complete configuration with schema defaults applied.
 */
export function resolveExecPolicyConfig(config: Partial<ExecPolicyConfig> = {}): ExecPolicyConfig {
  const riskLimit = config.guardianMaxAutoAllowRisk ?? 'low'
  /* v8 ignore next -- schema validation restricts this field to low or medium */
  if (!ALLOWED_RISK_LIMITS.has(riskLimit)) throw new Error(`exec-policy: unsupported guardian risk limit "${riskLimit}"`)
  return {
    globalRulesPath: config.globalRulesPath ?? defaultGlobalRulesPath(),
    defaultReviewer: config.defaultReviewer ?? 'user',
    guardianMaxAutoAllowRisk: riskLimit === 'medium' ? 'medium' : 'low',
    enabled: config.enabled ?? true,
  }
}

/** Convert unknown parsed tool arguments to a record without throwing. */
function toArgsRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

/** Build a rule from a wire request, validating matched-kind required fields. */
function buildRule(request: AddRuleRequest): ExecPolicyRule {
  const prefix = request.prefix === undefined ? undefined : [...request.prefix]
  if (request.kind === 'command-prefix' && (prefix === undefined || prefix.length === 0)) {
    throw new RemoteError('gateway/bad-request', 'exec-policy: command-prefix rules require a non-empty prefix', {})
  }
  if (request.kind !== 'command-prefix' && (request.pattern === undefined || request.pattern.trim() === '')) {
    throw new RemoteError('gateway/bad-request', `exec-policy: ${request.kind} rules require a non-empty pattern`, {})
  }
  const id = request.id === undefined || request.id.trim() === '' ? randomUUID() : request.id
  return {
    id,
    kind: request.kind,
    scope: request.scope,
    decision: request.decision,
    ...(request.tool === undefined ? {} : { tool: request.tool }),
    ...(prefix === undefined ? {} : { prefix }),
    ...(request.pattern === undefined ? {} : { pattern: request.pattern }),
    ...(request.reason === undefined ? {} : { reason: request.reason }),
    createdAt: new Date().toISOString(),
    source: request.source ?? 'user',
  }
}

/** Model-facing denial reason for a rule or Guardian denial. */
function denialReason(toolName: string, evaluation: ExecPolicyEvaluation): string {
  const review = evaluation.guardianReview
  if (review !== undefined) {
    return `Guardian denied "${toolName}" (${review.riskLevel} risk): ${review.rationale} [review ${review.id}]`
  }
  const rule = evaluation.matchedRule
  /* v8 ignore next -- a non-Guardian deny evaluation always carries its matched rule */
  if (rule === undefined) return `Denied by exec policy: "${toolName}" is not allowed.`
  if (rule.reason === undefined || rule.reason.trim() === '') return `Denied by exec policy rule ${rule.id}.`
  return `Denied by exec policy rule ${rule.id}: ${rule.reason}`
}

/** Closed-union exhaustiveness helper for policy decisions. */
function assertNeverDecision(value: never): never {
  throw new Error(`exec-policy: unexpected decision ${JSON.stringify(value)}`)
}

/**
 * Execution policy service. Intercepts `tools/pre-execute` when enabled, applies
 * layered rules with deny precedence, and delegates undecided calls to either the
 * user approval chain or the Guardian reviewer.
 */
export class ExecPolicyService extends TypertRemoteService {
  static Config: z<Partial<ExecPolicyConfig>, ExecPolicyConfig> = z.object({
    globalRulesPath: z.string().min(1).default(defaultGlobalRulesPath()),
    defaultReviewer: z.union(['user', 'guardian'] as const).default('user'),
    guardianMaxAutoAllowRisk: z.union(['low', 'medium'] as const).default('low'),
    enabled: z.boolean().default(true),
  })

  /** Resolved deployment configuration. */
  readonly config: ExecPolicyConfig
  private readonly store: ExecPolicyStore
  private defaultReviewerMode: GuardianReviewerMode
  private readonly sessionReviewerModes = new Map<string, GuardianReviewerMode>()
  private guardianEvaluator: GuardianEvaluator | undefined
  private loadPromise: Promise<void> | undefined

  /**
   * @param ctx - owning Host context.
   * @param config - policy configuration; omitted fields resolve to defaults.
   * @param options - optional custom store, project root, or Guardian evaluator.
   */
  constructor(ctx: Context, config: Partial<ExecPolicyConfig> = {}, options: ExecPolicyServiceOptions = {}) {
    super(ctx, 'execPolicy')
    this.config = resolveExecPolicyConfig(config)
    this.store = options.store ?? new ExecPolicyStore({
      globalRulesPath: this.config.globalRulesPath,
      ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
    })
    this.defaultReviewerMode = this.config.defaultReviewer
    this.guardianEvaluator = options.guardianEvaluator
    ctx.on('tools/pre-execute', (exec, next) => this.preExecute(exec, next))
  }

  protected async [Service.init](): Promise<void> {
    await this.ensureLoaded()
  }

  private ensureLoaded(): Promise<void> {
    this.loadPromise ??= this.store.load()
    return this.loadPromise
  }

  /**
   * Install or clear the async Guardian evaluator used in guardian reviewer mode.
   * @param evaluator - custom risk evaluator, or undefined for built-in heuristics.
   */
  setGuardianEvaluator(evaluator: GuardianEvaluator | undefined): void {
    this.guardianEvaluator = evaluator
  }

  /**
   * Evaluate one tool call against layered rules and, when applicable, the Guardian.
   * @param input - tool name, parsed arguments, and optional session identifier.
   * @returns final decision, matched rule, and Guardian review when one ran.
   */
  async evaluate(input: ExecPolicyEvaluateInput): Promise<ExecPolicyEvaluation> {
    await this.ensureLoaded()
    const evaluation = evaluateRules(this.store.rulesForEvaluation(input.sessionId), {
      toolName: input.toolName,
      args: input.args,
    })
    if (evaluation.decision !== 'ask') return evaluation
    if (this.reviewerModeFor(input.sessionId) !== 'guardian') return evaluation
    return await this.guardianEvaluate(input, evaluation.matchedRule)
  }

  /** Run the Guardian reviewer and record its audit entry. */
  private async guardianEvaluate(
    input: ExecPolicyEvaluateInput,
    matchedRule: ExecPolicyRule | undefined,
  ): Promise<ExecPolicyEvaluation> {
    let risk: GuardianRiskAssessment
    try {
      risk = await evaluateWithGuardian(
        { toolName: input.toolName, args: input.args },
        this.guardianEvaluator,
      )
    } catch (error: unknown) {
      risk = {
        riskLevel: 'high',
        rationale: `Guardian evaluator failed: ${error instanceof Error ? error.message : String(error)}`,
        summary: `${input.toolName}: guardian evaluation failed`,
      }
    }
    const autoAllow = isRiskWithinLimit(risk.riskLevel, this.config.guardianMaxAutoAllowRisk)
    const decision: GuardianReviewRecord['decision'] = autoAllow
      ? 'allow'
      : risk.riskLevel === 'critical'
        ? 'deny'
        : 'escalate'
    const record: GuardianReviewRecord = {
      id: randomUUID(),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      toolName: input.toolName,
      summary: risk.summary,
      riskLevel: risk.riskLevel,
      decision,
      rationale: risk.rationale,
      createdAt: new Date().toISOString(),
    }
    this.store.recordGuardianReview(record)
    return {
      decision: autoAllow ? 'allow' : 'deny',
      ...(matchedRule === undefined ? {} : { matchedRule }),
      guardianReview: record,
    }
  }

  /** Effective reviewer mode for a session. */
  private reviewerModeFor(sessionId: string | undefined): GuardianReviewerMode {
    if (sessionId !== undefined) {
      const override = this.sessionReviewerModes.get(sessionId)
      if (override !== undefined) return override
    }
    return this.defaultReviewerMode
  }

  /** Build the reviewer-mode Remote response. */
  private reviewerModeResponse(sessionId: string | undefined): ReviewerModeResponse {
    return {
      mode: this.reviewerModeFor(sessionId),
      maxAutoAllowRisk: this.config.guardianMaxAutoAllowRisk,
    }
  }

  /** `tools/pre-execute` waterfall listener. */
  private async preExecute(exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> {
    if (!this.config.enabled) return next()
    const sessionId = exec.agent?.session.id
    const evaluation = await this.evaluate({
      toolName: exec.name,
      args: toArgsRecord(exec.arguments),
      ...(sessionId === undefined ? {} : { sessionId }),
    })
    switch (evaluation.decision) {
      case 'allow':
        return { kind: 'allow' }
      case 'deny':
        return { kind: 'deny', reason: denialReason(exec.name, evaluation) }
      case 'ask':
        return next()
      /* v8 ignore next 2 -- PolicyDecision is a closed union */
      default:
        return assertNeverDecision(evaluation.decision)
    }
  }

  /**
   * List stored rules, optionally filtered by scope and session.
   * @param request - optional scope filter and session identifier.
   * @returns matching rules.
   */
  @Remote
  async listRules(request: ListRulesRequest): Promise<ListRulesResponse> {
    await this.ensureLoaded()
    const rules = this.store.allRules(request.sessionId)
    const scope = request.scope
    return { rules: scope === undefined ? rules : rules.filter(rule => rule.scope === scope) }
  }

  /**
   * Add a rule to the requested layer and persist global/project layers atomically.
   * @param request - rule definition and optional session target.
   * @returns the stored rule with generated id, timestamp, and source.
   */
  @Remote
  async addRule(request: AddRuleRequest): Promise<AddRuleResponse> {
    await this.ensureLoaded()
    const rule = buildRule(request)
    await this.store.addRule(rule, request.sessionId)
    return { rule }
  }

  /**
   * Remove a rule by identifier.
   * @param request - rule id and optional scope or session target.
   * @returns whether a rule was removed.
   */
  @Remote
  async removeRule(request: RemoveRuleRequest): Promise<RemoveRuleResponse> {
    await this.ensureLoaded()
    return { removed: await this.store.removeRule(request) }
  }

  /**
   * Read the effective reviewer mode for a session or the default.
   * @param request - optional session identifier.
   * @returns effective reviewer mode and maximum auto-allow risk.
   */
  @Remote
  getReviewerMode(request: GetReviewerModeRequest): ReviewerModeResponse {
    return this.reviewerModeResponse(request.sessionId)
  }

  /**
   * Set the default reviewer mode or one session's override.
   * @param request - new mode and optional session identifier.
   * @returns the effective reviewer mode after the change.
   */
  @Remote
  setReviewerMode(request: SetReviewerModeRequest): ReviewerModeResponse {
    if (request.sessionId === undefined) this.defaultReviewerMode = request.mode
    else this.sessionReviewerModes.set(request.sessionId, request.mode)
    return this.reviewerModeResponse(request.sessionId)
  }

  /**
   * List Guardian audit records, optionally filtered by session and capped to the latest entries.
   * @param request - optional session filter and result limit.
   * @returns chronological audit records.
   */
  @Remote
  listGuardianAudit(request: ListGuardianAuditRequest): ListGuardianAuditResponse {
    const records = this.store.listGuardianAudit(request.sessionId)
    if (request.limit === undefined) return { records }
    if (request.limit <= 0) return { records: [] }
    return { records: records.slice(-request.limit) }
  }

  /**
   * Mark a Guardian denial or escalation as manually overridden.
   * @param request - audit review identifier to override.
   * @returns whether a matching record was found and the updated audit record.
   */
  @Remote
  overrideGuardianDenial(request: OverrideGuardianRequest): OverrideGuardianResponse {
    const review = this.store.overrideGuardianReview(request.reviewId)
    if (review === undefined) return { overridden: false }
    return { overridden: true, review }
  }
}

export default ExecPolicyService
