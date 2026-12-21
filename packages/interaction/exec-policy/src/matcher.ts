/**
 * Pure command tokenization, glob matching, and layered rule evaluation.
 * @module @deepseek-ai/dsh-exec-policy/matcher
 */

import type { ExecPolicyRule, PolicyDecision, PolicyRuleScope } from './types.ts'

/** One scanned token: an operator token is a shell command boundary. */
interface ScannedToken {
  readonly value: string
  readonly operator: boolean
}

const COMMAND_ARG_KEYS: readonly string[] = ['command', 'cmd', 'script']
const PATH_ARG_KEYS: readonly string[] = ['path', 'filePath', 'Path', 'targetPath']
const NETWORK_ARG_KEYS: readonly string[] = ['url', 'urls', 'host', 'hosts', 'endpoint', 'endpoints']
const NETWORK_COMMANDS: ReadonlySet<string> = new Set([
  'curl', 'wget', 'ssh', 'scp', 'ping', 'nslookup', 'telnet', 'nc', 'iwr', 'irm',
  'invoke-webrequest', 'invoke-restmethod',
])

/** Scan a shell command into string tokens and boundary operators. */
function scanCommand(command: string): ScannedToken[] {
  const tokens: ScannedToken[] = []
  let current = ''
  let started = false
  let quote: "'" | '"' | null = null

  const flush = (): void => {
    if (!started) return
    tokens.push({ value: current, operator: false })
    current = ''
    started = false
  }
  const pushOperator = (value: string): void => {
    flush()
    tokens.push({ value, operator: true })
  }
  const append = (value: string): void => {
    current += value
    started = true
  }

  for (let index = 0; index < command.length; index += 1) {
    const ch = command.charAt(index)
    if (quote === "'") {
      if (ch === "'") quote = null
      else append(ch)
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
        continue
      }
      if (ch === '\\') {
        const next = command.charAt(index + 1)
        if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
          append(next)
          index += 1
        } else {
          append('\\')
        }
        continue
      }
      if ((ch === '$' && command.charAt(index + 1) === '(') || ch === '`') {
        quote = null
        if (ch === '`') {
          pushOperator('`')
        } else {
          pushOperator('$(')
          index += 1
        }
        continue
      }
      append(ch)
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      flush()
      continue
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && command.charAt(index + 1) === '\n') index += 1
      pushOperator('\n')
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (ch === '\\') {
      const next = command.charAt(index + 1)
      if (next === '') {
        append('\\')
      } else {
        append(next)
        index += 1
      }
      continue
    }
    if (ch === '&') {
      if (command.charAt(index + 1) === '&') {
        pushOperator('&&')
        index += 1
      } else {
        pushOperator('&')
      }
      continue
    }
    if (ch === '|') {
      if (command.charAt(index + 1) === '|') {
        pushOperator('||')
        index += 1
      } else {
        pushOperator('|')
      }
      continue
    }
    if (ch === ';') {
      pushOperator(';')
      continue
    }
    if (ch === '`') {
      pushOperator('`')
      continue
    }
    if ((ch === '$' || ch === '<' || ch === '>') && command.charAt(index + 1) === '(') {
      pushOperator(`${ch}(`)
      index += 1
      continue
    }
    if (ch === '(' || ch === ')') {
      pushOperator(ch)
      continue
    }
    append(ch)
  }
  flush()
  return tokens
}

/**
 * Tokenize a shell command, preserving quoted text and emitting shell chain, pipe,
 * substitution, and separator operators as standalone tokens.
 * @param command - shell command text.
 * @returns tokens; quoting markers are removed and operators remain as their own entries.
 */
export function tokenizeCommand(command: string): string[] {
  return scanCommand(command).map(token => token.value)
}

/**
 * Split a shell command into sub-command token lists at `&&`, `||`, `;`, `|`,
 * `&`, newlines, backticks, and command/process substitution boundaries.
 * @param command - shell command text.
 * @returns non-empty sub-command token lists in source order.
 */
export function splitCommandChain(command: string): string[][] {
  const segments: string[][] = []
  let current: string[] = []
  for (const token of scanCommand(command)) {
    if (token.operator) {
      if (current.length > 0) {
        segments.push(current)
        current = []
      }
      continue
    }
    current.push(token.value)
  }
  if (current.length > 0 && !(current.length === 1 && current[0] === '')) segments.push(current)
  return segments
}

/** Escape one literal character for use inside a regular expression. */
function escapeRegexChar(ch: string): string {
  return '\\^$.*+?()[]{}|'.includes(ch) ? `\\${ch}` : ch
}

/**
 * Match a normalized slash glob supporting `*`, `**`, and `?`.
 * `*` and `?` do not cross `/`; `**` crosses separators, and `** /` matches zero
 * or more leading directories. Backslashes normalize to `/`.
 * @param pattern - glob pattern.
 * @param value - candidate path or host string.
 * @returns whether the complete value matches the pattern.
 */
export function matchGlob(pattern: string, value: string): boolean {
  const normalizedPattern = pattern.replace(/\\/g, '/')
  const normalizedValue = value.replace(/\\/g, '/')
  let regex = '^'
  for (let index = 0; index < normalizedPattern.length; index += 1) {
    const ch = normalizedPattern.charAt(index)
    if (ch === '*') {
      if (normalizedPattern.charAt(index + 1) === '*') {
        if (normalizedPattern.charAt(index + 2) === '/') {
          regex += '(?:.*/)?'
          index += 2
        } else {
          regex += '.*'
          index += 1
        }
      } else {
        regex += '[^/]*'
      }
      continue
    }
    if (ch === '?') {
      regex += '[^/]'
      continue
    }
    regex += escapeRegexChar(ch)
  }
  regex += '$'
  return new RegExp(regex, 'u').test(normalizedValue)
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

/** Extract shell command strings from common command argument fields. */
function extractCommandStrings(args: Record<string, unknown>): string[] {
  const commands: string[] = []
  for (const key of COMMAND_ARG_KEYS) {
    const value = args[key]
    if (typeof value === 'string') commands.push(value)
  }
  return commands
}

/** Extract path strings from common path argument fields. */
function extractPathStrings(args: Record<string, unknown>): string[] {
  const paths: string[] = []
  for (const key of PATH_ARG_KEYS) collectStrings(args[key], paths)
  return paths
}

/** Whether a rule's optional tool filter admits the called tool. */
function toolMatches(ruleTool: string | undefined, toolName: string): boolean {
  return ruleTool === undefined || ruleTool === '*' || ruleTool === toolName
}

/** Whether a token list begins with the exact prefix tokens. */
function tokensStartWith(tokens: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length === 0 || tokens.length < prefix.length) return false
  for (let index = 0; index < prefix.length; index += 1) {
    if (tokens[index] !== prefix[index]) return false
  }
  return true
}

/** Match a `command-prefix` rule against command arguments. */
function matchesCommandPrefix(rule: ExecPolicyRule, args: Record<string, unknown>): boolean {
  const prefix = rule.prefix
  if (prefix === undefined || prefix.length === 0) return false
  const commands = extractCommandStrings(args)
  if (commands.length === 0) return false

  if (rule.decision === 'allow') {
    let segmentCount = 0
    for (const command of commands) {
      for (const segment of splitCommandChain(command)) {
        segmentCount += 1
        if (!tokensStartWith(segment, prefix)) return false
      }
    }
    return segmentCount > 0
  }

  for (const command of commands) {
    for (const segment of splitCommandChain(command)) {
      if (tokensStartWith(segment, prefix)) return true
    }
  }
  return false
}

/** Normalize a URL, host, or host:port candidate to a lowercase hostname. */
function hostOf(candidate: string): string | undefined {
  const trimmed = candidate.trim()
  if (trimmed === '') return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.hostname !== '') return parsed.hostname.replaceAll('[', '').replaceAll(']', '').toLowerCase()
  } catch (error) {
    void error
  }
  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const afterUser = withoutScheme.includes('@') ? withoutScheme.slice(withoutScheme.lastIndexOf('@') + 1) : withoutScheme
  const hostPort = afterUser.split(/[/?#]/)[0] ?? ''
  if (hostPort === '') return undefined
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']')
    return end > 0 ? hostPort.slice(1, end).toLowerCase() : undefined
  }
  const colon = hostPort.indexOf(':')
  const host = colon === -1 ? hostPort : hostPort.slice(0, colon)
  return host === '' ? undefined : host.toLowerCase()
}

/** Collect raw URL strings occurring in text. */
function collectUrls(text: string, output: string[]): void {
  const matches = text.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/gi)
  if (matches !== null) output.push(...matches)
}

/** Extract hostname candidates from network argument fields and shell commands. */
function extractNetworkHosts(args: Record<string, unknown>, commands: readonly string[]): string[] {
  const raw: string[] = []
  for (const key of NETWORK_ARG_KEYS) collectStrings(args[key], raw)
  for (const value of Object.values(args)) {
    if (typeof value === 'string') {
      collectUrls(value, raw)
    } else {
      const strings: string[] = []
      collectStrings(value, strings)
      for (const text of strings) collectUrls(text, raw)
    }
  }
  for (const command of commands) {
    collectUrls(command, raw)
    for (const tokens of splitCommandChain(command)) {
      const commandIndex = tokens.findIndex(token => NETWORK_COMMANDS.has(token.toLowerCase()))
      if (commandIndex === -1) continue
      for (const token of tokens.slice(commandIndex + 1)) {
        if (!token.startsWith('-')) raw.push(token)
      }
    }
  }
  const hosts: string[] = []
  for (const candidate of raw) {
    const host = hostOf(candidate)
    if (host !== undefined) hosts.push(host)
  }
  return hosts
}

/** Match a `path-glob` rule against path arguments. */
function matchesPathGlob(rule: ExecPolicyRule, args: Record<string, unknown>): boolean {
  const pattern = rule.pattern
  if (pattern === undefined || pattern.length === 0) return false
  return extractPathStrings(args).some(path => matchGlob(pattern, path))
}

/** Match a `network-host` rule against extracted hosts. */
function matchesNetworkHost(rule: ExecPolicyRule, args: Record<string, unknown>): boolean {
  const pattern = rule.pattern
  if (pattern === undefined || pattern.length === 0) return false
  const normalizedPattern = pattern.toLowerCase()
  const hosts = extractNetworkHosts(args, extractCommandStrings(args))
  return hosts.some(host => matchGlob(normalizedPattern, host))
}

/** Match one rule against a tool call. */
function matchesRule(rule: ExecPolicyRule, input: { toolName: string; args: Record<string, unknown> }): boolean {
  if (!toolMatches(rule.tool, input.toolName)) return false
  switch (rule.kind) {
    case 'command-prefix':
      return matchesCommandPrefix(rule, input.args)
    case 'tool-pattern': {
      const pattern = rule.pattern
      if (pattern === undefined || pattern.length === 0) return false
      return matchGlob(pattern, input.toolName)
    }
    case 'path-glob':
      return matchesPathGlob(rule, input.args)
    case 'network-host':
      return matchesNetworkHost(rule, input.args)
    /* v8 ignore next 2 -- PolicyRuleKind is a closed union */
    default:
      return assertNeverRuleKind(rule.kind)
  }
}

/** Closed-union exhaustiveness helper for rule kinds. */
function assertNeverRuleKind(value: never): never {
  throw new Error(`exec-policy: unexpected rule kind ${JSON.stringify(value)}`)
}

const SCOPE_RANK: Readonly<Record<PolicyRuleScope, number>> = {
  session: 0,
  project: 1,
  global: 2,
}

/** Pick the rule with the lowest comparator result, preserving source order for ties. */
function pickBest(
  rules: readonly ExecPolicyRule[],
  compare: (left: ExecPolicyRule, right: ExecPolicyRule) => number,
): ExecPolicyRule | undefined {
  let best: ExecPolicyRule | undefined
  for (const rule of rules) {
    if (best === undefined || compare(rule, best) < 0) best = rule
  }
  return best
}

/** Compare scope precedence for deny rules. */
function compareDenyRules(left: ExecPolicyRule, right: ExecPolicyRule): number {
  return SCOPE_RANK[left.scope] - SCOPE_RANK[right.scope]
}

/** Compare scope precedence, then ask over allow, for non-deny rules. */
function compareNonDenyRules(left: ExecPolicyRule, right: ExecPolicyRule): number {
  const scopeDelta = SCOPE_RANK[left.scope] - SCOPE_RANK[right.scope]
  if (scopeDelta !== 0) return scopeDelta
  if (left.decision === right.decision) return 0
  return left.decision === 'ask' ? -1 : 1
}

/**
 * Evaluate layered rules for one tool call. Explicit `deny` always wins over
 * `allow`; otherwise `session` > `project` > `global`, with `ask` outranking
 * `allow` in the same scope. No matching rule yields `ask`.
 * @param rules - candidate rules from all layers.
 * @param input - called tool name and parsed arguments.
 * @returns the winning decision and matching rule when one applied.
 */
export function evaluateRules(
  rules: readonly ExecPolicyRule[],
  input: { toolName: string; args: Record<string, unknown> },
): { decision: PolicyDecision; matchedRule?: ExecPolicyRule } {
  const matching: ExecPolicyRule[] = []
  for (const rule of rules) {
    if (matchesRule(rule, input)) matching.push(rule)
  }
  if (matching.length === 0) return { decision: 'ask' }

  const denied = pickBest(matching.filter(rule => rule.decision === 'deny'), compareDenyRules)
  if (denied !== undefined) return { decision: 'deny', matchedRule: denied }

  const winner = pickBest(matching.filter(rule => rule.decision !== 'deny'), compareNonDenyRules)
  /* v8 ignore next -- matching is nonempty and contains no deny rule, so a winner exists */
  if (winner === undefined) return { decision: 'ask' }
  return { decision: winner.decision, matchedRule: winner }
}
