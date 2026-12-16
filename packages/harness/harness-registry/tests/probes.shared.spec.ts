/**
 * The shared probe helpers: every `locate` outcome, version reads with and
 * without diagnostics, ANSI stripping, failure messages, and the package
 * version read.
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { HarnessCliError, HarnessCliRpcError } from '../src/cli.ts'
import { failureMessage, harnessVersion, locate, runVersion, stripAnsi } from '../src/probes/shared.ts'
import { fixtureCli, mountProbes, tempDir, useEnv, usePath } from './probes.harness.ts'

const codexFixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
const agyFixture = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url))

it('locate reports the user override as a custom source', async () => {
  const { environment, root } = await mountProbes()
  const found = await locate(environment({ binaryPath: process.execPath }), 'no-such-bare-name')
  expect(found).toMatchObject({ kind: 'found', path: process.execPath, source: 'custom' })

  const shim = await fixtureCli(root, 'probe-cli', 'fake-agy.mjs')
  const overridden = await locate(environment({ binaryPath: shim.path }), 'no-such-bare-name')
  expect(overridden).toMatchObject({ kind: 'found', path: shim.path, source: 'custom' })
})

it('locate reports an override that names no executable as bad-override', async () => {
  const { environment, root } = await mountProbes()
  const missing = join(root, 'missing-tool.exe')
  const located = await locate(environment({ binaryPath: missing }), 'no-such-bare-name')
  expect(located).toMatchObject({ kind: 'bad-override', path: missing })
  expect((located as { readonly cause: string }).cause).toContain('missing-tool.exe')
})

it('locate propagates a lookup failure that is not the seam not-found error', async () => {
  const { environment } = await mountProbes()
  await expect(locate(environment({ binaryPath: 'no/separators' }), 'no-such-bare-name'))
    .rejects.toThrow('no/separators')
  await expect(locate(environment(), 'no/separators'))
    .rejects.toThrow('no/separators')
})

it('locate finds the bare PATH name and skips missing well-known locations for the next source', async () => {
  const { environment, root } = await mountProbes()
  const cli = await fixtureCli(root, 'probe-cli', 'fake-agy.mjs')
  usePath([cli.dir, dirname(process.execPath)])
  const onPath = await locate(environment(), 'probe-cli', [{ path: join(root, 'no-such-tool'), source: 'managed' }])
  expect(onPath).toMatchObject({ kind: 'found', source: 'path' })

  const empty = await tempDir('dsh-harness-probes-empty-')
  usePath([empty])
  const wellKnown = await locate(environment(), 'no-such-bare-name', [
    { path: join(root, 'no-such-tool'), source: 'bundled' },
    { path: process.execPath, source: 'local-build' },
  ])
  expect(wellKnown).toMatchObject({ kind: 'found', path: process.execPath, source: 'local-build' })
})

it('locate stops at the first well-known hit and reports missing when every location misses', async () => {
  const { environment, root } = await mountProbes()
  const empty = await tempDir('dsh-harness-probes-empty-')
  usePath([empty])
  const first = await locate(environment(), 'no-such-bare-name', [
    { path: process.execPath, source: 'bundled' },
    { path: join(root, 'no-such-tool'), source: 'managed' },
  ])
  expect(first).toMatchObject({ kind: 'found', path: process.execPath, source: 'bundled' })

  const missing = await locate(environment(), 'no-such-bare-name', [{ path: join(root, 'no-such-tool'), source: 'managed' }])
  expect(missing).toEqual({ kind: 'missing' })
})

it('locate rethrows the abort reason of an already aborted environment', async () => {
  const controller = new AbortController()
  controller.abort(new Error('probe call cancelled'))
  const { environment } = await mountProbes()
  await expect(locate(environment(undefined, { signal: controller.signal }), 'no-such-bare-name'))
    .rejects.toThrow('probe call cancelled')
})

it('runVersion returns the first semantic version the command prints', async () => {
  const { environment } = await mountProbes()
  expect(await runVersion(environment(), process.execPath, [agyFixture, '--version'])).toBe('1.5.27')
})

it('runVersion keeps a bounded stderr tail when the command exits nonzero', async () => {
  const { environment } = await mountProbes()
  useEnv('FAKE_CODEX_VERSION_FAIL', '1')
  const caught = await runVersion(environment(), process.execPath, [codexFixture, '--version']).then(
    () => { throw new Error('the version read should have failed') },
    (reason: unknown) => reason as Error,
  )
  expect(caught.message).toContain('--version exited with code 1')
  expect(caught.message).toContain('codex: broken install')
})

it('runVersion reports a bare exit code when stderr stays empty', async () => {
  const { environment } = await mountProbes()
  useEnv('FAKE_AGY_VERSION_FAIL', '1')
  await expect(runVersion(environment(), process.execPath, [agyFixture, '--version']))
    .rejects.toThrow('--version exited with code 1')
})

it('runVersion falls back to the version on stderr and rejects when no version is printed', async () => {
  const { environment } = await mountProbes()
  useEnv('FAKE_AGY_VERSION_STDERR', '1')
  expect(await runVersion(environment(), process.execPath, [agyFixture, '--version'])).toBe('1.5.27')
  useEnv('FAKE_AGY_VERSION_STDERR', undefined)
  useEnv('FAKE_AGY_VERSION_NONE', '1')
  await expect(runVersion(environment(), process.execPath, [agyFixture, '--version']))
    .rejects.toThrow('--version printed no version')
})

it('stripAnsi removes SGR escapes, including the parameterless form', () => {
  expect(stripAnsi('\u001B[31mERROR\u001B[0m plain \u001B[mtext\u001B[1;32m!\u001B[0m')).toBe('ERROR plain text!')
})

it('failureMessage renders each error class and non-Error values', () => {
  expect(failureMessage(new HarnessCliError('exited', 'session died', { detail: '\u001B[31mnoisy\u001B[0m log' })))
    .toBe('session died — noisy log')
  expect(failureMessage(new HarnessCliError('timeout', 'timed out'))).toBe('timed out')
  expect(failureMessage(new HarnessCliError('closed', 'closed', { detail: `x${'y'.repeat(400)}END` })))
    .toBe(`closed — ${'y'.repeat(297)}END`)
  expect(failureMessage(new HarnessCliRpcError(-32000, 'boom'))).toBe('boom (code -32000)')
  expect(failureMessage(new Error('plain'))).toBe('plain')
  expect(failureMessage('a string')).toBe('a string')
  expect(failureMessage(42)).toBe('42')
})

it('harnessVersion reads the package manifest beside the source tree', async () => {
  const manifest = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version: string }
  expect(harnessVersion()).toBe(manifest.version)
})
