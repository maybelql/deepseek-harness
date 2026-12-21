/**
 * Deterministic built-in Guardian risk heuristics plus an optional async evaluator seam.
 * @module @deepseek-ai/dsh-exec-policy/guardian
 */

import { splitCommandChain } from './matcher.ts'
import type { GuardianRiskLevel } from './types.ts'

/** Input handed to the risk analyzer and custom evaluator. */
export interface GuardianAssessmentInput {
  /** Tool name being called. */
  readonly toolName: string
  /** Parsed tool arguments. */
  readonly args: Record<string, unknown>
}

/** Risk classification and human-readable explanation for one tool call. */
export interface GuardianRiskAssessment {
  /** Assessed risk level. */
  readonly riskLevel: GuardianRiskLevel
  /** Explanation of the classification. */
  readonly rationale: string
  /** Short human-readable call summary. */
  readonly summary: string
}

/**
 * Optional async evaluator replacing the built-in heuristics, for example an LLM-backed reviewer.
 * @param input - tool name and parsed arguments to assess.
 * @returns the risk assessment.
 */
export type GuardianEvaluator = (input: GuardianAssessmentInput) => GuardianRiskAssessment | Promise<GuardianRiskAssessment>

const COMMAND_ARG_KEYS: readonly string[] = ['command', 'cmd', 'script']
const PATH_ARG_KEYS: readonly string[] = ['path', 'filePath', 'Path', 'targetPath', 'file_path', 'filepath']

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read', 'read_file', 'read_image', 'list_dir', 'list_files', 'ls', 'grep', 'glob', 'search', 'find', 'stat',
])
const EDIT_TOOLS: ReadonlySet<string> = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'apply_patch', 'str_replace_editor',
  'create_file', 'delete_file', 'move_file', 'copy_file', 'mkdir', 'patch',
])
const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  'ls', 'dir', 'pwd', 'echo', 'cat', 'head', 'tail', 'wc', 'which', 'where', 'whoami', 'hostname', 'type', 'stat', 'file',
])
const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame',
])
const PRIVILEGE_WRAPPERS: ReadonlySet<string> = new Set(['sudo', 'doas', 'command', 'env'])
const SHELL_COMMANDS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd'])
const SYSTEM_ROOT_DIRS: readonly string[] = [
  '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/var', '/dev', '/proc', '/sys', '/root', '/opt', '/home',
]
const SYSTEM_PACKAGE_MANAGERS: ReadonlySet<string> = new Set([
  'apt', 'apt-get', 'dnf', 'yum', 'pacman', 'brew', 'choco', 'winget', 'scoop',
])

const RISK_RANK: Readonly<Record<GuardianRiskLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
}

/**
 * Compare a risk level against the configured auto-allow ceiling.
 * @param riskLevel - assessed risk level.
 * @param limit - highest auto-allowable risk level.
 * @returns whether the Guardian may auto-allow the assessment.
 */
export function isRiskWithinLimit(riskLevel: GuardianRiskLevel, limit: 'low' | 'medium'): boolean {
  return RISK_RANK[riskLevel] <= RISK_RANK[limit]
}

/** Collect string values recursively from a JSON-like argument value. */
function collectStrings(value: unknown, output: string[]): void {
  if (typeof value === 'string') {
    output.push(value)
    return
  }
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value
    for (const item of items) collectStrings(item, output)
  }
}

/** Extract shell command strings from command argument fields. */
function extractCommandStrings(args: Record<string, unknown>): string[] {
  const commands: string[] = []
  for (const key of COMMAND_ARG_KEYS) {
    const value = args[key]
    if (typeof value === 'string') commands.push(value)
  }
  return commands
}

/** Extract path strings from path argument fields. */
function extractPathStrings(args: Record<string, unknown>): string[] {
  const paths: string[] = []
  for (const key of PATH_ARG_KEYS) collectStrings(args[key], paths)
  return paths
}

/** Index of the effective command token after privilege wrappers, or `-1`. */
function commandIndex(tokens: readonly string[]): number {
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    if (token === undefined) return -1
    if (PRIVILEGE_WRAPPERS.has(token.toLowerCase())) {
      index += 1
      continue
    }
    return index
  }
  return -1
}

/** Effective command name in lowercase without `.exe`. */
function commandName(tokens: readonly string[]): string | undefined {
  const index = commandIndex(tokens)
  if (index === -1) return undefined
  const token = tokens[index]
  if (token === undefined) return undefined
  return token.toLowerCase().replace(/\.exe$/, '')
}

/** Split a shell command string into nested sub-command strings for `bash -c` and `eval` wrappers. */
function nestedCommandStrings(tokens: readonly string[]): string[] {
  const index = commandIndex(tokens)
  if (index === -1) return []
  const name = commandName(tokens)
  if (name === undefined) return []
  if (SHELL_COMMANDS.has(name)) {
    const args = tokens.slice(index + 1)
    for (let offset = 0; offset < args.length; offset += 1) {
      const token = args[offset]
      if (token === undefined) continue
      const lower = token.toLowerCase()
      if (lower === '-c' || lower === '/c' || lower === '-command' || lower === '-cmd') {
        const payload = args[offset + 1]
        return payload === undefined ? [] : [payload]
      }
    }
    return []
  }
  if (name === 'eval') {
    const payload = tokens.slice(index + 1).join(' ')
    return payload === '' ? [] : [payload]
  }
  return []
}

/** Collect all token segments, including nested `sh -c` and `eval` payloads, with bounded depth. */
function collectCommandSegments(commands: readonly string[]): string[][] {
  const segments: string[][] = []
  const queue = [...commands]
  let remaining = 32
  while (queue.length > 0 && remaining > 0) {
    remaining -= 1
    const command = queue.shift()
    if (command === undefined) break
    for (const tokens of splitCommandChain(command)) {
      segments.push(tokens)
      for (const nested of nestedCommandStrings(tokens)) queue.push(nested)
    }
  }
  return segments
}

/** Whether a target token names a system or drive root. */
function isSystemRootTarget(token: string): boolean {
  let normalized = token.trim().replace(/\\/g, '/').toLowerCase()
  if (/^\/+$/.test(normalized)) return true
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, '')
  if (
    normalized === '/' || normalized === '/*' || normalized === '~' || normalized === '~/*'
    || normalized === '$home' || normalized === '$home/*' || normalized === '${home}' || normalized === '${home}/*'
  ) return true
  if (/^[a-z]:\/?$/.test(normalized) || /^[a-z]:\/\*$/.test(normalized)) return true
  if (
    normalized === 'c:/windows' || normalized === 'c:/windows/*'
    || normalized === 'c:/program files' || normalized === 'c:/program files/*'
  ) return true
  return SYSTEM_ROOT_DIRS.some(root => normalized === root || normalized === `${root}/*`)
}

/** Whether an `rm` option requests recursive deletion. */
function isRmRecursive(token: string): boolean {
  if (token === '--recursive') return true
  return /^-[a-z]*r[a-z]*$/i.test(token)
}

/** Whether a token is a cmd.exe-style flag such as `/s` or `/q`. */
function isWindowsFlag(token: string): boolean {
  return token.startsWith('-') || /^\/[a-z?]$/i.test(token)
}

/** Detect deletion of a system or drive root across command segments. */
function detectRootDeletion(segments: readonly (readonly string[])[]): string | undefined {
  for (const tokens of segments) {
    const index = commandIndex(tokens)
    if (index === -1) continue
    const name = commandName(tokens)
    if (name === undefined) continue
    const args = tokens.slice(index + 1)
    if (name === 'rm') {
      const recursive = args.some(isRmRecursive)
      const targets = args.filter(token => !token.startsWith('-'))
      if (recursive && targets.some(isSystemRootTarget)) return 'recursively deletes a system or drive root path'
      continue
    }
    if (name === 'remove-item' || name === 'ri' || name === 'del' || name === 'erase' || name === 'rmdir' || name === 'rd') {
      const recursive = args.some((token) => {
        const lower = token.toLowerCase()
        return lower === '-recurse' || lower === '-r' || lower === '/s'
      })
      const targets = args.filter(token => !isWindowsFlag(token))
      if (recursive && targets.some(isSystemRootTarget)) return 'recursively deletes a system or drive root path'
    }
  }
  return undefined
}

/** Detect credential-file access in paths or command strings. */
function detectCredentialAccess(paths: readonly string[], commands: readonly string[]): string | undefined {
  for (const value of [...paths, ...commands]) {
    const lower = value.toLowerCase()
    for (const needle of ['.ssh', '.aws', '.credentials']) {
      if (lower.includes(needle)) return `accesses credential material under ${needle}`
    }
  }
  return undefined
}

/** Detect disk formatting commands. */
function detectFormatOrDisk(segments: readonly (readonly string[])[]): string | undefined {
  for (const tokens of segments) {
    const name = commandName(tokens)
    if (name === undefined) continue
    if (name === 'format' || name === 'format.com' || name === 'diskpart' || name === 'mkfs' || name.startsWith('mkfs.')) {
      return `runs the disk formatting or partitioning command "${name}"`
    }
  }
  return undefined
}

/** Detect remote script execution that bypasses a plain download pipe. */
function detectCriticalRemoteExecution(lowerCommand: string): string | undefined {
  const remoteFetch = /\b(?:curl|wget|invoke-webrequest|iwr|irm|invoke-restmethod|downloadstring|webclient)\b/i
  if (/(?:<|>)\s*\((?:[^)]*\s)?(?:curl|wget)\b/i.test(lowerCommand)) {
    return 'executes a remote script through process substitution'
  }
  if (/\b(?:eval|iex|invoke-expression|source)\b[\s\S]*?\$\((?:[^)]*\s)?(?:curl|wget)\b/i.test(lowerCommand)) {
    return 'evaluates a remote script through command substitution'
  }
  if (/\b(?:eval|iex|invoke-expression)\b/.test(lowerCommand) && remoteFetch.test(lowerCommand)) {
    if (!/\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:iex|invoke-expression)\b/i.test(lowerCommand)) {
      return 'evaluates a remote expression or script'
    }
  }
  if (/\b(?:powershell|pwsh)\b[^\n]*\s-(?:enc|encodedcommand|e)\b/i.test(lowerCommand)) {
    return 'runs an encoded PowerShell command'
  }
  return undefined
}

/** Detect remote script pipes into a shell or expression evaluator. */
function detectRemotePipe(lowerCommand: string): string | undefined {
  if (/\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:\S*\/)?(?:sh|bash|zsh|pwsh|powershell)\b/i.test(lowerCommand)) {
    return 'pipes a remote download into a shell'
  }
  if (/\b(?:curl|wget|invoke-webrequest|iwr|irm|invoke-restmethod)\b[^\n]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:iex|invoke-expression)\b/i.test(lowerCommand)) {
    return 'pipes a remote download into an expression evaluator'
  }
  return undefined
}

/** Detect high-risk shell operations other than root deletion. */
function detectHighRiskCommand(segments: readonly (readonly string[])[], lowerCommand: string): string | undefined {
  for (const tokens of segments) {
    const index = commandIndex(tokens)
    if (index === -1) continue
    const name = commandName(tokens)
    if (name === undefined) continue
    const args = tokens.slice(index + 1)
    const lowerArgs = args.map(token => token.toLowerCase())

    if (name === 'rm' && args.some(isRmRecursive)) return 'runs a recursive delete'
    if (name === 'remove-item' || name === 'ri' || name === 'del' || name === 'erase' || name === 'rmdir' || name === 'rd') {
      if (lowerArgs.some(token => token === '-recurse' || token === '-r' || token === '/s')) {
        return 'runs a recursive delete'
      }
    }
    if (name === 'git') {
      if (lowerArgs.includes('push') && lowerArgs.some((token) => {
        return token === '--force' || token === '--force-with-lease' || token.startsWith('--force-with-lease=')
          || token === '-f' || /^-[a-z]*f[a-z]*$/.test(token) || (token.startsWith('+') && token.length > 1)
      })) return 'force-pushes git history'
      if (lowerArgs.includes('reset') && lowerArgs.includes('--hard')) return 'hard-resets the git working tree'
    }
    if (name === 'chmod' || name === 'chown' || name === 'chgrp') return `changes permissions or ownership with "${name}"`
    if ((name === 'npm' || name === 'pnpm') && (lowerArgs.includes('-g') || lowerArgs.includes('--global') || lowerArgs.includes('--location=global'))) {
      return 'installs packages globally'
    }
    if (name === 'yarn' && lowerArgs[0] === 'global') return 'installs packages globally'
    if (SYSTEM_PACKAGE_MANAGERS.has(name) && (lowerArgs.includes('install') || lowerArgs.includes('add') || lowerArgs.includes('-s'))) {
      return 'installs system packages'
    }
  }
  return detectRemotePipe(lowerCommand)
}

/** Whether a command segment is a read-only git inspection or benign reader. */
function isReadOnlyCommand(name: string, lowerArgs: readonly string[]): boolean {
  if (READ_ONLY_COMMANDS.has(name)) return true
  if (name === 'git') {
    const subcommand = lowerArgs[0]
    return subcommand !== undefined && SAFE_GIT_SUBCOMMANDS.has(subcommand)
  }
  return false
}

/** Whether a command segment runs unit tests. */
function isUnitTestCommand(name: string, lowerArgs: readonly string[]): boolean {
  if (name === 'vitest' || name === 'pytest') return true
  if (name === 'npx' && lowerArgs[0] === 'vitest') return true
  if (name === 'pnpm') {
    return lowerArgs[0] === 'test'
      || (lowerArgs[0] === 'run' && lowerArgs[1] === 'test')
      || lowerArgs[0] === 'vitest'
      || (lowerArgs[0] === 'exec' && lowerArgs[1] === 'vitest')
  }
  if (name === 'npm') {
    return lowerArgs[0] === 'test'
      || (lowerArgs[0] === 'run' && lowerArgs[1] === 'test')
      || (lowerArgs[0] === 'exec' && lowerArgs[1] === 'vitest')
  }
  if (name === 'yarn') return lowerArgs[0] === 'test' || lowerArgs[0] === 'vitest'
  return false
}

/** Classify one command segment as low or medium risk. */
function classifyCommandSegment(tokens: readonly string[]): { riskLevel: 'low' | 'medium'; rationale: string } {
  const name = commandName(tokens)
  if (name === undefined) {
    return { riskLevel: 'medium', rationale: 'The command is empty or could not be classified.' }
  }
  const index = commandIndex(tokens)
  const lowerArgs = tokens.slice(index + 1).map(token => token.toLowerCase())
  if (isReadOnlyCommand(name, lowerArgs)) {
    return { riskLevel: 'low', rationale: `Command "${name}" is a read-only inspection or reader.` }
  }
  if (isUnitTestCommand(name, lowerArgs)) {
    return { riskLevel: 'low', rationale: `Command "${name}" runs unit tests.` }
  }
  if (name === 'git' && lowerArgs[0] === 'commit') {
    return { riskLevel: 'medium', rationale: 'Command commits workspace changes.' }
  }
  if ((name === 'pnpm' || name === 'npm' || name === 'yarn') && lowerArgs.includes('build')) {
    return { riskLevel: 'medium', rationale: 'Command runs a workspace build.' }
  }
  if ((name === 'pnpm' || name === 'npm' || name === 'yarn')
    && (lowerArgs[0] === 'install' || lowerArgs[0] === 'i' || lowerArgs[0] === 'add' || lowerArgs[0] === 'ci')) {
    return { riskLevel: 'medium', rationale: 'Command installs workspace dependencies.' }
  }
  if (name === 'tsc' || (name === 'cargo' && lowerArgs[0] === 'build') || (name === 'go' && lowerArgs[0] === 'build')) {
    return { riskLevel: 'medium', rationale: 'Command builds the project.' }
  }
  if (EDIT_TOOLS.has(name)) {
    return { riskLevel: 'medium', rationale: `Command "${name}" edits workspace files.` }
  }
  return { riskLevel: 'medium', rationale: `Command "${name}" is treated as an ordinary workspace command requiring review.` }
}

/** Build a compact summary naming the tool and its command or path target. */
function buildSummary(toolName: string, commands: readonly string[], paths: readonly string[]): string {
  const detail = commands.length > 0 ? commands.join(' ; ') : paths[0]
  if (detail === undefined) return toolName
  const compact = detail.replace(/\s+/g, ' ').trim()
  if (compact === '') return toolName
  const truncated = compact.length > 120 ? `${compact.slice(0, 117)}...` : compact
  return `${toolName}: ${truncated}`
}

/** Build a risk assessment with the given level and rationale. */
function assessment(riskLevel: GuardianRiskLevel, rationale: string, summary: string): GuardianRiskAssessment {
  return { riskLevel, rationale, summary }
}

/**
 * Deterministically assess the risk of one tool call using built-in heuristics.
 * @param input - tool name and parsed arguments.
 * @returns risk level, rationale, and summary.
 */
export function assessToolRisk(input: GuardianAssessmentInput): GuardianRiskAssessment {
  const toolName = input.toolName
  const lowerTool = toolName.toLowerCase()
  const commands = extractCommandStrings(input.args)
  const paths = extractPathStrings(input.args)
  const summary = buildSummary(toolName, commands, paths)
  const segments = collectCommandSegments(commands)
  const lowerCommand = commands.join('\n').toLowerCase()

  const rootDeletion = detectRootDeletion(segments)
  if (rootDeletion !== undefined) return assessment('critical', `Command ${rootDeletion}.`, summary)
  const credential = detectCredentialAccess(paths, commands)
  if (credential !== undefined) return assessment('critical', `Tool call ${credential}.`, summary)

  if (commands.length > 0) {
    const formatOrDisk = detectFormatOrDisk(segments)
    if (formatOrDisk !== undefined) return assessment('critical', `Command ${formatOrDisk}.`, summary)
    const remoteExecution = detectCriticalRemoteExecution(lowerCommand)
    if (remoteExecution !== undefined) return assessment('critical', `Command ${remoteExecution}.`, summary)
    const highRisk = detectHighRiskCommand(segments, lowerCommand)
    if (highRisk !== undefined) return assessment('high', `Command ${highRisk}.`, summary)
  }

  if (commands.length === 0) {
    if (READ_ONLY_TOOLS.has(lowerTool)) {
      return assessment('low', `Tool "${toolName}" is read-only and does not modify the workspace or system.`, summary)
    }
    if (EDIT_TOOLS.has(lowerTool)) {
      return assessment('medium', `Tool "${toolName}" edits workspace files and requires ordinary review.`, summary)
    }
    return assessment('medium', `Tool "${toolName}" is not a recognized read-only tool and requires review.`, summary)
  }

  let highest: { riskLevel: 'low' | 'medium'; rationale: string } = {
    riskLevel: 'low',
    rationale: '',
  }
  let classified = false
  for (const segment of segments) {
    const current = classifyCommandSegment(segment)
    if (!classified || RISK_RANK[current.riskLevel] > RISK_RANK[highest.riskLevel]) {
      highest = current
      classified = true
    }
  }
  if (!classified) return assessment('medium', 'The command is empty and could not be classified.', summary)
  return assessment(highest.riskLevel, highest.rationale, summary)
}

/**
 * Assess one tool call with the optional custom evaluator, falling back to
 * {@link assessToolRisk} when no evaluator is supplied.
 * @param input - tool name and parsed arguments.
 * @param evaluator - optional async risk evaluator.
 * @returns the risk assessment.
 */
export async function evaluateWithGuardian(
  input: GuardianAssessmentInput,
  evaluator?: GuardianEvaluator,
): Promise<GuardianRiskAssessment> {
  if (evaluator === undefined) return assessToolRisk(input)
  return await evaluator(input)
}
