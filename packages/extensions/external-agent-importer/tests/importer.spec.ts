import { afterEach, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { detectClaudeCodeItems, detectCodexItems } from '../src/detectors.ts'
import ExternalAgentImporterService from '../src/index.ts'
import type { ExternalImporterConfig } from '../src/types.ts'

interface Fixture {
  readonly root: string
  readonly config: ExternalImporterConfig
  readonly workspaceRoot: string
  readonly claudeHome: string
  readonly codexHome: string
  readonly dshHome: string
}

const temporaryRoots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function writeFixtureFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, 'utf8')
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-external-agent-importer-'))
  temporaryRoots.push(root)
  const claudeHome = join(root, '.claude')
  const codexHome = join(root, '.codex')
  const dshHome = join(root, '.dsh')
  const workspaceRoot = join(root, 'workspace')
  await Promise.all([
    mkdir(claudeHome, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
    mkdir(dshHome, { recursive: true }),
    mkdir(workspaceRoot, { recursive: true }),
  ])

  await writeFixtureFile(
    join(claudeHome, 'skills', 'my-skill', 'SKILL.md'),
    ['---', 'name: my-skill', 'description: Does helpful things', '---', '', '# My skill', 'Follow these steps.'].join('\n'),
  )
  await writeFixtureFile(join(claudeHome, 'skills', 'my-skill', 'auth.json'), '{"token":"never-copy-this"}')
  await writeFixtureFile(join(claudeHome, '.credentials.yaml'), 'api_key: never-read-this\n')
  await writeFixtureFile(
    join(claudeHome, 'settings.json'),
    JSON.stringify({
      permissions: {
        allow: ['Bash(git *)'],
        deny: ['Bash(rm -rf *)'],
      },
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: 'super-secret-claude-token', NODE_ENV: 'production' },
          headers: { Authorization: 'Bearer claude-bearer-secret', 'X-Trace': 'keep-me' },
        },
      },
    }, null, 2),
  )
  await writeFixtureFile(join(claudeHome, 'CLAUDE.md'), '# Claude rules\nAlways be concise.\n')
  await writeFixtureFile(
    join(claudeHome, 'projects', 'demo', 'memory', 'notes.md'),
    'Remember the user likes tea.\n',
  )
  await writeFixtureFile(join(claudeHome, 'projects', 'demo', 'memory', 'empty.md'), '   \n')

  await writeFixtureFile(
    join(codexHome, 'skills', 'codex-skill', 'SKILL.md'),
    ['---', 'name: codex-skill', 'description: Codex skill description', '---', '', 'Codex skill body'].join('\n'),
  )
  await writeFixtureFile(
    join(codexHome, 'skills', 'group', 'nested-skill', 'SKILL.md'),
    ['---', 'name: nested-skill', 'description: Nested Codex skill', '---', '', 'Nested body'].join('\n'),
  )
  await writeFixtureFile(
    join(codexHome, 'rules', 'default.rules'),
    [
      'prefix_rule(pattern=["git", "status"], decision="allow", justification="Inspect worktree state")',
      'prefix_rule(pattern=["rm", "-rf"], decision="deny", justification="Block destructive removal")',
      '',
    ].join('\n'),
  )
  await writeFixtureFile(join(codexHome, 'AGENTS.md'), '# Codex agents\nUse two-space indentation.\n')
  await writeFixtureFile(join(codexHome, 'memories', 'prefs.md'), 'Prefer concise answers.\n')
  await writeFixtureFile(join(codexHome, 'memories', 'blank.md'), '')
  await writeFixtureFile(
    join(codexHome, 'config.toml'),
    [
      '[mcp_servers.docs]',
      'command = "npx"',
      'args = ["-y", "docs-mcp"]',
      'env = { DOCS_API_KEY = "super-secret-codex-token", MODE = "readonly" }',
      '',
      '[mcp_servers.docs.headers]',
      'Authorization = "Bearer codex-bearer-secret"',
      'X-Custom = "ok"',
      '',
    ].join('\n'),
  )

  await writeFixtureFile(join(workspaceRoot, 'CLAUDE.md'), '# Workspace Claude\nUse the repository style.\n')
  await writeFixtureFile(join(workspaceRoot, 'AGENTS.md'), '# Workspace Codex\nRun targeted tests.\n')

  return {
    root,
    config: { claudeHome, codexHome, dshHome },
    workspaceRoot,
    claudeHome,
    codexHome,
    dshHome,
  }
}

async function mountService(config: ExternalImporterConfig): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(ExternalAgentImporterService, config)
  return ctx
}

describe('external agent detection', () => {
  it('detects Claude Code skills, rules, instructions, memories, and redacted MCP servers', async () => {
    const f = await createFixture()
    const items = detectClaudeCodeItems(f.claudeHome, f.workspaceRoot)
    const skill = items.find(item => item.kind === 'skill' && item.name === 'my-skill')
    expect(skill).toMatchObject({
      source: 'claude-code',
      kind: 'skill',
      description: 'Does helpful things',
    })
    expect(skill?.sourcePath).toBe(join(f.claudeHome, 'skills', 'my-skill', 'SKILL.md'))

    const allow = items.find(item => item.kind === 'rule' && item.name === 'Bash(git *)')
    expect(allow).toMatchObject({ source: 'claude-code', kind: 'rule' })
    expect(allow?.description).toContain('allow')
    const deny = items.find(item => item.kind === 'rule' && item.name === 'Bash(rm -rf *)')
    expect(deny?.description).toContain('deny')

    const instructions = items.filter(item => item.kind === 'instruction')
    expect(instructions).toHaveLength(2)
    expect(instructions.map(item => item.sourcePath)).toEqual(expect.arrayContaining([
      join(f.claudeHome, 'CLAUDE.md'),
      join(f.workspaceRoot, 'CLAUDE.md'),
    ]))
    expect(items.filter(item => item.kind === 'memory').map(item => item.name)).toEqual(['notes'])

    const mcp = items.find(item => item.kind === 'mcp' && item.name === 'github')
    expect(mcp).toMatchObject({ source: 'claude-code', kind: 'mcp', redactedSecrets: true })
    const serialized = JSON.stringify(items)
    expect(serialized).not.toContain('super-secret-claude-token')
    expect(serialized).not.toContain('claude-bearer-secret')
    expect(serialized).not.toContain('never-read-this')
    expect(items.some(item => item.sourcePath.endsWith('.credentials.yaml'))).toBe(false)
  })

  it('detects Codex skills, prefix rules, instructions, memories, and redacted MCP servers', async () => {
    const f = await createFixture()
    const items = detectCodexItems(f.codexHome, f.workspaceRoot)
    const skills = items.filter(item => item.kind === 'skill')
    expect(skills.map(item => item.name).sort()).toEqual(['codex-skill', 'nested-skill'])
    expect(skills.find(item => item.name === 'codex-skill')?.description).toBe('Codex skill description')

    const allowed = items.find(item => item.kind === 'rule' && item.name === 'git status')
    expect(allowed).toMatchObject({ source: 'codex', kind: 'rule' })
    expect(allowed?.description).toContain('allow')
    expect(allowed?.description).toContain('Inspect worktree state')
    const denied = items.find(item => item.kind === 'rule' && item.name === 'rm -rf')
    expect(denied?.description).toContain('deny')

    const instructions = items.filter(item => item.kind === 'instruction')
    expect(instructions).toHaveLength(2)
    expect(instructions.map(item => item.sourcePath)).toEqual(expect.arrayContaining([
      join(f.codexHome, 'AGENTS.md'),
      join(f.workspaceRoot, 'AGENTS.md'),
    ]))
    expect(items.filter(item => item.kind === 'memory').map(item => item.name)).toEqual(['prefs'])

    const mcp = items.find(item => item.kind === 'mcp' && item.name === 'docs')
    expect(mcp).toMatchObject({ source: 'codex', kind: 'mcp', redactedSecrets: true })
    const serialized = JSON.stringify(items)
    expect(serialized).not.toContain('super-secret-codex-token')
    expect(serialized).not.toContain('codex-bearer-secret')
  })
})

describe('external agent import', () => {
  it('makes zero writes for dryRun imports while reporting planned target paths', async () => {
    const f = await createFixture()
    const ctx = await mountService(f.config)
    const importer = ctx.externalAgentImporter
    const detected = importer.detect({ workspaceRoot: f.workspaceRoot })
    expect(detected.items.length).toBeGreaterThan(0)
    const ids = detected.items.map(item => item.id)

    const preview = await importer.importItems({ ids, dryRun: true, workspaceRoot: f.workspaceRoot })
    expect(preview.dryRun).toBe(true)
    expect(preview.results).toHaveLength(ids.length)
    expect(preview.results.every(result => result.status === 'imported')).toBe(true)
    expect(preview.results.every(result => typeof result.targetPath === 'string')).toBe(true)
    expect(await readdir(f.dshHome)).toEqual([])
    expect(importer.listHistory().records).toEqual([])
  })

  it('imports Claude Code items, merges rules, redacts MCP secrets, and marks items alreadyImported', async () => {
    const f = await createFixture()
    const ctx = await mountService(f.config)
    const importer = ctx.externalAgentImporter
    const detected = importer.detect({ workspaceRoot: f.workspaceRoot })
    expect(detected.items.every(item => item.alreadyImported !== true)).toBe(true)
    const selected = detected.items.filter(item => (
      (item.kind === 'skill' && item.source === 'claude-code')
      || (item.kind === 'rule' && item.name === 'Bash(git *)')
      || (item.kind === 'rule' && item.source === 'codex' && item.name === 'git status')
      || (item.kind === 'memory' && item.source === 'claude-code')
      || (item.kind === 'mcp' && item.source === 'claude-code')
      || (item.kind === 'instruction' && item.sourcePath === join(f.claudeHome, 'CLAUDE.md'))
    ))
    const ids = selected.map(item => item.id)

    const imported = await importer.importItems({ ids, workspaceRoot: f.workspaceRoot })
    expect(imported.dryRun).toBe(false)
    expect(imported.results).toHaveLength(selected.length)
    expect(imported.results.every(result => result.status === 'imported')).toBe(true)

    const skillDir = join(f.dshHome, 'imported-skills', 'claude-code-my-skill')
    expect(await readFile(join(skillDir, 'SKILL.md'), 'utf8')).toContain('name: my-skill')
    expect(existsSync(join(skillDir, 'auth.json'))).toBe(false)

    const policy = JSON.parse(await readFile(join(f.dshHome, 'exec-policy.json'), 'utf8')) as {
      rules: Array<{ id: string; pattern: string[]; decision: string }>
    }
    expect(policy.rules).toHaveLength(2)
    expect(policy.rules).toEqual(expect.arrayContaining([
      expect.objectContaining({ pattern: ['git'], decision: 'allow' }),
      expect.objectContaining({ pattern: ['git', 'status'], decision: 'allow' }),
    ]))
    expect(new Set(policy.rules.map(rule => rule.id)).size).toBe(2)

    const memory = await readFile(join(f.dshHome, 'memory', 'imported-claude-code-notes.md'), 'utf8')
    expect(memory).toContain('Imported from: Claude Code (claude-code)')
    expect(memory).toContain('Remember the user likes tea.')

    const instruction = await readFile(join(f.dshHome, 'imported-instructions', 'claude-code-CLAUDE.md'), 'utf8')
    expect(instruction).toContain('Always be concise.')

    const manifestText = await readFile(join(f.dshHome, 'imported-mcp-servers.json'), 'utf8')
    const manifest = JSON.parse(manifestText) as {
      servers: Record<string, {
        redactedSecrets: boolean
        config: { env: Record<string, string>; headers?: Record<string, string> }
      }>
    }
    const github = manifest.servers['claude-code:github']
    expect(github?.redactedSecrets).toBe(true)
    expect(github?.config.env['GITHUB_TOKEN']).toBe('')
    expect(github?.config.env['NODE_ENV']).toBe('production')
    expect(github?.config.headers?.['Authorization']).toBeUndefined()
    expect(github?.config.headers?.['X-Trace']).toBe('keep-me')
    expect(manifestText).not.toContain('super-secret-claude-token')
    expect(manifestText).not.toContain('claude-bearer-secret')

    const history = importer.listHistory()
    expect(history.records).toHaveLength(1)
    expect(history.records[0]).toMatchObject({
      importId: imported.importId,
      importedAt: imported.importedAt,
      dryRun: false,
    })
    expect(history.records[0]?.results).toHaveLength(selected.length)
    const historyFile = JSON.parse(await readFile(join(f.dshHome, 'external-import-history.json'), 'utf8')) as {
      records: unknown[]
    }
    expect(historyFile.records).toHaveLength(1)

    const again = importer.detect({ workspaceRoot: f.workspaceRoot })
    for (const item of selected) {
      const redetected = again.items.find(candidate => candidate.id === item.id)
      expect(redetected?.alreadyImported).toBe(true)
    }
    expect(again.items.find(item => item.kind === 'skill' && item.name === 'codex-skill')?.alreadyImported).not.toBe(true)

    const repeated = await importer.importItems({ ids, workspaceRoot: f.workspaceRoot })
    expect(repeated.results.every(result => result.status === 'skipped')).toBe(true)
    const policyAfter = JSON.parse(await readFile(join(f.dshHome, 'exec-policy.json'), 'utf8')) as {
      rules: unknown[]
    }
    expect(policyAfter.rules).toHaveLength(2)
    expect(importer.listHistory().records).toHaveLength(2)
  })

  it('imports Codex rules and MCP servers with deny decisions and redacted environment values', async () => {
    const f = await createFixture()
    const ctx = await mountService(f.config)
    const importer = ctx.externalAgentImporter
    const detected = importer.detect({ workspaceRoot: f.workspaceRoot, sources: ['codex'] })
    const selected = detected.items.filter(item => (
      (item.kind === 'rule' && item.name === 'rm -rf')
      || (item.kind === 'mcp' && item.name === 'docs')
      || (item.kind === 'memory' && item.name === 'prefs')
    ))
    const imported = await importer.importItems({
      ids: selected.map(item => item.id),
      workspaceRoot: f.workspaceRoot,
    })
    expect(imported.results.every(result => result.status === 'imported')).toBe(true)

    const policy = JSON.parse(await readFile(join(f.dshHome, 'exec-policy.json'), 'utf8')) as {
      rules: Array<{ pattern: string[]; decision: string }>
    }
    expect(policy.rules).toEqual(expect.arrayContaining([
      expect.objectContaining({ pattern: ['rm', '-rf'], decision: 'deny' }),
    ]))

    const manifestText = await readFile(join(f.dshHome, 'imported-mcp-servers.json'), 'utf8')
    const manifest = JSON.parse(manifestText) as {
      servers: Record<string, {
        redactedSecrets: boolean
        config: { env: Record<string, string>; headers?: Record<string, string> }
      }>
    }
    const docs = manifest.servers['codex:docs']
    expect(docs?.redactedSecrets).toBe(true)
    expect(docs?.config.env['DOCS_API_KEY']).toBe('')
    expect(docs?.config.env['MODE']).toBe('readonly')
    expect(docs?.config.headers?.['Authorization']).toBeUndefined()
    expect(docs?.config.headers?.['X-Custom']).toBe('ok')
    expect(manifestText).not.toContain('super-secret-codex-token')
    expect(manifestText).not.toContain('codex-bearer-secret')

    const memory = await readFile(join(f.dshHome, 'memory', 'imported-codex-prefs.md'), 'utf8')
    expect(memory).toContain('Imported from: Codex (codex)')
    expect(memory).toContain('Prefer concise answers.')
  })
})
