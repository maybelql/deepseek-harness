/** Readable Markdown memory store with YAML frontmatter and an atomically regenerated index. @module @deepseek-ai/dsh-memory/markdown-store */

import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { MemoryCitation, MemoryEntry, MemoryEntryType, MemoryScope, SaveMemoryEntryInput } from './types.ts'

/** Name of the generated index file inside each memory directory. */
export const MEMORY_INDEX_FILENAME = 'MEMORY.md'
/** Default maximum number of entries rendered into the generated index. */
export const DEFAULT_MAX_INDEX_ENTRIES = 100
/** Default maximum character count rendered into the generated index. */
export const DEFAULT_MAX_INDEX_CHARS = 8000
/** Accepted values of `MemoryEntryType`. */
export const MEMORY_ENTRY_TYPES: readonly MemoryEntryType[] = ['user', 'feedback', 'project', 'reference']

/** Optional index bounds applied when saving or deleting an entry. */
export interface MarkdownStoreOptions {
  /** Maximum entries rendered into the regenerated index. */
  maxIndexEntries?: number
  /** Maximum characters rendered into the regenerated index. */
  maxIndexChars?: number
}

/** Parsed frontmatter attributes and body of a Markdown memory file. */
export interface ParsedFrontmatter {
  /** Frontmatter key/value pairs; list values are string arrays. */
  attributes: Record<string, string | string[]>
  /** Markdown content following the closing frontmatter fence. */
  body: string
}

/** Whether a value is one of the accepted memory entry categories. */
export function isMemoryEntryType(value: string): value is MemoryEntryType {
  return (MEMORY_ENTRY_TYPES as readonly string[]).includes(value)
}

/** Whether a file-name slug is safe to use as a standalone Markdown file stem. */
const WINDOWS_RESERVED_SLUGS = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * Convert an entry id or name into a deterministic file-name slug.
 * @param value - Raw entry id or display name.
 * @returns A lowercase Unicode-aware slug safe for a Markdown file name.
 */
export function slugifyMemoryId(value: string): string {
  const slug = value
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  if (slug === '') return 'memory'
  return WINDOWS_RESERVED_SLUGS.test(slug) ? `${slug}-memory` : slug
}

/** Directory holding project-scoped memory entries for one workspace root. */
export function projectMemoryDir(workspaceRoot: string): string {
  return join(workspaceRoot, '.dsh', 'memory')
}

function formatFrontmatterScalar(value: string): string {
  const needsQuoting = value.length === 0
    || value !== value.trim()
    || /[\r\n\t]/.test(value)
    || /[:#[\]{},&*!|>'"%@`]/.test(value)
    || /^[-?]/.test(value)
    || /^(?:true|false|null|yes|no|on|off|~|-?\d+(?:\.\d+)?)$/i.test(value)
  return needsQuoting ? JSON.stringify(value) : value
}

function parseScalarText(raw: string): string {
  const value = raw.trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed === 'string') return parsed
    } catch (error: unknown) {
      // Fall through to the raw scalar when a hand-written file has invalid JSON-like quoting.
      void error
    }
    return value.slice(1, -1)
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  return value
}

function parseInlineList(raw: string): string[] {
  const inner = raw.slice(1, -1).trim()
  if (inner === '') return []
  const items: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let escaped = false
  for (const char of inner) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (quote === '"' && char === '\\') {
      current += char
      escaped = true
      continue
    }
    if (quote !== undefined) {
      current += char
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === ',') {
      items.push(parseScalarText(current))
      current = ''
      continue
    }
    current += char
  }
  if (current.trim() !== '') items.push(parseScalarText(current))
  return items
}

function parseFrontmatterScalar(raw: string): string | string[] {
  const value = raw.trim()
  if (value.startsWith('[') && value.endsWith(']')) return parseInlineList(value)
  return parseScalarText(value)
}

/**
 * Parse a Markdown file's leading YAML frontmatter block and body.
 * @param markdown - Complete Markdown file text.
 * @returns Parsed attributes and body; text without frontmatter yields empty attributes and the original body.
 */
export function parseFrontmatter(markdown: string): ParsedFrontmatter {
  const normalized = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown
  const lines = normalized.replace(/\r\n?/g, '\n').split('\n')
  if (lines[0] !== '---') return { attributes: {}, body: normalized }
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '---') {
      end = index
      break
    }
  }
  if (end === -1) return { attributes: {}, body: normalized }

  const attributes: Record<string, string | string[]> = {}
  let pendingListKey: string | undefined
  for (let index = 1; index < end; index += 1) {
    const line = lines[index] ?? ''
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('- ') && pendingListKey !== undefined) {
      const parsedItem = parseFrontmatterScalar(trimmed.slice(2))
      const item = typeof parsedItem === 'string' ? parsedItem : parsedItem.join(', ')
      const existing = attributes[pendingListKey]
      const list = Array.isArray(existing) ? existing : []
      list.push(item)
      attributes[pendingListKey] = list
      continue
    }
    const colon = trimmed.indexOf(':')
    if (colon === -1) {
      pendingListKey = undefined
      continue
    }
    const key = trimmed.slice(0, colon).trim()
    if (key === '') {
      pendingListKey = undefined
      continue
    }
    const rawValue = trimmed.slice(colon + 1).trim()
    if (rawValue === '') {
      attributes[key] = []
      pendingListKey = key
      continue
    }
    pendingListKey = undefined
    attributes[key] = parseFrontmatterScalar(rawValue)
  }

  let bodyLines = lines.slice(end + 1)
  if (bodyLines[0] === '') bodyLines = bodyLines.slice(1)
  let body = bodyLines.join('\n')
  if (body.endsWith('\n')) body = body.slice(0, -1)
  return { attributes, body }
}

/**
 * Serialize frontmatter attributes into a delimited YAML block.
 * @param attributes - Keys to serialize in insertion order; undefined values are skipped.
 * @returns A string beginning and ending with `---` fences.
 */
export function serializeFrontmatter(attributes: Readonly<Record<string, string | readonly string[] | undefined>>): string {
  const lines: string[] = ['---']
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) continue
    if (typeof value === 'string') {
      lines.push(`${key}: ${formatFrontmatterScalar(value)}`)
      continue
    }
    if (value.length === 0) {
      lines.push(`${key}: []`)
      continue
    }
    lines.push(`${key}:`)
    for (const item of value) lines.push(`  - ${formatFrontmatterScalar(item)}`)
  }
  lines.push('---')
  return lines.join('\n')
}

/**
 * Serialize one memory entry as a complete Markdown file.
 * @param entry - Entry fields to write into frontmatter and body.
 * @returns Frontmatter followed by a blank line and the entry content.
 */
export function serializeMemoryEntry(entry: MemoryEntry): string {
  const frontmatter = serializeFrontmatter({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    type: entry.type,
    scope: entry.scope,
    updatedAt: entry.updatedAt,
    ...(entry.sourceSessionId === undefined ? {} : { sourceSessionId: entry.sourceSessionId }),
    ...(entry.tags === undefined || entry.tags.length === 0 ? {} : { tags: entry.tags }),
  })
  const body = entry.content.endsWith('\n') ? entry.content : `${entry.content}\n`
  return `${frontmatter}\n\n${body}`
}

function frontmatterString(attributes: Readonly<Record<string, string | string[]>>, key: string): string | undefined {
  const value = attributes[key]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0]
  return undefined
}

/**
 * Parse one memory Markdown file into an entry.
 * @param markdown - Complete Markdown file text.
 * @param filePath - Absolute path recorded on the returned entry.
 * @param scope - Directory scope assigned to the returned entry.
 * @returns The parsed entry, or undefined when the file has no usable frontmatter identity.
 */
export function parseMemoryFile(markdown: string, filePath: string, scope: MemoryScope = 'global'): MemoryEntry | undefined {
  const { attributes, body } = parseFrontmatter(markdown)
  if (Object.keys(attributes).length === 0) return undefined
  const stem = basename(filePath).replace(/\.md$/i, '')
  const id = frontmatterString(attributes, 'id')?.trim() || stem
  const name = frontmatterString(attributes, 'name')?.trim() || id
  if (id === '' || name === '') return undefined
  const rawType = frontmatterString(attributes, 'type')?.trim() ?? 'project'
  const type: MemoryEntryType = isMemoryEntryType(rawType) ? rawType : 'project'
  const rawUpdatedAt = frontmatterString(attributes, 'updatedAt')?.trim()
  let updatedAt = rawUpdatedAt
  if (updatedAt === undefined || updatedAt === '') {
    try {
      updatedAt = statSync(filePath).mtime.toISOString()
    } catch (error: unknown) {
      // A parsed-in-memory document without an on-disk file uses the epoch as a deterministic fallback.
      void error
      updatedAt = new Date(0).toISOString()
    }
  }
  const sourceSessionId = frontmatterString(attributes, 'sourceSessionId')?.trim()
  const tagValue = attributes.tags
  const tags = Array.isArray(tagValue)
    ? tagValue.map(tag => tag.trim()).filter(tag => tag !== '')
    : typeof tagValue === 'string' && tagValue.trim() !== ''
      ? [tagValue.trim()]
      : []
  const entry: MemoryEntry = {
    id,
    name,
    description: frontmatterString(attributes, 'description') ?? '',
    type,
    scope,
    content: body,
    filePath,
    updatedAt,
    ...(sourceSessionId === undefined || sourceSessionId === '' ? {} : { sourceSessionId }),
    ...(tags.length === 0 ? {} : { tags }),
  }
  return entry
}

/** Parse a memory file; named alias for consumers that prefer entry-oriented naming. */
export const parseMemoryEntry = parseMemoryFile

/** Alias of {@link parseMemoryFile} for Markdown-oriented callers. */
export const parseMemoryMarkdown = parseMemoryFile

/** Alias of {@link serializeMemoryEntry} for Markdown-oriented callers. */
export const serializeMemoryMarkdown = serializeMemoryEntry

function isAbsentPathError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}

/**
 * Load every valid memory entry from one directory.
 * @param dir - Directory containing `<slug>.md` entry files.
 * @param scope - Scope assigned to every loaded entry.
 * @returns Entries sorted by most recent update, then identity.
 */
export function loadEntries(dir: string, scope: MemoryScope = 'global'): MemoryEntry[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error: unknown) {
    if (isAbsentPathError(error)) return []
    throw error
  }
  const entries: MemoryEntry[] = []
  for (const name of names.sort()) {
    if (!name.toLowerCase().endsWith('.md')) continue
    if (name.toLowerCase() === MEMORY_INDEX_FILENAME.toLowerCase()) continue
    const filePath = join(dir, name)
    try {
      if (!statSync(filePath).isFile()) continue
    } catch (error: unknown) {
      if (isAbsentPathError(error)) continue
      throw error
    }
    let text: string
    try {
      text = readFileSync(filePath, 'utf8')
    } catch (error: unknown) {
      if (isAbsentPathError(error)) continue
      throw error
    }
    const entry = parseMemoryFile(text, filePath, scope)
    if (entry !== undefined) entries.push(entry)
  }
  entries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
  return entries
}

function writeFileAtomicSync(filename: string, content: string): void {
  mkdirSync(dirname(filename), { recursive: true })
  const temp = `${filename}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameSync(temp, filename)
  } catch (error: unknown) {
    try {
      rmSync(temp, { force: true })
    } catch (cleanupError: unknown) {
      // The replacement failure stays authoritative; cleanup of its temporary sibling is best-effort.
      void cleanupError
    }
    throw error
  }
}

function sanitizeIndexText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * Render the `MEMORY.md` index lines for a set of entries.
 * @param entries - Entries to render in the given order.
 * @param maxEntries - Maximum entry lines retained.
 * @param maxChars - Maximum total characters retained.
 * @returns Newline-separated index lines without a trailing newline; empty when nothing fits.
 */
export function renderMemoryIndex(
  entries: readonly MemoryEntry[],
  maxEntries: number = DEFAULT_MAX_INDEX_ENTRIES,
  maxChars: number = DEFAULT_MAX_INDEX_CHARS,
): string {
  const entryLimit = Math.max(0, Math.floor(maxEntries))
  const charLimit = Math.max(0, Math.floor(maxChars))
  const lines: string[] = []
  for (const entry of entries.slice(0, entryLimit)) {
    const filename = basename(entry.filePath)
    const name = sanitizeIndexText(entry.name)
    const description = sanitizeIndexText(entry.description)
    const line = description === ''
      ? `- [${name}](${filename})`
      : `- [${name}](${filename}) — ${description}`
    const candidate = lines.length === 0 ? line : `${lines.join('\n')}\n${line}`
    if (candidate.length > charLimit) break
    lines.push(line)
  }
  return lines.join('\n')
}

function regenerateIndex(dir: string, scope: MemoryScope, options: MarkdownStoreOptions | undefined): void {
  const index = renderMemoryIndex(
    loadEntries(dir, scope),
    options?.maxIndexEntries ?? DEFAULT_MAX_INDEX_ENTRIES,
    options?.maxIndexChars ?? DEFAULT_MAX_INDEX_CHARS,
  )
  writeFileAtomicSync(join(dir, MEMORY_INDEX_FILENAME), index === '' ? '' : `${index}\n`)
}

/**
 * Create or update one entry and atomically regenerate the directory index.
 * @param dir - Memory directory receiving the entry file.
 * @param scope - Scope recorded on the entry and used for index regeneration.
 * @param input - Entry fields; omission of `id` updates or creates the slug derived from `name`.
 * @param options - Optional index bounds.
 * @returns The stored entry with its final file path and update timestamp.
 */
export function saveEntry(
  dir: string,
  scope: MemoryScope,
  input: SaveMemoryEntryInput,
  options?: MarkdownStoreOptions,
): MemoryEntry {
  const name = input.name.trim()
  if (name === '') throw new TypeError('Memory entry name must not be empty.')
  const requestedId = input.id?.trim()
  const id = requestedId === undefined || requestedId === '' ? slugifyMemoryId(name) : requestedId
  const existing = loadEntries(dir, scope)
  const current = existing.find(entry => entry.id === id)
  let filePath: string
  if (current !== undefined) {
    filePath = current.filePath
  } else {
    const baseSlug = slugifyMemoryId(id)
    let suffix = 1
    for (;;) {
      const candidateSlug = suffix === 1 ? baseSlug : `${baseSlug}-${suffix}`
      const candidatePath = join(dir, `${candidateSlug}.md`)
      if (!existsSync(candidatePath)) {
        filePath = candidatePath
        break
      }
      suffix += 1
    }
  }
  const tags = input.tags === undefined
    ? undefined
    : [...new Set(input.tags.map(tag => tag.trim()).filter(tag => tag !== ''))]
  const entry: MemoryEntry = {
    id,
    name,
    description: input.description?.trim() ?? '',
    type: input.type ?? 'project',
    scope,
    content: input.content,
    filePath,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
    ...(input.sourceSessionId === undefined || input.sourceSessionId === '' ? {} : { sourceSessionId: input.sourceSessionId }),
    ...(tags === undefined || tags.length === 0 ? {} : { tags }),
  }
  writeFileAtomicSync(filePath, serializeMemoryEntry(entry))
  regenerateIndex(dir, scope, options)
  return entry
}

/**
 * Delete one entry by identity or file slug and atomically regenerate the directory index.
 * @param dir - Memory directory containing the entry.
 * @param id - Entry identity or slug to remove.
 * @param options - Optional index bounds.
 * @returns True when an entry file was removed, false when no matching entry existed.
 */
export function deleteEntry(dir: string, id: string, options?: MarkdownStoreOptions): boolean {
  const trimmed = id.trim()
  if (trimmed === '') return false
  const entries = loadEntries(dir, 'global')
  const slug = slugifyMemoryId(trimmed)
  const match = entries.find(entry =>
    entry.id === trimmed
    || basename(entry.filePath).replace(/\.md$/i, '') === trimmed
    || basename(entry.filePath).replace(/\.md$/i, '') === slug)
  let target = match?.filePath
  if (target === undefined) {
    const candidate = join(dir, `${slug}.md`)
    if (existsSync(candidate)) target = candidate
  }
  if (target === undefined) return false
  rmSync(target, { force: true })
  regenerateIndex(dir, 'global', options)
  return true
}

function tokenizeQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(token => token !== '')
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0
  let count = 0
  let offset = 0
  for (;;) {
    const found = haystack.indexOf(needle, offset)
    if (found === -1) return count
    count += 1
    offset = found + needle.length
  }
}

/**
 * Score one entry against a case-insensitive query across name, description, tags, and content.
 * @param entry - Entry to score.
 * @param query - Search text; whitespace separates keywords.
 * @returns Positive relevance score when at least one keyword or phrase matches, else zero.
 */
export function scoreMemoryEntry(entry: MemoryEntry, query: string): number {
  const normalizedQuery = query.trim().toLowerCase()
  if (normalizedQuery === '') return 0
  const tokens = tokenizeQuery(normalizedQuery)
  const name = entry.name.toLowerCase()
  const description = entry.description.toLowerCase()
  const content = entry.content.toLowerCase()
  const id = entry.id.toLowerCase()
  const tags = (entry.tags ?? []).map(tag => tag.toLowerCase())
  let score = 0
  if (name.includes(normalizedQuery)) score += 20
  if (id.includes(normalizedQuery)) score += 12
  if (description.includes(normalizedQuery)) score += 12
  if (tags.some(tag => tag.includes(normalizedQuery))) score += 8
  if (content.includes(normalizedQuery)) score += 4
  for (const token of tokens) {
    if (id.includes(token)) score += 4
    if (name.includes(token)) score += 8
    if (description.includes(token)) score += 5
    if (tags.some(tag => tag === token)) score += 4
    else if (tags.some(tag => tag.includes(token))) score += 3
    const occurrences = countOccurrences(content, token)
    if (occurrences > 0) score += Math.min(3, 1 + Math.floor((occurrences - 1) / 2))
  }
  return score
}

/**
 * Search entries by case-insensitive keywords and return matches ordered by relevance.
 * @param entries - Candidate entries.
 * @param query - Whitespace-separated keywords, matched case-insensitively.
 * @param limit - Optional maximum number of results.
 * @returns Matching entries in descending score order, preserving input order for ties.
 */
export function searchMemoryEntries(
  entries: readonly MemoryEntry[],
  query: string,
  limit?: number,
): MemoryEntry[] {
  if (query.trim() === '') return []
  const scored = entries
    .map((entry, index) => ({ entry, index, score: scoreMemoryEntry(entry, query) }))
    .filter(candidate => candidate.score > 0)
  scored.sort((left, right) => right.score - left.score || left.index - right.index)
  const bounded = limit === undefined
    ? scored
    : scored.slice(0, Math.max(0, Math.floor(limit)))
  return bounded.map(candidate => candidate.entry)
}

/**
 * Build a provenance citation for one entry against an optional search query.
 * @param entry - Entry being cited.
 * @param query - Query whose keywords select supporting content lines.
 * @returns Citation pointing at matching content lines, or the first line when nothing matches.
 */
export function createMemoryCitation(entry: MemoryEntry, query = ''): MemoryCitation {
  const lines = entry.content.split(/\r?\n/)
  const tokens = tokenizeQuery(query)
  const matched: number[] = []
  if (tokens.length > 0) {
    for (let index = 0; index < lines.length; index += 1) {
      const line = (lines[index] ?? '').toLowerCase()
      if (tokens.some(token => line.includes(token))) matched.push(index)
    }
  }
  const startIndex = matched.length > 0 ? (matched[0] ?? 0) : 0
  const endIndex = matched.length > 0
    ? (matched[matched.length - 1] ?? startIndex)
    : Math.min(Math.max(lines.length - 1, 0), 0)
  const note = entry.description.trim() !== ''
    ? entry.description.trim()
    : query.trim() !== ''
      ? `Matched query "${query.trim()}"`
      : entry.name
  return {
    entryId: entry.id,
    filePath: entry.filePath,
    startLine: startIndex + 1,
    endLine: endIndex + 1,
    note,
    ...(entry.sourceSessionId === undefined ? {} : { sourceSessionId: entry.sourceSessionId }),
  }
}
