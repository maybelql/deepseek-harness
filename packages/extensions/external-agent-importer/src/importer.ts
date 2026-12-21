/**
 * Safe, idempotent materialization of detected Claude Code and Codex items into
 * DeepSeek Harness directories, with preview-only dry runs and persisted import
 * history.
 * @module @deepseek-ai/dsh-external-agent-importer/importer
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  collectClaudeMcpServers,
  collectClaudeRuleDetails,
  collectCodexMcpServers,
  collectCodexRuleDetails,
  detectExternalItems,
} from './detectors.ts'
import type { DetectedMcpServer, DetectedRule } from './detectors.ts'
import type {
  DetectedExternalItem,
  ExternalImportHistoryRecord,
  ExternalImportItemResult,
  ExternalImportKind,
  ExternalImporterConfig,
  ExternalJsonValue,
  ImportRequest,
  ImportResponse,
  ListHistoryResponse,
} from './types.ts'

const HISTORY_FILE_NAME = 'external-import-history.json'
const EXEC_POLICY_FILE_NAME = 'exec-policy.json'
const MCP_MANIFEST_FILE_NAME = 'imported-mcp-servers.json'
const SENSITIVE_FILE_NAMES: ReadonlySet<string> = new Set([
  'auth.json',
  'credentials.json',
  '.credentials.yaml',
  '.credentials.yml',
  '.netrc',
  'id_rsa',
  'id_ed25519',
])
const TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])

function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code: unknown = error.code
    if (typeof code === 'string') return code
  }
  return undefined
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type JsonFileRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid'; readonly error: string }
  | { readonly kind: 'ok'; readonly value: unknown }

function readJsonFile(path: string): JsonFileRead {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'missing' }
    return { kind: 'invalid', error: `Cannot read ${path}: ${describeError(error)}` }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    return { kind: 'ok', value: parsed }
  } catch (error) {
    return { kind: 'invalid', error: `Invalid JSON in ${path}: ${describeError(error)}` }
  }
}

function normalizeHistoryResult(raw: unknown): ExternalImportItemResult | undefined {
  if (!isPlainRecord(raw)) return undefined
  const { id, kind, name, status } = raw
  if (typeof id !== 'string' || typeof name !== 'string') return undefined
  if (kind !== 'skill' && kind !== 'rule' && kind !== 'instruction' && kind !== 'memory' && kind !== 'mcp') return undefined
  if (status !== 'imported' && status !== 'skipped' && status !== 'failed') return undefined
  const targetPath = typeof raw.targetPath === 'string' ? raw.targetPath : undefined
  const error = typeof raw.error === 'string' ? raw.error : undefined
  return {
    id,
    kind,
    name,
    status,
    ...(targetPath === undefined ? {} : { targetPath }),
    ...(error === undefined ? {} : { error }),
  }
}

function normalizeHistoryRecord(raw: unknown): ExternalImportHistoryRecord | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (typeof raw.importId !== 'string' || typeof raw.importedAt !== 'string' || typeof raw.dryRun !== 'boolean') return undefined
  if (!Array.isArray(raw.results)) return undefined
  const results: ExternalImportItemResult[] = []
  for (const entry of raw.results) {
    const normalized = normalizeHistoryResult(entry)
    if (normalized !== undefined) results.push(normalized)
  }
  return {
    importId: raw.importId,
    importedAt: raw.importedAt,
    dryRun: raw.dryRun,
    results,
  }
}

/**
 * Read persisted import history from `<dshHome>/external-import-history.json`.
 * Missing or malformed files read as empty history.
 * @param dshHome - DeepSeek Harness home directory.
 * @returns normalized history records in file order.
 */
export function readExternalImportHistory(dshHome: string): ExternalImportHistoryRecord[] {
  const read = readJsonFile(join(dshHome, HISTORY_FILE_NAME))
  if (read.kind !== 'ok') return []
  const value: unknown = read.value
  let rawRecords: unknown[]
  if (Array.isArray(value)) {
    rawRecords = value
  } else if (isPlainRecord(value) && Array.isArray(value.records)) {
    rawRecords = value.records
  } else {
    return []
  }
  const records: ExternalImportHistoryRecord[] = []
  for (const raw of rawRecords) {
    const record = normalizeHistoryRecord(raw)
    if (record !== undefined) records.push(record)
  }
  return records
}

/**
 * List persisted import history.
 * @param dshHome - DeepSeek Harness home directory.
 * @returns history records wrapped in the Remote response.
 */
export function listExternalImportHistory(dshHome: string): ListHistoryResponse {
  return { records: readExternalImportHistory(dshHome) }
}

/**
 * Collect identifiers that prior non-dry-run imports handled.
 * @param dshHome - DeepSeek Harness home directory.
 * @returns identifiers reported as imported or skipped by persisted history.
 */
export function readImportedItemIds(dshHome: string): Set<string> {
  const ids = new Set<string>()
  for (const record of readExternalImportHistory(dshHome)) {
    if (record.dryRun) continue
    for (const result of record.results) {
      if (result.status !== 'failed') ids.add(result.id)
    }
  }
  return ids
}

function safeFileStem(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[-.]+|[-.]+$/gu, '')
    .slice(0, 80)
  return cleaned.length > 0 ? cleaned : 'item'
}

function resolveTargetBase(config: ExternalImporterConfig, targetWorkspace: string | undefined): string {
  if (targetWorkspace !== undefined && targetWorkspace.trim().length > 0) {
    return join(resolve(targetWorkspace), '.dsh')
  }
  return resolve(config.dshHome)
}

function isWithinWorkspace(filePath: string, workspaceRoot: string | undefined): boolean {
  if (workspaceRoot === undefined || workspaceRoot.length === 0) return false
  const relativePath = relative(resolve(workspaceRoot), resolve(filePath))
  return relativePath.length > 0 && !relativePath.startsWith('..') && !isAbsolute(relativePath)
}

function instructionTargetNames(
  items: readonly DetectedExternalItem[],
  workspaceRoot: string | undefined,
): Map<string, string> {
  const groups = new Map<string, DetectedExternalItem[]>()
  for (const item of items) {
    if (item.kind !== 'instruction') continue
    const preferred = `${item.source}-${safeFileStem(basename(item.sourcePath))}`
    const group = groups.get(preferred) ?? []
    group.push(item)
    groups.set(preferred, group)
  }
  const names = new Map<string, string>()
  const used = new Set<string>()
  for (const [preferred, group] of groups) {
    const sorted = [...group].sort((left, right) => {
      const leftWorkspace = isWithinWorkspace(left.sourcePath, workspaceRoot) ? 1 : 0
      const rightWorkspace = isWithinWorkspace(right.sourcePath, workspaceRoot) ? 1 : 0
      if (leftWorkspace !== rightWorkspace) return leftWorkspace - rightWorkspace
      return compareCodePoints(left.sourcePath, right.sourcePath)
    })
    for (const item of sorted) {
      const workspace = isWithinWorkspace(item.sourcePath, workspaceRoot)
      const hasHomeItem = sorted.some(other => !isWithinWorkspace(other.sourcePath, workspaceRoot))
      let candidate = workspace && hasHomeItem
        ? `${item.source}-workspace-${safeFileStem(basename(item.sourcePath))}`
        : preferred
      if (used.has(candidate)) {
        const suffix = item.id.split(':').at(-1) ?? 'item'
        candidate = `${candidate}-${suffix}`
      }
      let disambiguator = 1
      while (used.has(candidate)) {
        const suffix = item.id.split(':').at(-1) ?? 'item'
        candidate = `${preferred}-${suffix}-${disambiguator}`
        disambiguator += 1
      }
      used.add(candidate)
      names.set(item.id, candidate)
    }
  }
  return names
}

function plannedTargetPath(
  item: DetectedExternalItem,
  base: string,
  instructionNames: ReadonlyMap<string, string>,
): string {
  switch (item.kind) {
    case 'skill':
      return join(base, 'imported-skills', `${item.source}-${safeFileStem(item.name)}`)
    case 'instruction':
      return join(
        base,
        'imported-instructions',
        instructionNames.get(item.id) ?? `${item.source}-${safeFileStem(basename(item.sourcePath))}`,
      )
    case 'memory':
      return join(base, 'memory', `imported-${item.source}-${safeFileStem(item.name)}.md`)
    case 'rule':
      return join(base, EXEC_POLICY_FILE_NAME)
    case 'mcp':
      return join(base, MCP_MANIFEST_FILE_NAME)
  }
}

function fallbackKindOfId(id: string): ExternalImportKind {
  const kind = id.split(':')[1]
  switch (kind) {
    case 'skill':
    case 'rule':
    case 'instruction':
    case 'memory':
    case 'mcp':
      return kind
    default:
      return 'skill'
  }
}

type PolicyState =
  | { readonly ok: true; readonly path: string; readonly rules: unknown[]; readonly ids: Set<string>; changed: boolean }
  | { readonly ok: false; readonly path: string; readonly error: string }

function loadPolicyState(path: string): PolicyState {
  const read = readJsonFile(path)
  if (read.kind === 'missing') return { ok: true, path, rules: [], ids: new Set<string>(), changed: false }
  if (read.kind === 'invalid') return { ok: false, path, error: read.error }
  const value: unknown = read.value
  let rules: unknown[]
  if (Array.isArray(value)) {
    rules = [...value]
  } else if (isPlainRecord(value) && Array.isArray(value.rules)) {
    rules = [...value.rules]
  } else {
    return { ok: false, path, error: `${path} must be a JSON array or an object with a rules array` }
  }
  const ids = new Set<string>()
  for (const rule of rules) {
    if (isPlainRecord(rule) && typeof rule.id === 'string') ids.add(rule.id)
  }
  return { ok: true, path, rules, ids, changed: false }
}

type ManifestState =
  | { readonly ok: true; readonly path: string; readonly servers: Record<string, unknown>; changed: boolean }
  | { readonly ok: false; readonly path: string; readonly error: string }

function loadManifestState(path: string): ManifestState {
  const read = readJsonFile(path)
  if (read.kind === 'missing') return { ok: true, path, servers: {}, changed: false }
  if (read.kind === 'invalid') return { ok: false, path, error: read.error }
  const value: unknown = read.value
  if (!isPlainRecord(value)) return { ok: false, path, error: `${path} must be an object with a servers object` }
  if (value.servers === undefined) return { ok: true, path, servers: {}, changed: false }
  if (!isPlainRecord(value.servers)) return { ok: false, path, error: `${path} must contain a servers object` }
  return { ok: true, path, servers: { ...value.servers }, changed: false }
}

function isSensitiveFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return SENSITIVE_FILE_NAMES.has(lower) || lower === '.env' || lower.startsWith('.env.')
}

async function renameWithRetry(source: string, target: string): Promise<void> {
  let delay = 10
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target)
      return
    } catch (error) {
      const code = errorCode(error)
      if (process.platform !== 'win32' || code === undefined || !TRANSIENT_RENAME_CODES.has(code) || attempt >= 6) throw error
      await new Promise<void>((resolveDelay) => {
        setTimeout(resolveDelay, delay)
      })
      delay = Math.min(delay * 2, 200)
    }
  }
}

async function atomicWriteFile(filePath: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const temp = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await renameWithRetry(temp, filePath)
  } catch (error) {
    await rm(temp, { force: true }).catch((cleanupError: unknown) => {
      void cleanupError
    })
    throw error
  }
}

async function copySkillDirectory(sourceDir: string, targetDir: string): Promise<void> {
  const temp = `${targetDir}.${randomUUID()}.tmp`
  try {
    await cp(sourceDir, temp, {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter: source => !isSensitiveFileName(basename(source)),
    })
    await renameWithRetry(temp, targetDir)
  } catch (error) {
    await rm(temp, { recursive: true, force: true }).catch((cleanupError: unknown) => {
      void cleanupError
    })
    throw error
  }
}

function memoryHeader(item: DetectedExternalItem, importedAt: string): string {
  const label = item.source === 'claude-code' ? 'Claude Code' : 'Codex'
  return [
    '<!-- Imported by DSH external-agent-importer',
    `Imported from: ${label} (${item.source})`,
    `Source path: ${item.sourcePath}`,
    `Imported at: ${importedAt}`,
    '-->',
    '',
    '',
  ].join('\n')
}

function appendResult(results: ExternalImportItemResult[], result: ExternalImportItemResult): void {
  results.push(result)
}

/**
 * Import selected detected items into the DSH home or a workspace `.dsh`
 * directory. A dry run computes the same results and target paths without any
 * filesystem write or history record. Re-imports skip items already recorded
 * in history and never duplicate exec-policy rule IDs or MCP manifest entries.
 * @param config - Configured Claude Code, Codex, and DSH roots.
 * @param request - Selected item identifiers and optional dry-run or workspace options.
 * @returns per-item outcomes, a fresh import identifier, and the operation timestamp.
 */
export async function importExternalItems(
  config: ExternalImporterConfig,
  request: ImportRequest,
): Promise<ImportResponse> {
  const dryRun = request.dryRun === true
  const importId = randomUUID()
  const importedAt = new Date().toISOString()
  const workspaceRoot = request.workspaceRoot
  const detected = detectExternalItems(config, workspaceRoot === undefined ? {} : { workspaceRoot })
  const byId = new Map(detected.map(item => [item.id, item]))
  const base = resolveTargetBase(config, request.targetWorkspace)
  const importedBefore = readImportedItemIds(config.dshHome)
  const instructionNames = instructionTargetNames(detected, workspaceRoot)
  const policyPath = join(base, EXEC_POLICY_FILE_NAME)
  const manifestPath = join(base, MCP_MANIFEST_FILE_NAME)

  const ruleDetails = new Map<string, DetectedRule>()
  for (const details of [...collectClaudeRuleDetails(config.claudeHome), ...collectCodexRuleDetails(config.codexHome)]) {
    ruleDetails.set(details.id, details)
  }
  const mcpDetails = new Map<string, DetectedMcpServer>()
  for (const details of [...collectClaudeMcpServers(config.claudeHome), ...collectCodexMcpServers(config.codexHome)]) {
    mcpDetails.set(details.id, details)
  }

  const results: ExternalImportItemResult[] = []
  const handled = new Set(importedBefore)
  const policyResults: ExternalImportItemResult[] = []
  const manifestResults: ExternalImportItemResult[] = []
  let policyState: PolicyState | undefined
  let manifestState: ManifestState | undefined

  for (const id of request.ids) {
    const item = byId.get(id)
    if (item === undefined) {
      appendResult(results, {
        id,
        kind: fallbackKindOfId(id),
        name: id,
        status: 'failed',
        error: 'Unknown external item id',
      })
      continue
    }
    const targetPath = plannedTargetPath(item, base, instructionNames)
    if (handled.has(id)) {
      appendResult(results, { id, kind: item.kind, name: item.name, status: 'skipped', targetPath })
      continue
    }

    switch (item.kind) {
      case 'skill': {
        if (existsSync(targetPath)) {
          appendResult(results, { id, kind: 'skill', name: item.name, status: 'skipped', targetPath })
          handled.add(id)
          break
        }
        if (dryRun) {
          appendResult(results, { id, kind: 'skill', name: item.name, status: 'imported', targetPath })
          handled.add(id)
          break
        }
        try {
          await mkdir(dirname(targetPath), { recursive: true })
          await copySkillDirectory(dirname(item.sourcePath), targetPath)
          appendResult(results, { id, kind: 'skill', name: item.name, status: 'imported', targetPath })
          handled.add(id)
        } catch (error) {
          appendResult(results, {
            id,
            kind: 'skill',
            name: item.name,
            status: 'failed',
            targetPath,
            error: describeError(error),
          })
        }
        break
      }
      case 'instruction': {
        if (existsSync(targetPath)) {
          appendResult(results, { id, kind: 'instruction', name: item.name, status: 'skipped', targetPath })
          handled.add(id)
          break
        }
        if (dryRun) {
          appendResult(results, { id, kind: 'instruction', name: item.name, status: 'imported', targetPath })
          handled.add(id)
          break
        }
        try {
          const content = await readFile(item.sourcePath)
          await atomicWriteFile(targetPath, content)
          appendResult(results, { id, kind: 'instruction', name: item.name, status: 'imported', targetPath })
          handled.add(id)
        } catch (error) {
          appendResult(results, {
            id,
            kind: 'instruction',
            name: item.name,
            status: 'failed',
            targetPath,
            error: describeError(error),
          })
        }
        break
      }
      case 'memory': {
        if (existsSync(targetPath)) {
          appendResult(results, { id, kind: 'memory', name: item.name, status: 'skipped', targetPath })
          handled.add(id)
          break
        }
        if (dryRun) {
          appendResult(results, { id, kind: 'memory', name: item.name, status: 'imported', targetPath })
          handled.add(id)
          break
        }
        try {
          const content = await readFile(item.sourcePath, 'utf8')
          await atomicWriteFile(targetPath, `${memoryHeader(item, importedAt)}${content}`)
          appendResult(results, { id, kind: 'memory', name: item.name, status: 'imported', targetPath })
          handled.add(id)
        } catch (error) {
          appendResult(results, {
            id,
            kind: 'memory',
            name: item.name,
            status: 'failed',
            targetPath,
            error: describeError(error),
          })
        }
        break
      }
      case 'rule': {
        policyState ??= loadPolicyState(policyPath)
        if (!policyState.ok) {
          appendResult(results, {
            id,
            kind: 'rule',
            name: item.name,
            status: 'failed',
            targetPath: policyPath,
            error: policyState.error,
          })
          break
        }
        const details = ruleDetails.get(id)
        if (details === undefined) {
          appendResult(results, {
            id,
            kind: 'rule',
            name: item.name,
            status: 'failed',
            targetPath: policyPath,
            error: 'Rule source is no longer available',
          })
          break
        }
        if (policyState.ids.has(details.ruleId)) {
          appendResult(results, { id, kind: 'rule', name: item.name, status: 'skipped', targetPath: policyPath })
          handled.add(id)
          break
        }
        const entry: { [key: string]: ExternalJsonValue } = {
          id: details.ruleId,
          pattern: [...details.pattern],
          decision: details.decision,
          ...(details.justification === undefined ? {} : { justification: details.justification }),
        }
        policyState.rules.push(entry)
        policyState.ids.add(details.ruleId)
        policyState.changed = true
        const result: ExternalImportItemResult = {
          id,
          kind: 'rule',
          name: item.name,
          status: 'imported',
          targetPath: policyPath,
        }
        appendResult(results, result)
        policyResults.push(result)
        handled.add(id)
        break
      }
      case 'mcp': {
        manifestState ??= loadManifestState(manifestPath)
        if (!manifestState.ok) {
          appendResult(results, {
            id,
            kind: 'mcp',
            name: item.name,
            status: 'failed',
            targetPath: manifestPath,
            error: manifestState.error,
          })
          break
        }
        const details = mcpDetails.get(id)
        if (details === undefined) {
          appendResult(results, {
            id,
            kind: 'mcp',
            name: item.name,
            status: 'failed',
            targetPath: manifestPath,
            error: 'MCP server source is no longer available',
          })
          break
        }
        const key = `${details.source}:${details.name}`
        if (Object.hasOwn(manifestState.servers, key)) {
          appendResult(results, { id, kind: 'mcp', name: item.name, status: 'skipped', targetPath: manifestPath })
          handled.add(id)
          break
        }
        const entry: { [key: string]: ExternalJsonValue } = {
          name: details.name,
          source: details.source,
          sourcePath: details.sourcePath,
          redactedSecrets: details.redactedSecrets,
          config: details.config,
        }
        manifestState.servers[key] = entry
        manifestState.changed = true
        const result: ExternalImportItemResult = {
          id,
          kind: 'mcp',
          name: item.name,
          status: 'imported',
          targetPath: manifestPath,
        }
        appendResult(results, result)
        manifestResults.push(result)
        handled.add(id)
        break
      }
    }
  }

  if (!dryRun) {
    if (policyState !== undefined && policyState.ok && policyState.changed) {
      try {
        await atomicWriteFile(policyPath, `${JSON.stringify({ rules: policyState.rules }, null, 2)}\n`)
      } catch (error) {
        const message = `Failed to write ${policyPath}: ${describeError(error)}`
        for (const result of policyResults) {
          result.status = 'failed'
          result.error = message
        }
      }
    }
    if (manifestState !== undefined && manifestState.ok && manifestState.changed) {
      try {
        await atomicWriteFile(manifestPath, `${JSON.stringify({ servers: manifestState.servers }, null, 2)}\n`)
      } catch (error) {
        const message = `Failed to write ${manifestPath}: ${describeError(error)}`
        for (const result of manifestResults) {
          result.status = 'failed'
          result.error = message
        }
      }
    }
    const records = readExternalImportHistory(config.dshHome)
    const record: ExternalImportHistoryRecord = { importId, importedAt, dryRun: false, results }
    records.push(record)
    try {
      await atomicWriteFile(join(config.dshHome, HISTORY_FILE_NAME), `${JSON.stringify({ records }, null, 2)}\n`)
    } catch (error) {
      throw new Error(`Failed to persist external import history: ${describeError(error)}`)
    }
  }

  return { importId, importedAt, dryRun, results }
}
