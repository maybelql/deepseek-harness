/**
 * Pure tool-gate helpers for Plan Mode. The controller wires
 * {@link isBlockedInPlanMode} into `tools/pre-execute` when hard gating is
 * enabled; keeping the decision pure makes the policy independently testable.
 *
 * @module @deepseek-ai/dsh-plan-mode/gate
 */

import path from 'node:path'
import { ENTER_PLAN_MODE, EXIT_PLAN_MODE } from './tool-names.ts'

/** The built-in set of mutating tool names gated while Plan Mode is active. */
export const DEFAULT_MUTATING_TOOLS: readonly string[] = Object.freeze([
  // Real DSH filesystem and shell tools.
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'bash',
  'pwsh',
  // Common aliases and deployment-specific mutating tools.
  'write_file',
  'edit_file',
  'delete_file',
  'create_file',
  'shell',
  'run_command',
  'office_write',
])

/** Tools that are always admitted while Plan Mode is active. */
const ALWAYS_ALLOWED_TOOLS = new Set([
  ENTER_PLAN_MODE,
  EXIT_PLAN_MODE,
  'ask_user_question',
])

/** Read-only tool name patterns that stay callable even if a deployment mislabels them. */
const READ_ONLY_TOOL_PATTERNS: readonly RegExp[] = [
  /^todo/i,
  /^read(?:$|_)/i,
  /^(?:glob|grep|ls|list|search|find|web_fetch|web_search|skill)$/i,
]

/** File-write/edit tools whose target may be the designated plan file. */
const PLAN_FILE_WRITE_TOOLS = new Set([
  'write',
  'write_file',
  'write_text',
  'edit',
  'edit_file',
  'edit_text',
  'create_file',
  'str_replace_editor',
])

/** Path argument keys recognized on file-write/edit tool calls. */
const PATH_ARG_KEYS = ['path', 'file_path', 'filePath'] as const

/** Options for {@link isBlockedInPlanMode}. */
export interface PlanGateOptions {
  /** Tool names considered mutating and therefore gated. */
  readonly mutatingTools: ReadonlySet<string>
  /** Absolute plan-file path the agent may still write while planning. */
  readonly allowedPlanFilePath?: string
  /** Session workspace directory used to resolve relative target paths. */
  readonly cwd?: string
}

/** Outcome of one {@link isBlockedInPlanMode} check. */
export interface PlanGateDecision {
  /** Whether the call must be denied in Plan Mode. */
  readonly blocked: boolean
  /** Model-facing denial reason when blocked. */
  readonly reason?: string
}

function isAlwaysAllowed(toolName: string): boolean {
  if (ALWAYS_ALLOWED_TOOLS.has(toolName)) return true
  return READ_ONLY_TOOL_PATTERNS.some(pattern => pattern.test(toolName))
}

function targetPathFromArgs(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  for (const key of PATH_ARG_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

function comparablePath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function targetsAllowedPlanFile(
  toolName: string,
  args: unknown,
  allowedPlanFilePath: string | undefined,
  cwd: string | undefined,
): boolean {
  if (allowedPlanFilePath === undefined || allowedPlanFilePath.trim() === '') return false
  if (!PLAN_FILE_WRITE_TOOLS.has(toolName)) return false
  const rawTarget = targetPathFromArgs(args)
  if (rawTarget === undefined) return false
  const allowed = path.resolve(allowedPlanFilePath)
  const target = path.isAbsolute(rawTarget)
    ? path.resolve(rawTarget)
    : path.resolve(cwd ?? process.cwd(), rawTarget)
  return comparablePath(target) === comparablePath(allowed)
}

/**
 * Decide whether a tool call is blocked because the calling agent is in Plan
 * Mode. Read-only tools and plan-mode control tools always pass; mutating tools
 * are denied except a file-write/edit call whose target is the designated plan
 * file.
 *
 * @param toolName - Model-facing tool name.
 * @param args - Parsed tool arguments.
 * @param options - Mutating-tool set and optional plan-file exception.
 * @returns Whether the call is blocked and the denial reason.
 */
export function isBlockedInPlanMode(
  toolName: string,
  args: unknown,
  options: PlanGateOptions,
): PlanGateDecision {
  if (isAlwaysAllowed(toolName)) return { blocked: false }
  if (!options.mutatingTools.has(toolName)) return { blocked: false }
  if (targetsAllowedPlanFile(toolName, args, options.allowedPlanFilePath, options.cwd)) {
    return { blocked: false }
  }
  const planFileHint = options.allowedPlanFilePath === undefined
    ? 'write only to the designated plan file'
    : `write only to the plan file at ${options.allowedPlanFilePath}`
  return {
    blocked: true,
    reason: `${toolName} is blocked in Plan Mode. Stay read-only (inspect or search), ${planFileHint}, or call ${EXIT_PLAN_MODE} for user approval first.`,
  }
}
