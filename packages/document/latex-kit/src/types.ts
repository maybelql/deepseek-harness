/**
 * Client-safe types for the LaTeX host service and `latex` Remote namespace.
 * Contains no Node.js built-in imports.
 * @module @deepseek-ai/dsh-latex-kit/types
 */

/** Supported LaTeX compiler engines. */
export const LATEX_COMPILERS = ['xelatex', 'pdflatex', 'lualatex', 'latexmk', 'tectonic'] as const

/** One supported LaTeX compiler identifier. */
export type LatexCompiler = (typeof LATEX_COMPILERS)[number]

/** Validated configuration of `@deepseek-ai/dsh-latex-kit`. */
export interface LatexConfig {
  /** Explicit TeX toolchain `bin` directory, or empty string for auto-detection. */
  texBinDir: string
  /** Default compiler engine. */
  compiler: LatexCompiler
  /** Explicit default LaTeX project directory, or empty string to follow the session workspace. */
  projectDir: string
  /** Explicit main `.tex` file (relative to `projectDir` or absolute), or empty string to auto-detect. */
  mainFile: string
  /** Output directory for compiled PDF and auxiliary files (relative to `projectDir` or absolute). */
  outputDir: string
  /** Additional CLI flags passed to the compiler. */
  extraArgs: string[]
  /** Compilation timeout in milliseconds. */
  timeoutMs: number
  /** Whether to run BibTeX/Biber + follow-up passes for single-pass compilers. */
  runBibtex: boolean
}

/** Probed local TeX toolchain status. */
export interface LatexToolchainInfo {
  readonly texBinDir: string | null
  readonly source: 'configured' | 'auto-detected' | 'path' | 'missing'
  readonly compilers: Record<LatexCompiler, string | null>
  readonly bibtexPath: string | null
  readonly biberPath: string | null
  readonly synctexPath: string | null
  readonly available: boolean
}

/** One parsed error, warning, or informational diagnostic from a LaTeX log. */
export interface LatexDiagnostic {
  readonly severity: 'error' | 'warning' | 'info'
  readonly file: string | null
  readonly line: number | null
  readonly message: string
  readonly raw?: string
}

/** One LaTeX-related file discovered under the project directory. */
export interface LatexFileEntry {
  readonly path: string
  readonly name: string
  readonly ext: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly isMainCandidate: boolean
}

/** Request payload for `latex/status`. */
export interface LatexStatusRequest {
  readonly sessionId?: string
  readonly texBinDir?: string
  readonly projectDir?: string
  readonly mainFile?: string
  readonly outputDir?: string
  readonly compiler?: LatexCompiler
}

/** Response payload for `latex/status`. */
export interface LatexStatusResponse {
  readonly config: LatexConfig
  readonly toolchain: LatexToolchainInfo
  readonly resolvedProjectDir: string | null
  readonly workspaceDir: string | null
  readonly resolvedMainFile: string | null
  readonly resolvedOutputDir: string | null
  readonly pdfPath: string | null
  readonly pdfExists: boolean
  readonly pdfRelativeToWorkspace: string | null
}

/** Request payload for `latex/listFiles`. */
export interface LatexListFilesRequest {
  readonly sessionId?: string
  readonly projectDir?: string
}

/** Response payload for `latex/listFiles`. */
export interface LatexListFilesResponse {
  readonly projectDir: string
  readonly files: LatexFileEntry[]
  readonly detectedMainFile: string | null
}

/** Request payload for `latex/readFile`. */
export interface LatexReadFileRequest {
  readonly sessionId?: string
  readonly projectDir?: string
  readonly path: string
}

/** Response payload for `latex/readFile`. */
export interface LatexReadFileResponse {
  readonly path: string
  readonly absolutePath: string
  readonly content: string
  readonly mtimeMs: number
}

/** Request payload for `latex/writeFile`. */
export interface LatexWriteFileRequest {
  readonly sessionId?: string
  readonly projectDir?: string
  readonly path: string
  readonly content: string
}

/** Response payload for `latex/writeFile`. */
export interface LatexWriteFileResponse {
  readonly path: string
  readonly absolutePath: string
  readonly bytes: number
  readonly mtimeMs: number
}

/** Request payload for `latex/compile`. */
export interface LatexCompileRequest {
  readonly sessionId?: string
  readonly texBinDir?: string
  readonly projectDir?: string
  readonly mainFile?: string
  readonly outputDir?: string
  readonly compiler?: LatexCompiler
  readonly extraArgs?: string[]
  readonly timeoutMs?: number
  readonly runBibtex?: boolean
}

/** Response payload for `latex/compile`. */
export interface LatexCompileResponse {
  readonly ok: boolean
  readonly compiler: LatexCompiler
  readonly command: string
  readonly exitCode: number | null
  readonly durationMs: number
  readonly projectDir: string
  readonly mainFile: string
  readonly outputDir: string
  readonly pdfPath: string | null
  readonly pdfExists: boolean
  readonly pdfRelativeToWorkspace: string | null
  readonly diagnostics: LatexDiagnostic[]
  readonly errorCount: number
  readonly warningCount: number
  readonly logTail: string
  readonly rawLog: string
}

/** Request payload for `latex/readPdf`. */
export interface LatexReadPdfRequest {
  readonly sessionId?: string
  readonly pdfPath: string
}

/** Response payload for `latex/readPdf`. */
export interface LatexReadPdfResponse {
  readonly pdfPath: string
  readonly sizeBytes: number
  readonly base64: string
}

/** Request payload for `latex/clean`. */
export interface LatexCleanRequest {
  readonly sessionId?: string
  readonly projectDir?: string
  readonly outputDir?: string
  readonly mainFile?: string
}

/** Response payload for `latex/clean`. */
export interface LatexCleanResponse {
  readonly directory: string
  readonly removedFiles: string[]
}
