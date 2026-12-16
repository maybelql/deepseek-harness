/**
 * The DSH Native probe: the harness this process implements. Its executable
 * is the running Node binary, its auth is the LLM registry's provider table,
 * and its models are every registered provider's catalog prefixed with the
 * provider route.
 * @module
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmModelInfo, LlmProviderInfo } from '@deepseek-ai/dsh-llm'
import type { HarnessCapabilities, HarnessId, HarnessModelInfo, HarnessProbe } from '../types.ts'
import { harnessVersion } from './shared.ts'

/** Capabilities only the in-process harness can honestly advertise. */
const CAPABILITIES: HarnessCapabilities = {
  supportsNativeResume: true,
  supportsMidTurnSteer: true,
  supportsWithdrawQueued: true,
  supportsDynamicModelSwitch: true,
  supportsInteractiveApproval: true,
  supportsUserQuestions: true,
  mcpInjection: 'none',
  permissionModes: ['supervised', 'accept-edits', 'plan', 'full-auto', 'read-only'],
}

/** The model registry face the DSH Native probe reads. */
export interface DshLlm {
  /**
   * Describe the provider routes with a registered adapter.
   * @returns provider metadata in registration order.
   */
  listProviders(): readonly LlmProviderInfo[]
  /**
   * List one provider's catalog.
   * @param provider - the provider route to inspect.
   * @returns the provider's models.
   */
  listModels(provider: string): Promise<readonly LlmModelInfo[]>
}

/**
 * Build the DSH Native probe.
 * @param llm - the model registry the probe reads providers and catalogs from.
 * @returns the frozen probe.
 */
export function createDshProbe(llm: DshLlm): HarnessProbe {
  const probe: HarnessProbe = {
    id: brandString<HarnessId>('dsh'),
    order: 10,
    displayName: 'DSH Native',
    capabilities: CAPABILITIES,
    /**
     * Report this process as the install.
     * @returns the ready install of the running Node binary.
     */
    async discover() {
      const version = harnessVersion()
      return { kind: 'ready', binaryPath: process.execPath, source: 'bundled', ...(version === undefined ? {} : { version }) }
    },
    /**
     * Read auth from the provider table: any registered provider means a usable API key.
     * @returns the auth state the descriptor carries.
     */
    async probeAuth() {
      return llm.listProviders().length > 0
        ? { kind: 'authenticated', method: 'api-key' }
        : { kind: 'unauthenticated', loginAction: 'api-key' }
    },
    /**
     * List every provider's models concurrently, prefixed with the provider route. A provider whose listing
     * rejects is skipped; a run where every listing rejects fails with the first rejection.
     * @returns the models in provider order.
     */
    async listModels() {
      const providers = llm.listProviders()
      let rejected = 0
      let firstRejection: unknown
      const models: HarnessModelInfo[] = []
      const outcomes = await Promise.allSettled(providers.map(async provider => ({
        provider,
        models: await llm.listModels(provider.id),
      })))
      for (const outcome of outcomes) {
        if (outcome.status === 'fulfilled') {
          for (const model of outcome.value.models) {
            models.push({ id: `${outcome.value.provider.id}/${model.id}`, displayName: model.name })
          }
        } else {
          rejected++
          if (firstRejection === undefined) firstRejection = outcome.reason
        }
      }
      if (rejected === outcomes.length && rejected > 0) throw firstRejection
      return models
    },
    /**
     * Report the self-check as trivially healthy: the runtime is this process.
     * @returns the connectivity outcome the Remote reports.
     */
    async checkConnectivity() {
      return { ok: true, detail: 'DSH native runtime is this process', durationMs: 0 }
    },
  }
  return Object.freeze(probe)
}
