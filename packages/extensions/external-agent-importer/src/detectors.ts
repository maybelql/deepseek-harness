/**
 * Read-only detection of non-secret Claude Code and Codex configuration items.
 * Credential files are never opened, and secret-like MCP environment values and
 * bearer headers are redacted or omitted before they enter any returned value.
 * @module @deepseek-ai/dsh-external-agent-importer/detectors
 */

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import type {
  DetectedExternalItem,
  ExternalAgentSource,
  ExternalImportKind,
  ExternalImporterConfig,
  ExternalJsonValue,
} from './types.ts'

/** One parsed external rule ready for conversion into a DSH exec-policy entry. */
export interface DetectedRule {
  /** Stable item identifier shared with detection results. */
  id: string
  /** External agent that owns the rule. */
  source: ExternalAgentSource
  /** Display name shown in detection previews. */
  name: string
  /** Preview description. */
  description: string
  /** Absolute path of the file containing the rule. */
  sourcePath: string
  /** Allow or deny decision. */
  decision: 'allow' | 'deny'
  /** Command prefix tokens the policy matches. */
  pattern: readonly string[]
  /** Optional human-readable rationale. */
  justification?: string
  /** Deterministic identifier for the merged DSH exec-policy entry. */
  ruleId: string
}

/** One detected MCP server with a sanitized configuration body. */
export interface DetectedMcpServer {
  /** Stable item identifier shared with detection results. */
  id: string
  /** External agent that owns the server entry. */
  source: ExternalAgentSource
  /** Server name from the source configuration. */
  name: string
  /** Preview description without command arguments or environment values. */
  description: string
  /** Absolute path of the file containing the server entry. */
  sourcePath: string
  /** Configuration with secret-like values replaced or sensitive headers removed. */
  config: { readonly [key: string]: ExternalJsonValue }
  /** Whether any secret-like value was redacted or omitted. */
  redactedSecrets: boolean
}

/** Filter options accepted by {@link detectExternalItems}. */
export interface DetectExternalItemsOptions {
  /** Workspace root whose `CLAUDE.md` and `AGENTS.md` instructions are also scanned. */
  workspaceRoot?: string
  /** Sources to scan; omission scans both Claude Code and Codex. */
  sources?: readonly ExternalAgentSource[]
  /** Item kinds to return; omission returns every kind. */
  kinds?: readonly ExternalImportKind[]
}

const SECRET_KEY_PATTERN = /key|token|secret|password|auth/iu
const BEARER_VALUE_PATTERN = /^\s*(?:bearer|basic)\s+/iu
const SECRET_VALUE_PATTERN = /key|token|secret|password|auth/iu

function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function safeReadFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    // Unreadable external configuration is treated as absent so one missing file never hides other detections.
    void error
    return undefined
  }
}

function safeReaddir(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true }).sort((left, right) => compareCodePoints(left.name, right.name))
  } catch (error) {
    void error
    return []
  }
}

function shortHash(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 10)
}

function normalizePathForId(path: string): string {
  return path.replaceAll('\\', '/')
}

function slugify(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[-.]+|[-.]+$/gu, '')
    .slice(0, 64)
  return slug.length > 0 ? slug : 'item'
}

function makeItemId(source: ExternalAgentSource, kind: ExternalImportKind, key: string, sourcePath: string): string {
  return `${source}:${kind}:${slugify(key)}:${shortHash(`${normalizePathForId(sourcePath)}|${key}`)}`
}

function makeExecPolicyRuleId(source: ExternalAgentSource, decision: 'allow' | 'deny', pattern: readonly string[], raw: string): string {
  const base = pattern.length === 0 ? 'all' : pattern.join('-')
  return `imported-${source}-${decision}-${slugify(base)}-${shortHash(`${source}|${decision}|${raw}`)}`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonObject(path: string): Record<string, unknown> | undefined {
  const text = safeReadFile(path)
  if (text === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return isPlainRecord(parsed) ? parsed : undefined
  } catch (error) {
    void error
    return undefined
  }
}

function stripWrappingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1)
    }
  }
  return value
}

function parseSkillFrontmatter(content: string): { name?: string; description?: string } {
  const lines = content.replace(/^\uFEFF/u, '').split(/\r?\n/u)
  if (lines[0]?.trim() !== '---') return {}
  let name: string | undefined
  let description: string | undefined
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === undefined) break
    if (line.trim() === '---') break
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    const key = line.slice(0, separator).trim().toLowerCase()
    const value = stripWrappingQuotes(line.slice(separator + 1).trim())
    if (value.length === 0) continue
    if (key === 'name') name = value
    else if (key === 'description') description = value
  }
  return {
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
  }
}

function summarizeMarkdown(content: string, fallback: string): string {
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const cleaned = trimmed.replace(/^#+\s*/u, '')
    return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned
  }
  return fallback
}

function detectSkillItemsAt(
  source: ExternalAgentSource,
  skillsDir: string,
  maxDirectoryDepth: number,
): DetectedExternalItem[] {
  const items: DetectedExternalItem[] = []
  const walk = (directory: string, depth: number): void => {
    if (depth > maxDirectoryDepth) return
    for (const entry of safeReaddir(directory)) {
      if (!entry.isDirectory()) continue
      const child = join(directory, entry.name)
      const skillPath = join(child, 'SKILL.md')
      const content = safeReadFile(skillPath)
      if (content !== undefined) {
        const frontmatter = parseSkillFrontmatter(content)
        const name = frontmatter.name ?? entry.name
        items.push({
          id: makeItemId(source, 'skill', name, skillPath),
          source,
          kind: 'skill',
          name,
          description: frontmatter.description ?? '',
          sourcePath: skillPath,
        })
      }
      if (depth < maxDirectoryDepth) walk(child, depth + 1)
    }
  }
  walk(skillsDir, 1)
  return items
}

function detectInstructionItem(
  source: ExternalAgentSource,
  filePath: string,
  label: string,
): DetectedExternalItem | undefined {
  const content = safeReadFile(filePath)
  if (content === undefined) return undefined
  const name = filePath.replaceAll('\\', '/').split('/').at(-1) ?? filePath
  return {
    id: makeItemId(source, 'instruction', name, filePath),
    source,
    kind: 'instruction',
    name,
    description: summarizeMarkdown(content, `${label} instructions from ${filePath}`),
    sourcePath: filePath,
  }
}

function detectMemoryFile(source: ExternalAgentSource, filePath: string, name: string): DetectedExternalItem | undefined {
  const content = safeReadFile(filePath)
  if (content === undefined || content.trim().length === 0) return undefined
  return {
    id: makeItemId(source, 'memory', name, filePath),
    source,
    kind: 'memory',
    name,
    description: summarizeMarkdown(content, `${source === 'claude-code' ? 'Claude Code' : 'Codex'} memory ${name}`),
    sourcePath: filePath,
  }
}

function readPermissionList(permissions: Record<string, unknown>, key: 'allow' | 'deny'): string[] {
  const value = permissions[key]
  if (!Array.isArray(value)) return []
  const permissionsList: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed.length > 0) permissionsList.push(trimmed)
  }
  return permissionsList
}

function claudePermissionToPattern(permission: string): string[] {
  const trimmed = permission.trim()
  const match = /^Bash\(([\s\S]*)\)$/u.exec(trimmed)
  if (match === null) return [trimmed]
  const command = (match[1] ?? '').trim()
  if (command.length === 0) return []
  const pattern: string[] = []
  for (const token of command.split(/\s+/u)) {
    if (token.length === 0) continue
    if (token === '*') break
    if (token.endsWith('*')) {
      const base = token.slice(0, -1)
      if (base.length > 0) pattern.push(base)
      break
    }
    pattern.push(token)
  }
  return pattern
}

/**
 * Collect Claude Code permission rules in a form shared by detection and import.
 * @param claudeHome - Claude Code configuration directory.
 * @returns parsed allow and deny rules from `settings.json`.
 */
export function collectClaudeRuleDetails(claudeHome: string): DetectedRule[] {
  const settingsPath = join(claudeHome, 'settings.json')
  const settings = parseJsonObject(settingsPath)
  if (settings === undefined) return []
  const permissions = settings.permissions
  if (!isPlainRecord(permissions)) return []
  const rules: DetectedRule[] = []
  const seen = new Set<string>()
  for (const decision of ['allow', 'deny'] as const) {
    for (const permission of readPermissionList(permissions, decision)) {
      const pattern = claudePermissionToPattern(permission)
      const id = makeItemId('claude-code', 'rule', `${decision}:${permission}`, settingsPath)
      if (seen.has(id)) continue
      seen.add(id)
      const description = `Claude Code ${decision} permission: ${permission}`
      rules.push({
        id,
        source: 'claude-code',
        name: permission,
        description,
        sourcePath: settingsPath,
        decision,
        pattern,
        justification: description,
        ruleId: makeExecPolicyRuleId('claude-code', decision, pattern, `${decision}:${permission}`),
      })
    }
  }
  return rules
}

interface ParsedCodexRule {
  pattern: string[]
  decision: 'allow' | 'deny'
  justification?: string
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0
  let quote: '"' | "'" | undefined
  let escaped = false
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index]
    if (char === undefined) break
    if (escaped) {
      escaped = false
      continue
    }
    if (quote !== undefined) {
      if (char === '\\') {
        escaped = true
      } else if (char === quote) {
        quote = undefined
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
    } else if (char === '(') {
      depth += 1
    } else if (char === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function unescapeQuoted(value: string): string {
  return value.replace(/\\(["'\\])/gu, '$1')
}

function parseQuotedStrings(text: string): string[] {
  const values: string[] = []
  const pattern = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/gu
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const doubleQuoted = match[1]
    const singleQuoted = match[2]
    if (doubleQuoted !== undefined) values.push(unescapeQuoted(doubleQuoted))
    else if (singleQuoted !== undefined) values.push(unescapeQuoted(singleQuoted))
  }
  return values
}

function parseCodexRuleBody(body: string): ParsedCodexRule | undefined {
  const patternMatch = /pattern\s*=\s*\[([\s\S]*?)\]/u.exec(body)
  if (patternMatch === null) return undefined
  const decisionMatch = /decision\s*=\s*["'](allow|deny)["']/u.exec(body)
  if (decisionMatch === null) return undefined
  const decision = decisionMatch[1] === 'deny' ? 'deny' : 'allow'
  const pattern = parseQuotedStrings(patternMatch[1] ?? '')
  const justificationMatch = /justification\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/u.exec(body)
  let justification: string | undefined
  if (justificationMatch !== null) {
    const value = justificationMatch[1] ?? justificationMatch[2]
    if (value !== undefined) justification = unescapeQuoted(value)
  }
  return {
    pattern,
    decision,
    ...(justification === undefined ? {} : { justification }),
  }
}

function parseCodexRuleSource(text: string): ParsedCodexRule[] {
  const rules: ParsedCodexRule[] = []
  const matcher = /\bprefix_rule\s*\(/gu
  let match: RegExpExecArray | null
  while ((match = matcher.exec(text)) !== null) {
    const openIndex = match.index + match[0].lastIndexOf('(')
    const closeIndex = findMatchingParen(text, openIndex)
    if (closeIndex === -1) break
    const parsed = parseCodexRuleBody(text.slice(openIndex + 1, closeIndex))
    if (parsed !== undefined) rules.push(parsed)
    matcher.lastIndex = closeIndex + 1
  }
  return rules
}

/**
 * Collect Codex `prefix_rule(...)` declarations from `rules/*.rules`.
 * @param codexHome - Codex configuration directory.
 * @returns parsed allow and deny rules.
 */
export function collectCodexRuleDetails(codexHome: string): DetectedRule[] {
  const rulesDir = join(codexHome, 'rules')
  const details: DetectedRule[] = []
  for (const entry of safeReaddir(rulesDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.rules')) continue
    const filePath = join(rulesDir, entry.name)
    const text = safeReadFile(filePath)
    if (text === undefined) continue
    const parsedRules = parseCodexRuleSource(stripTextComments(text))
    parsedRules.forEach((parsed, index) => {
      const joined = parsed.pattern.join(' ')
      const name = joined.length > 0 ? joined : `prefix_rule_${index + 1}`
      const baseDescription = `Codex prefix rule (${parsed.decision}): ${name}`
      const description = parsed.justification === undefined ? baseDescription : `${baseDescription} — ${parsed.justification}`
      const raw = parsed.pattern.join('\u0000')
      const id = makeItemId('codex', 'rule', `${parsed.decision}:${raw}`, `${filePath}#${index}`)
      details.push({
        id,
        source: 'codex',
        name,
        description,
        sourcePath: filePath,
        decision: parsed.decision,
        pattern: parsed.pattern,
        ...(parsed.justification === undefined ? {} : { justification: parsed.justification }),
        ruleId: makeExecPolicyRuleId('codex', parsed.decision, parsed.pattern, raw),
      })
    })
  }
  return details
}

function isHeadersKey(key: string): boolean {
  return /(?:^|_)headers$/iu.test(key)
}

function isEnvKey(key: string): boolean {
  return key === 'env' || /(?:^|_)env$/iu.test(key)
}

function sanitizeMcpStringFromMap(key: string, value: string): { value: string; redacted: boolean } {
  if (SECRET_KEY_PATTERN.test(key) || BEARER_VALUE_PATTERN.test(value) || SECRET_VALUE_PATTERN.test(value)) {
    return { value: '', redacted: true }
  }
  return { value, redacted: false }
}

interface SanitizedRecord {
  object: { [key: string]: ExternalJsonValue }
  redacted: boolean
}

interface SanitizedValue {
  value: ExternalJsonValue
  redacted: boolean
}

function sanitizeEnvMap(raw: Record<string, unknown>): SanitizedRecord {
  let redacted = false
  const object: { [key: string]: ExternalJsonValue } = {}
  for (const [key, value] of Object.entries(raw)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      object[key] = ''
      redacted = true
      continue
    }
    if (typeof value === 'string') {
      const sanitized = sanitizeMcpStringFromMap(key, value)
      object[key] = sanitized.value
      if (sanitized.redacted) redacted = true
      continue
    }
    const sanitized = sanitizeMcpValue(value)
    object[key] = sanitized.value
    if (sanitized.redacted) redacted = true
  }
  return { object, redacted }
}

function sanitizeHeadersMap(raw: Record<string, unknown>): SanitizedRecord {
  let redacted = false
  const object: { [key: string]: ExternalJsonValue } = {}
  for (const [key, value] of Object.entries(raw)) {
    if (SECRET_KEY_PATTERN.test(key) || (typeof value === 'string' && (BEARER_VALUE_PATTERN.test(value) || SECRET_VALUE_PATTERN.test(value)))) {
      redacted = true
      continue
    }
    const sanitized = sanitizeMcpValue(value)
    object[key] = sanitized.value
    if (sanitized.redacted) redacted = true
  }
  return { object, redacted }
}

function sanitizeMcpRecord(raw: Record<string, unknown>): SanitizedRecord {
  let redacted = false
  const object: { [key: string]: ExternalJsonValue } = {}
  for (const [key, value] of Object.entries(raw)) {
    if (isHeadersKey(key) && isPlainRecord(value)) {
      const sanitized = sanitizeHeadersMap(value)
      object[key] = sanitized.object
      if (sanitized.redacted) redacted = true
      continue
    }
    if (isEnvKey(key) && isPlainRecord(value)) {
      const sanitized = sanitizeEnvMap(value)
      object[key] = sanitized.object
      if (sanitized.redacted) redacted = true
      continue
    }
    if (SECRET_KEY_PATTERN.test(key)) {
      object[key] = ''
      redacted = true
      continue
    }
    const sanitized = sanitizeMcpValue(value)
    object[key] = sanitized.value
    if (sanitized.redacted) redacted = true
  }
  return { object, redacted }
}

function sanitizeMcpValue(raw: unknown): SanitizedValue {
  if (raw === null || typeof raw === 'string' || typeof raw === 'boolean') {
    return { value: raw, redacted: false }
  }
  if (typeof raw === 'number') {
    return { value: Number.isFinite(raw) ? raw : null, redacted: false }
  }
  if (Array.isArray(raw)) {
    let redacted = false
    const values: ExternalJsonValue[] = []
    for (const item of raw) {
      const sanitized = sanitizeMcpValue(item)
      values.push(sanitized.value)
      if (sanitized.redacted) redacted = true
    }
    return { value: values, redacted }
  }
  if (isPlainRecord(raw)) {
    const sanitized = sanitizeMcpRecord(raw)
    return { value: sanitized.object, redacted: sanitized.redacted }
  }
  return { value: null, redacted: false }
}

function sanitizeMcpConfig(raw: Record<string, unknown>): { config: { readonly [key: string]: ExternalJsonValue }; redactedSecrets: boolean } {
  const sanitized = sanitizeMcpRecord(raw)
  return { config: sanitized.object, redactedSecrets: sanitized.redacted }
}

function describeClaudeMcpServer(name: string, rawConfig: Record<string, unknown>): string {
  const command = rawConfig.command
  if (typeof command === 'string' && command.length > 0) return `Claude Code MCP server: ${name} (${command})`
  return `Claude Code MCP server: ${name}`
}

/**
 * Collect sanitized MCP server entries from Claude Code `settings.json`.
 * @param claudeHome - Claude Code configuration directory.
 * @returns MCP server details with secret-like values redacted.
 */
export function collectClaudeMcpServers(claudeHome: string): DetectedMcpServer[] {
  const settingsPath = join(claudeHome, 'settings.json')
  const settings = parseJsonObject(settingsPath)
  if (settings === undefined) return []
  const rawServers = settings.mcpServers
  if (!isPlainRecord(rawServers)) return []
  const servers: DetectedMcpServer[] = []
  for (const [name, rawConfig] of Object.entries(rawServers).sort(([left], [right]) => compareCodePoints(left, right))) {
    if (!isPlainRecord(rawConfig)) continue
    const sanitized = sanitizeMcpConfig(rawConfig)
    servers.push({
      id: makeItemId('claude-code', 'mcp', name, settingsPath),
      source: 'claude-code',
      name,
      description: describeClaudeMcpServer(name, rawConfig),
      sourcePath: settingsPath,
      config: sanitized.config,
      redactedSecrets: sanitized.redactedSecrets,
    })
  }
  return servers
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | undefined
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (char === undefined) break
    if (escaped) {
      escaped = false
      continue
    }
    if (quote !== undefined) {
      if (quote === '"' && char === '\\') escaped = true
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") quote = char
    else if (char === '#') return line.slice(0, index)
  }
  return line
}

function stripTextComments(text: string): string {
  return text.split(/\r?\n/u).map(line => stripTomlComment(line)).join('\n')
}

function tomlValueBalanced(text: string): boolean {
  let depth = 0
  let quote: '"' | "'" | undefined
  let escaped = false
  for (const char of text) {
    if (escaped) {
      escaped = false
      continue
    }
    if (quote !== undefined) {
      if (quote === '"' && char === '\\') escaped = true
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") quote = char
    else if (char === '[' || char === '{') depth += 1
    else if (char === ']' || char === '}') depth -= 1
  }
  return quote === undefined && depth <= 0
}

function findTopLevelEquals(text: string): number {
  let depth = 0
  let quote: '"' | "'" | undefined
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === undefined) break
    if (escaped) {
      escaped = false
      continue
    }
    if (quote !== undefined) {
      if (quote === '"' && char === '\\') escaped = true
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") quote = char
    else if (char === '[' || char === '{') depth += 1
    else if (char === ']' || char === '}') depth -= 1
    else if (char === '=' && depth === 0) return index
  }
  return -1
}

function parseDottedKey(text: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let escaped = false
  for (const char of text.trim()) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (quote !== undefined) {
      if (quote === '"' && char === '\\') {
        escaped = true
      } else if (char === quote) {
        quote = undefined
      } else {
        current += char
      }
      continue
    }
    if (char === '"' || char === "'") quote = char
    else if (char === '.') {
      const segment = current.trim()
      if (segment.length > 0) segments.push(segment)
      current = ''
    } else {
      current += char
    }
  }
  const last = current.trim()
  if (last.length > 0) segments.push(last)
  return segments
}

function isSafeKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype'
}

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = []
  let current = ''
  let depth = 0
  let quote: '"' | "'" | undefined
  let escaped = false
  for (const char of text) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (quote !== undefined) {
      current += char
      if (quote === '"' && char === '\\') escaped = true
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === '[' || char === '{') depth += 1
    else if (char === ']' || char === '}') depth -= 1
    if (char === separator && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += char
    }
  }
  parts.push(current)
  return parts
}

function parseTomlQuotedString(text: string): { value: string; rest: string } | undefined {
  const quote = text[0]
  if (quote !== '"' && quote !== "'") return undefined
  if (quote === "'") {
    const end = text.indexOf("'", 1)
    if (end === -1) return undefined
    return { value: text.slice(1, end), rest: text.slice(end + 1) }
  }
  let value = ''
  let escaped = false
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index]
    if (char === undefined) break
    if (escaped) {
      if (char === 'n') value += '\n'
      else if (char === 't') value += '\t'
      else if (char === 'r') value += '\r'
      else if (char === 'u' && index + 4 < text.length) {
        const code = text.slice(index + 1, index + 5)
        if (/^[0-9a-fA-F]{4}$/u.test(code)) {
          value += String.fromCharCode(Number.parseInt(code, 16))
          index += 4
        } else {
          value += 'u'
        }
      } else value += char
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (char === quote) return { value, rest: text.slice(index + 1) }
    value += char
  }
  return undefined
}

function parseTomlValue(raw: string): unknown {
  const text = raw.trim()
  if (text.length === 0) return ''
  if (text.startsWith('"') || text.startsWith("'")) {
    const quoted = parseTomlQuotedString(text)
    return quoted === undefined ? '' : quoted.value
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitTopLevel(inner, ',')
      .map(part => part.trim())
      .filter(part => part.length > 0)
      .map(part => parseTomlValue(part))
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const object: Record<string, unknown> = {}
    const inner = text.slice(1, -1).trim()
    if (inner.length === 0) return object
    for (const part of splitTopLevel(inner, ',')) {
      const entry = part.trim()
      if (entry.length === 0) continue
      const equals = findTopLevelEquals(entry)
      if (equals <= 0) continue
      const keySegments = parseDottedKey(entry.slice(0, equals).trim())
      if (keySegments.length === 0 || keySegments.some(segment => !isSafeKey(segment))) continue
      setTomlPath(object, keySegments, parseTomlValue(entry.slice(equals + 1)))
    }
    return object
  }
  if (text === 'true') return true
  if (text === 'false') return false
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(text)) return Number(text)
  return text
}

function setTomlPath(root: Record<string, unknown>, path: readonly string[], value: unknown): void {
  if (path.length === 0 || path.some(segment => !isSafeKey(segment))) return
  let current = root
  for (let index = 0; index < path.length - 1; index += 1) {
    const segment = path[index]
    if (segment === undefined) return
    const existing = current[segment]
    if (isPlainRecord(existing)) {
      current = existing
      continue
    }
    const next: Record<string, unknown> = {}
    current[segment] = next
    current = next
  }
  const leaf = path[path.length - 1]
  if (leaf === undefined) return
  current[leaf] = value
}

function parseTomlSubset(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {}
  const lines = text.split(/\r?\n/u)
  let sectionPath: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    let line = stripTomlComment(lines[index] ?? '').trim()
    if (line.length === 0) continue
    while (!tomlValueBalanced(line) && index + 1 < lines.length) {
      index += 1
      line += `\n${stripTomlComment(lines[index] ?? '').trim()}`
    }
    if (line.startsWith('[[')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      const parsedPath = parseDottedKey(line.slice(1, -1))
      if (parsedPath.length === 0 || parsedPath.some(segment => !isSafeKey(segment))) continue
      sectionPath = parsedPath
      if (!isPlainRecord(getTomlPath(root, parsedPath))) setTomlPath(root, parsedPath, {})
      continue
    }
    const equals = findTopLevelEquals(line)
    if (equals <= 0) continue
    const keyPath = parseDottedKey(line.slice(0, equals))
    if (keyPath.length === 0 || keyPath.some(segment => !isSafeKey(segment))) continue
    setTomlPath(root, [...sectionPath, ...keyPath], parseTomlValue(line.slice(equals + 1)))
  }
  return root
}

function getTomlPath(root: Record<string, unknown>, path: readonly string[]): unknown {
  let current: unknown = root
  for (const segment of path) {
    if (!isPlainRecord(current)) return undefined
    current = current[segment]
  }
  return current
}

/**
 * Collect sanitized MCP server entries from Codex `config.toml` `[mcp_servers.*]` sections.
 * @param codexHome - Codex configuration directory.
 * @returns MCP server details with secret-like values redacted.
 */
export function collectCodexMcpServers(codexHome: string): DetectedMcpServer[] {
  const configPath = join(codexHome, 'config.toml')
  const text = safeReadFile(configPath)
  if (text === undefined) return []
  const root = parseTomlSubset(text)
  const rawServers = root.mcp_servers
  if (!isPlainRecord(rawServers)) return []
  const servers: DetectedMcpServer[] = []
  for (const [name, rawConfig] of Object.entries(rawServers).sort(([left], [right]) => compareCodePoints(left, right))) {
    if (!isPlainRecord(rawConfig)) continue
    const sanitized = sanitizeMcpConfig(rawConfig)
    const command = rawConfig.command
    const description = typeof command === 'string' && command.length > 0
      ? `Codex MCP server: ${name} (${command})`
      : `Codex MCP server: ${name}`
    servers.push({
      id: makeItemId('codex', 'mcp', name, configPath),
      source: 'codex',
      name,
      description,
      sourcePath: configPath,
      config: sanitized.config,
      redactedSecrets: sanitized.redactedSecrets,
    })
  }
  return servers
}

function ruleItem(details: DetectedRule): DetectedExternalItem {
  return {
    id: details.id,
    source: details.source,
    kind: 'rule',
    name: details.name,
    description: details.description,
    sourcePath: details.sourcePath,
  }
}

function mcpItem(details: DetectedMcpServer): DetectedExternalItem {
  return {
    id: details.id,
    source: details.source,
    kind: 'mcp',
    name: details.name,
    description: details.description,
    sourcePath: details.sourcePath,
    ...(details.redactedSecrets ? { redactedSecrets: true } : {}),
  }
}

/**
 * Detect non-secret Skills, permission rules, instructions, memories, and MCP
 * server entries in a Claude Code configuration tree.
 * @param claudeHome - Claude Code configuration directory, normally `~/.claude`.
 * @param workspaceRoot - Optional workspace whose root `CLAUDE.md` is scanned.
 * @returns detected items in skill, rule, instruction, memory, and MCP order.
 */
export function detectClaudeCodeItems(claudeHome: string, workspaceRoot?: string): DetectedExternalItem[] {
  const items: DetectedExternalItem[] = []
  items.push(...detectSkillItemsAt('claude-code', join(claudeHome, 'skills'), 1))
  items.push(...collectClaudeRuleDetails(claudeHome).map(ruleItem))

  const homeInstruction = detectInstructionItem('claude-code', join(claudeHome, 'CLAUDE.md'), 'Claude Code')
  if (homeInstruction !== undefined) items.push(homeInstruction)
  if (workspaceRoot !== undefined && workspaceRoot.length > 0) {
    const workspaceInstruction = detectInstructionItem('claude-code', join(workspaceRoot, 'CLAUDE.md'), 'Claude Code workspace')
    if (workspaceInstruction !== undefined) items.push(workspaceInstruction)
  }

  const projectsDir = join(claudeHome, 'projects')
  for (const project of safeReaddir(projectsDir)) {
    if (!project.isDirectory()) continue
    const memoryDir = join(projectsDir, project.name, 'memory')
    for (const file of safeReaddir(memoryDir)) {
      if (!file.isFile() || !file.name.toLowerCase().endsWith('.md')) continue
      const memoryPath = join(memoryDir, file.name)
      const item = detectMemoryFile('claude-code', memoryPath, file.name.slice(0, -3))
      if (item !== undefined) items.push(item)
    }
  }

  items.push(...collectClaudeMcpServers(claudeHome).map(mcpItem))
  return items
}

/**
 * Detect non-secret Skills, prefix rules, instructions, memories, and MCP server
 * entries in a Codex configuration tree.
 * @param codexHome - Codex configuration directory, normally `~/.codex`.
 * @param workspaceRoot - Optional workspace whose root `AGENTS.md` is scanned.
 * @returns detected items in skill, rule, instruction, memory, and MCP order.
 */
export function detectCodexItems(codexHome: string, workspaceRoot?: string): DetectedExternalItem[] {
  const items: DetectedExternalItem[] = []
  items.push(...detectSkillItemsAt('codex', join(codexHome, 'skills'), 2))
  items.push(...collectCodexRuleDetails(codexHome).map(ruleItem))

  const homeInstruction = detectInstructionItem('codex', join(codexHome, 'AGENTS.md'), 'Codex')
  if (homeInstruction !== undefined) items.push(homeInstruction)
  if (workspaceRoot !== undefined && workspaceRoot.length > 0) {
    const workspaceInstruction = detectInstructionItem('codex', join(workspaceRoot, 'AGENTS.md'), 'Codex workspace')
    if (workspaceInstruction !== undefined) items.push(workspaceInstruction)
  }

  const memoriesDir = join(codexHome, 'memories')
  for (const file of safeReaddir(memoriesDir)) {
    if (!file.isFile() || !file.name.toLowerCase().endsWith('.md')) continue
    const memoryPath = join(memoriesDir, file.name)
    const item = detectMemoryFile('codex', memoryPath, file.name.slice(0, -3))
    if (item !== undefined) items.push(item)
  }

  items.push(...collectCodexMcpServers(codexHome).map(mcpItem))
  return items
}

/**
 * Detect items from the configured external agents with optional source and kind filters.
 * @param config - Configuration roots to scan.
 * @param options - Optional workspace root and source or kind filters.
 * @returns detected items in source order.
 */
export function detectExternalItems(
  config: Pick<ExternalImporterConfig, 'claudeHome' | 'codexHome'>,
  options: DetectExternalItemsOptions = {},
): DetectedExternalItem[] {
  const sources = options.sources ?? ['claude-code', 'codex']
  const kinds = options.kinds
  const items: DetectedExternalItem[] = []
  if (sources.includes('claude-code')) items.push(...detectClaudeCodeItems(config.claudeHome, options.workspaceRoot))
  if (sources.includes('codex')) items.push(...detectCodexItems(config.codexHome, options.workspaceRoot))
  if (kinds === undefined) return items
  return items.filter(item => kinds.includes(item.kind))
}
