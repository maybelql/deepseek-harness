/** Host Office editor file service: authorized reads, metadata, and atomic writes over the `officeEditor` Remote namespace. */
import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  OFFICE_EDITOR_EXTENSIONS,
  type OfficeEditorConfig,
  type OfficeEditorExtension,
  type OfficeReadRequest,
  type OfficeReadResponse,
  type OfficeStatRequest,
  type OfficeStatResponse,
  type OfficeWriteRequest,
  type OfficeWriteResponse,
} from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Office editor file service backing the `officeEditor` Remote namespace. */
    officeEditor: OfficeEditorKitService
  }
}

/** Deployment limits and workspace containment policy of the Office editor file service. */
export type Config = OfficeEditorConfig

/** Validated configuration schema for the Office editor file service. */
export const Config: z<Partial<Config>, Config> = z.object({
  maxFileBytes: z.natural().min(1024 * 1024).max(128 * 1024 * 1024).default(32 * 1024 * 1024),
  allowOutsideWorkspace: z.boolean().default(false),
})

/**
 * Compute the optimistic concurrency version of a file from its metadata.
 * @param stat - file size and modification time in milliseconds.
 * @returns the version string `${size}:${Math.trunc(mtimeMs)}`.
 */
export function computeFileVersion(stat: { size: number; mtimeMs: number }): string {
  return `${stat.size}:${Math.trunc(stat.mtimeMs)}`
}

/** Check whether a string names a supported Office editor extension. */
function isOfficeEditorExtension(value: string): value is OfficeEditorExtension {
  return OFFICE_EDITOR_EXTENSIONS.some(extension => extension === value)
}

/** Whether a resolved path stays inside a workspace root. */
function isInsideWorkspace(root: string, target: string): boolean {
  const within = relative(root, target)
  return within === '' || (within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within))
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function isNotFoundError(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT'
}

type ResolvedOfficePath =
  | {
    readonly ok: true
    readonly absolutePath: string
    readonly extension: OfficeEditorExtension
  }
  | {
    readonly ok: false
    readonly absolutePath: string
    readonly extension: OfficeEditorExtension
    readonly error: string
  }

/** Host service for authorized Office document reads, stats, and atomic writes. */
export class OfficeEditorKitService extends TypertRemoteService {
  static Config = Config

  /**
   * @param ctx - owning Host context, optionally carrying the Session store for workspace lookup.
   * @param config - resolved size limit and workspace containment policy.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'officeEditor')
  }

  /**
   * Read file metadata without loading the document bytes.
   * @param request - Session identity and absolute or workspace-relative document path.
   * @returns metadata and version, or `ok: false` with an error for rejected paths and I/O failures.
   */
  @Remote
  async statDocument(request: OfficeStatRequest): Promise<OfficeStatResponse> {
    const resolved = this.resolveDocumentPath(request.sessionId, request.path)
    if (!resolved.ok) {
      return { ok: false, absolutePath: resolved.absolutePath, sizeBytes: 0, mtimeMs: 0, version: '', error: resolved.error }
    }
    try {
      const info = await stat(resolved.absolutePath)
      if (!info.isFile()) {
        return {
          ok: false, absolutePath: resolved.absolutePath, sizeBytes: 0, mtimeMs: 0, version: '',
          error: 'The document path is not a regular file.',
        }
      }
      return {
        ok: true,
        absolutePath: resolved.absolutePath,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
        version: computeFileVersion(info),
      }
    } catch (cause) {
      return {
        ok: false, absolutePath: resolved.absolutePath, sizeBytes: 0, mtimeMs: 0, version: '',
        error: `Failed to stat document: ${errorMessage(cause)}`,
      }
    }
  }

  /**
   * Read complete document bytes and their concurrency version.
   * @param request - Session identity and absolute or workspace-relative document path.
   * @returns base64 bytes and version, or `ok: false` with an error.
   */
  @Remote
  async readDocument(request: OfficeReadRequest): Promise<OfficeReadResponse> {
    const resolved = this.resolveDocumentPath(request.sessionId, request.path)
    if (!resolved.ok) return this.readFailure(resolved.absolutePath, resolved.extension, resolved.error)
    try {
      const info = await stat(resolved.absolutePath)
      if (!info.isFile()) {
        return this.readFailure(resolved.absolutePath, resolved.extension, 'The document path is not a regular file.')
      }
      if (info.size > this.config.maxFileBytes) {
        return this.readFailure(
          resolved.absolutePath,
          resolved.extension,
          `Document size ${info.size} bytes exceeds the ${this.config.maxFileBytes}-byte limit.`,
        )
      }
      const bytes = await readFile(resolved.absolutePath)
      if (bytes.byteLength > this.config.maxFileBytes) {
        return this.readFailure(
          resolved.absolutePath,
          resolved.extension,
          `Document size ${bytes.byteLength} bytes exceeds the ${this.config.maxFileBytes}-byte limit.`,
        )
      }
      return {
        ok: true,
        absolutePath: resolved.absolutePath,
        extension: resolved.extension,
        base64: bytes.toString('base64'),
        sizeBytes: bytes.byteLength,
        mtimeMs: info.mtimeMs,
        version: computeFileVersion(info),
      }
    } catch (cause) {
      return this.readFailure(
        resolved.absolutePath,
        resolved.extension,
        `Failed to read document: ${errorMessage(cause)}`,
      )
    }
  }

  /**
   * Replace a document atomically, enforcing an expected version unless `force` is true.
   * @param request - Session identity, path, base64 bytes, and optional expected version.
   * @returns the new version or a conflict/error response without overwriting on conflict.
   */
  @Remote
  async writeDocument(request: OfficeWriteRequest): Promise<OfficeWriteResponse> {
    const resolved = this.resolveDocumentPath(request.sessionId, request.path)
    if (!resolved.ok) {
      return { ok: false, absolutePath: resolved.absolutePath, sizeBytes: 0, mtimeMs: 0, version: '', error: resolved.error }
    }
    const bytes = Buffer.from(request.base64, 'base64')
    if (bytes.byteLength > this.config.maxFileBytes) {
      return {
        ok: false, absolutePath: resolved.absolutePath, sizeBytes: 0, mtimeMs: 0, version: '',
        error: `Document size ${bytes.byteLength} bytes exceeds the ${this.config.maxFileBytes}-byte limit.`,
      }
    }
    if (request.expectedVersion !== undefined && request.force !== true) {
      let current: Stats | undefined
      try {
        const info = await stat(resolved.absolutePath)
        if (info.isFile()) current = info
      } catch (cause) {
        if (!isNotFoundError(cause)) {
          return {
            ok: false, absolutePath: resolved.absolutePath, sizeBytes: 0, mtimeMs: 0, version: '',
            error: `Failed to stat document: ${errorMessage(cause)}`,
          }
        }
      }
      const currentVersion = current === undefined ? undefined : computeFileVersion(current)
      if (currentVersion !== request.expectedVersion) {
        return {
          ok: false,
          absolutePath: resolved.absolutePath,
          sizeBytes: current?.size ?? 0,
          mtimeMs: current?.mtimeMs ?? 0,
          version: currentVersion ?? '',
          conflict: true,
          ...(currentVersion === undefined ? {} : { currentVersion }),
          error: 'Document version conflict: the file changed on disk.',
        }
      }
    }
    const tempPath = `${resolved.absolutePath}.dsh-tmp-${randomUUID()}`
    try {
      await writeFile(tempPath, bytes, { flag: 'wx', mode: 0o600 })
      await rename(tempPath, resolved.absolutePath)
    } catch (cause) {
      try {
        await rm(tempPath, { force: true })
      } catch (cleanupCause) {
        this.ctx.logger.warn(`Failed to remove temporary file ${tempPath}: ${errorMessage(cleanupCause)}`)
      }
      return {
        ok: false, absolutePath: resolved.absolutePath, sizeBytes: 0, mtimeMs: 0, version: '',
        error: `Failed to write document: ${errorMessage(cause)}`,
      }
    }
    try {
      const info = await stat(resolved.absolutePath)
      return {
        ok: true,
        absolutePath: resolved.absolutePath,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
        version: computeFileVersion(info),
      }
    } catch (cause) {
      return {
        ok: false, absolutePath: resolved.absolutePath, sizeBytes: 0, mtimeMs: 0, version: '',
        error: `Failed to stat written document: ${errorMessage(cause)}`,
      }
    }
  }

  private readFailure(absolutePath: string, extension: OfficeEditorExtension, error: string): OfficeReadResponse {
    return { ok: false, absolutePath, extension, base64: '', sizeBytes: 0, mtimeMs: 0, version: '', error }
  }

  private workspaceRoot(sessionId: string | undefined): string | undefined {
    if (sessionId === undefined) return undefined
    const cwd = this.ctx.get('sessions')?.get(brandString<SessionId>(sessionId))?.header.cwd
    return cwd === undefined ? undefined : resolve(cwd)
  }

  private resolveDocumentPath(sessionId: string | undefined, path: string): ResolvedOfficePath {
    const root = this.workspaceRoot(sessionId)
    let absolutePath: string
    if (isAbsolute(path)) {
      absolutePath = resolve(path)
    } else {
      if (root === undefined) {
        return {
          ok: false,
          absolutePath: resolve(path),
          extension: this.extensionOf(path),
          error: 'Relative path requires a Session workspace directory.',
        }
      }
      absolutePath = resolve(root, path)
    }
    const extension = this.extensionOf(absolutePath)
    if (!this.config.allowOutsideWorkspace && root !== undefined && !isInsideWorkspace(root, absolutePath)) {
      return { ok: false, absolutePath, extension, error: 'Path resolves outside the Session workspace.' }
    }
    if (!isOfficeEditorExtension(extension)) {
      return {
        ok: false,
        absolutePath,
        extension,
        error: `Unsupported document extension "${extension}"; expected one of: ${OFFICE_EDITOR_EXTENSIONS.join(', ')}.`,
      }
    }
    return { ok: true, absolutePath, extension }
  }

  private extensionOf(path: string): OfficeEditorExtension {
    const extension = extname(path).slice(1).toLowerCase()
    // Only error responses carry an unsupported extension; valid responses are narrowed by isOfficeEditorExtension.
    return extension as OfficeEditorExtension
  }
}

export default OfficeEditorKitService
