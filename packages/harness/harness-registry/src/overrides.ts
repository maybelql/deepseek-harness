/**
 * The harness registry's durable state: per-harness user overrides over the
 * domain storage service. Declared once here; the service opens it in
 * `[Service.init]` and closes it through its own effect disposer.
 * @module
 */

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { HarnessId } from './types.ts'

/** Permission presets a user may pin for a harness, in `HarnessPermissionMode` order. */
const PERMISSION_MODES = ['supervised', 'accept-edits', 'plan', 'full-auto', 'read-only'] as const

/** Validated stored record of one harness's overrides; both fields optional. */
export const overridesRecordSchema = z.object({
  binaryPath: z.string().min(1).optional(),
  defaultPermissionMode: z.enum(PERMISSION_MODES).optional(),
})

/** Stored override record for one harness, keyed by harness id. */
export type HarnessOverridesRecord = z.infer<typeof overridesRecordSchema>

/**
 * The registry's domain: one `overrides` table keyed by harness id. Domain
 * names follow `UNIT_NAME_RE`, hence `harness_registry`.
 */
export const harnessRegistryDomain = defineDomain({
  name: 'harness_registry',
  version: 1,
  tables: { overrides: domainTable<HarnessId, HarnessOverridesRecord>(overridesRecordSchema) },
})
