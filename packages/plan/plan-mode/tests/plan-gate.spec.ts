import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  DEFAULT_MUTATING_TOOLS,
  ENTER_PLAN_MODE,
  EXIT_PLAN_MODE,
  isBlockedInPlanMode,
  persistPlanArtifact,
  resolveConfig,
  resolvePlanFilePath,
} from '../src/index.ts'
import type { PlanModeConfig } from '../src/index.ts'

const mutatingTools = new Set(DEFAULT_MUTATING_TOOLS)
const cwd = path.resolve('plan-gate-workspace')
const planFile = path.join(cwd, '.dsh', 'plans', 'session-1.md')

function gate(toolName: string, args: unknown = {}, overrides: { allowedPlanFilePath?: string; cwd?: string } = {}) {
  return isBlockedInPlanMode(toolName, args, {
    mutatingTools,
    allowedPlanFilePath: overrides.allowedPlanFilePath ?? planFile,
    ...overrides.cwd === undefined ? {} : { cwd: overrides.cwd },
  })
}

describe('isBlockedInPlanMode', () => {
  it('blocks mutating file and shell tools in plan mode', () => {
    for (const tool of ['write_file', 'edit_file', 'write', 'edit', 'apply_patch', 'bash', 'pwsh', 'shell']) {
      const decision = gate(tool, { path: path.join(cwd, 'src', 'index.ts'), command: 'rm -rf .' })
      expect(decision.blocked).toBe(true)
      expect(decision.reason).toContain('Plan Mode')
      expect(decision.reason).toContain(EXIT_PLAN_MODE)
    }
  })

  it('allows read-only tools and plan-mode control tools', () => {
    for (const tool of [
      'read',
      'read_image',
      'glob',
      'grep',
      'ask_user_question',
      'todo_write',
      'todo_read',
      ENTER_PLAN_MODE,
      EXIT_PLAN_MODE,
    ]) {
      expect(gate(tool, { path: path.join(cwd, 'src', 'index.ts') }).blocked).toBe(false)
    }
  })

  it('allows writes to the designated plan file through each path argument spelling', () => {
    for (const args of [
      { path: planFile, content: '# Plan' },
      { file_path: planFile, content: '# Plan' },
      { filePath: planFile, content: '# Plan' },
      { path: '.dsh/plans/session-1.md', content: '# Plan' },
    ]) {
      expect(gate('write_file', args, { cwd }).blocked).toBe(false)
      expect(gate('edit_file', args, { cwd }).blocked).toBe(false)
    }
  })

  it('blocks writes to arbitrary repository files even when another path argument is present', () => {
    expect(gate('write_file', { path: path.join(cwd, 'src', 'app.ts'), content: 'x' }).blocked).toBe(true)
    expect(gate('edit_file', { file_path: '../outside.md' }, { cwd }).blocked).toBe(true)
    expect(gate('write_file', { file_path: path.join(path.dirname(planFile), 'other.md') }).blocked).toBe(true)
    // Non-file mutating tools cannot use the plan-file exception.
    expect(gate('bash', { path: planFile, command: 'echo hi' }).blocked).toBe(true)
    expect(gate('apply_patch', { path: planFile, input: 'patch' }).blocked).toBe(true)
  })

  it('blocks the plan file too when no allowed plan path is known', () => {
    const decision = isBlockedInPlanMode('write_file', { path: planFile }, { mutatingTools })
    expect(decision.blocked).toBe(true)
  })
})

describe('plan file artifacts', () => {
  it('resolves plan paths under the configured plan directory and sanitizes the session id', () => {
    const resolved = resolvePlanFilePath(cwd, 'session-1')
    expect(resolved).toBe(path.resolve(cwd, '.dsh', 'plans', 'session-1.md'))
    expect(resolvePlanFilePath(cwd, 'session-2', '.plans'))
      .toBe(path.resolve(cwd, '.plans', 'session-2.md'))

    const traversal = resolvePlanFilePath(cwd, '../../escape', '.plans')
    expect(path.dirname(traversal)).toBe(path.resolve(cwd, '.plans'))
    expect(path.basename(traversal).endsWith('.md')).toBe(true)
    expect(path.relative(path.resolve(cwd, '.plans'), traversal)).not.toContain('..')
  })

  it('persists atomically, creates parent directories, and detects edits', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-plan-artifact-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const file = path.join(dir, 'nested', 'plans', 'session.md')
    const firstPlan = '# Plan\n\n1. Inspect\n2. Implement\n'

    const first = await persistPlanArtifact(file, firstPlan)
    expect(first).toEqual({ filePath: file, planWasEdited: false })
    expect(await readFile(file, 'utf8')).toBe(firstPlan)

    const unchanged = await persistPlanArtifact(file, firstPlan)
    expect(unchanged).toEqual({ filePath: file, planWasEdited: false })

    const revisedPlan = '# Plan\n\n1. Inspect\n2. Test\n3. Implement\n'
    const revised = await persistPlanArtifact(file, revisedPlan)
    expect(revised).toEqual({ filePath: file, planWasEdited: true })
    expect(await readFile(file, 'utf8')).toBe(revisedPlan)
  })
})

describe('resolveConfig compatibility', () => {
  it('keeps accepting the bare section config and returns a detached copy', () => {
    const config: PlanModeConfig = { section: 'Plan first.' }
    const resolved = resolveConfig(config)
    expect(resolved).toEqual({ section: 'Plan first.' })
    expect(resolved).not.toBe(config)
  })

  it('accepts the optional gating and plan-directory fields', () => {
    const config: PlanModeConfig = {
      section: 'Plan first.',
      enforceToolGate: true,
      mutatingTools: ['write_file', 'bash'],
      planDirectory: '.plans',
    }
    const resolved = resolveConfig(config)
    expect(resolved).toEqual(config)
    expect(resolved).not.toBe(config)
    expect(resolved.mutatingTools).not.toBe(config.mutatingTools)
  })

  it('still rejects unknown keys with the original error message', () => {
    expect(() => resolveConfig({ section: 'Plan first.', tools: ['read'] } as unknown as PlanModeConfig))
      .toThrow('unknown key(s) tools — config is { section }')
  })

  it('validates optional field types', () => {
    expect(() => resolveConfig({ section: 's', enforceToolGate: 'yes' } as unknown as PlanModeConfig))
      .toThrow('`enforceToolGate` must be a boolean')
    expect(() => resolveConfig({ section: 's', mutatingTools: [''] } as unknown as PlanModeConfig))
      .toThrow('`mutatingTools` must be an array of non-empty tool names')
    expect(() => resolveConfig({ section: 's', planDirectory: '  ' } as unknown as PlanModeConfig))
      .toThrow('`planDirectory` must be a non-empty string')
  })
})
