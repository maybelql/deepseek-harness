/**
 * Helpers for the zero-dependency collaboration MCP stdio bridge: locate the
 * shipped `dsh-collab-mcp-stdio.mjs` script and mint short-lived ticket files
 * holding a session bearer token.
 *
 * The bridge script itself lives in `bin/` and imports only Node built-ins so
 * it can be spawned as `node <script> --port <port> --ticket-file <path>`
 * without inheriting `env` or `headers` MCP server entries.
 *
 * @module @deepseek-ai/dsh-harness-mcp-stdio-bridge
 */

import { randomBytes } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Options controlling where and how an ephemeral ticket file is written. */
export interface EphemeralTicketFileOptions {
  /** Harness home root used to derive `<dshHome>/run/tickets` when `directory` is absent. */
  readonly dshHome?: string
  /** Explicit ticket directory; overrides `dshHome`, `dir`, and the default. */
  readonly directory?: string
  /** Alias of `directory` for callers that pass a short option name. */
  readonly dir?: string
  /** Explicit file name inside the ticket directory; defaults to a random 128-bit hex name. */
  readonly fileName?: string
  /** File mode applied when the platform supports it; defaults to owner read/write only. */
  readonly mode?: number
}

/** Argument form accepted by {@link createEphemeralTicketFile}. */
export interface CreateEphemeralTicketFileRequest extends EphemeralTicketFileOptions {
  /** Bearer token written to the ticket file. */
  readonly token: string
}

/**
 * Resolve the DeepSeek Harness home directory from `DSH_HOME`, falling back to
 * `~/.dsh`.
 * @param env - environment mapping to read (defaults to `process.env`).
 * @returns the absolute harness home path.
 */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim()
  if (configured !== undefined && configured.length > 0) return resolve(configured)
  return join(homedir(), '.dsh')
}

/**
 * Absolute path of the shipped stdio bridge script.
 * @returns the path to `bin/dsh-collab-mcp-stdio.mjs`.
 */
export function getStdioBridgeScriptPath(): string {
  return fileURLToPath(new URL('../bin/dsh-collab-mcp-stdio.mjs', import.meta.url))
}

/**
 * Write a bearer token to a fresh owner-only ephemeral ticket file under
 * `$DSH_HOME/run/tickets/<uuid>` (or the explicit directory).
 *
 * The caller owns removal of the file; the collaboration bridge deletes files
 * it created when its session ticket is revoked or the service shuts down.
 * @param token - bearer token to persist, or a request object carrying `token`.
 * @param options - optional directory, file name, and mode overrides.
 * @returns the absolute path of the created ticket file.
 * @throws when the token is empty, the file name escapes the directory, or the target already exists.
 */
export function createEphemeralTicketFile(token: string, options?: EphemeralTicketFileOptions): Promise<string>
export function createEphemeralTicketFile(request: CreateEphemeralTicketFileRequest): Promise<string>
export async function createEphemeralTicketFile(
  tokenOrRequest: string | CreateEphemeralTicketFileRequest,
  options: EphemeralTicketFileOptions = {},
): Promise<string> {
  const request: CreateEphemeralTicketFileRequest = typeof tokenOrRequest === 'string'
    ? { token: tokenOrRequest, ...options }
    : tokenOrRequest
  const token = request.token
  if (typeof token !== 'string' || token.length === 0) {
    throw new TypeError('createEphemeralTicketFile: token must be a non-empty string')
  }
  const directoryInput = request.directory ?? request.dir
  const directory = directoryInput !== undefined
    ? resolve(directoryInput)
    : join(resolve(request.dshHome ?? resolveDshHome()), 'run', 'tickets')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const fileName = request.fileName ?? randomBytes(16).toString('hex')
  if (fileName.length === 0 || fileName === '.' || fileName === '..' || /[/\\]/u.test(fileName)) {
    throw new Error(`createEphemeralTicketFile: invalid ticket file name ${JSON.stringify(fileName)}`)
  }
  const filePath = join(directory, fileName)
  await writeFile(filePath, token, { encoding: 'utf8', mode: request.mode ?? 0o600, flag: 'wx' })
  return filePath
}

/**
 * Remove one ephemeral ticket file, ignoring an already-absent path.
 * @param filePath - absolute or relative ticket file path.
 */
export async function removeEphemeralTicketFile(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') throw error
  }
}
