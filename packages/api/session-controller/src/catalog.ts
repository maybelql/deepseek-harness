/** Session model validation against the currently advertised provider catalog. */
import type { Context } from '@deepseek-ai/cordis'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ModelSelection } from './types.ts'

interface HarnessCatalogModel {
  readonly id: string
  readonly effortModelIds?: Readonly<Record<string, string>>
}

interface HarnessCatalogDescriptor {
  readonly id: unknown
  readonly models: readonly HarnessCatalogModel[]
}

interface HarnessCatalogService {
  list(): Promise<readonly HarnessCatalogDescriptor[]>
}

const HARNESS_PROVIDER_PREFIX = 'harness:'

/**
 * Check a GUI selection against the current available provider catalog,
 * including external `harness:<id>` providers from `ctx.harnesses`.
 * @param ctx - Host context carrying the LLM and optional harness registries.
 * @param selection - stored or explicitly requested selection.
 * @returns whether the exact model is currently advertised as available.
 */
export async function modelAvailable(ctx: Context, selection: ModelSelection): Promise<boolean> {
  if (selection.provider.startsWith(HARNESS_PROVIDER_PREFIX)) {
    const harnessId = selection.provider.slice(HARNESS_PROVIDER_PREFIX.length)
    const getService = ctx.get.bind(ctx) as (name: string) => HarnessCatalogService | undefined
    const harnesses = getService('harnesses')
    if (harnesses === undefined) return false
    try {
      const descriptors = await harnesses.list()
      const descriptor = descriptors.find(item => String(item.id) === harnessId)
      if (descriptor === undefined) return false
      if (selection.model === '@default') return true
      return descriptor.models.some(model => model.id === selection.model
        || (model.effortModelIds !== undefined && Object.values(model.effortModelIds).includes(selection.model)))
    } catch (error) {
      throw new RemoteError('session/model-unavailable',
        error instanceof Error ? error.message : String(error),
        { provider: selection.provider, model: selection.model })
    }
  }
  try { return await ctx.llm.isModelInCatalog(selection.provider, selection.model) }
  catch (error) {
    throw new RemoteError('session/model-unavailable',
      error instanceof Error ? error.message : String(error),
      { provider: selection.provider, model: selection.model })
  }
}
