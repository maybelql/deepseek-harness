import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import MemoryService, {
  createMemoryCitation,
  DEFAULT_MAX_INDEX_CHARS,
  DEFAULT_MAX_INDEX_ENTRIES,
  deleteEntry,
  loadEntries,
  MEMORY_DISABLED_MESSAGE,
  MEMORY_INDEX_FILENAME,
  parseFrontmatter,
  parseMemoryFile,
  renderMemoryIndex,
  saveEntry,
  scoreMemoryEntry,
  searchMemoryEntries,
} from '../src/index.ts'
import { MemorySqlitePipeline, DEFAULT_MEMORY_JOB_KIND } from '../src/sqlite-pipeline.ts'
import type { MemoryEntry, MemoryEntryType, MemoryScope } from '../src/types.ts'

const tempDirs: string[] = []
const services: MemoryService[] = []
const pipelines: MemorySqlitePipeline[] = []

function makeTempDir(prefix = 'dsh-memory-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeEntry(input: {
  id: string
  name: string
  content: string
  description?: string
  type?: MemoryEntryType
  scope?: MemoryScope
  tags?: readonly string[]
  updatedAt?: string
}): MemoryEntry {
  const scope: MemoryScope = input.scope ?? 'global'
  return {
    id: input.id,
    name: input.name,
    description: input.description ?? '',
    type: input.type ?? 'project',
    scope,
    content: input.content,
    filePath: join('/memory', `${input.id}.md`),
    updatedAt: input.updatedAt ?? '2026-01-01T00:00:00.000Z',
    ...(input.tags === undefined ? {} : { tags: input.tags }),
  }
}

function createHarness(overrides: {
  enabled?: boolean
  root?: string
  maxIndexEntries?: number
  maxIndexChars?: number
} = {}) {
  const root = overrides.root ?? makeTempDir()
  const globalDir = join(root, 'global')
  const dbPath = join(root, 'db', 'memories.sqlite')
  const ctx = new Context()
  const tools = new Map<string, ToolDefinition>()
  const toolsMock = {
    register(definition: ToolDefinition): () => void {
      tools.set(definition.name, definition)
      return () => {
        if (tools.get(definition.name) === definition) tools.delete(definition.name)
      }
    },
  }
  ctx.provide('tools', toolsMock as never)
  const service = new MemoryService(ctx, {
    ...(overrides.enabled === undefined ? {} : { enabled: overrides.enabled }),
    globalDir,
    dbPath,
    maxIndexEntries: overrides.maxIndexEntries ?? DEFAULT_MAX_INDEX_ENTRIES,
    maxIndexChars: overrides.maxIndexChars ?? DEFAULT_MAX_INDEX_CHARS,
  })
  services.push(service)
  return { root, globalDir, dbPath, ctx, tools, service }
}

const EXEC: ToolRunContext = { signal: new AbortController().signal } as never

async function executeTool(
  tools: Map<string, ToolDefinition>,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const tool = tools.get(name)
  expect(tool, `expected ${name} to be registered`).toBeDefined()
  return (await tool!.execute(args, EXEC)) as Record<string, unknown>
}

afterEach(() => {
  for (const service of services.splice(0)) service.dispose()
  for (const pipeline of pipelines.splice(0)) pipeline.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('toggle OFF', () => {
  it('is fully inert globally and tools return the exact disabled object without touching disk', async () => {
    const harness = createHarness({ enabled: false })
    const { service, tools, globalDir, dbPath } = harness

    expect(service.isEnabled()).toBe(false)
    expect(service.isEnabled('/workspace/project')).toBe(false)
    expect(service.buildPromptIndex()).toBeUndefined()
    expect(service.buildPromptIndex('/workspace/project')).toBeUndefined()

    const status = service.getStatus()
    expect(status.enabled).toBe(false)
    expect(status.globalEnabled).toBe(false)
    expect(status.globalEntryCount).toBe(0)
    expect(status.pendingJobs).toBe(0)

    const expected = { ok: false, disabled: true, message: MEMORY_DISABLED_MESSAGE }
    expect(MEMORY_DISABLED_MESSAGE).toBe('Cross-session memory is currently disabled.')
    expect(await executeTool(tools, 'memory_search', { query: 'anything' })).toEqual(expected)
    expect(await executeTool(tools, 'memory_save', { name: 'Blocked', content: 'must not be written' })).toEqual(expected)
    expect(await executeTool(tools, 'memory_delete', { id: 'missing' })).toEqual(expected)
    expect(await executeTool(tools, 'memory_search', { query: 'anything', workspaceRoot: join(harness.root, 'p') })).toEqual(expected)

    expect(existsSync(globalDir)).toBe(false)
    expect(service.queueExtraction({ sessionId: 'session-1', rawMemory: 'raw', summary: 'summary' })).toBeUndefined()
    expect(service.consolidate()).toBeUndefined()
    expect(service.consolidate({ workspaceRoot: join(harness.root, 'p') })).toBeUndefined()

    service.dispose()
    const inspect = new MemorySqlitePipeline(dbPath)
    pipelines.push(inspect)
    expect(inspect.listStage1Outputs()).toEqual([])
    expect(inspect.listJobs()).toEqual([])
    expect(existsSync(globalDir)).toBe(false)
  })

  it('runtime setEnabled(false) stops prompt injection, extraction, and mutations', async () => {
    const harness = createHarness({ enabled: true })
    const { service, tools, globalDir, dbPath } = harness
    expect(service.isEnabled()).toBe(true)

    const saved = service.saveEntry({
      name: 'Runtime saved',
      description: 'Saved while enabled',
      type: 'user',
      content: 'Remember this.',
    })
    expect(service.buildPromptIndex()).toContain('[Runtime saved](')
    expect(loadEntries(globalDir, 'global')).toHaveLength(1)

    const disabledStatus = service.setEnabled({ enabled: false })
    expect(disabledStatus.enabled).toBe(false)
    expect(disabledStatus.globalEnabled).toBe(false)
    expect(service.isEnabled()).toBe(false)
    expect(service.buildPromptIndex()).toBeUndefined()
    expect(existsSync(saved.filePath)).toBe(true)

    expect(() => service.saveEntry({ name: 'Blocked', content: 'nope' })).toThrow(MEMORY_DISABLED_MESSAGE)
    expect(() => service.deleteEntry({ id: saved.id })).toThrow(MEMORY_DISABLED_MESSAGE)
    expect(existsSync(saved.filePath)).toBe(true)
    expect(loadEntries(globalDir, 'global')).toHaveLength(1)
    expect(service.searchEntries({ query: 'Runtime' })).toEqual([])
    expect(service.listEntries({ scope: 'global' })).toEqual([])

    const expected = { ok: false, disabled: true, message: MEMORY_DISABLED_MESSAGE }
    expect(await executeTool(tools, 'memory_save', { name: 'Blocked', content: 'nope' })).toEqual(expected)
    expect(await executeTool(tools, 'memory_search', { query: 'Runtime' })).toEqual(expected)
    expect(await executeTool(tools, 'memory_delete', { id: saved.id })).toEqual(expected)

    expect(service.queueExtraction({ sessionId: 'session-2', rawMemory: 'raw', summary: 'summary' })).toBeUndefined()
    expect(service.consolidate()).toBeUndefined()

    service.dispose()
    const inspect = new MemorySqlitePipeline(dbPath)
    pipelines.push(inspect)
    expect(inspect.getStage1Output('session-2')).toBeUndefined()
    expect(inspect.listJobs()).toEqual([])
  })

  it('toggles one project OFF while global and other projects stay ON', async () => {
    const harness = createHarness({ enabled: true })
    const projectA = join(harness.root, 'project-a')
    const projectB = join(harness.root, 'project-b')

    const status = harness.service.setEnabled({ enabled: false, workspaceRoot: projectA })
    expect(status.enabled).toBe(false)
    expect(status.globalEnabled).toBe(true)
    expect(status.projectEnabled).toBe(false)

    expect(harness.service.isEnabled()).toBe(true)
    expect(harness.service.isEnabled(projectA)).toBe(false)
    expect(harness.service.isEnabled(projectB)).toBe(true)
    expect(harness.service.getStatus({ workspaceRoot: projectA })).toMatchObject({
      enabled: false,
      globalEnabled: true,
      projectEnabled: false,
    })
    expect(harness.service.getStatus({ workspaceRoot: projectB })).toMatchObject({
      enabled: true,
      globalEnabled: true,
      projectEnabled: true,
    })

    const expected = { ok: false, disabled: true, message: MEMORY_DISABLED_MESSAGE }
    expect(await executeTool(harness.tools, 'memory_search', { query: 'anything', workspaceRoot: projectA })).toEqual(expected)
    expect(await executeTool(harness.tools, 'memory_save', { name: 'Blocked', content: 'nope', workspaceRoot: projectA })).toEqual(expected)

    const projectBSave = await executeTool(harness.tools, 'memory_save', {
      name: 'Project B note',
      description: 'Only B remembers this',
      type: 'project',
      content: 'Project B content',
      workspaceRoot: projectB,
    })
    expect(projectBSave['ok']).toBe(true)
    expect(harness.service.getStatus({ workspaceRoot: projectB }).projectEntryCount).toBe(1)
    expect(harness.service.listEntries({ scope: 'project', workspaceRoot: projectB })).toHaveLength(1)
    expect(harness.service.listEntries({ scope: 'project', workspaceRoot: projectA })).toEqual([])

    // A disabled global state overrides a project override that says true.
    harness.service.setEnabled({ enabled: true, workspaceRoot: projectA })
    expect(harness.service.isEnabled(projectA)).toBe(true)
    harness.service.setEnabled({ enabled: false })
    expect(harness.service.isEnabled()).toBe(false)
    expect(harness.service.isEnabled(projectA)).toBe(false)
    expect(harness.service.isEnabled(projectB)).toBe(false)
    expect(harness.service.buildPromptIndex(projectB)).toBeUndefined()
  })
})

describe('toggle ON: Markdown store and search', () => {
  it('round-trips entries through frontmatter, regenerates MEMORY.md, updates, and deletes', () => {
    const dir = join(makeTempDir(), 'memory')
    const first = saveEntry(dir, 'global', {
      name: 'Prefers tabs',
      description: 'User prefers tabs over spaces',
      type: 'user',
      content: 'Use tabs for indentation.\nNever use spaces.',
      sourceSessionId: 'session-1',
      tags: ['style', 'formatting'],
      updatedAt: '2026-01-02T00:00:00.000Z',
    })
    expect(first.id).toBe('prefers-tabs')
    expect(first.filePath).toBe(join(dir, 'prefers-tabs.md'))
    expect(existsSync(first.filePath)).toBe(true)

    const rawFile = readFileSync(first.filePath, 'utf8')
    expect(rawFile).toContain('---\nid: prefers-tabs\n')
    expect(rawFile).toContain('type: user')
    expect(rawFile).toContain('scope: global')
    expect(rawFile).toContain('sourceSessionId: session-1')
    expect(rawFile).toContain('tags:\n  - style\n  - formatting')

    const index = readFileSync(join(dir, MEMORY_INDEX_FILENAME), 'utf8')
    expect(index).toBe('- [Prefers tabs](prefers-tabs.md) — User prefers tabs over spaces\n')

    const loaded = loadEntries(dir, 'global')
    expect(loaded).toHaveLength(1)
    expect(loaded[0]).toMatchObject({
      id: 'prefers-tabs',
      name: 'Prefers tabs',
      description: 'User prefers tabs over spaces',
      type: 'user',
      scope: 'global',
      content: 'Use tabs for indentation.\nNever use spaces.',
      sourceSessionId: 'session-1',
      tags: ['style', 'formatting'],
      updatedAt: '2026-01-02T00:00:00.000Z',
    })
    expect(loaded[0]?.filePath).toBe(first.filePath)

    const updated = saveEntry(dir, 'global', {
      id: 'prefers-tabs',
      name: 'Prefers tabs',
      description: 'Tabs, never spaces',
      type: 'user',
      content: 'Updated content.',
      updatedAt: '2026-01-03T00:00:00.000Z',
    })
    expect(updated.filePath).toBe(first.filePath)
    expect(loadEntries(dir, 'global')).toHaveLength(1)
    expect(loadEntries(dir, 'global')[0]?.content).toBe('Updated content.')
    expect(loadEntries(dir, 'global')[0]?.description).toBe('Tabs, never spaces')

    const second = saveEntry(dir, 'global', {
      id: 'testing',
      name: 'Testing habit',
      description: 'Add regression tests',
      type: 'feedback',
      content: 'Write a failing test first.',
      tags: ['testing'],
    })
    let lines = readFileSync(join(dir, MEMORY_INDEX_FILENAME), 'utf8').trimEnd().split('\n')
    expect(lines).toHaveLength(2)
    const indexText = readFileSync(join(dir, MEMORY_INDEX_FILENAME), 'utf8')
    expect(indexText).toContain('- [Prefers tabs](prefers-tabs.md) — Tabs, never spaces')
    expect(indexText).toContain('- [Testing habit](testing.md) — Add regression tests')

    expect(deleteEntry(dir, second.id)).toBe(true)
    expect(existsSync(second.filePath)).toBe(false)
    expect(loadEntries(dir, 'global')).toHaveLength(1)
    lines = readFileSync(join(dir, MEMORY_INDEX_FILENAME), 'utf8').trimEnd().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('Prefers tabs')
    expect(readFileSync(join(dir, MEMORY_INDEX_FILENAME), 'utf8')).not.toContain('Testing habit')
    expect(deleteEntry(dir, 'does-not-exist')).toBe(false)
  })

  it('parses manual frontmatter, quoted scalars, inline tags, and skips malformed files', () => {
    const dir = join(makeTempDir(), 'manual')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'quoted.md'), [
      '---',
      'id: quoted-entry',
      'name: "Colon: name"',
      'description: "Kind: careful about spaces"',
      'type: feedback',
      'scope: global',
      'updatedAt: 2026-05-01T12:00:00.000Z',
      'tags: [alpha, "beta gamma"]',
      '---',
      '',
      'Line one',
      'Line two',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'malformed.md'), 'no frontmatter here\n')

    const parsed = parseMemoryFile(readFileSync(join(dir, 'quoted.md'), 'utf8'), join(dir, 'quoted.md'), 'global')
    expect(parsed).toMatchObject({
      id: 'quoted-entry',
      name: 'Colon: name',
      description: 'Kind: careful about spaces',
      type: 'feedback',
      scope: 'global',
      tags: ['alpha', 'beta gamma'],
      content: 'Line one\nLine two',
    })
    expect(parseFrontmatter(readFileSync(join(dir, 'quoted.md'), 'utf8')).body).toBe('Line one\nLine two')

    const entries = loadEntries(dir, 'global')
    expect(entries).toHaveLength(1)
    expect(entries[0]?.id).toBe('quoted-entry')
  })

  it('renders bounded indexes and scores case-insensitive keyword matches', () => {
    const entries: MemoryEntry[] = [
      makeEntry({ id: 'name-match', name: 'TypeScript preferences', description: 'plain', content: 'plain' }),
      makeEntry({ id: 'desc-match', name: 'Editor setup', description: 'Configure TypeScript compiler', content: 'plain' }),
      makeEntry({
        id: 'tag-match',
        name: 'Local notes',
        description: 'plain',
        content: 'plain',
        tags: ['typescript'],
      }),
      makeEntry({ id: 'content-match', name: 'Misc', description: 'plain', content: 'We use TypeScript daily.' }),
    ]
    const ranked = searchMemoryEntries(entries, 'TYPESCRIPT')
    expect(ranked.map(entry => entry.id)).toEqual(['name-match', 'desc-match', 'tag-match', 'content-match'])
    expect(searchMemoryEntries(entries, 'typescript', 2).map(entry => entry.id)).toEqual(['name-match', 'desc-match'])
    expect(searchMemoryEntries(entries, 'no-such-term')).toEqual([])
    expect(searchMemoryEntries(entries, '   ')).toEqual([])
    expect(scoreMemoryEntry(entries[0]!, 'TYPESCRIPT')).toBeGreaterThan(scoreMemoryEntry(entries[3]!, 'TYPESCRIPT'))

    const indexed = entries.map((entry, index) => ({ ...entry, filePath: join('/tmp/memory', `${entry.id}.md`), updatedAt: `2026-01-0${index + 1}T00:00:00.000Z` }))
    const limitedEntries = renderMemoryIndex(indexed, 2, 1000)
    expect(limitedEntries.split('\n')).toHaveLength(2)
    expect(limitedEntries).toContain('- [TypeScript preferences](name-match.md)')
    expect(renderMemoryIndex(indexed, 100, 5)).toBe('')
    expect(renderMemoryIndex(indexed, 100, 40).length).toBeLessThanOrEqual(40)
    expect(renderMemoryIndex([], 100, 100)).toBe('')

    const citation = createMemoryCitation(entries[3]!, 'typescript')
    expect(citation.entryId).toBe('content-match')
    expect(citation.startLine).toBe(1)
    expect(citation.endLine).toBe(1)
    expect(citation.note).not.toBe('')
  })

  it('integrates service save, list, search with citations, delete, and prompt index', async () => {
    const harness = createHarness({ enabled: true })
    const { service } = harness

    const saved = service.saveEntry({
      name: 'Deployment checklist',
      description: 'Steps for release day',
      type: 'reference',
      content: 'Run the test suite.\nCheck the production credentials.',
      sourceSessionId: 'session-release',
      tags: ['release'],
    })
    expect(service.listEntries({ scope: 'global' })).toHaveLength(1)
    expect(service.listEntries({ tag: 'release' })).toHaveLength(1)
    expect(service.listEntries({ type: 'user' })).toEqual([])

    const found = service.searchEntries({ query: 'PRODUCTION credentials' })
    expect(found.map(entry => entry.id)).toEqual([saved.id])
    const withCitations = service.searchEntriesWithCitations({ query: 'credentials' })
    expect(withCitations.entries).toHaveLength(1)
    expect(withCitations.citations[0]).toMatchObject({
      entryId: saved.id,
      filePath: saved.filePath,
      startLine: 2,
      endLine: 2,
      sourceSessionId: 'session-release',
    })

    const index = service.buildPromptIndex()
    expect(index).toContain('- [Deployment checklist](')
    expect(service.getStatus().globalEntryCount).toBe(1)

    expect(service.deleteEntry({ id: saved.id })).toBe(true)
    expect(service.listEntries()).toEqual([])
    expect(service.buildPromptIndex()).toBeUndefined()
  })
})

describe('toggle ON: SQLite two-phase pipeline', () => {
  it('persists settings, checks freshness, selects stale outputs, leases with fencing, retries, and completes', () => {
    const root = makeTempDir()
    const dbPath = join(root, 'memories.sqlite')
    const pipeline = new MemorySqlitePipeline(dbPath)
    pipelines.push(pipeline)

    const raw = new DatabaseSync(dbPath)
    try {
      const row = raw.prepare('PRAGMA journal_mode').get()
      expect(row).toBeDefined()
      if (row === undefined) throw new Error('PRAGMA journal_mode returned no row')
      expect(Object.values(row).join('').toLowerCase()).toBe('wal')
    } finally {
      raw.close()
    }

    expect(pipeline.getEnabled('global')).toBe(true)
    expect(pipeline.getStoredEnabled('global')).toBeUndefined()
    pipeline.setEnabled('global', false)
    expect(pipeline.getEnabled('global')).toBe(false)
    pipeline.setEnabled('global', true)
    expect(pipeline.getEnabled('global')).toBe(true)
    pipeline.setEnabled('project:/tmp/a', false)
    expect(pipeline.getEnabled('project:/tmp/a')).toBe(false)
    expect(pipeline.getEnabled('project:/tmp/b')).toBe(true)
    expect(pipeline.getStoredEnabled('project:/tmp/b')).toBeUndefined()

    expect(pipeline.recordStage1Output({
      sessionId: 'session-1',
      sourceUpdatedAt: 100,
      rawMemory: 'raw v1',
      summary: 'summary v1',
    })).toBe(true)
    expect(pipeline.getStage1Output('session-1')).toMatchObject({
      sessionId: 'session-1',
      sourceUpdatedAt: 100,
      rawMemory: 'raw v1',
      summary: 'summary v1',
      selectedForPhase2: false,
      selectedSourceUpdatedAt: null,
    })

    // Stale watermark is rejected and leaves the newer extraction intact.
    expect(pipeline.recordStage1Output('session-1', 50, 'raw v0', 'summary v0')).toBe(false)
    expect(pipeline.getStage1Output('session-1')?.sourceUpdatedAt).toBe(100)

    expect(pipeline.recordStage1Output({ sessionId: 'session-1', sourceUpdatedAt: 200, rawMemory: 'raw v2', summary: 'summary v2' })).toBe(true)
    const firstSelection = pipeline.selectStaleOrPendingForPhase2()
    expect(firstSelection).toHaveLength(1)
    expect(firstSelection[0]).toMatchObject({
      sessionId: 'session-1',
      sourceUpdatedAt: 200,
      summary: 'summary v2',
      selectedForPhase2: true,
      selectedSourceUpdatedAt: 200,
    })
    expect(pipeline.selectStaleOrPendingForPhase2()).toEqual([])

    const jobAfterSelect = pipeline.getJob(DEFAULT_MEMORY_JOB_KIND, 'session-1')
    expect(jobAfterSelect).toMatchObject({
      kind: DEFAULT_MEMORY_JOB_KIND,
      jobKey: 'session-1',
      status: 'pending',
      inputWatermark: 200,
      retryRemaining: 3,
    })
    expect(pipeline.countPendingJobs()).toBe(1)

    // A newer source watermark creates a freshness mismatch and re-selects the output.
    expect(pipeline.recordStage1Output({ sessionId: 'session-1', sourceUpdatedAt: 300, rawMemory: 'raw v3', summary: 'summary v3' })).toBe(true)
    const staleSelection = pipeline.selectStaleOrPendingForPhase2()
    expect(staleSelection).toHaveLength(1)
    expect(staleSelection[0]).toMatchObject({
      sessionId: 'session-1',
      sourceUpdatedAt: 300,
      selectedSourceUpdatedAt: 300,
    })
    expect(pipeline.getJob(DEFAULT_MEMORY_JOB_KIND, 'session-1')?.inputWatermark).toBe(300)

    const claimed = pipeline.claimJob({ workerId: 'worker-a', leaseMs: 1_000, now: 1_000_000 })
    expect(claimed).toMatchObject({
      kind: DEFAULT_MEMORY_JOB_KIND,
      jobKey: 'session-1',
      status: 'leased',
      workerId: 'worker-a',
      leaseUntil: 1_001_000,
      retryAt: null,
      retryRemaining: 3,
      inputWatermark: 300,
    })
    expect(claimed?.ownershipToken).toBeTruthy()
    expect(pipeline.claimJob({ workerId: 'worker-b', now: 1_000_100 })).toBeUndefined()

    // Wrong fencing token cannot complete; the correct token completes exactly once.
    expect(pipeline.completeJob({ kind: DEFAULT_MEMORY_JOB_KIND, jobKey: 'session-1', ownershipToken: 'wrong-token' })).toBe(false)
    expect(pipeline.getJob(DEFAULT_MEMORY_JOB_KIND, 'session-1')?.status).toBe('leased')
    expect(pipeline.completeJob({
      kind: DEFAULT_MEMORY_JOB_KIND,
      jobKey: 'session-1',
      ownershipToken: claimed?.ownershipToken ?? '',
      watermark: 300,
    })).toBe(true)
    expect(pipeline.getJob(DEFAULT_MEMORY_JOB_KIND, 'session-1')).toMatchObject({
      status: 'completed',
      lastSuccessWatermark: 300,
      ownershipToken: null,
      workerId: null,
    })
    expect(pipeline.completeJob({
      kind: DEFAULT_MEMORY_JOB_KIND,
      jobKey: 'session-1',
      ownershipToken: claimed?.ownershipToken ?? '',
    })).toBe(false)

    // Lease expiry, token fencing, retry accounting, and eventual completion on another job.
    expect(pipeline.recordStage1Output({ sessionId: 'session-2', sourceUpdatedAt: 400, rawMemory: 'raw', summary: 'sum' })).toBe(true)
    expect(pipeline.selectStaleOrPendingForPhase2()).toHaveLength(1)
    const firstLease = pipeline.claimJob('consolidate', 'session-2', 'worker-old', 500, 2_000_000)
    expect(firstLease?.ownershipToken).toBeTruthy()
    expect(pipeline.claimJob('consolidate', 'session-2', 'worker-new', 500, 2_000_499)).toBeUndefined()
    const secondLease = pipeline.claimJob('consolidate', 'session-2', 'worker-new', 500, 2_000_501)
    expect(secondLease).toBeDefined()
    expect(secondLease?.ownershipToken).not.toBe(firstLease?.ownershipToken)
    expect(pipeline.completeJob('consolidate', 'session-2', firstLease?.ownershipToken ?? '')).toBe(false)

    expect(pipeline.failJob({
      kind: 'consolidate',
      jobKey: 'session-2',
      ownershipToken: 'wrong-token',
      error: 'nope',
      now: 2_000_600,
    })).toBe(false)
    expect(pipeline.failJob({
      kind: 'consolidate',
      jobKey: 'session-2',
      ownershipToken: secondLease?.ownershipToken ?? '',
      error: 'transient failure',
      now: 2_000_600,
    })).toBe(true)
    expect(pipeline.getJob('consolidate', 'session-2')).toMatchObject({
      status: 'pending',
      retryRemaining: 2,
      lastError: 'transient failure',
      ownershipToken: null,
      retryAt: 2_000_600,
    })

    const retried = pipeline.claimJob({ kind: 'consolidate', jobKey: 'session-2', workerId: 'worker-retry', now: 2_000_600 })
    expect(retried).toBeDefined()
    expect(pipeline.completeJob('consolidate', 'session-2', retried?.ownershipToken ?? '', 2_000_700)).toBe(true)
    expect(pipeline.getJob('consolidate', 'session-2')?.status).toBe('completed')
    expect(pipeline.countPendingJobs()).toBe(0)

    // Exhausting the retry allowance marks a job failed.
    pipeline.enqueueJob({ kind: 'extract', jobKey: 'exhaust', inputWatermark: 1, retryRemaining: 1 })
    const exhaustedLease = pipeline.claimJob({ kind: 'extract', jobKey: 'exhaust', workerId: 'w', now: 3_000_000 })
    expect(pipeline.failJob({
      kind: 'extract',
      jobKey: 'exhaust',
      ownershipToken: exhaustedLease?.ownershipToken ?? '',
      now: 3_000_001,
    })).toBe(true)
    const finalLease = pipeline.claimJob({ kind: 'extract', jobKey: 'exhaust', workerId: 'w', now: 3_000_001 })
    expect(pipeline.failJob({
      kind: 'extract',
      jobKey: 'exhaust',
      ownershipToken: finalLease?.ownershipToken ?? '',
      now: 3_000_002,
    })).toBe(false)
    expect(pipeline.getJob('extract', 'exhaust')).toMatchObject({
      status: 'failed',
      retryRemaining: 0,
      lastError: 'Memory job failed.',
    })
  })

  it('consolidates selected stage-one outputs into Markdown entries when enabled', () => {
    const harness = createHarness({ enabled: true })
    expect(harness.service.queueExtraction({
      sessionId: 'session-alpha',
      rawMemory: 'User prefers concise replies.\nAlways include examples.',
      summary: 'Concise replies with examples',
      sourceUpdatedAt: 10,
    })).toBe(true)
    expect(harness.service.getStatus().pendingJobs).toBe(0)

    const result = harness.service.consolidate()
    expect(result?.consolidated).toBe(1)
    expect(result?.entries[0]).toMatchObject({
      id: 'session-session-alpha',
      description: 'Concise replies with examples',
      scope: 'global',
      sourceSessionId: 'session-alpha',
    })
    expect(result?.citations[0]).toMatchObject({ entryId: 'session-session-alpha', sourceSessionId: 'session-alpha' })
    expect(loadEntries(harness.globalDir, 'global')).toHaveLength(1)
    expect(existsSync(join(harness.globalDir, MEMORY_INDEX_FILENAME))).toBe(true)
    expect(harness.service.getStatus().pendingJobs).toBe(0)

    // Re-consolidating unchanged stage-one output selects nothing new.
    expect(harness.service.consolidate()?.consolidated).toBe(0)
  })
})

describe('persisted toggle state', () => {
  it('survives reopening MemoryService against the same database path', () => {
    const root = makeTempDir()
    const project = join(root, 'project')
    const first = createHarness({ root, enabled: true })
    first.service.saveEntry({ name: 'Persisted entry', content: 'Still here', type: 'project' })
    first.service.setEnabled({ enabled: false })
    first.service.setEnabled({ enabled: false, workspaceRoot: project })
    first.service.dispose()

    const reopenedCtx = new Context()
    const reopenedTools = new Map<string, ToolDefinition>()
    reopenedCtx.provide('tools', {
      register(definition: ToolDefinition): () => void {
        reopenedTools.set(definition.name, definition)
        return () => { reopenedTools.delete(definition.name) }
      },
    } as never)
    const reopened = new MemoryService(reopenedCtx, {
      enabled: true,
      globalDir: first.globalDir,
      dbPath: first.dbPath,
    })
    services.push(reopened)
    expect(reopened.isEnabled()).toBe(false)
    expect(reopened.isEnabled(project)).toBe(false)
    expect(reopened.getStatus().globalEnabled).toBe(false)
    expect(reopened.getStatus().globalEntryCount).toBe(1)
    expect(reopened.buildPromptIndex()).toBeUndefined()

    // Re-enabling globally restores default projects but preserves the explicit project override.
    reopened.setEnabled({ enabled: true })
    expect(reopened.isEnabled()).toBe(true)
    expect(reopened.isEnabled(project)).toBe(false)
    expect(reopened.isEnabled(join(root, 'other-project'))).toBe(true)
    reopened.dispose()

    const thirdCtx = new Context()
    const third = new MemoryService(thirdCtx, {
      enabled: false,
      globalDir: first.globalDir,
      dbPath: first.dbPath,
    })
    services.push(third)
    expect(third.isEnabled()).toBe(true)
    expect(third.isEnabled(project)).toBe(false)
  })

  it('persists an initially disabled configuration across a reopen that supplies enabled true', () => {
    const root = makeTempDir()
    const first = createHarness({ root, enabled: false })
    expect(first.service.isEnabled()).toBe(false)
    first.service.dispose()

    const reopened = new MemoryService(new Context(), {
      enabled: true,
      globalDir: first.globalDir,
      dbPath: first.dbPath,
    })
    services.push(reopened)
    expect(reopened.isEnabled()).toBe(false)
    expect(reopened.getStatus().globalEnabled).toBe(false)
  })
})
