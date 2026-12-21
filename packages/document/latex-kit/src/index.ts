/**
 * Host LaTeX service (`ctx.latex`) and Typert Remote namespace (`latex`).
 * @module @deepseek-ai/dsh-latex-kit
 */

import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-store'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { cleanLatexArtifacts, compileLatex } from './compiler.ts'
import { computeWorkspaceRelativePath, listLatexFiles, readLatexFile, writeLatexFile } from './files.ts'
import { detectLatexToolchain } from './toolchain.ts'
import {
  LATEX_COMPILERS,
  type LatexCleanRequest,
  type LatexCleanResponse,
  type LatexCompileRequest,
  type LatexCompileResponse,
  type LatexCompiler,
  type LatexConfig,
  type LatexListFilesRequest,
  type LatexListFilesResponse,
  type LatexReadFileRequest,
  type LatexReadFileResponse,
  type LatexReadPdfRequest,
  type LatexReadPdfResponse,
  type LatexStatusRequest,
  type LatexStatusResponse,
  type LatexWriteFileRequest,
  type LatexWriteFileResponse,
} from './types.ts'

export * from './types.ts'
export { detectLatexToolchain } from './toolchain.ts'
export { parseLatexLog } from './log-parser.ts'
export { computeWorkspaceRelativePath, listLatexFiles, readLatexFile, resolveSafeProjectPath, writeLatexFile } from './files.ts'
export { cleanLatexArtifacts, compileLatex } from './compiler.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host LaTeX toolchain, compilation, and project management service. */
    latex: LatexKitService
  }
}

const MAX_PDF_BYTES = 30 * 1024 * 1024

/** Validated configuration schema editable from `cordis.yml` and Plugins settings. */
export const Config: z<Partial<LatexConfig>, LatexConfig> = z.object({
  texBinDir: z.string().default(''),
  compiler: z.union(LATEX_COMPILERS.map(c => z.const(c))).default('xelatex'),
  projectDir: z.string().default(''),
  mainFile: z.string().default(''),
  outputDir: z.string().default('build'),
  extraArgs: z.array(z.string()).default([]),
  timeoutMs: z.natural().min(5000).max(600000).default(120000),
  runBibtex: z.boolean().default(false),
})

/**
 * Cordis Host service owning LaTeX toolchain detection, file operations,
 * compilation, PDF reading, and auxiliary artifact cleanup.
 */
export class LatexKitService extends TypertRemoteService {
  static readonly Config = Config
  private readonly cfg: LatexConfig

  constructor(ctx: Context, config: Partial<LatexConfig> = {}) {
    super(ctx, 'latex')
    this.cfg = Config(config)
  }

  private resolveWorkspaceDir(sessionId?: string): string | null {
    if (!sessionId) return null
    const branded = brandString<SessionId>(sessionId)
    const session = this.ctx.get('sessions')?.get(branded)
    const cwd = session?.header.cwd
    return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : null
  }

  private resolveProjectDir(sessionId?: string, overrideProjectDir?: string): { projectDir: string | null; workspaceDir: string | null } {
    const workspaceDir = this.resolveWorkspaceDir(sessionId)
    const chosen = overrideProjectDir?.trim() || this.cfg.projectDir.trim() || workspaceDir || null
    return { projectDir: chosen ? resolve(chosen) : null, workspaceDir }
  }

  private resolveOutputDir(projectDir: string, overrideOutputDir?: string): string {
    const raw = overrideOutputDir !== undefined ? overrideOutputDir.trim() : this.cfg.outputDir.trim()
    if (raw === '') return resolve(projectDir)
    return isAbsolute(raw) ? resolve(raw) : resolve(projectDir, raw)
  }

  /**
   * Inspect toolchain detection, resolved paths, and current PDF status.
   * @param request - optional session and path overrides.
   * @returns resolved LaTeX status snapshot.
   */
  @Remote
  async status(request: LatexStatusRequest): Promise<LatexStatusResponse> {
    const texBinOverride = request.texBinDir?.trim() || this.cfg.texBinDir.trim() || undefined
    const toolchain = detectLatexToolchain(texBinOverride)
    const { projectDir, workspaceDir } = this.resolveProjectDir(request.sessionId, request.projectDir)

    let resolvedMainFile: string | null = request.mainFile?.trim() || this.cfg.mainFile.trim() || null
    if (projectDir && !resolvedMainFile) {
      const listed = await listLatexFiles(projectDir)
      resolvedMainFile = listed.detectedMainFile
    }

    const resolvedOutputDir = projectDir ? this.resolveOutputDir(projectDir, request.outputDir) : null
    let pdfPath: string | null = null
    let pdfExists = false
    let pdfRelativeToWorkspace: string | null = null
    if (resolvedOutputDir && resolvedMainFile) {
      const stem = basename(resolvedMainFile, extname(resolvedMainFile))
      const candidate = join(resolvedOutputDir, `${stem}.pdf`)
      pdfPath = candidate
      pdfExists = existsSync(candidate)
      if (pdfExists) {
        pdfRelativeToWorkspace = computeWorkspaceRelativePath(workspaceDir, candidate)
      }
    }

    return {
      config: {
        ...this.cfg,
        ...(request.compiler ? { compiler: request.compiler } : {}),
      },
      toolchain,
      resolvedProjectDir: projectDir,
      workspaceDir,
      resolvedMainFile,
      resolvedOutputDir,
      pdfPath,
      pdfExists,
      pdfRelativeToWorkspace,
    }
  }

  /**
   * List LaTeX source files in the resolved project directory.
   * @param request - session and optional project directory override.
   * @returns sorted file entries and detected main `.tex` file.
   */
  @Remote
  async listFiles(request: LatexListFilesRequest): Promise<LatexListFilesResponse> {
    const { projectDir } = this.resolveProjectDir(request.sessionId, request.projectDir)
    if (!projectDir) {
      throw new Error('No LaTeX project directory is configured or active for this session.')
    }
    const { files, detectedMainFile } = await listLatexFiles(projectDir)
    return { projectDir, files, detectedMainFile }
  }

  /**
   * Read one source file from the resolved LaTeX project directory.
   * @param request - project context and relative file path.
   * @returns file content and metadata.
   */
  @Remote
  async readFile(request: LatexReadFileRequest): Promise<LatexReadFileResponse> {
    const { projectDir } = this.resolveProjectDir(request.sessionId, request.projectDir)
    if (!projectDir) {
      throw new Error('No LaTeX project directory is configured or active for this session.')
    }
    return readLatexFile(projectDir, request.path)
  }

  /**
   * Write updated UTF-8 content to a source file in the resolved project directory.
   * @param request - project context, relative file path, and new content.
   * @returns written byte count and updated mtime.
   */
  @Remote
  async writeFile(request: LatexWriteFileRequest): Promise<LatexWriteFileResponse> {
    const { projectDir } = this.resolveProjectDir(request.sessionId, request.projectDir)
    if (!projectDir) {
      throw new Error('No LaTeX project directory is configured or active for this session.')
    }
    return writeLatexFile(projectDir, request.path, request.content)
  }

  /**
   * Compile a LaTeX project to PDF and return structured diagnostics.
   * @param request - session, path, compiler, and timeout overrides.
   * @param signal - optional cancellation signal.
   * @returns compilation status, PDF location, diagnostics, and logs.
   */
  @Remote
  async compile(request: LatexCompileRequest): Promise<LatexCompileResponse> {
    return this.compileWithSignal(request)
  }

  /**
   * Compile a LaTeX project to PDF with an optional AbortSignal (for in-process callers).
   * @param request - session, path, compiler, and timeout overrides.
   * @param signal - optional cancellation signal.
   * @returns compilation status, PDF location, diagnostics, and logs.
   */
  async compileWithSignal(request: LatexCompileRequest, signal?: AbortSignal): Promise<LatexCompileResponse> {
    const { projectDir, workspaceDir } = this.resolveProjectDir(request.sessionId, request.projectDir)
    if (!projectDir) {
      throw new Error('No LaTeX project directory is configured or active for this session.')
    }
    let mainFile = request.mainFile?.trim() || this.cfg.mainFile.trim() || ''
    if (!mainFile) {
      const listed = await listLatexFiles(projectDir)
      mainFile = listed.detectedMainFile ?? ''
    }
    if (!mainFile) {
      throw new Error(`No .tex file found in LaTeX project directory "${projectDir}".`)
    }

    const compiler: LatexCompiler = request.compiler ?? this.cfg.compiler
    const texBinOverride = request.texBinDir?.trim() || this.cfg.texBinDir.trim() || undefined
    const toolchain = detectLatexToolchain(texBinOverride)
    const outputDir = this.resolveOutputDir(projectDir, request.outputDir)

    return compileLatex({
      toolchain,
      compiler,
      projectDir,
      mainFile,
      outputDir,
      extraArgs: request.extraArgs ?? this.cfg.extraArgs,
      timeoutMs: request.timeoutMs ?? this.cfg.timeoutMs,
      runBibtex: request.runBibtex ?? this.cfg.runBibtex,
      pdfRelativeToWorkspace: pdfPath => computeWorkspaceRelativePath(workspaceDir, pdfPath),
      ...(signal ? { signal } : {}),
    })
  }

  /**
   * Read a compiled PDF file as base64 for embedded browser preview.
   * @param request - absolute PDF path to read.
   * @returns PDF size and base64 payload.
   */
  @Remote
  async readPdf(request: LatexReadPdfRequest): Promise<LatexReadPdfResponse> {
    const pdfPath = resolve(request.pdfPath)
    if (extname(pdfPath).toLowerCase() !== '.pdf') {
      throw new Error(`Refusing to read non-PDF path: "${request.pdfPath}".`)
    }
    const info = await stat(pdfPath)
    if (info.size > MAX_PDF_BYTES) {
      throw new Error(`PDF exceeds the 30 MiB preview limit (${info.size} bytes).`)
    }
    const buf = await readFile(pdfPath)
    return {
      pdfPath,
      sizeBytes: buf.byteLength,
      base64: buf.toString('base64'),
    }
  }

  /**
   * Clean auxiliary build files in the resolved output directory.
   * @param request - session and optional path overrides.
   * @returns cleaned directory and list of removed files.
   */
  @Remote
  async clean(request: LatexCleanRequest): Promise<LatexCleanResponse> {
    const { projectDir } = this.resolveProjectDir(request.sessionId, request.projectDir)
    if (!projectDir) {
      throw new Error('No LaTeX project directory is configured or active for this session.')
    }
    const outputDir = this.resolveOutputDir(projectDir, request.outputDir)
    return cleanLatexArtifacts(outputDir)
  }
}

export default LatexKitService
