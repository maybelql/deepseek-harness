import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolContextUnavailableError, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import * as toolLatex from '../src/index.ts'

function createHarness(latexKit?: Record<string, ReturnType<typeof vi.fn>>) {
  const registered = new Map<string, ToolDefinition<Record<string, unknown>, unknown>>()
  const ctx = new Context()
  ctx.provide('tools', {
    register(tool: ToolDefinition<Record<string, unknown>, unknown>) {
      registered.set(tool.name, tool)
      return () => { registered.delete(tool.name) }
    },
  } as never)
  ctx.provide('workingDirectory', {
    ensure: vi.fn(async () => '/mock/workspace'),
  } as never)
  if (latexKit) {
    ctx.provide('latex', latexKit as never)
  }
  toolLatex.apply(ctx)
  return { ctx, registered }
}

describe('@deepseek-ai/dsh-tool-latex', () => {
  it('registers latex_status, latex_compile, and latex_clean', () => {
    const { registered } = createHarness()
    expect([...registered.keys()].sort()).toEqual(['latex_clean', 'latex_compile', 'latex_status'])
  })

  it('fails with ToolContextUnavailableError when latexKit is missing', async () => {
    const { registered } = createHarness()
    const tool = registered.get('latex_status')!
    await expect(tool.execute({}, { signal: new AbortController().signal } as never)).rejects.toThrow(ToolContextUnavailableError)
  })

  it('invokes latexKit.compile and formats error diagnostics', async () => {
    const compileWithSignal = vi.fn(async () => ({
      ok: false,
      compiler: 'xelatex' as const,
      command: 'xelatex main.tex',
      exitCode: 1,
      durationMs: 420,
      projectDir: '/mock/workspace',
      mainFile: 'main.tex',
      outputDir: '/mock/workspace/build',
      pdfPath: null,
      pdfExists: false,
      pdfRelativeToWorkspace: null,
      diagnostics: [
        { severity: 'error' as const, file: 'main.tex', line: 12, message: 'Undefined control sequence \\foo' },
      ],
      errorCount: 1,
      warningCount: 0,
      logTail: '! Undefined control sequence.\nl.12 \\foo',
      rawLog: '! Undefined control sequence.\nl.12 \\foo',
    }))
    const { registered } = createHarness({ compileWithSignal })
    const tool = registered.get('latex_compile')!
    const result = await tool.execute({ mainFile: 'main.tex' }, { signal: new AbortController().signal } as never) as { ok: boolean; summary: string }
    expect(compileWithSignal).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(false)
    expect(result.summary).toContain('FAILED')
    expect(result.summary).toContain('[ERROR] main.tex:12: Undefined control sequence \\foo')
  })

  it('invokes latexKit.clean and reports removed files', async () => {
    const clean = vi.fn(async () => ({
      directory: '/mock/workspace/build',
      removedFiles: ['main.aux', 'main.log'],
    }))
    const { registered } = createHarness({ clean })
    const tool = registered.get('latex_clean')!
    const result = await tool.execute({}, { signal: new AbortController().signal } as never) as { removedFiles: string[]; summary: string }
    expect(result.removedFiles).toEqual(['main.aux', 'main.log'])
    expect(result.summary).toContain('Cleaned 2 auxiliary file(s)')
  })
})
