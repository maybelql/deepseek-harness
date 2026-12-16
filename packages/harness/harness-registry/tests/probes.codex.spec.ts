/**
 * The Codex probe against the fake app-server: discovery outcomes, every auth
 * branch, model mapping, one shared session per probe environment, and the
 * connectivity check.
 */
import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { codexProbe } from '../src/probes/codex.ts'
import { harnessVersion } from '../src/probes/shared.ts'
import { fixtureCli, mountProbes, tempDir, useEnv, usePath } from './probes.harness.ts'
import type { HarnessReadyInstall } from '../src/types.ts'

vi.mock('../src/probes/shared.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/probes/shared.ts')>()
  return { ...actual, harnessVersion: vi.fn(actual.harnessVersion) }
})

/** The ready install the fixture CLI's discovery produces. */
async function fixtureInstall(root: string): Promise<{ readonly binaryPath: string; readonly install: HarnessReadyInstall }> {
  const cli = await fixtureCli(root, 'codex', 'fake-codex.mjs')
  usePath([cli.dir, dirname(process.execPath)])
  return { binaryPath: cli.path, install: { kind: 'ready', binaryPath: cli.path, version: '0.167.0', source: 'path' } }
}

it('discover reports a ready install with the version the CLI prints', async () => {
  const { environment, root } = await mountProbes()
  const { binaryPath } = await fixtureInstall(root)
  const install = await codexProbe.discover(environment())
  expect(install).toEqual({ kind: 'ready', binaryPath, version: '0.167.0', source: 'path' })

  const overridden = await codexProbe.discover(environment({ binaryPath }))
  expect(overridden).toEqual({ kind: 'ready', binaryPath, version: '0.167.0', source: 'custom' })
})

it('discover reports not-installed and a bad override without running the CLI', async () => {
  const { environment, root } = await mountProbes()
  const empty = await tempDir('dsh-harness-probes-empty-')
  usePath([empty])
  expect(await codexProbe.discover(environment())).toEqual({
    kind: 'not-installed',
    canAutoProvision: false,
    provisionHint: 'Install Codex and make sure `codex` is on PATH: npm install -g @openai/codex',
  })

  const missing = join(root, 'missing-codex.exe')
  expect(await codexProbe.discover(environment({ binaryPath: missing }))).toEqual({
    kind: 'error',
    message: `Configured Codex binary is not an executable file: ${missing} (subprocess-local: command ${JSON.stringify(missing)} is not an executable file)`,
  })
})

it('discover fails loud when the located CLI prints no version', async () => {
  const { environment, root } = await mountProbes()
  await fixtureInstall(root)
  useEnv('FAKE_CODEX_VERSION_FAIL', '1')
  await expect(codexProbe.discover(environment())).rejects.toThrow('exited with code 1')
})

it('probeAuth reads the ChatGPT account with its email label', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  useEnv('FAKE_CODEX_ACCOUNT', 'chatgpt')
  expect(await codexProbe.probeAuth!(environment(), install)).toEqual({
    kind: 'authenticated',
    method: 'cli-login',
    accountLabel: 'dev@example.com',
  })

  useEnv('FAKE_CODEX_ACCOUNT', 'chatgpt-plain')
  expect(await codexProbe.probeAuth!(environment(), install)).toEqual({ kind: 'authenticated', method: 'cli-login' })

  useEnv('FAKE_CODEX_ACCOUNT', 'chatgpt-empty')
  expect(await codexProbe.probeAuth!(environment(), install)).toEqual({ kind: 'authenticated', method: 'cli-login' })
})

it('probeAuth treats every non-ChatGPT account as an API key and a required sign-in as unauthenticated', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  useEnv('FAKE_CODEX_ACCOUNT', 'apikey')
  expect(await codexProbe.probeAuth!(environment(), install)).toEqual({ kind: 'authenticated', method: 'api-key' })

  useEnv('FAKE_CODEX_ACCOUNT', 'absent')
  expect(await codexProbe.probeAuth!(environment(), install)).toEqual({ kind: 'authenticated', method: 'api-key' })

  useEnv('FAKE_CODEX_ACCOUNT', undefined)
  useEnv('FAKE_CODEX_OPENAI_REQUIRED', '1')
  expect(await codexProbe.probeAuth!(environment(), install)).toEqual({ kind: 'unauthenticated', loginAction: 'cli-login' })

  useEnv('FAKE_CODEX_OPENAI_REQUIRED', undefined)
  expect(await codexProbe.probeAuth!(environment(), install)).toEqual({ kind: 'authenticated', method: 'api-key' })
})

it('listModels maps visible entries in order and omits hidden ones and empty effort lists', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  expect(await codexProbe.listModels!(environment(), install)).toEqual([
    { id: 'gpt-test-1', displayName: 'GPT Test 1', isDefault: true, effortLevels: ['low', 'high'] },
    { id: 'm3', displayName: 'm3', isDefault: false },
  ])
})

it('probeAuth, listModels, and checkConnectivity share one app-server process per environment', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  const probeEnvironment = environment()
  const sessionDir = join(root, 'sessions')
  useEnv('FAKE_CODEX_SESSION_DIR', sessionDir)
  const [auth, models, connectivity] = await Promise.all([
    codexProbe.probeAuth!(probeEnvironment, install),
    codexProbe.listModels!(probeEnvironment, install),
    codexProbe.checkConnectivity(probeEnvironment, install),
  ])
  expect(auth).toMatchObject({ kind: 'authenticated' })
  expect(models).toHaveLength(2)
  expect(connectivity).toMatchObject({ ok: true, detail: 'initialize answered by dsh/0.167.0 (test)' })
  const markers = await readdir(sessionDir)
  expect(markers).toHaveLength(1)
})

it('a failed handshake is forgotten, so the next stage call opens a fresh session', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  const sessionDir = join(root, 'sessions')
  useEnv('FAKE_CODEX_SESSION_DIR', sessionDir)
  useEnv('FAKE_CODEX_FAIL_INIT', '1')
  const first = await codexProbe.checkConnectivity(environment(), install)
  const second = await codexProbe.checkConnectivity(environment(), install)
  expect(first.ok).toBe(false)
  expect(second.ok).toBe(false)
  const markers = await readdir(sessionDir)
  expect(markers).toHaveLength(2)
})

it('checkConnectivity reports the RPC failure through its reason', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  useEnv('FAKE_CODEX_FAIL_INIT', '1')
  const result = await codexProbe.checkConnectivity(environment(), install)
  expect(result).toEqual({
    ok: false,
    reason: expect.stringContaining('boom'),
    durationMs: expect.any(Number),
  })
  expect(result.ok ? '' : result.reason).toContain('-32000')
})

it('harnessVersion participates in the client info through its mock seam', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  // The first read feeds the session handshake; with the manifest unreadable the client info falls back to '0'.
  vi.mocked(harnessVersion).mockClear()
  vi.mocked(harnessVersion).mockReturnValueOnce(undefined)
  expect(await codexProbe.checkConnectivity(environment(), install)).toMatchObject({ ok: true })
  expect(vi.mocked(harnessVersion).mock.results[0]?.value).toBeUndefined()
  vi.mocked(harnessVersion).mockRestore()
})
