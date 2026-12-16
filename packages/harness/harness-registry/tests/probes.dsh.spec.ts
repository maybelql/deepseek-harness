/**
 * The DSH Native probe against a fake LLM registry: the ready install with
 * the manifest version, both auth states, model listing across providers with
 * skipping and all-failed semantics, and the trivial connectivity check.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { createDshProbe, type DshLlm } from '../src/probes/dsh.ts'
import { mountProbes } from './probes.harness.ts'
import type { LlmModelInfo, LlmProviderInfo } from '@deepseek-ai/dsh-llm'

/** One fake LLM registry face: providers in order, models per provider, and rejections per provider id. */
function fakeLlm(options: {
  readonly providers?: readonly LlmProviderInfo[]
  readonly models?: Readonly<Record<string, readonly LlmModelInfo[]>>
  readonly failures?: readonly string[]
}): DshLlm {
  const models = options.models ?? {}
  const failures = options.failures ?? []
  return {
    listProviders: () => options.providers ?? [],
    listModels: async (provider: string) => {
      if (failures.includes(provider)) throw new Error(`provider ${provider} catalog failed`)
      return models[provider] ?? []
    },
  }
}

it('discover reports this process as a bundled ready install with the manifest version', async () => {
  const { environment } = await mountProbes()
  const probe = createDshProbe(fakeLlm({}))
  const manifest = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version: string }
  expect(await probe.discover(environment())).toEqual({
    kind: 'ready', binaryPath: process.execPath, version: manifest.version, source: 'bundled',
  })
  expect(await probe.checkConnectivity(environment(), {
    kind: 'ready', binaryPath: process.execPath, version: manifest.version, source: 'bundled',
  })).toEqual({ ok: true, detail: 'DSH native runtime is this process', durationMs: 0 })
})

it('probeAuth reads auth from the provider table', async () => {
  const { environment } = await mountProbes()
  const probe = createDshProbe(fakeLlm({}))
  expect(await probe.probeAuth!(environment(), {
    kind: 'ready', binaryPath: process.execPath, source: 'bundled',
  })).toEqual({ kind: 'unauthenticated', loginAction: 'api-key' })

  const signedIn = createDshProbe(fakeLlm({ providers: [{ id: 'deepseek', name: 'DeepSeek' }] }))
  expect(await signedIn.probeAuth!(environment(), {
    kind: 'ready', binaryPath: process.execPath, source: 'bundled',
  })).toEqual({ kind: 'authenticated', method: 'api-key' })
})

it('listModels concatenates provider catalogs in order, skipping failing providers', async () => {
  const { environment } = await mountProbes()
  const install = { kind: 'ready' as const, binaryPath: process.execPath, source: 'bundled' as const }
  const probe = createDshProbe(fakeLlm({
    providers: [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'openai', name: 'OpenAI' }],
    models: {
      deepseek: [{ provider: 'deepseek', id: 'chat', name: 'DeepSeek Chat' }],
      openai: [{ provider: 'openai', id: 'gpt', name: 'GPT' }],
    },
  }))
  expect(await probe.listModels!(environment(), install)).toEqual([
    { id: 'deepseek/chat', displayName: 'DeepSeek Chat' },
    { id: 'openai/gpt', displayName: 'GPT' },
  ])

  const skipping = createDshProbe(fakeLlm({
    providers: [{ id: 'failing', name: 'Failing' }, { id: 'healthy', name: 'Healthy' }],
    models: { healthy: [{ provider: 'healthy', id: 'm', name: 'M' }] },
    failures: ['failing'],
  }))
  expect(await skipping.listModels!(environment(), install)).toEqual([{ id: 'healthy/m', displayName: 'M' }])

  const empty = createDshProbe(fakeLlm({
    providers: [{ id: 'empty', name: 'Empty' }],
    models: {},
  }))
  expect(await empty.listModels!(environment(), install)).toEqual([])
})

it('listModels throws the first rejection when every provider catalog fails', async () => {
  const { environment } = await mountProbes()
  const probe = createDshProbe(fakeLlm({
    providers: [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second' }],
    failures: ['first', 'second'],
  }))
  await expect(probe.listModels!(environment(), {
    kind: 'ready', binaryPath: process.execPath, source: 'bundled',
  })).rejects.toThrow('provider first catalog failed')
})
