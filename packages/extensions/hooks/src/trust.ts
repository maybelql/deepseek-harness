/**
 * SHA-256 fingerprints and persisted workspace trust records for project hook
 * configurations. Editing `.dsh/hooks.json` changes its fingerprint and
 * invalidates the prior trust entry.
 * @module @deepseek-ai/dsh-hooks/trust
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

/** One workspace's trusted project-hook fingerprint and approval time. */
export interface WorkspaceTrustRecord {
  /** SHA-256 hex digest of the approved `.dsh/hooks.json` bytes. */
  fingerprint: string
  /** ISO-8601 timestamp when the fingerprint was recorded. */
  trustedAt: string
}

/** Persisted trusted workspaces keyed by normalized absolute workspace root. */
export type WorkspaceTrustStore = Record<string, WorkspaceTrustRecord>

/**
 * Compute the SHA-256 hex fingerprint of a project hook configuration.
 * @param content - Exact `.dsh/hooks.json` bytes or text.
 * @returns 64-character lowercase SHA-256 hex digest.
 */
export function computeHookFingerprint(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Normalize a workspace root into the trust-store key form.
 * @param workspaceRoot - Configured or session workspace directory.
 * @returns Resolved absolute path used as the store key.
 */
export function normalizeWorkspaceRoot(workspaceRoot: string): string {
  return resolve(workspaceRoot)
}

/**
 * Read the persisted trust store. A missing, unreadable, or malformed store
 * yields an empty map so no workspace is trusted.
 * @param trustStorePath - JSON file holding the trusted workspace map.
 * @returns Validated trust records keyed by workspace root.
 */
export function readTrustStore(trustStorePath: string): WorkspaceTrustStore {
  if (!existsSync(trustStorePath)) return {}
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(trustStorePath, 'utf8'))
  } catch (error: unknown) {
    // A damaged trust store must fail closed rather than trust any workspace.
    void error
    return {}
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const store: WorkspaceTrustStore = {}
  for (const [workspaceRoot, value] of Object.entries(raw)) {
    if (typeof value !== 'object' || value === null) continue
    const fingerprint = Reflect.get(value, 'fingerprint')
    const trustedAt = Reflect.get(value, 'trustedAt')
    if (typeof fingerprint === 'string' && typeof trustedAt === 'string') {
      store[workspaceRoot] = { fingerprint, trustedAt }
    }
  }
  return store
}

/**
 * Persist the trust store, creating its parent directory when needed.
 * @param trustStorePath - JSON file holding the trusted workspace map.
 * @param store - Complete trust records to write.
 */
export function writeTrustStore(trustStorePath: string, store: WorkspaceTrustStore): void {
  const target = resolve(trustStorePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify(store, null, 2)}\n`, 'utf8')
}

/**
 * Check whether a workspace's current hook-configuration fingerprint is trusted.
 * @param trustStorePath - JSON file holding the trusted workspace map.
 * @param workspaceRoot - Workspace directory containing `.dsh/hooks.json`.
 * @param fingerprint - SHA-256 fingerprint of the current hook configuration bytes.
 * @returns `true` when the store records the exact same fingerprint for the workspace.
 */
export function isWorkspaceTrusted(trustStorePath: string, workspaceRoot: string, fingerprint: string): boolean {
  const record = readTrustStore(trustStorePath)[normalizeWorkspaceRoot(workspaceRoot)]
  return record !== undefined && record.fingerprint === fingerprint
}

/**
 * Record approval for one workspace fingerprint.
 * @param trustStorePath - JSON file holding the trusted workspace map.
 * @param workspaceRoot - Workspace directory containing `.dsh/hooks.json`.
 * @param fingerprint - SHA-256 fingerprint of the approved hook configuration bytes.
 * @param trustedAt - ISO-8601 approval time; defaults to the current time.
 * @returns The persisted trust record.
 */
export function trustWorkspace(
  trustStorePath: string,
  workspaceRoot: string,
  fingerprint: string,
  trustedAt: string = new Date().toISOString(),
): WorkspaceTrustRecord {
  const key = normalizeWorkspaceRoot(workspaceRoot)
  const store = readTrustStore(trustStorePath)
  const record: WorkspaceTrustRecord = { fingerprint, trustedAt }
  store[key] = record
  writeTrustStore(trustStorePath, store)
  return record
}

/**
 * Revoke trust for one workspace.
 * @param trustStorePath - JSON file holding the trusted workspace map.
 * @param workspaceRoot - Workspace directory whose trust entry is removed.
 * @returns `true` when an entry existed and was removed.
 */
export function untrustWorkspace(trustStorePath: string, workspaceRoot: string): boolean {
  const key = normalizeWorkspaceRoot(workspaceRoot)
  const store = readTrustStore(trustStorePath)
  if (!Object.hasOwn(store, key)) return false
  delete store[key]
  writeTrustStore(trustStorePath, store)
  return true
}
