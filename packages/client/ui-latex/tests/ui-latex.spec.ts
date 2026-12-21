import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { LatexWorkspaceController } from '../src/client/latex-store.ts'

describe('@deepseek-ai/dsh-client-ui-latex', () => {
  it('loads status, lists files, opens main .tex, compiles, and opens workspace PDF in sidebarRight', async () => {
    const openResource = vi.fn()
    const status = vi.fn(async () => ({
      ok: true as const,
      value: {
        config: {
          texBinDir: 'D:\\texlive\\2025\\bin\\windows',
          compiler: 'xelatex' as const,
          projectDir: '',
          mainFile: '',
          outputDir: 'build',
          extraArgs: [],
          timeoutMs: 120000,
          runBibtex: false,
        },
        toolchain: {
          texBinDir: 'D:\\texlive\\2025\\bin\\windows',
          source: 'configured' as const,
          compilers: {
            xelatex: 'D:\\texlive\\2025\\bin\\windows\\xelatex.exe',
            pdflatex: 'D:\\texlive\\2025\\bin\\windows\\pdflatex.exe',
            lualatex: null,
            latexmk: null,
            tectonic: null,
          },
          bibtexPath: null,
          biberPath: null,
          synctexPath: null,
          available: true,
        },
        resolvedProjectDir: 'D:\\paper',
        workspaceDir: 'D:\\paper',
        resolvedMainFile: 'main.tex',
        resolvedOutputDir: 'D:\\paper\\build',
        pdfPath: 'D:\\paper\\build\\main.pdf',
        pdfExists: true,
        pdfRelativeToWorkspace: 'build/main.pdf',
      },
    }))
    const listFiles = vi.fn(async () => ({
      ok: true as const,
      value: {
        projectDir: 'D:\\paper',
        files: [{ path: 'main.tex', name: 'main.tex', ext: '.tex', sizeBytes: 42, mtimeMs: 1, isMainCandidate: true }],
        detectedMainFile: 'main.tex',
      },
    }))
    const readFile = vi.fn(async () => ({
      ok: true as const,
      value: { path: 'main.tex', absolutePath: 'D:\\paper\\main.tex', content: '\\documentclass{article}\n\\begin{document}Hi\\end{document}', mtimeMs: 1 },
    }))
    const writeFile = vi.fn(async () => ({
      ok: true as const,
      value: { path: 'main.tex', absolutePath: 'D:\\paper\\main.tex', bytes: 60, mtimeMs: 2 },
    }))
    const compile = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true,
        compiler: 'xelatex' as const,
        command: 'xelatex main.tex',
        exitCode: 0,
        durationMs: 310,
        projectDir: 'D:\\paper',
        mainFile: 'main.tex',
        outputDir: 'D:\\paper\\build',
        pdfPath: 'D:\\paper\\build\\main.pdf',
        pdfExists: true,
        pdfRelativeToWorkspace: 'build/main.pdf',
        diagnostics: [],
        errorCount: 0,
        warningCount: 0,
        logTail: 'Output written on main.pdf',
        rawLog: 'Output written on main.pdf',
      },
    }))

    const ctx = new Context()
    ctx.provide('remote', { latex: { status, listFiles, readFile, writeFile, compile } } as never)
    ctx.provide('sidebarRight', { openResource } as never)

    const sessionId = brandString<SessionId>('sess-1')
    const controller = new LatexWorkspaceController(ctx, sessionId)

    await controller.refresh(false)
    expect(controller.store.getSnapshot().activeFile).toBe('main.tex')
    expect(controller.store.getSnapshot().content).toContain('\\documentclass{article}')

    controller.setContent('\\documentclass{article}\n\\begin{document}Updated\\end{document}')
    expect(controller.store.getSnapshot().dirty).toBe(true)

    await controller.compile()
    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(compile).toHaveBeenCalledTimes(1)
    expect(controller.store.getSnapshot().lastCompile?.ok).toBe(true)

    await controller.viewPdf()
    expect(openResource).toHaveBeenCalledWith('dsh-resource://file/session/sess-1/build/main.pdf')
    controller.dispose()
  })
})
