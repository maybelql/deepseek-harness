/**
 * The Antigravity probe against the fake agy CLI: PATH discovery with the
 * injected auto-update switch, the well-known location fallbacks, every auth
 * and quota branch, the model-line filter, and the ACP connectivity check.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { antigravityProbe } from '../src/probes/antigravity.ts'
import { fixtureCli, mountProbes, tempDir, useEnv, usePath } from './probes.harness.ts'
import type { HarnessReadyInstall } from '../src/types.ts'

const agyFixture = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url))

/** Install the fake agy CLI and return the ready install its discovery produces. */
async function fixtureInstall(root: string): Promise<{ readonly binaryPath: string; readonly install: HarnessReadyInstall }> {
  const cli = await fixtureCli(root, 'agy', 'fake-agy.mjs')
  usePath([cli.dir, dirname(process.execPath)])
  return { binaryPath: cli.path, install: { kind: 'ready', binaryPath: cli.path, version: '1.5.27', source: 'path' } }
}

it('discover resolves agy through PATH and listModels proves the auto-update switch was injected', async () => {
  const { environment, root } = await mountProbes()
  const { binaryPath, install } = await fixtureInstall(root)
  expect(await antigravityProbe.discover(environment())).toEqual({
    kind: 'ready', binaryPath, version: '1.5.27', source: 'path',
  })
  const models = await antigravityProbe.listModels!(environment(), install)
  expect(models).toEqual([
    { id: 'gemini-x', displayName: 'Gemini X' },
    { id: 'gemini-y', displayName: 'Gemini Y' },
    { id: 'update-flag', displayName: 'auto-update disabled' },
  ])
})

it('discover reports not-installed with the platform hint when no location hits', async () => {
  const { environment, root } = await mountProbes()
  const empty = await tempDir('dsh-harness-probes-empty-')
  usePath([empty])
  useEnv('LOCALAPPDATA', join(root, 'local'))
  expect(await antigravityProbe.discover(environment())).toEqual({
    kind: 'not-installed',
    canAutoProvision: false,
    provisionHint: process.platform === 'win32'
      ? 'Install the Antigravity CLI: irm https://antigravity.google/cli/install.ps1 | iex'
      : 'Install the Antigravity CLI (agy) and make sure it is on PATH',
  })

  // The non-Windows hint under a pinned platform, so both branches run on every host.
  expect(await antigravityProbe.discover(environment(undefined, { platform: 'linux' }))).toEqual({
    kind: 'not-installed',
    canAutoProvision: false,
    provisionHint: 'Install the Antigravity CLI (agy) and make sure it is on PATH',
  })

  // An unset LOCALAPPDATA removes the Windows well-known location from the probe.
  useEnv('LOCALAPPDATA', undefined)
  expect(await antigravityProbe.discover(environment())).toMatchObject({ kind: 'not-installed' })
})

it.skipIf(process.platform !== 'win32')('discover rejects when the LOCALAPPDATA well-known file cannot start', async () => {
  const { environment, root } = await mountProbes()
  const empty = await tempDir('dsh-harness-probes-empty-')
  usePath([empty])
  useEnv('LOCALAPPDATA', join(root, 'local'))
  const wellKnown = join(root, 'local', 'agy', 'bin', 'agy.exe')
  await mkdir(dirname(wellKnown), { recursive: true })
  await writeFile(wellKnown, '')
  await expect(antigravityProbe.discover(environment())).rejects.toThrow(/agy\.exe|EFTYPE/iu)
})

it.skipIf(process.platform === 'win32')('discover falls back to the home-dir well-known location', async () => {
  const { environment, root } = await mountProbes()
  const empty = await tempDir('dsh-harness-probes-empty-')
  usePath([empty])
  const bin = join(root, 'home', '.local', 'bin')
  await mkdir(bin, { recursive: true })
  const path = join(bin, 'agy')
  await writeFile(path, ['#!/bin/sh', `exec node "${agyFixture}" "$@"`].join('\n'), { mode: 0o755 })
  expect(await antigravityProbe.discover(environment())).toEqual({
    kind: 'ready', binaryPath: path, version: '1.5.27', source: 'path',
  })
})

it('probeAuth and readQuota share the usage report of one environment', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  const probeEnvironment = environment()
  expect(await antigravityProbe.probeAuth!(probeEnvironment, install)).toEqual({
    kind: 'authenticated', method: 'reuse-desktop',
  })
  expect(await antigravityProbe.readQuota!(probeEnvironment, install)).toEqual({
    remainingPercent: 25,
    resetsAt: '2026-12-11T05:00:00Z',
    note: '5h: 25%, weekly: 80%',
  })
})

it('probeAuth reports signed out on a failed usage run and on unparsable output', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  useEnv('FAKE_AGY_LOGGED_OUT', '1')
  const probeEnvironment = environment()
  expect(await antigravityProbe.probeAuth!(probeEnvironment, install)).toEqual({
    kind: 'unauthenticated', loginAction: 'cli-login',
  })
  expect(await antigravityProbe.readQuota!(probeEnvironment, install)).toBeUndefined()

  useEnv('FAKE_AGY_LOGGED_OUT', undefined)
  useEnv('FAKE_AGY_USAGE_GARBAGE', '1')
  expect(await antigravityProbe.probeAuth!(environment(), install)).toEqual({
    kind: 'unauthenticated', loginAction: 'cli-login',
  })
})

it('readQuota omits resetsAt when the tightest bucket carries no reset time', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  useEnv('FAKE_AGY_NO_RESET', '1')
  expect(await antigravityProbe.readQuota!(environment(), install)).toEqual({
    remainingPercent: 25,
    note: '5h: 25%, weekly: 80%',
  })
})

it('checkConnectivity reads the ACP handshake, its bare answer, and its failure', async () => {
  const { environment, root } = await mountProbes()
  const { install } = await fixtureInstall(root)
  expect(await antigravityProbe.checkConnectivity(environment(), install)).toEqual({
    ok: true,
    detail: 'ACP initialize answered by Antigravity ACP Server 1.5.27',
    durationMs: expect.any(Number),
  })

  useEnv('FAKE_AGY_ACP_BARE', '1')
  expect(await antigravityProbe.checkConnectivity(environment(), install)).toEqual({
    ok: true, detail: 'ACP initialize answered', durationMs: expect.any(Number),
  })

  useEnv('FAKE_AGY_ACP_BARE', undefined)
  useEnv('FAKE_AGY_ACP_EXIT', '1')
  expect(await antigravityProbe.checkConnectivity(environment(), install)).toEqual({
    ok: false, reason: expect.any(String), durationMs: expect.any(Number),
  })
})
