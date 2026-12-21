import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanLatexArtifacts, compileLatex } from '../src/compiler.ts'
import { computeWorkspaceRelativePath, listLatexFiles, resolveSafeProjectPath } from '../src/files.ts'
import { parseLatexLog } from '../src/log-parser.ts'
import { detectLatexToolchain } from '../src/toolchain.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-latex-kit-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('@deepseek-ai/dsh-latex-kit', () => {
  it('parses file-line errors, classic ! errors, and warnings from logs', () => {
    const log = [
      './main.tex:14: Undefined control sequence.',
      '! Missing $ inserted.',
      'l.27 x_1 + y_2',
      'LaTeX Warning: Reference `fig:one` on page 2 undefined on input line 33.',
      'Overfull \\hbox (12.3pt too wide) in paragraph at lines 40--42',
    ].join('\n')
    const diags = parseLatexLog(log)
    expect(diags.some(d => d.severity === 'error' && d.file === './main.tex' && d.line === 14)).toBe(true)
    expect(diags.some(d => d.severity === 'error' && d.line === 27 && d.message.includes('Missing $'))).toBe(true)
    expect(diags.some(d => d.severity === 'warning' && d.line === 33)).toBe(true)
    expect(diags.some(d => d.severity === 'warning' && d.line === 40)).toBe(true)
  })

  it('lists .tex/.bib files, detects main.tex, and blocks path traversal', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'chapter1.tex'), '\\section{Intro}\n', 'utf8')
    await writeFile(join(dir, 'main.tex'), '\\documentclass{article}\n\\begin{document}Hello\\end{document}\n', 'utf8')
    await writeFile(join(dir, 'refs.bib'), '@article{a, title={A}}\n', 'utf8')
    await writeFile(join(dir, 'notes.txt'), 'ignored', 'utf8')

    const listed = await listLatexFiles(dir)
    expect(listed.detectedMainFile).toBe('main.tex')
    expect(listed.files.map(f => f.path)).toEqual(['chapter1.tex', 'main.tex', 'refs.bib'])
    expect(() => resolveSafeProjectPath(dir, '../outside.tex')).toThrow(/escapes/i)
    expect(computeWorkspaceRelativePath(dir, join(dir, 'build', 'main.pdf'))).toBe('build/main.pdf')
    expect(computeWorkspaceRelativePath(dir, join(dir, '..', 'other.pdf'))).toBeNull()
  })

  it('cleans auxiliary artifacts without deleting .tex, .bib, or .pdf', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'main.tex'), 'tex', 'utf8')
    await writeFile(join(dir, 'main.pdf'), 'pdf', 'utf8')
    await writeFile(join(dir, 'main.aux'), 'aux', 'utf8')
    await writeFile(join(dir, 'main.log'), 'log', 'utf8')
    await writeFile(join(dir, 'main.synctex.gz'), 'gz', 'utf8')

    const cleaned = await cleanLatexArtifacts(dir)
    expect(cleaned.removedFiles).toEqual(['main.aux', 'main.log', 'main.synctex.gz'])
    const after = await listLatexFiles(dir)
    expect(after.files.map(f => f.path)).toEqual(['main.tex'])
  })

  it('reports missing compiler cleanly when configured bin dir does not exist', async () => {
    const dir = await makeTempDir()
    const tc = detectLatexToolchain(join(dir, 'nonexistent-bin'))
    expect(tc.source).toBe('configured')
    expect(tc.available).toBe(false)

    const result = await compileLatex({
      toolchain: tc,
      compiler: 'xelatex',
      projectDir: dir,
      mainFile: 'main.tex',
      outputDir: join(dir, 'build'),
      extraArgs: [],
      timeoutMs: 10000,
      runBibtex: false,
      pdfRelativeToWorkspace: () => null,
    })
    expect(result.ok).toBe(false)
    expect(result.errorCount).toBe(1)
  })
})
