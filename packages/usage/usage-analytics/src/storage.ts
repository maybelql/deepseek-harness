/**
 * Durable storage domain for usage analytics: one settings record and one
 * cached LiteLLM pricing snapshot. The service opens this domain in
 * `[Service.init]` and closes it through its own effect disposer.
 * @module @deepseek-ai/dsh-usage-analytics/storage
 */

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { ModelPriceEntry, PricingSettings } from './types.ts'

/** Validated price entry record stored inside custom overrides and the LiteLLM cache. */
const modelPriceEntrySchema: z.ZodType<ModelPriceEntry> = z.object({
  modelPattern: z.string().min(1),
  provider: z.string().min(1).optional(),
  inputPerMillion: z.number().nonnegative(),
  outputPerMillion: z.number().nonnegative(),
  cacheReadPerMillion: z.number().nonnegative(),
  cacheWritePerMillion: z.number().nonnegative(),
  contextWindow: z.number().positive().optional(),
  source: z.enum(['builtin', 'litellm', 'custom']),
  updatedAt: z.number().nonnegative().optional(),
}).strict().transform((value): ModelPriceEntry => ({
  modelPattern: value.modelPattern,
  ...(value.provider === undefined ? {} : { provider: value.provider }),
  inputPerMillion: value.inputPerMillion,
  outputPerMillion: value.outputPerMillion,
  cacheReadPerMillion: value.cacheReadPerMillion,
  cacheWritePerMillion: value.cacheWritePerMillion,
  ...(value.contextWindow === undefined ? {} : { contextWindow: value.contextWindow }),
  source: value.source,
  ...(value.updatedAt === undefined ? {} : { updatedAt: value.updatedAt }),
}))

/** Validated pricing settings record stored under key `default`. */
export const pricingSettingsRecordSchema: z.ZodType<PricingSettings> = z.object({
  currency: z.enum(['USD', 'CNY']),
  usdToCnyRate: z.number().positive(),
  customOverrides: z.record(z.string(), modelPriceEntrySchema),
  litellmSyncedAt: z.number().nonnegative().optional(),
  litellmModelCount: z.number().int().nonnegative().optional(),
}).strict().transform((value): PricingSettings => ({
  currency: value.currency,
  usdToCnyRate: value.usdToCnyRate,
  customOverrides: value.customOverrides,
  ...(value.litellmSyncedAt === undefined ? {} : { litellmSyncedAt: value.litellmSyncedAt }),
  ...(value.litellmModelCount === undefined ? {} : { litellmModelCount: value.litellmModelCount }),
}))

/** Cached LiteLLM snapshot stored under key `snapshot`. */
export interface LiteLlmCacheRecord {
  readonly syncedAt: number
  readonly entries: Readonly<Record<string, ModelPriceEntry>>
}

/** Validated LiteLLM cache record. */
export const litellmCacheRecordSchema: z.ZodType<LiteLlmCacheRecord> = z.object({
  syncedAt: z.number().nonnegative(),
  entries: z.record(z.string(), modelPriceEntrySchema),
}).strict().transform((value): LiteLlmCacheRecord => ({
  syncedAt: value.syncedAt,
  entries: value.entries,
}))

/**
 * Usage analytics storage domain: `settings` (keyed by `default`) and
 * `litellm_cache` (keyed by `snapshot`).
 */
export const usageAnalyticsDomain = defineDomain({
  name: 'usage_analytics',
  version: 1,
  tables: {
    settings: domainTable<'default', PricingSettings>(pricingSettingsRecordSchema),
    litellm_cache: domainTable<'snapshot', LiteLlmCacheRecord>(litellmCacheRecordSchema),
  },
})
