import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime, { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import ToolSearchService from '../src/index.ts'
import type { ToolSearchConfig } from '../src/index.ts'

const roots: Context[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
})

async function host(config: Partial<ToolSearchConfig> = {}): Promise<Context> {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(ToolSearchService, config)
  return ctx
}

async function createAgent(ctx: Context): Promise<{ agent: Agent; dispose: () => Promise<void> }> {
  const agent = {} as Agent
  let scope!: Scope
  await ctx.plugin({
    inject: ['tools'],
    apply(inner: Context) {
      scope = createScope(inner, agent)
    },
  })
  return {
    agent,
    dispose: async () => {
      await scope.dispose()
      ctx.emit('agent/disposed', { agent })
    },
  }
}

function tool(name: string, description: string): ToolDefinition {
  return defineTool({
    name,
    description,
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute: () => Promise.resolve(`ran ${name}`),
  })
}

function textOf(content: readonly ContentBlock[]): string {
  return content.map(block => block.type === 'text' ? block.text : '').join('\n')
}

describe('ToolSearchService', () => {
  it('registers deferred tools across namespaces without exposing them as root schemas and ranks searches', async () => {
    const ctx = await host()
    const service = ctx.toolSearch
    service.registerDeferred({
      definition: tool('office_sheet_read', 'Read spreadsheet cells from a workbook.'),
      namespace: 'office',
      tags: ['office', 'spreadsheet'],
      summary: 'Read spreadsheet cells',
    })
    service.registerDeferred({
      definition: tool('office_doc_write', 'Write a document paragraph.'),
      namespace: 'office',
      tags: ['office', 'document'],
      summary: 'Write document text',
    })
    service.registerDeferred({
      definition: tool('git_commit', 'Create a git commit from staged changes.'),
      namespace: 'git',
      tags: ['git', 'commit'],
      summary: 'Create a git commit',
    })
    service.registerDeferred({
      definition: tool('mcp_github_create_issue', 'Create a GitHub issue.'),
      namespace: 'mcp:github',
      tags: ['github', 'issue'],
      summary: 'Create a GitHub issue',
    })

    expect(ctx.tools.get('office_sheet_read')).toBeUndefined()
    expect(ctx.tools.get('git_commit')).toBeUndefined()
    expect(ctx.tools.get('search_tools')).toBeDefined()
    expect(ctx.tools.get('activate_tools')).toBeDefined()

    const keyword = service.search('spreadsheet')
    expect(keyword[0]?.name).toBe('office_sheet_read')
    expect(keyword[0]).toMatchObject({
      namespace: 'office',
      summary: 'Read spreadsheet cells',
      tags: ['office', 'spreadsheet'],
      activated: false,
    })
    expect(keyword[0]?.score).toBeGreaterThan(0)

    const combined = service.search('github issue')
    expect(combined[0]?.name).toBe('mcp_github_create_issue')

    expect(service.search('spreadsheet', { namespace: 'git' })).toEqual([])
    expect(service.search('', { namespace: 'office' }).map(item => item.name))
      .toEqual(['office_doc_write', 'office_sheet_read'])
    expect(service.search('office', { limit: 1 })).toHaveLength(1)

    const selected = service.search('select:git_commit,office_sheet_read,missing')
    expect(selected.map(item => item.name)).toEqual(['git_commit', 'office_sheet_read'])
    expect(selected.every(item => item.score > 0)).toBe(true)

    const catalog = service.catalog()
    expect(catalog).toContain('office (2 tools)')
    expect(catalog).toContain('mcp:github (1 tool)')
    expect(catalog).toContain('git (1 tool)')
    const searchTool = ctx.tools.get('search_tools')
    const guidanceText = searchTool?.guidance?.text
    expect(typeof guidanceText).toBe('function')
    const renderedCatalog = typeof guidanceText === 'function' ? guidanceText(['search_tools']) : guidanceText ?? ''
    expect(renderedCatalog).toContain('office (2 tools)')
  })

  it('isolates activations per agent, enforces the schema budget, is idempotent, and cleans up', async () => {
    const ctx = await host({ maxActivatedPerAgent: 2 })
    const service = ctx.toolSearch
    const disposeA = service.registerDeferred({
      definition: tool('tool_a', 'First test tool.'),
      namespace: 'alpha',
      tags: ['alpha'],
    })
    service.registerDeferred({
      definition: tool('tool_b', 'Second test tool.'),
      namespace: 'alpha',
      tags: ['alpha'],
    })
    service.registerDeferred({
      definition: tool('tool_c', 'Third test tool.'),
      namespace: 'beta',
      tags: ['beta'],
    })

    const first = await createAgent(ctx)
    const second = await createAgent(ctx)

    expect(service.activate(['tool_a', 'tool_b'], first.agent)).toEqual({
      activated: ['tool_a', 'tool_b'],
      notFound: [],
      budgetExceeded: [],
    })
    expect(ctx.tools.get('tool_a', first.agent)?.name).toBe('tool_a')
    expect(ctx.tools.get('tool_a', second.agent)).toBeUndefined()
    expect(ctx.tools.get('tool_a')).toBeUndefined()

    expect(service.activate(['tool_a'], second.agent)).toEqual({
      activated: ['tool_a'],
      notFound: [],
      budgetExceeded: [],
    })
    expect(ctx.tools.get('tool_a', second.agent)?.name).toBe('tool_a')

    expect(service.activate(['tool_c'], first.agent)).toEqual({
      activated: [],
      notFound: [],
      budgetExceeded: ['tool_c'],
    })
    expect(service.activate(['missing'], first.agent)).toEqual({
      activated: [],
      notFound: ['missing'],
      budgetExceeded: [],
    })
    expect(service.activate(['tool_a'], first.agent)).toEqual({
      activated: ['tool_a'],
      notFound: [],
      budgetExceeded: [],
    })
    expect(ctx.tools.getAll(first.agent).filter(entry => entry.name === 'tool_a')).toHaveLength(1)

    expect(service.search('tool_a', { agent: first.agent }).find(item => item.name === 'tool_a')?.activated).toBe(true)
    expect(service.search('tool_a').find(item => item.name === 'tool_a')?.activated).toBe(false)

    await first.dispose()
    expect(ctx.tools.get('tool_a', first.agent)).toBeUndefined()
    expect(ctx.tools.get('tool_a', second.agent)?.name).toBe('tool_a')

    disposeA()
    expect(ctx.tools.get('tool_a', second.agent)).toBeUndefined()
    expect(service.search('tool_a')).toEqual([])
    expect(service.activate(['tool_c'], second.agent)).toEqual({
      activated: ['tool_c'],
      notFound: [],
      budgetExceeded: [],
    })
  })

  it('serves model-facing search_tools and activate_tools calls for an agent', async () => {
    const ctx = await host()
    const service = ctx.toolSearch
    service.registerDeferred({
      definition: tool('office_sheet_read', 'Read spreadsheet cells from a workbook.'),
      namespace: 'office',
      tags: ['office', 'spreadsheet'],
      summary: 'Read spreadsheet cells',
    })
    const first = await createAgent(ctx)
    const signal = new AbortController().signal

    const searchResult = await executeToolFixture(ctx, {
      name: 'search_tools',
      arguments: { query: 'spreadsheet' },
      callId: ToolCallId('search-1'),
      signal,
      agent: first.agent,
    })
    expect(searchResult.isError).toBe(false)
    expect(textOf(searchResult.content)).toContain('office_sheet_read')

    const activateResult = await executeToolFixture(ctx, {
      name: 'activate_tools',
      arguments: { names: ['office_sheet_read'] },
      callId: ToolCallId('activate-1'),
      signal,
      agent: first.agent,
    })
    expect(activateResult.isError).toBe(false)
    expect(textOf(activateResult.content)).toContain('Active: office_sheet_read')
    expect(ctx.tools.get('office_sheet_read', first.agent)).toBeDefined()

    const unauthenticated = await executeToolFixture(ctx, {
      name: 'activate_tools',
      arguments: { names: ['office_sheet_read'] },
      callId: ToolCallId('activate-2'),
      signal,
    })
    expect(unauthenticated.isError).toBe(true)
    expect(unauthenticated.isError ? unauthenticated.error.message : '').toContain('requires an agent')
  })
})
