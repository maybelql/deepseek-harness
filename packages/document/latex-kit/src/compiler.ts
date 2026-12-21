/**
 * Subprocess LaTeX compiler runner and auxiliary artifact cleaner.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { basename, delimiter, extname, join, resolve } from 'node:path'
import { parseLatexLog } from './log-parser.ts'
import type { LatexCompileResponse, LatexCompiler, LatexToolchainInfo } from './types.ts'

const MAX_LOG_CHARS = 256 * 1024
const LOG_TAIL_CHARS = 6000

const AUX_EXTENSIONS = new Set([
  '.aux', '.log', '.out', '.toc', '.lof', '.lot', '.fls', '.fdb_latexmk',
  '.synctex', '.gz', '.bbl', '.blg', '.bcf', '.xml', '.nav', '.snm', '.vrb',
  '.idx', '.ilg', '.ind', '.xdv', '.dvi',
])

function isAuxFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.synctex.gz') || lower.endsWith('.run.xml')) return true
  const ext = extname(lower)
  if (ext === '.gz' || ext === '.xml') return false
  return AUX_EXTENSIONS.has(ext)
}

function buildEnvWithTexBin(texBinDir: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (!texBinDir) return env
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH'
  const existing = env[pathKey] ?? ''
  env[pathKey] = existing ? `${texBinDir}${delimiter}${existing}` : texBinDir
  return env
}

interface SpawnOutput {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

async function runProcess(
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<SpawnOutput> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const append = (cur: string, chunk: Buffer): string => {
      if (cur.length >= MAX_LOG_CHARS) return cur
      const next = cur + chunk.toString('utf8')
      return next.length > MAX_LOG_CHARS ? next.slice(0, MAX_LOG_CHARS) : next
    }

    child.stdout?.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk) })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, options.timeoutMs)

    const onAbort = (): void => { child.kill() }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      rejectPromise(err)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolvePromise({ exitCode: code, stdout, stderr, timedOut })
    })
  })
}

function buildCompilerArgs(
  compiler: LatexCompiler,
  mainFile: string,
  outputDir: string,
  extraArgs: readonly string[],
): string[] {
  if (compiler === 'latexmk') {
    return [
      '-xelatex',
      '-interaction=nonstopmode',
      '-file-line-error',
      '-synctex=1',
      `-outdir=${outputDir}`,
      ...extraArgs,
      mainFile,
    ]
  }
  if (compiler === 'tectonic') {
    return [
      '--outdir',
      outputDir,
      '--synctex',
      ...extraArgs,
      mainFile,
    ]
  }
  return [
    '-interaction=nonstopmode',
    '-file-line-error',
    '-synctex=1',
    `-output-directory=${outputDir}`,
    ...extraArgs,
    mainFile,
  ]
}

/** Input options for `compileLatex`. */
export interface CompileLatexOptions {
  readonly toolchain: LatexToolchainInfo
  readonly compiler: LatexCompiler
  readonly projectDir: string
  readonly mainFile: string
  readonly outputDir: string
  readonly extraArgs: readonly string[]
  readonly timeoutMs: number
  readonly runBibtex: boolean
  readonly pdfRelativeToWorkspace: (pdfPath: string) => string | null
  readonly signal?: AbortSignal
}

/**
 * Compile a LaTeX document to PDF using the resolved toolchain and return
 * structured diagnostics, exit code, timing, and PDF metadata.
 * @param opts - resolved compilation options.
 * @returns structured compilation result.
 */
export async function compileLatex(opts: CompileLatexOptions): Promise<LatexCompileResponse> {
  const startedAt = Date.now()
  const executable = opts.toolchain.compilers[opts.compiler]
  const absProjectDir = resolve(opts.projectDir)
  const absOutputDir = resolve(opts.outputDir)
  const stem = basename(opts.mainFile, extname(opts.mainFile))
  const expectedPdfPath = join(absOutputDir, `${stem}.pdf`)

  if (!executable) {
    const msg = `LaTeX compiler "${opts.compiler}" was not found. Configure texBinDir (e.g. D:\\texlive\\2025\\bin\\windows) in LaTeX settings or install a TeX distribution.`
    return {
      ok: false,
      compiler: opts.compiler,
      command: opts.compiler,
      exitCode: null,
      durationMs: Date.now() - startedAt,
      projectDir: absProjectDir,
      mainFile: opts.mainFile,
      outputDir: absOutputDir,
      pdfPath: null,
      pdfExists: false,
      pdfRelativeToWorkspace: null,
      diagnostics: [{ severity: 'error', file: null, line: null, message: msg }],
      errorCount: 1,
      warningCount: 0,
      logTail: msg,
      rawLog: msg,
    }
  }

  await mkdir(absOutputDir, { recursive: true })
  const env = buildEnvWithTexBin(opts.toolchain.texBinDir)
  const args = buildCompilerArgs(opts.compiler, opts.mainFile, absOutputDir, opts.extraArgs)
  const command = [executable, ...args].join(' ')

  let combinedStdout = ''
  let combinedStderr = ''
  let lastExit: number | null = null
  let timedOut = false

  const firstRun = await runProcess(executable, args, {
    cwd: absProjectDir,
    env,
    timeoutMs: opts.timeoutMs,
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  combinedStdout += firstRun.stdout
  combinedStderr += firstRun.stderr
  lastExit = firstRun.exitCode
  timedOut = firstRun.timedOut

  if (
    opts.runBibtex
    && !timedOut
    && lastExit === 0
    && opts.compiler !== 'latexmk'
    && opts.compiler !== 'tectonic'
  ) {
    const bcfPath = join(absOutputDir, `${stem}.bcf`)
    const auxPath = join(absOutputDir, `${stem}.aux`)
    const bibTool = existsSync(bcfPath) && opts.toolchain.biberPath
      ? { exe: opts.toolchain.biberPath, bibArgs: ['--input-directory', absOutputDir, '--output-directory', absOutputDir, stem] }
      : existsSync(auxPath) && opts.toolchain.bibtexPath
        ? { exe: opts.toolchain.bibtexPath, bibArgs: [join(absOutputDir, stem)] }
        : null

    if (bibTool) {
      const bibRun = await runProcess(bibTool.exe, bibTool.bibArgs, {
        cwd: absProjectDir,
        env,
        timeoutMs: opts.timeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
      combinedStdout += `\n--- bibliography ---\n${bibRun.stdout}`
      combinedStderr += bibRun.stderr
      for (let pass = 0; pass < 2; pass += 1) {
        const nextRun = await runProcess(executable, args, {
          cwd: absProjectDir,
          env,
          timeoutMs: opts.timeoutMs,
          ...(opts.signal ? { signal: opts.signal } : {}),
        })
        combinedStdout += `\n--- pass ${pass + 2} ---\n${nextRun.stdout}`
        combinedStderr += nextRun.stderr
        lastExit = nextRun.exitCode
        if (nextRun.timedOut) {
          timedOut = true
          break
        }
      }
    }
  }

  const logPath = join(absOutputDir, `${stem}.log`)
  let fileLog = ''
  if (existsSync(logPath)) {
    try {
      const raw = await readFile(logPath, 'utf8')
      fileLog = raw.length > MAX_LOG_CHARS ? raw.slice(-MAX_LOG_CHARS) : raw
    } catch {
      fileLog = ''
    }
  }

  const combinedLog = [combinedStdout, combinedStderr].filter(Boolean).join('\n')
  const rawLog = fileLog || combinedLog
  const diagnostics = parseLatexLog(combinedLog.length > 0 ? `${combinedLog}\n${fileLog}` : fileLog)
  if (timedOut) {
    diagnostics.unshift({
      severity: 'error',
      file: null,
      line: null,
      message: `Compilation timed out after ${opts.timeoutMs}ms.`,
    })
  }

  const pdfExists = existsSync(expectedPdfPath)
  const errorCount = diagnostics.filter(d => d.severity === 'error').length
  const warningCount = diagnostics.filter(d => d.severity === 'warning').length
  const ok = !timedOut && lastExit === 0 && pdfExists
  const logTail = rawLog.length > LOG_TAIL_CHARS ? rawLog.slice(-LOG_TAIL_CHARS) : rawLog

  return {
    ok,
    compiler: opts.compiler,
    command,
    exitCode: lastExit,
    durationMs: Date.now() - startedAt,
    projectDir: absProjectDir,
    mainFile: opts.mainFile,
    outputDir: absOutputDir,
    pdfPath: pdfExists ? expectedPdfPath : null,
    pdfExists,
    pdfRelativeToWorkspace: pdfExists ? opts.pdfRelativeToWorkspace(expectedPdfPath) : null,
    diagnostics,
    errorCount,
    warningCount,
    logTail,
    rawLog,
  }
}

/**
 * Remove standard LaTeX auxiliary files from `outputDir` without touching
 * `.tex`, `.bib`, or `.pdf` files.
 * @param outputDir - absolute directory to clean.
 * @returns list of removed filenames.
 */
export async function cleanLatexArtifacts(outputDir: string): Promise<{ directory: string; removedFiles: string[] }> {
  const dir = resolve(outputDir)
  if (!existsSync(dir)) return { directory: dir, removedFiles: [] }
  const entries = await readdir(dir, { withFileTypes: true })
  const removedFiles: string[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!isAuxFileName(entry.name)) continue
    await rm(join(dir, entry.name), { force: true })
    removedFiles.push(entry.name)
  }
  removedFiles.sort()
  return { directory: dir, removedFiles }
}
