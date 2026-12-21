/**
 * Cordis Host service that detects and imports non-secret Claude Code and Codex
 * skills, rules, instructions, memories, and MCP server entries into DeepSeek
 * Harness.
 * @module @deepseek-ai/dsh-external-agent-importer
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { detectExternalItems } from './detectors.ts'
import { importExternalItems, listExternalImportHistory, readImportedItemIds } from './importer.ts'
import type {
  DetectRequest,
  DetectResponse,
  ExternalImporterConfig,
  ImportRequest,
  ImportResponse,
  ListHistoryResponse,
} from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Claude Code and Codex configuration detector and importer. */
    externalAgentImporter: ExternalAgentImporterService
  }
}

function defaultExternalImporterConfig(): ExternalImporterConfig {
  const home = homedir()
  const configuredDshHome = process.env.DSH_HOME?.trim()
  return {
    claudeHome: join(home, '.claude'),
    codexHome: join(home, '.codex'),
    dshHome: resolve(configuredDshHome !== undefined && configuredDshHome.length > 0 ? configuredDshHome : join(home, '.dsh')),
  }
}

/**
 * Host service exposing detection previews, idempotent imports, and history
 * listing for Claude Code and Codex configuration trees.
 */
export class ExternalAgentImporterService extends TypertRemoteService {
  static Config: Schema<ExternalImporterConfig> = Schema.object({
    claudeHome: Schema.string().default(join(homedir(), '.claude')).description('Claude Code configuration directory.'),
    codexHome: Schema.string().default(join(homedir(), '.codex')).description('Codex configuration directory.'),
    dshHome: Schema.string().default(defaultExternalImporterConfig().dshHome).description('DeepSeek Harness home directory.'),
  })

  private readonly config: ExternalImporterConfig

  /**
   * Create the importer service from explicit or default configuration roots.
   * @param ctx - Owning plugin context.
   * @param config - Optional configuration overrides.
   */
  constructor(ctx: Context, config: Partial<ExternalImporterConfig> = {}) {
    super(ctx, 'externalAgentImporter')
    const defaults = defaultExternalImporterConfig()
    this.config = {
      claudeHome: config.claudeHome ?? defaults.claudeHome,
      codexHome: config.codexHome ?? defaults.codexHome,
      dshHome: config.dshHome ?? defaults.dshHome,
    }
  }

  /**
   * Detect non-secret items in the configured Claude Code and Codex trees,
   * marking items already handled by a prior non-dry-run import.
   * @param request - Optional workspace root and source or kind filters.
   * @returns detected items safe for preview.
   */
  @Remote
  detect(request: DetectRequest): DetectResponse {
    const items = detectExternalItems(this.config, {
      ...(request.workspaceRoot === undefined ? {} : { workspaceRoot: request.workspaceRoot }),
      ...(request.sources === undefined ? {} : { sources: request.sources }),
      ...(request.kinds === undefined ? {} : { kinds: request.kinds }),
    })
    const imported = readImportedItemIds(this.config.dshHome)
    return {
      items: items.map(item => (imported.has(item.id) ? { ...item, alreadyImported: true } : item)),
    }
  }

  /**
   * Import selected detected items, or preview the same plan when `dryRun` is true.
   * @param request - Selected item identifiers and optional dry-run or workspace options.
   * @returns per-item outcomes for this import operation.
   */
  @Remote
  importItems(request: ImportRequest): Promise<ImportResponse> {
    return importExternalItems(this.config, request)
  }

  /**
   * List persisted import operations from the DSH home history file.
   * @returns history records in chronological order.
   */
  @Remote
  listHistory(): ListHistoryResponse {
    return listExternalImportHistory(this.config.dshHome)
  }
}

export default ExternalAgentImporterService
