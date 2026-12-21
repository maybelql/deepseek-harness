/**
 * Filesystem operations for managed skills: root resolution, directory-bundle
 * and flat Markdown discovery, safe YAML frontmatter parsing, guarded
 * read/save/delete, and creation of new skills.
 *
 * @module @deepseek-ai/dsh-skill-manager/skills-fs
 */

import { access, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { resolveAgentsHome, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {
  ManagedSkillEntry, SkillManagerCreateRequest, SkillManagerDeleteResponse, SkillManagerReadResponse,
  SkillManagerSaveResponse, SkillRootInfo, SkillRootKind, SkillScope,
} from './types.ts'

/** Allowed skill name grammar for creation. */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-_]{0,63}$/

/** Root-relative directory name for DeepSeek Harness skills. */
const DSH_SKILLS_DIR = join('.dsh', 'skills')

/** Root-relative directory name for shared agent skills. */
const AGENTS_SKILLS_DIR = join('.agents', 'skills')

/** Parsed YAML frontmatter fields relevant to management. */
export interface ParsedSkillFrontmatter {
  /** Frontmatter name, or undefined when absent/not a string. */
  readonly name?: string
  /** Frontmatter description, or undefined when absent/not a string. */
  readonly description?: string
  /** Whether model invocation is disabled. */
  readonly disableModelInvocation: boolean
  /** Whether the skill is user invocable. */
  readonly userInvocable: boolean
}

/** Result of parsing a skill file's raw Markdown. */
export interface ParsedSkillDocument {
  /** Extracted frontmatter fields. */
  readonly frontmatter: ParsedSkillFrontmatter
  /** Content after the closing frontmatter fence, or the raw text when none was found. */
  readonly body: string
}

/**
 * Resolve the two global skill roots under the configured Harness and agents homes.
 * @returns Global `dsh` and `agents` root paths.
 */
export function globalSkillRootPaths(): { readonly dsh: string; readonly agents: string } {
  return {
    dsh: join(resolveDshHome(), 'skills'),
    agents: join(resolveAgentsHome(), 'skills'),
  }
}

/**
 * Resolve the two project skill roots under one project directory.
 * @param projectDir - Project directory whose skill roots are resolved.
 * @returns Absolute project `dsh` and `agents` skill root paths.
 */
export function projectSkillRootPaths(projectDir: string): { readonly dsh: string; readonly agents: string } {
  const root = resolve(projectDir)
  return {
    dsh: join(root, DSH_SKILLS_DIR),
    agents: join(root, AGENTS_SKILLS_DIR),
  }
}

/**
 * Test whether a directory exists without treating absence as an error.
 * @param path - Directory path to probe.
 * @returns True when the path exists and is a directory.
 */
async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (isAbsentError(error)) return false
    throw error
  }
}

/**
 * Test whether any filesystem entry exists at a path.
 * @param path - Path to probe.
 * @returns True when a file or directory exists at the path.
 */
async function entryExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (error) {
    if (isAbsentError(error)) return false
    throw error
  }
}

/** Whether an error reports a missing path. */
function isAbsentError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  const code = error.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Describe a skill root, including whether it currently exists.
 * @param scope - Global or project scope.
 * @param rootKind - DSH or shared agents tree.
 * @param path - Absolute root path.
 * @returns Root metadata for list responses.
 */
export async function describeRoot(scope: SkillScope, rootKind: SkillRootKind, path: string): Promise<SkillRootInfo> {
  return { scope, rootKind, path, exists: await directoryExists(path) }
}

/**
 * Parse YAML frontmatter from raw Markdown without throwing on malformed content.
 * @param raw - Complete Markdown file content.
 * @returns Parsed frontmatter fields and body text; absent or invalid frontmatter yields defaults.
 */
export function parseSkillDocument(raw: string): ParsedSkillDocument {
  const fallback: ParsedSkillFrontmatter = { disableModelInvocation: false, userInvocable: true }
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0) return { frontmatter: fallback, body: raw }
  const firstLine = raw.slice(0, firstLineEnd).replace(/\r$/, '')
  if (firstLine !== '---') return { frontmatter: fallback, body: raw }
  const start = firstLineEnd + 1
  const closing = findClosingFrontmatter(raw, start)
  if (closing === undefined) return { frontmatter: fallback, body: raw }
  const yamlText = raw.slice(start, closing.start)
  let data: unknown
  try {
    data = parseYaml(yamlText)
  } catch (_error) {
    // Malformed frontmatter is treated as absent so a broken file still lists.
    return { frontmatter: fallback, body: raw }
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { frontmatter: fallback, body: raw.slice(closing.bodyStart) }
  }
  const record = data as Record<string, unknown>
  const name = stringValue(record.name)
  const description = stringValue(record.description)
  const disableModelInvocation = booleanValue(record['disable-model-invocation']) === true
  const userInvocable = booleanValue(record['user-invocable']) !== false
  return {
    frontmatter: {
      ...name === undefined ? {} : { name },
      ...description === undefined ? {} : { description },
      disableModelInvocation,
      userInvocable,
    },
    body: raw.slice(closing.bodyStart),
  }
}

/** Find the closing `---` line starting from a line offset. */
function findClosingFrontmatter(raw: string, start: number): { readonly start: number; readonly bodyStart: number } | undefined {
  let lineStart = start
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    const line = raw.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (line === '---') {
      return { start: lineStart, bodyStart: nextNewline < 0 ? raw.length : nextNewline + 1 }
    }
    if (nextNewline < 0) return undefined
    lineStart = nextNewline + 1
  }
  return undefined
}

/** Non-empty string value from a YAML field. */
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/** Boolean-like YAML value, accepting YAML booleans and common string spellings. */
function booleanValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  if (typeof value !== 'string') return undefined
  switch (value.toLowerCase()) {
    case 'true':
    case 'yes':
    case 'on':
      return true
    case 'false':
    case 'no':
    case 'off':
      return false
    default:
      return undefined
  }
}

/** First non-empty trimmed line of a Markdown document. */
function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return ''
}

/** Normalize path separators to forward slashes for stable ids. */
function slashPath(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/')
}

/**
 * Scan one skill root for directory bundles and flat Markdown skills.
 * @param root - Root metadata the entries belong to.
 * @returns Discovered skill entries sorted by name and path.
 */
export async function scanSkillRoot(root: SkillRootInfo): Promise<ManagedSkillEntry[]> {
  if (!await directoryExists(root.path)) return []
  const entries = await readdir(root.path, { withFileTypes: true, encoding: 'utf8' })
  const skills: ManagedSkillEntry[] = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith('.')) continue
    const entryPath = join(root.path, entry.name)
    if (entry.isDirectory()) {
      const skillFile = join(entryPath, 'SKILL.md')
      const parsed = await readSkillEntry(root, skillFile, true, entry.name)
      if (parsed !== undefined) skills.push(parsed)
      continue
    }
    if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
      const fallbackName = basename(entry.name, extname(entry.name))
      const parsed = await readSkillEntry(root, entryPath, false, fallbackName)
      if (parsed !== undefined) skills.push(parsed)
    }
  }
  return skills.sort((left, right) => left.name.localeCompare(right.name) || left.filePath.localeCompare(right.filePath))
}

/** Read and parse one candidate skill file, returning undefined when it is not a regular file. */
async function readSkillEntry(
  root: SkillRootInfo,
  filePath: string,
  isDirectoryBundle: boolean,
  fallbackName: string,
): Promise<ManagedSkillEntry | undefined> {
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    if (isAbsentError(error)) return undefined
    throw error
  }
  if (!info.isFile()) return undefined
  const raw = await readFile(filePath, 'utf8')
  const parsed = parseSkillDocument(raw)
  const name = parsed.frontmatter.name ?? fallbackName
  const description = parsed.frontmatter.description ?? firstNonEmptyLine(parsed.body)
  const relativePath = slashPath(relative(root.path, filePath))
  return {
    id: `${root.scope}:${root.rootKind}:${relativePath}`,
    name,
    description,
    scope: root.scope,
    rootKind: root.rootKind,
    rootPath: root.path,
    filePath: resolve(filePath),
    isDirectoryBundle,
    sizeBytes: info.size,
    mtimeMs: info.mtimeMs,
    disableModelInvocation: parsed.frontmatter.disableModelInvocation,
    userInvocable: parsed.frontmatter.userInvocable,
  }
}

/** Whether a resolved path lies inside a root and below it. */
function relativeBelow(root: string, target: string): string | undefined {
  const rel = relative(root, target)
  if (rel.length === 0 || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return rel
}

/** Validate the shape of a path relative to a skills root: one `.md` file or `<name>/SKILL.md`. */
function isSkillRelativePath(rel: string): boolean {
  const segments = rel.split(sep)
  if (segments.length === 1) {
    const name = segments[0]
    return name !== undefined && name.length > 0 && extname(name).toLowerCase() === '.md'
  }
  if (segments.length === 2) {
    return segments[1] === 'SKILL.md'
  }
  return false
}

/** Whether a path sits directly below a `<dir>/.dsh/skills` or `<dir>/.agents/skills` root. */
function matchesProjectSkillsRoot(path: string): boolean {
  const segments = path.split(sep)
  for (let index = 1; index < segments.length; index += 1) {
    const tree = segments[index - 1]
    const skills = segments[index]
    if ((tree === '.dsh' || tree === '.agents') && skills === 'skills') {
      const tail = segments.slice(index + 1).join(sep)
      return tail.length > 0 && isSkillRelativePath(tail)
    }
  }
  return false
}

/**
 * Validate that a path addresses a Markdown skill file inside a known global
 * root or a project `.dsh/skills` / `.agents/skills` root, rejecting `..`
 * traversal and non-Markdown targets.
 * @param filePath - Caller-supplied path to validate.
 * @param allowedRoots - Absolute skill roots allowed in addition to project-tree detection.
 * @returns Resolved absolute path of the validated file.
 * @throws {Error} when the path is empty, traverses upward, is not Markdown, or lies outside skill roots.
 */
export function assertAllowedSkillFile(filePath: string, allowedRoots: readonly string[]): string {
  if (filePath.trim().length === 0 || filePath.includes('\0')) {
    throw new Error('skill file path is empty or invalid')
  }
  const rawSegments = filePath.split(/[\\/]/u)
  if (rawSegments.includes('..')) {
    throw new Error(`refusing to access skill file with traversal segments: "${filePath}"`)
  }
  const resolved = resolve(filePath)
  if (extname(resolved).toLowerCase() !== '.md') {
    throw new Error(`refusing to access non-Markdown skill file: "${filePath}"`)
  }
  const global = globalSkillRootPaths()
  let matchedRoot: string | undefined
  for (const root of [...allowedRoots, global.dsh, global.agents]) {
    const resolvedRoot = resolve(root)
    const rel = relativeBelow(resolvedRoot, resolved)
    if (rel !== undefined && isSkillRelativePath(rel)) {
      matchedRoot = resolvedRoot
      break
    }
  }
  if (matchedRoot === undefined) {
    if (!matchesProjectSkillsRoot(resolved)) {
      throw new Error(`refusing to access skill file outside a skills root: "${filePath}"`)
    }
  }
  return resolved
}

/**
 * Read one guarded skill file.
 * @param filePath - Skill file path.
 * @param allowedRoots - Absolute skill roots that grant access.
 * @returns File path, content, and modification time.
 */
export async function readSkillFile(filePath: string, allowedRoots: readonly string[]): Promise<SkillManagerReadResponse> {
  const resolved = assertAllowedSkillFile(filePath, allowedRoots)
  const info = await stat(resolved)
  if (!info.isFile()) throw new Error(`skill path is not a file: "${resolved}"`)
  const content = await readFile(resolved, 'utf8')
  return { filePath: resolved, content, mtimeMs: info.mtimeMs }
}

/**
 * Overwrite one guarded skill file.
 * @param filePath - Skill file path.
 * @param content - Complete replacement content.
 * @param allowedRoots - Absolute skill roots that grant access.
 * @returns Resolved path, UTF-8 byte count, and modification time.
 */
export async function saveSkillFile(
  filePath: string,
  content: string,
  allowedRoots: readonly string[],
): Promise<SkillManagerSaveResponse> {
  const resolved = assertAllowedSkillFile(filePath, allowedRoots)
  const info = await stat(resolved)
  if (!info.isFile()) throw new Error(`skill path is not a file: "${resolved}"`)
  await writeFile(resolved, content, 'utf8')
  const updated = await stat(resolved)
  return { filePath: resolved, bytes: Buffer.byteLength(content, 'utf8'), mtimeMs: updated.mtimeMs }
}

/**
 * Create a new directory-bundle skill with generated frontmatter when content is omitted.
 * @param request - Scope, target root, name, and optional description/content.
 * @returns The created skill entry.
 * @throws {Error} when the name is invalid, the target root is unknown, or the skill already exists.
 */
export async function createSkillFile(request: SkillManagerCreateRequest): Promise<ManagedSkillEntry> {
  if (!SKILL_NAME_PATTERN.test(request.name)) {
    throw new Error(`invalid skill name "${request.name}": expected lowercase letters, digits, hyphens, or underscores`)
  }
  const rootKind: SkillRootKind = request.rootKind === 'agents' ? 'agents' : 'dsh'
  let rootPath: string
  if (request.scope === 'global') {
    const roots = globalSkillRootPaths()
    rootPath = rootKind === 'dsh' ? roots.dsh : roots.agents
  } else {
    const projectDir = request.projectDir?.trim() ?? ''
    if (projectDir.length === 0) {
      throw new Error('creating a project skill requires a project directory')
    }
    const roots = projectSkillRootPaths(projectDir)
    rootPath = rootKind === 'dsh' ? roots.dsh : roots.agents
  }
  const targetDir = join(rootPath, request.name)
  const targetFile = join(targetDir, 'SKILL.md')
  const flatFile = join(rootPath, `${request.name}.md`)
  await mkdir(rootPath, { recursive: true })
  if (await entryExists(targetDir) || await entryExists(flatFile)) {
    throw new Error(`skill "${request.name}" already exists under "${rootPath}"`)
  }
  const content = request.content ?? generateSkillTemplate(request.name, request.description)
  await mkdir(targetDir, { recursive: false })
  await writeFile(targetFile, content, 'utf8')
  const info = await stat(targetFile)
  const root: SkillRootInfo = {
    scope: request.scope,
    rootKind,
    path: rootPath,
    exists: true,
  }
  const parsed = parseSkillDocument(content)
  return {
    id: `${root.scope}:${root.rootKind}:${request.name}/SKILL.md`,
    name: parsed.frontmatter.name ?? request.name,
    description: parsed.frontmatter.description ?? firstNonEmptyLine(parsed.body),
    scope: root.scope,
    rootKind: root.rootKind,
    rootPath: root.path,
    filePath: resolve(targetFile),
    isDirectoryBundle: true,
    sizeBytes: info.size,
    mtimeMs: info.mtimeMs,
    disableModelInvocation: parsed.frontmatter.disableModelInvocation,
    userInvocable: parsed.frontmatter.userInvocable,
  }
}

/** Render a new skill Markdown file with YAML frontmatter. */
function generateSkillTemplate(name: string, description: string | undefined): string {
  const summary = description?.trim() ?? ''
  const frontmatter = stringifyYaml({ name, description: summary }).trimEnd()
  return `---\n${frontmatter}\n---\n\n# ${name}\n`
}

/**
 * Delete a guarded skill file, removing its directory for a directory bundle.
 * @param filePath - Skill file path.
 * @param isDirectoryBundle - Whether the skill is a `<name>/SKILL.md` bundle.
 * @param allowedRoots - Absolute skill roots that grant access.
 * @returns The removed directory or file path.
 * @throws {Error} when a bundle path is not a `SKILL.md` file.
 */
export async function deleteSkillEntry(
  filePath: string,
  isDirectoryBundle: boolean,
  allowedRoots: readonly string[],
): Promise<SkillManagerDeleteResponse> {
  const resolved = assertAllowedSkillFile(filePath, allowedRoots)
  if (isDirectoryBundle) {
    if (basename(resolved) !== 'SKILL.md') {
      throw new Error(`refusing to delete a directory bundle whose file is not SKILL.md: "${resolved}"`)
    }
    const directory = dirname(resolved)
    await lstat(directory)
    await rm(directory, { recursive: true, force: false })
    return { deletedPath: directory }
  }
  await lstat(resolved)
  await rm(resolved, { force: false })
  return { deletedPath: resolved }
}
