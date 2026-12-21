/**
 * Wire-safe rule, evaluation, Guardian, and configuration types for declarative execution policy.
 * @module @deepseek-ai/dsh-exec-policy/types
 */

/** Outcome of evaluating one tool call against policy rules. */
export type PolicyDecision = 'allow' | 'deny' | 'ask'

/** Layer a persisted or in-memory rule belongs to. */
export type PolicyRuleScope = 'global' | 'project' | 'session'

/** Matcher kind used by a policy rule. */
export type PolicyRuleKind = 'command-prefix' | 'tool-pattern' | 'path-glob' | 'network-host'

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

/** Who reviews calls that no rule explicitly allows or denies. */
export type GuardianReviewerMode = 'user' | 'guardian'

/** Deterministic risk classification produced for a tool call. */
export type GuardianRiskLevel = 'low' | 'medium' | 'high' | 'critical'

/** One Guardian assessment recorded in the in-memory audit history. */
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
  readonly decision: 'allow' | 'deny' | 'escalate'
  /** Explanation of the risk classification and decision. */
  readonly rationale: string
  /** Whether a user manually overrode this decision. */
  readonly overridden?: boolean
  /** ISO-8601 creation timestamp. */
  readonly createdAt: string
}

/** Complete evaluation result for one tool call. */
export interface ExecPolicyEvaluation {
  /** Final policy decision. */
  readonly decision: PolicyDecision
  /** Highest-priority rule that matched, when one did. */
  readonly matchedRule?: ExecPolicyRule
  /** Guardian audit record when the Guardian reviewed the call. */
  readonly guardianReview?: GuardianReviewRecord
}

/** Deployment configuration for the execution policy service. */
export interface ExecPolicyConfig {
  /** Path of the global rules JSON file. */
  readonly globalRulesPath: string
  /** Reviewer mode for sessions without an override. */
  readonly defaultReviewer: GuardianReviewerMode
  /** Highest risk level the Guardian may auto-allow. */
  readonly guardianMaxAutoAllowRisk: 'low' | 'medium'
  /** Whether the pre-execute policy hook is active. */
  readonly enabled: boolean
}

/** Input for evaluating one tool call programmatically. */
export interface ExecPolicyEvaluateInput {
  /** Tool name being called. */
  readonly toolName: string
  /** Parsed tool arguments. */
  readonly args: Record<string, unknown>
  /** Session identifier when the call belongs to a session. */
  readonly sessionId?: string
}

/** Request for `listRules`. */
export interface ListRulesRequest {
  /** Optional scope filter. */
  readonly scope?: PolicyRuleScope
  /** Session whose in-memory rules are included. */
  readonly sessionId?: string
}

/** Response from `listRules`. */
export interface ListRulesResponse {
  /** Matching rules in layer order. */
  readonly rules: readonly ExecPolicyRule[]
}

/** Request for `addRule`. */
export interface AddRuleRequest {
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
  /** Rule origin; omitting defaults to `'user'`. */
  readonly source?: PolicyRuleSource
  /** Optional explicit rule identifier; omitting generates one. */
  readonly id?: string
  /** Session target for `session`-scoped rules. */
  readonly sessionId?: string
}

/** Response from `addRule`. */
export interface AddRuleResponse {
  /** The stored rule. */
  readonly rule: ExecPolicyRule
}

/** Request for `removeRule`. */
export interface RemoveRuleRequest {
  /** Rule identifier to remove. */
  readonly id: string
  /** Optional layer to search; omitting searches session, project, then global. */
  readonly scope?: PolicyRuleScope
  /** Session target for `session`-scoped rules. */
  readonly sessionId?: string
}

/** Response from `removeRule`. */
export interface RemoveRuleResponse {
  /** Whether a rule was removed. */
  readonly removed: boolean
}

/** Request for `getReviewerMode`. */
export interface GetReviewerModeRequest {
  /** Session whose effective reviewer mode is read. */
  readonly sessionId?: string
}

/** Request for `setReviewerMode`. */
export interface SetReviewerModeRequest {
  /** Reviewer mode to apply. */
  readonly mode: GuardianReviewerMode
  /** Session target; omitting changes the default mode. */
  readonly sessionId?: string
}

/** Response from `getReviewerMode` and `setReviewerMode`. */
export interface ReviewerModeResponse {
  /** Effective reviewer mode. */
  readonly mode: GuardianReviewerMode
  /** Configured highest auto-allowed risk level. */
  readonly maxAutoAllowRisk: 'low' | 'medium'
}

/** Request for `listGuardianAudit`. */
export interface ListGuardianAuditRequest {
  /** Optional session filter. */
  readonly sessionId?: string
  /** Optional limit returning only the most recent records. */
  readonly limit?: number
}

/** Response from `listGuardianAudit`. */
export interface ListGuardianAuditResponse {
  /** Guardian audit records in chronological order. */
  readonly records: readonly GuardianReviewRecord[]
}

/** Request for `overrideGuardianDenial`. */
export interface OverrideGuardianRequest {
  /** Guardian review identifier to mark overridden. */
  readonly reviewId: string
  /** Optional session associated with the override. */
  readonly sessionId?: string
  /** Optional human reason for the override. */
  readonly reason?: string
}

/** Response from `overrideGuardianDenial`. */
export interface OverrideGuardianResponse {
  /** Whether a matching review was marked overridden. */
  readonly overridden: boolean
  /** Updated review record when found. */
  readonly review?: GuardianReviewRecord
}
