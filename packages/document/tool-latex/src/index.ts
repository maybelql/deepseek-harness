/**
 * Model-facing LaTeX tools for inspecting toolchain/project status, compiling
 * LaTeX sources to PDF with structured diagnostics, and cleaning auxiliary
 * build artifacts through the shared `latexKit` service.
 * @module @deepseek-ai/dsh-tool-latex
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-latex-kit'
import {
  LATEX_COMPILERS,
  type LatexCleanResponse,
  type LatexCompileResponse,
  type LatexCompiler,
  type LatexDiagnostic,
  type LatexStatusResponse,
} from '@deepseek-ai/dsh-latex-kit/types'
import { defineTool, ToolContextUnavailableError, type ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'tool-latex'

/** Required services; `latexKit` is resolved dynamically on each call. */
export const inject = ['tools', 'workingDirectory']

const MAX_DIAGNOSTICS_IN_TEXT = 30
const MAX_LOG_TAIL_CHARS = 3000

const COMPILER_ENUM = [...LATEX_COMPILERS] as const

const DIAGNOSTIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    severity: { type: 'string', enum: ['error', 'warning', 'info'] as const, required: true },
    file: { type: 'string' },
    line: { type: 'integer' },
    message: { type: 'string', required: true },
  },
} as const

/** Resolve the agent's working directory when the caller omitted `projectDir`. */
async function resolveFallbackProjectDir(
  ctx: Context,
  exec: ToolExecution,
  explicitProjectDir: string | undefined,
): Promise<{ projectDir?: string; sessionId?: string }> {
  const sessionId = exec.agent?.session.id
  if (explicitProjectDir !== undefined && explicitProjectDir.trim() !== '') {
    return { projectDir: explicitProjectDir, ...(sessionId ? { sessionId } : {}) }
  }
  if (exec.agent) {
    const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    return { projectDir: cwd, ...(sessionId ? { sessionId } : {}) }
  }
  return sessionId ? { sessionId } : {}
}

/** Require the shared `latexKit` service or fail loudly with an actionable error. */
function requireLatexKit(ctx: Context) {
  const kit = ctx.get('latex')
  if (kit === undefined) {
    throw new ToolContextUnavailableError('LaTeX service (latex) is not mounted in this environment.')
  }
  return kit
}

/** Format a single diagnostic line for concise model consumption. */
function formatDiagnostic(d: LatexDiagnostic): string {
  const loc = d.file ? (d.line !== null ? `${d.file}:${d.line}` : d.file) : (d.line !== null ? `line ${d.line}` : 'unknown')
  return `[${d.severity.toUpperCase()}] ${loc}: ${d.message}`
}

/** Render `latex_status` output into concise text for the model. */
function renderStatusText(value: LatexStatusResponse): string {
  const availableCompilers = LATEX_COMPILERS.filter(c => value.toolchain.compilers[c] !== null)
  const lines = [
    `LaTeX toolchain: ${value.toolchain.available ? 'available' : 'NOT FOUND'} (source: ${value.toolchain.source})`,
    `TeX bin dir: ${value.toolchain.texBinDir ?? '(system PATH / none)'}`,
    `Available compilers: ${availableCompilers.length > 0 ? availableCompilers.join(', ') : 'none'}`,
    `Default compiler: ${value.config.compiler}`,
    `Project dir: ${value.resolvedProjectDir ?? '(none)'}`,
    `Main .tex file: ${value.resolvedMainFile ?? '(not detected)'}`,
    `Output dir: ${value.resolvedOutputDir ?? '(none)'}`,
    `PDF: ${value.pdfPath ?? '(none)'} (${value.pdfExists ? 'exists' : 'not built yet'})`,
  ]
  return lines.join('\n')
}

/** Render `latex_compile` output into concise, actionable text for the model. */
function renderCompileText(value: LatexCompileResponse): string {
  const lines = [
    `LaTeX compile: ${value.ok ? 'SUCCESS' : 'FAILED'} (${value.compiler}, exit=${value.exitCode ?? 'null'}, ${value.durationMs}ms)`,
    `Main file: ${value.mainFile} (project: ${value.projectDir})`,
    `Output dir: ${value.outputDir}`,
    `PDF: ${value.pdfPath ?? '(none)'} (${value.pdfExists ? 'generated' : 'missing'})`,
    `Diagnostics: ${value.errorCount} error(s), ${value.warningCount} warning(s)`,
  ]
  if (value.diagnostics.length > 0) {
    lines.push('', '--- Diagnostics ---')
    for (const d of value.diagnostics.slice(0, MAX_DIAGNOSTICS_IN_TEXT)) {
      lines.push(formatDiagnostic(d))
    }
    if (value.diagnostics.length > MAX_DIAGNOSTICS_IN_TEXT) {
      lines.push(`... and ${value.diagnostics.length - MAX_DIAGNOSTICS_IN_TEXT} more diagnostics.`)
    }
  }
  if (!value.ok && value.logTail.trim() !== '') {
    const tail = value.logTail.length > MAX_LOG_TAIL_CHARS
      ? value.logTail.slice(-MAX_LOG_TAIL_CHARS)
      : value.logTail
    lines.push('', '--- Compiler Log Tail ---', tail)
  }
  return lines.join('\n')
}

/** Render `latex_clean` output into concise text for the model. */
function renderCleanText(value: LatexCleanResponse): string {
  if (value.removedFiles.length === 0) {
    return `No LaTeX auxiliary files found to clean in ${value.directory}.`
  }
  return `Cleaned ${value.removedFiles.length} auxiliary file(s) in ${value.directory}:\n${value.removedFiles.join('\n')}`
}

/**
 * Register the `latex_status`, `latex_compile`, and `latex_clean` model tools.
 * @param ctx - the Cordis plugin context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'latex_status',
    description: 'Inspect the configured or auto-detected LaTeX toolchain, available compilers, project directory, main .tex file, output directory, and PDF status.',
    parameters: {
      projectDir: { type: 'string', description: 'Optional LaTeX project directory path. Defaults to configured projectDir or current workspace.' },
      mainFile: { type: 'string', description: 'Optional main .tex file path (relative to projectDir or absolute).' },
      outputDir: { type: 'string', description: 'Optional output directory for compiled PDF and auxiliary files.' },
      texBinDir: { type: 'string', description: 'Optional TeX toolchain bin directory override (e.g. D:\\texlive\\2025\\bin\\windows).' },
      compiler: { type: 'string', enum: COMPILER_ENUM, description: 'Optional LaTeX compiler override.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          available: { type: 'boolean', required: true },
          source: { type: 'string', required: true },
          texBinDir: { type: 'string' },
          compiler: { type: 'string', enum: COMPILER_ENUM, required: true },
          resolvedProjectDir: { type: 'string' },
          resolvedMainFile: { type: 'string' },
          resolvedOutputDir: { type: 'string' },
          pdfPath: { type: 'string' },
          pdfExists: { type: 'boolean', required: true },
          summary: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const kit = requireLatexKit(ctx)
      const base = await resolveFallbackProjectDir(ctx, exec, args.projectDir)
      const res = await kit.status({
        ...base,
        ...(args.mainFile !== undefined ? { mainFile: args.mainFile } : {}),
        ...(args.outputDir !== undefined ? { outputDir: args.outputDir } : {}),
        ...(args.texBinDir !== undefined ? { texBinDir: args.texBinDir } : {}),
        ...(args.compiler !== undefined ? { compiler: args.compiler as LatexCompiler } : {}),
      })
      return {
        available: res.toolchain.available,
        source: res.toolchain.source,
        ...(res.toolchain.texBinDir !== null ? { texBinDir: res.toolchain.texBinDir } : {}),
        compiler: res.config.compiler,
        ...(res.resolvedProjectDir !== null ? { resolvedProjectDir: res.resolvedProjectDir } : {}),
        ...(res.resolvedMainFile !== null ? { resolvedMainFile: res.resolvedMainFile } : {}),
        ...(res.resolvedOutputDir !== null ? { resolvedOutputDir: res.resolvedOutputDir } : {}),
        ...(res.pdfPath !== null ? { pdfPath: res.pdfPath } : {}),
        pdfExists: res.pdfExists,
        summary: renderStatusText(res),
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: args.projectDir ? `Check LaTeX status (${args.projectDir})` : 'Check LaTeX status',
      kind: 'read',
    }),
  })), 'tool-latex.latex_status')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'latex_compile',
    description: 'Compile a LaTeX project to PDF and return structured error/warning diagnostics with file and line numbers.',
    parameters: {
      projectDir: { type: 'string', description: 'Optional LaTeX project directory path. Defaults to configured projectDir or current workspace.' },
      mainFile: { type: 'string', description: 'Optional main .tex file path (relative to projectDir or absolute).' },
      outputDir: { type: 'string', description: 'Optional output directory for compiled PDF and auxiliary files.' },
      texBinDir: { type: 'string', description: 'Optional TeX toolchain bin directory override.' },
      compiler: { type: 'string', enum: COMPILER_ENUM, description: 'LaTeX compiler to run (xelatex, pdflatex, lualatex, latexmk, tectonic).' },
      runBibtex: { type: 'boolean', description: 'Whether to run BibTeX/Biber and extra passes when using a single-pass compiler.' },
      extraArgs: { type: 'array', items: { type: 'string' }, description: 'Optional extra CLI flags passed to the compiler.' },
      timeoutMs: { type: 'integer', description: 'Optional compilation timeout in milliseconds.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          compiler: { type: 'string', enum: COMPILER_ENUM, required: true },
          exitCode: { type: 'integer' },
          durationMs: { type: 'integer', required: true },
          projectDir: { type: 'string', required: true },
          mainFile: { type: 'string', required: true },
          outputDir: { type: 'string', required: true },
          pdfPath: { type: 'string' },
          pdfExists: { type: 'boolean', required: true },
          errorCount: { type: 'integer', required: true },
          warningCount: { type: 'integer', required: true },
          diagnostics: { type: 'array', items: DIAGNOSTIC_SCHEMA, required: true },
          summary: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const kit = requireLatexKit(ctx)
      const base = await resolveFallbackProjectDir(ctx, exec, args.projectDir)
      const res = await kit.compileWithSignal({
        ...base,
        ...(args.mainFile !== undefined ? { mainFile: args.mainFile } : {}),
        ...(args.outputDir !== undefined ? { outputDir: args.outputDir } : {}),
        ...(args.texBinDir !== undefined ? { texBinDir: args.texBinDir } : {}),
        ...(args.compiler !== undefined ? { compiler: args.compiler as LatexCompiler } : {}),
        ...(args.runBibtex !== undefined ? { runBibtex: args.runBibtex } : {}),
        ...(args.extraArgs !== undefined ? { extraArgs: args.extraArgs } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      }, exec.signal)
      return {
        ok: res.ok,
        compiler: res.compiler,
        ...(res.exitCode !== null ? { exitCode: res.exitCode } : {}),
        durationMs: res.durationMs,
        projectDir: res.projectDir,
        mainFile: res.mainFile,
        outputDir: res.outputDir,
        ...(res.pdfPath !== null ? { pdfPath: res.pdfPath } : {}),
        pdfExists: res.pdfExists,
        errorCount: res.errorCount,
        warningCount: res.warningCount,
        diagnostics: res.diagnostics.slice(0, MAX_DIAGNOSTICS_IN_TEXT).map(d => ({
          severity: d.severity,
          ...(d.file !== null ? { file: d.file } : {}),
          ...(d.line !== null ? { line: d.line } : {}),
          message: d.message,
        })),
        summary: renderCompileText(res),
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: args.mainFile ? `Compile LaTeX (${args.mainFile})` : 'Compile LaTeX',
      kind: 'other',
      ...(args.mainFile ? { locations: [{ path: args.mainFile }] } : {}),
    }),
  })), 'tool-latex.latex_compile')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'latex_clean',
    description: 'Clean LaTeX auxiliary build files (.aux, .log, .out, .toc, .synctex.gz, etc.) without removing .tex, .bib, or .pdf files.',
    parameters: {
      projectDir: { type: 'string', description: 'Optional LaTeX project directory path. Defaults to configured projectDir or current workspace.' },
      outputDir: { type: 'string', description: 'Optional output directory to clean.' },
      mainFile: { type: 'string', description: 'Optional main .tex file path.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          directory: { type: 'string', required: true },
          removedFiles: { type: 'array', items: { type: 'string' }, required: true },
          summary: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const kit = requireLatexKit(ctx)
      const base = await resolveFallbackProjectDir(ctx, exec, args.projectDir)
      const res = await kit.clean({
        ...base,
        ...(args.outputDir !== undefined ? { outputDir: args.outputDir } : {}),
        ...(args.mainFile !== undefined ? { mainFile: args.mainFile } : {}),
      })
      return {
        directory: res.directory,
        removedFiles: res.removedFiles,
        summary: renderCleanText(res),
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: args.outputDir ? `Clean LaTeX artifacts (${args.outputDir})` : 'Clean LaTeX artifacts',
      kind: 'other',
    }),
  })), 'tool-latex.latex_clean')
}
