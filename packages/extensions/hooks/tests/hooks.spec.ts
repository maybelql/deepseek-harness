import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import HooksService, {
  computeHookFingerprint,
  matchesHook,
  runCommandHook,
  type HookDefinition,
  type HooksConfig,
} from '../src/index.ts'

const ALLOW_SCRIPT = "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{const payload=JSON.parse(input);console.log(JSON.stringify({decision:'allow',reason:payload.toolName}));});"
const DENY_SCRIPT = "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{console.log(JSON.stringify({decision:'deny',reason:'bash is blocked'}));});"
const EXIT_TWO_SCRIPT = "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{process.stderr.write('blocked by policy');process.exitCode=2;});"
const SLOW_SCRIPT = 'setInterval(() => {}, 1000)'

const dirs: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-'))
  dirs.push(dir)
  return dir
}

function nodeHook(id: string, code: string, overrides: Partial<HookDefinition> = {}): HookDefinition {
  return {
    id,
    event: 'PreToolUse',
    command: process.execPath,
    args: ['-e', code],
    scope: 'global',
    ...overrides,
  }
}

function markerScript(markerPath: string): string {
  return `const fs=require('node:fs');let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(markerPath)},input);console.log(JSON.stringify({decision:'allow'}));});`
}

function projectHook(id: string, markerPath: string): Record<string, unknown> {
  return {
    id,
    event: 'PreToolUse',
    matcher: 'Bash',
    command: process.execPath,
    args: ['-e', markerScript(markerPath)],
    enabled: true,
  }
}

function writeHookConfig(root: string, hooks: readonly unknown[]): string {
  const configDir = join(root, '.dsh')
  mkdirSync(configDir, { recursive: true })
  const filePath = join(configDir, 'hooks.json')
  writeFileSync(filePath, JSON.stringify({ hooks }))
  return filePath
}

async function mountHooks(overrides: Partial<HooksConfig>): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(HooksService, {
    defaultTimeoutMs: 5000,
    maxOutputBytes: 64 * 1024,
    ...overrides,
  })
  return ctx
}

describe('matchesHook', () => {
  it('matches every target for absent, empty, and wildcard matchers', () => {
    expect(matchesHook(undefined, 'read_file')).toBe(true)
    expect(matchesHook('', 'read_file')).toBe(true)
    expect(matchesHook('*', 'read_file')).toBe(true)
    expect(matchesHook('*', undefined)).toBe(true)
  })

  it('matches exact tool names and rejects non-matches', () => {
    expect(matchesHook('read_file', 'read_file')).toBe(true)
    expect(matchesHook('read_file', 'write_file')).toBe(false)
    expect(matchesHook('read_file', undefined)).toBe(false)
  })

  it('treats non-exact patterns as regular expressions', () => {
    expect(matchesHook('^read_.*$', 'read_file')).toBe(true)
    expect(matchesHook('^read_.*$', 'write_file')).toBe(false)
    expect(matchesHook('bash|shell', 'shell')).toBe(true)
  })

  it('contains invalid regex patterns as non-matches', () => {
    expect(() => matchesHook('([', 'bash')).not.toThrow()
    expect(matchesHook('([', 'bash')).toBe(false)
  })
})

describe('runCommandHook', () => {
  it('passes the JSON payload on stdin and parses an allow decision', async () => {
    const dir = tempDir()
    const record = await runCommandHook(
      nodeHook('allow-hook', ALLOW_SCRIPT),
      { event: 'PreToolUse', toolName: 'read_file', args: { path: 'a.ts' }, cwd: dir },
      { timeoutMs: 5000, maxOutputBytes: 64 * 1024, cwd: dir },
    )
    expect(record.hookId).toBe('allow-hook')
    expect(record.event).toBe('PreToolUse')
    expect(record.toolName).toBe('read_file')
    expect(record.ok).toBe(true)
    expect(record.exitCode).toBe(0)
    expect(record.error).toBeUndefined()
    expect(record.decision).toEqual({ decision: 'allow', reason: 'read_file' })
    expect(record.durationMs).toBeGreaterThanOrEqual(0)
    expect(record.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('parses a deny decision from structured stdout', async () => {
    const record = await runCommandHook(
      nodeHook('deny-hook', DENY_SCRIPT),
      { event: 'PreToolUse', toolName: 'bash' },
      { timeoutMs: 5000, maxOutputBytes: 64 * 1024 },
    )
    expect(record.ok).toBe(true)
    expect(record.exitCode).toBe(0)
    expect(record.decision).toEqual({ decision: 'deny', reason: 'bash is blocked' })
  })

  it('uses the last valid JSON object line when stdout also contains other lines', async () => {
    const script = "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{console.log('starting');console.log(JSON.stringify({decision:'deny',reason:'first'}));console.log('noise');console.log(JSON.stringify({decision:'block',feedback:'last'}));});"
    const record = await runCommandHook(
      nodeHook('lines-hook', script),
      { event: 'PreToolUse', toolName: 'bash' },
      { timeoutMs: 5000, maxOutputBytes: 64 * 1024 },
    )
    expect(record.ok).toBe(true)
    expect(record.decision).toEqual({ decision: 'block', feedback: 'last' })
  })

  it('maps exit code 2 with stderr to a deny decision', async () => {
    const record = await runCommandHook(
      nodeHook('block-hook', EXIT_TWO_SCRIPT),
      { event: 'PreToolUse', toolName: 'bash' },
      { timeoutMs: 5000, maxOutputBytes: 64 * 1024 },
    )
    expect(record.exitCode).toBe(2)
    expect(record.ok).toBe(true)
    expect(record.error).toBeUndefined()
    expect(record.decision).toEqual({ decision: 'deny', reason: 'blocked by policy' })
  })

  it('bounds captured stderr to maxOutputBytes', async () => {
    const script = "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{process.stderr.write('e'.repeat(5000));process.exitCode=2;});"
    const record = await runCommandHook(
      nodeHook('noisy-hook', script),
      { event: 'PreToolUse' },
      { timeoutMs: 5000, maxOutputBytes: 256 },
    )
    expect(record.decision?.decision).toBe('deny')
    expect(record.decision?.reason?.length).toBeLessThanOrEqual(256)
  })

  it('enforces the timeout with failPolicy open', async () => {
    const started = Date.now()
    const record = await runCommandHook(
      nodeHook('slow-open', SLOW_SCRIPT, { failPolicy: 'open' }),
      { event: 'PreToolUse' },
      { timeoutMs: 150, maxOutputBytes: 1024 },
    )
    expect(Date.now() - started).toBeLessThan(3000)
    expect(record.ok).toBe(false)
    expect(record.exitCode).toBeNull()
    expect(record.decision).toBeUndefined()
    expect(record.error).toContain('timed out')
  })

  it('denies a timeout with failPolicy closed and honors the hook timeout override', async () => {
    const record = await runCommandHook(
      nodeHook('slow-closed', SLOW_SCRIPT, { timeoutMs: 120, failPolicy: 'closed' }),
      { event: 'PreToolUse' },
      { timeoutMs: 5000, maxOutputBytes: 1024 },
    )
    expect(record.ok).toBe(false)
    expect(record.exitCode).toBeNull()
    expect(record.decision?.decision).toBe('deny')
    expect(record.decision?.reason).toContain('timed out')
  })

  it('applies failPolicy to unexpected exit codes', async () => {
    const openRecord = await runCommandHook(
      nodeHook('crash-open', 'process.exit(1)', { failPolicy: 'open' }),
      { event: 'SessionStart' },
      { timeoutMs: 1000, maxOutputBytes: 1024 },
    )
    expect(openRecord.ok).toBe(false)
    expect(openRecord.exitCode).toBe(1)
    expect(openRecord.decision).toBeUndefined()
    expect(openRecord.error).toContain('exited with code 1')

    const closedRecord = await runCommandHook(
      nodeHook('crash-closed', 'process.exit(1)', { failPolicy: 'closed' }),
      { event: 'SessionStart' },
      { timeoutMs: 1000, maxOutputBytes: 1024 },
    )
    expect(closedRecord.ok).toBe(false)
    expect(closedRecord.exitCode).toBe(1)
    expect(closedRecord.decision?.decision).toBe('deny')
    expect(closedRecord.decision?.reason).toContain('exited with code 1')
  })

  it('kills the process when the abort signal fires', async () => {
    const controller = new AbortController()
    const pending = runCommandHook(
      nodeHook('abort-hook', SLOW_SCRIPT),
      { event: 'SessionStart' },
      { timeoutMs: 5000, maxOutputBytes: 1024, signal: controller.signal },
    )
    setTimeout(() => controller.abort(), 100)
    const record = await pending
    expect(record.ok).toBe(false)
    expect(record.exitCode).toBeNull()
    expect(record.error).toContain('aborted')
  })
})

describe('HooksService', () => {
  it('computes SHA-256 hook fingerprints', () => {
    expect(computeHookFingerprint('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('loads global hooks, dispatches lifecycle events, and reports runs', async () => {
    const root = tempDir()
    const globalConfigPath = join(root, 'global-hooks.json')
    writeFileSync(globalConfigPath, JSON.stringify({
      hooks: [
        {
          id: 'global-allow',
          event: 'UserPromptSubmit',
          command: process.execPath,
          args: ['-e', ALLOW_SCRIPT],
        },
      ],
    }))
    const ctx = await mountHooks({
      globalConfigPath,
      trustStorePath: join(root, 'trust.json'),
    })

    const listed = ctx.hooks.listHooks({})
    expect(listed.workspaceTrusted).toBe(false)
    expect(listed.hooks).toHaveLength(1)
    expect(listed.hooks[0]).toMatchObject({ id: 'global-allow', event: 'UserPromptSubmit', scope: 'global' })

    const records = await ctx.hooks.dispatch('UserPromptSubmit', { prompt: 'hello', cwd: root })
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      hookId: 'global-allow',
      event: 'UserPromptSubmit',
      ok: true,
      exitCode: 0,
      decision: { decision: 'allow' },
    })

    const runs = ctx.hooks.listHookRuns({})
    expect(runs.runs).toHaveLength(1)
    expect(runs.runs[0]?.hookId).toBe('global-allow')
    expect(ctx.hooks.listHookRuns({ event: 'PreToolUse' }).runs).toEqual([])
    expect(ctx.hooks.listHookRuns({ hookId: 'global-allow', limit: 1 }).runs).toHaveLength(1)
  })

  it('skips untrusted project hooks, runs them after trust, and invalidates trust when the file changes', async () => {
    const root = tempDir()
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const marker = join(root, 'ran.txt')
    const markerTwo = join(root, 'ran-two.txt')
    const hookFile = writeHookConfig(workspace, [projectHook('project-allow', marker)])
    const ctx = await mountHooks({
      globalConfigPath: join(root, 'missing-global.json'),
      trustStorePath: join(root, 'trust.json'),
    })

    const untrusted = await ctx.hooks.dispatch('PreToolUse', { cwd: workspace, toolName: 'Bash' })
    expect(untrusted).toEqual([])
    expect(existsSync(marker)).toBe(false)

    const listedUntrusted = ctx.hooks.listHooks({ workspaceRoot: workspace })
    expect(listedUntrusted.workspaceTrusted).toBe(false)
    expect(listedUntrusted.hooks).toEqual([])
    expect(listedUntrusted.fingerprint).toBe(computeHookFingerprint(readFileSync(hookFile)))

    const trusted = ctx.hooks.setWorkspaceTrust({ workspaceRoot: workspace, trusted: true })
    expect(trusted.trusted).toBe(true)
    expect(trusted.fingerprint).toBe(computeHookFingerprint(readFileSync(hookFile)))
    expect(trusted.trustedAt).toBeTypeOf('string')

    const ran = await ctx.hooks.dispatch('PreToolUse', { cwd: workspace, toolName: 'Bash' })
    expect(ran).toHaveLength(1)
    expect(ran[0]).toMatchObject({
      hookId: 'project-allow',
      event: 'PreToolUse',
      toolName: 'Bash',
      ok: true,
      decision: { decision: 'allow' },
    })
    expect(existsSync(marker)).toBe(true)
    const stdinPayload = JSON.parse(readFileSync(marker, 'utf8')) as Record<string, unknown>
    expect(stdinPayload['event']).toBe('PreToolUse')
    expect(stdinPayload['toolName']).toBe('Bash')
    expect(stdinPayload['cwd']).toBe(workspace)

    const listedTrusted = ctx.hooks.listHooks({ workspaceRoot: workspace })
    expect(listedTrusted.workspaceTrusted).toBe(true)
    expect(listedTrusted.hooks).toHaveLength(1)
    expect(listedTrusted.hooks[0]).toMatchObject({ id: 'project-allow', scope: 'project', matcher: 'Bash' })

    const unmatched = await ctx.hooks.dispatch('PreToolUse', { cwd: workspace, toolName: 'Read' })
    expect(unmatched).toEqual([])

    rmSync(marker)
    writeHookConfig(workspace, [projectHook('project-v2', markerTwo)])
    const invalidated = await ctx.hooks.dispatch('PreToolUse', { cwd: workspace, toolName: 'Bash' })
    expect(invalidated).toEqual([])
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(markerTwo)).toBe(false)
    expect(ctx.hooks.listHooks({ workspaceRoot: workspace }).workspaceTrusted).toBe(false)

    ctx.hooks.setWorkspaceTrust({ workspaceRoot: workspace, trusted: true })
    const reran = await ctx.hooks.dispatch('PreToolUse', { cwd: workspace, toolName: 'Bash' })
    expect(reran).toHaveLength(1)
    expect(reran[0]?.hookId).toBe('project-v2')
    expect(existsSync(markerTwo)).toBe(true)

    const revoked = ctx.hooks.setWorkspaceTrust({ workspaceRoot: workspace, trusted: false })
    expect(revoked).toMatchObject({ workspaceRoot: workspace, trusted: false })
    rmSync(markerTwo)
    const afterRevoke = await ctx.hooks.dispatch('PreToolUse', { cwd: workspace, toolName: 'Bash' })
    expect(afterRevoke).toEqual([])
    expect(existsSync(markerTwo)).toBe(false)
  })

  it('runs project hooks without trust records when trustAllWorkspaces is true', async () => {
    const root = tempDir()
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const marker = join(root, 'marker.txt')
    writeHookConfig(workspace, [projectHook('trusted-all', marker)])
    const ctx = await mountHooks({
      globalConfigPath: join(root, 'missing-global.json'),
      trustStorePath: join(root, 'trust.json'),
      trustAllWorkspaces: true,
    })
    const records = await ctx.hooks.dispatch('PreToolUse', { cwd: workspace, toolName: 'Bash' })
    expect(records).toHaveLength(1)
    expect(records[0]?.hookId).toBe('trusted-all')
    expect(existsSync(marker)).toBe(true)
  })

  it('bridges pre-execute and post-execute waterfalls', async () => {
    const root = tempDir()
    const globalConfigPath = join(root, 'global-hooks.json')
    const denyScript = "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{console.log(JSON.stringify({decision:'deny',reason:'no bash'}));});"
    const blockScript = "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{console.log(JSON.stringify({decision:'block',feedback:'fix output'}));});"
    writeFileSync(globalConfigPath, JSON.stringify([
      { id: 'deny-bash', event: 'PreToolUse', matcher: 'bash', command: process.execPath, args: ['-e', denyScript] },
      { id: 'block-bash', event: 'PostToolUse', matcher: 'bash', command: process.execPath, args: ['-e', blockScript] },
    ]))
    const ctx = await mountHooks({
      globalConfigPath,
      trustStorePath: join(root, 'trust.json'),
    })
    const makeExecution = (name: string): ToolExecution => ({
      callId: 'call-1' as ToolExecution['callId'],
      rootCallId: 'call-1' as ToolExecution['callId'],
      token: Symbol('token') as ToolExecution['token'],
      name,
      arguments: { command: 'echo hi' },
      signal: new AbortController().signal,
    })

    const preDenied = await ctx.waterfall(
      'tools/pre-execute',
      makeExecution('bash'),
      async (): Promise<PreToolDecision> => ({ kind: 'allow' }),
    )
    expect(preDenied).toEqual({ kind: 'deny', reason: 'no bash' })

    const preAllowed = await ctx.waterfall(
      'tools/pre-execute',
      makeExecution('read'),
      async (): Promise<PreToolDecision> => ({ kind: 'allow' }),
    )
    expect(preAllowed).toEqual({ kind: 'allow' })

    const result: ToolExecutionResult = {
      isError: false,
      value: 'ok',
      content: [{ type: 'text', text: 'ok' }],
    }
    const postBlocked = await ctx.waterfall(
      'tools/post-execute',
      makeExecution('bash'),
      result,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    expect(postBlocked).toEqual({
      kind: 'block',
      feedback: [{ type: 'text', text: 'fix output' }],
    })

    const runs = ctx.hooks.listHookRuns({})
    expect(runs.runs.map(run => run.hookId)).toEqual(['deny-bash', 'block-bash'])
  })

  it('does not run hooks when the service is disabled', async () => {
    const root = tempDir()
    const marker = join(root, 'disabled.txt')
    const globalConfigPath = join(root, 'global-hooks.json')
    writeFileSync(globalConfigPath, JSON.stringify({
      hooks: [{ id: 'disabled-hook', event: 'PreToolUse', command: process.execPath, args: ['-e', markerScript(marker)] }],
    }))
    const ctx = await mountHooks({
      enabled: false,
      globalConfigPath,
      trustStorePath: join(root, 'trust.json'),
    })
    const records = await ctx.hooks.dispatch('PreToolUse', { toolName: 'Read' })
    expect(records).toEqual([])
    expect(existsSync(marker)).toBe(false)
  })
})
