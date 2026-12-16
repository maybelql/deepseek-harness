/**
 * The Claude Code probe against the fake CLI: discovery outcomes, every auth
 * branch, the control-channel model mapping, and the connectivity check over
 * success, control errors, crashes, and deadlines.
 */
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { claudeProbe } from '../src/probes/claude.ts'
import { fixtureCli, mountProbes, tempDir, useEnv, usePath } from './probes.harness.ts'
import type { HarnessReadyInstall } from '../src/types.ts'

/** Install the fake Claude CLI and return the ready install its discovery produces. */
async function fixtureInstall(root: string): Promise<{ readonly binaryPath: string; readonly install: HarnessReadyInstall }> {
  const cli = await fixtureCli(root, 'claude', 'fake-claude.mjs')
  usePath([cli.dir, dirname(process.execPath)])
  return { binaryPath: cli.path, install: { kind: 'ready', binaryPath: cli.path, version: '2.1.319', source: 'path' } }
}

it('discover reports a ready install with the version the CLI prints', async () => {
  const { environment, root } = await mountProbes()
  const { binaryPath } = await fixtureInstall(root)
  expect(await claudeProbe.discover(environment())).toEqual({
    kind: 'ready', binaryPath, version: '2.1.319', source: 'path',
  })

  const empty = await tempDir('dsh-harness-probes-empty-')
  usePath([empty])
  expect(await claudeProbe.discover(environment())).toEqual({
    kind: 'not-installed',
    canAutoProvision: false,
    provisionHint: 'Install Claude Code and make sure `claude` is on PATH: npm install -g @anthropic-ai/claude-code',
  })

  const missing = join(root, 'missing-claude.exe')
  expect(await claudeProbe.discover(environment({ binaryPath: missing }))).toEqual({
    kind: 'error',
    message: `Configured Claude binary is not an executable file: ${missing} (subprocess-local: command ${JSON.stringify(missing)} is not an executable file)`,
  })
})

it('probeAuth reports signed in with the CLI auth method', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  useEnv('FAKE_CLAUDE_LOGGED_IN', '1')
  expect(await claudeProbe.probeAuth!(environment(), install)).toEqual({ kind: 'authenticated', method: 'claude.ai' })

  useEnv('FAKE_CLAUDE_AUTH_METHOD_BLANK', '1')
  expect(await claudeProbe.probeAuth!(environment(), install)).toEqual({ kind: 'authenticated' })
})

it('probeAuth reports signed out and unparsable status output', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  expect(await claudeProbe.probeAuth!(environment(), install)).toEqual({ kind: 'unauthenticated', loginAction: 'cli-login' })

  useEnv('FAKE_CLAUDE_AUTH_GARBAGE', '1')
  expect(await claudeProbe.probeAuth!(environment(), install)).toEqual({ kind: 'unknown' })
})

it('listModels maps the control answer, dropping empty effort levels', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  expect(await claudeProbe.listModels!(environment(), install)).toEqual([
    { id: 'default', displayName: 'Default (recommended)', isDefault: true, effortLevels: ['low', 'high'] },
    { id: 'sonnet', displayName: 'Sonnet', isDefault: false, effortLevels: ['low', 'medium', 'high'] },
    { id: 'opus', displayName: 'opus', isDefault: false },
  ])

  useEnv('FAKE_CLAUDE_CONTROL_ERROR', '1')
  await expect(claudeProbe.listModels!(environment(), install)).rejects.toThrow('no models')
})

it('checkConnectivity reports the model count on success and the control error otherwise', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  expect(await claudeProbe.checkConnectivity(environment(), install)).toEqual({
    ok: true, detail: 'list_models answered 3 models', durationMs: expect.any(Number),
  })

  useEnv('FAKE_CLAUDE_CONTROL_ERROR', '1')
  expect(await claudeProbe.checkConnectivity(environment(), install)).toEqual({
    ok: false, reason: 'no models', durationMs: expect.any(Number),
  })
})

it('checkConnectivity reports a crashing process through the exited diagnostics', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  useEnv('FAKE_CLAUDE_CRASH', '1')
  expect(await claudeProbe.checkConnectivity(environment(), install)).toEqual({
    ok: false,
    reason: expect.stringContaining('fatal: broken install'),
    durationMs: expect.any(Number),
  })
})

it('listModels times out on an unanswered control request and closes the session', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  useEnv('FAKE_CLAUDE_CONTROL_HANG', '1')
  const probeEnvironment = environment(undefined, { timeoutMs: 300 })
  await expect(claudeProbe.listModels!(probeEnvironment, install)).rejects.toMatchObject({
    kind: 'timeout',
    message: 'list_models timed out after 300ms',
  })
}, 15_000)
