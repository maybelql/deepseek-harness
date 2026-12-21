import { describe, expect, it, vi } from 'vitest'
import type { ManagedSkillEntry } from '@deepseek-ai/dsh-skill-manager/types'
import { parseMcpJsonImport, SkillsMcpController } from '../src/client/skills-mcp-store.ts'

function skill(name: string, overrides: Partial<ManagedSkillEntry> = {}): ManagedSkillEntry {
  return {
    id: `global:dsh:${name}/SKILL.md`,
    name,
    description: `${name} description`,
    scope: 'global',
    rootKind: 'dsh',
    rootPath: '/home/user/.dsh/skills',
    filePath: `/home/user/.dsh/skills/${name}/SKILL.md`,
    isDirectoryBundle: true,
    sizeBytes: 42,
    mtimeMs: 1,
    disableModelInvocation: false,
    userInvocable: true,
    ...overrides,
  }
}

function listResponse(skills: ManagedSkillEntry[], projectSkills: ManagedSkillEntry[] = []) {
  return {
    globalRoots: [
      { scope: 'global', rootKind: 'dsh', path: '/home/user/.dsh/skills', exists: true },
      { scope: 'global', rootKind: 'agents', path: '/home/user/.agents/skills', exists: false },
    ],
    projectRoots: [],
    resolvedProjectDir: null,
    knownWorkspaces: ['/work/project'],
    globalSkills: skills,
    projectSkills,
  }
}

/** Controller bench over scripted skillManager/settings/mcpManager namespaces. */
function bench() {
  const listSkills = vi.fn(() => Promise.resolve({ ok: true as const, value: listResponse([skill('alpha')]) }))
  const readSkill = vi.fn((request: { filePath: string }) => Promise.resolve({
    ok: true as const,
    value: { filePath: request.filePath, content: '---\nname: alpha\n---\n', mtimeMs: 10 },
  }))
  const createSkill = vi.fn((request: { name: string }) => Promise.resolve({
    ok: true as const,
    value: { skill: skill(request.name, { filePath: `/home/user/.dsh/skills/${request.name}/SKILL.md` }) },
  }))
  const saveSkill = vi.fn((request: { filePath: string; content: string }) => Promise.resolve({
    ok: true as const,
    value: { filePath: request.filePath, bytes: request.content.length, mtimeMs: 20 },
  }))
  const deleteSkill = vi.fn((request: { filePath: string }) => Promise.resolve({
    ok: true as const,
    value: { deletedPath: request.filePath },
  }))
  const settings = { describe: vi.fn(() => Promise.resolve({ ok: false as const, error: { message: 'absent' } })), update: vi.fn() }
  const mcpManager = { probe: vi.fn(), restart: vi.fn(), watch: vi.fn() }
  const ctx = { remote: { skillManager: { listSkills, readSkill, createSkill, saveSkill, deleteSkill }, settings, mcpManager } } as never
  const controller = new SkillsMcpController(ctx)
  return { controller, listSkills, readSkill, createSkill, saveSkill, deleteSkill, settings, mcpManager }
}

describe('parseMcpJsonImport', () => {
  it('maps Claude Desktop/Cursor mcpServers stdio and http entries with disabled mapping', () => {
    const imported = parseMcpJsonImport(JSON.stringify({
      mcpServers: {
        filesystem: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
          env: { DEBUG: '1' },
          cwd: '/tmp',
        },
        remote: {
          type: 'http',
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: 'Bearer token' },
          disabled: true,
        },
      },
    }))
    expect(imported.filesystem).toMatchObject({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      env: { DEBUG: '1' },
      cwd: '/tmp',
      enabled: true,
    })
    expect(imported.remote).toMatchObject({
      transport: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer token' },
      enabled: false,
    })
  })

  it('supports servers container, url-only http entries, sse type, and direct maps', () => {
    const wrapped = parseMcpJsonImport(JSON.stringify({
      servers: {
        sseServer: { type: 'sse', url: 'https://example.com/sse', enabled: false },
      },
    }))
    expect(wrapped.sseServer).toMatchObject({ transport: 'streamable-http', enabled: false })
    const direct = parseMcpJsonImport(JSON.stringify({
      local: { command: 'node', args: ['server.js'] },
      web: { url: 'https://example.com/mcp' },
    }))
    expect(direct.local).toMatchObject({ transport: 'stdio', command: 'node' })
    expect(direct.web).toMatchObject({ transport: 'streamable-http', url: 'https://example.com/mcp' })
  })

  it('rejects invalid JSON and entries without a command or URL', () => {
    expect(() => parseMcpJsonImport('{not json')).toThrow(/invalid JSON/)
    expect(() => parseMcpJsonImport('[]')).toThrow(/JSON object/)
    expect(() => parseMcpJsonImport(JSON.stringify({ mcpServers: { broken: {} } }))).toThrow(/requires a command/)
    expect(() => parseMcpJsonImport(JSON.stringify({ mcpServers: { http: { type: 'http' } } }))).toThrow(/requires a URL/)
  })
})

describe('SkillsMcpController', () => {
  it('lists skills, creates one, reads and saves the editor buffer, and deletes a skill', async () => {
    const b = bench()
    await b.controller.listSkills()
    expect(b.listSkills).toHaveBeenCalledWith({})
    expect(b.controller.store.getSnapshot().globalSkills.map(item => item.name)).toEqual(['alpha'])

    const created = await b.controller.createSkill({ scope: 'global', name: 'beta', description: 'Beta' })
    expect(created?.name).toBe('beta')
    expect(b.createSkill).toHaveBeenCalledWith({ scope: 'global', name: 'beta', description: 'Beta' })
    expect(b.listSkills).toHaveBeenCalledTimes(2)

    const opened = await b.controller.readSkill(skill('alpha'))
    expect(opened).toBe(true)
    expect(b.controller.store.getSnapshot()).toMatchObject({
      editingSkill: skill('alpha'),
      editorContent: '---\nname: alpha\n---\n',
      editorDirty: false,
    })

    b.controller.setEditorContent('---\nname: alpha\n---\nupdated')
    expect(b.controller.store.getSnapshot().editorDirty).toBe(true)
    const saved = await b.controller.saveSkill()
    expect(saved).toBe(true)
    expect(b.saveSkill).toHaveBeenCalledWith({
      filePath: '/home/user/.dsh/skills/alpha/SKILL.md',
      content: '---\nname: alpha\n---\nupdated',
    })
    expect(b.controller.store.getSnapshot().editorDirty).toBe(false)

    const deleted = await b.controller.deleteSkill(skill('beta'))
    expect(deleted).toBe(true)
    expect(b.deleteSkill).toHaveBeenCalledWith({
      filePath: '/home/user/.dsh/skills/beta/SKILL.md',
      isDirectoryBundle: true,
    })
  })

  it('applies a project directory and passes it to listSkills', async () => {
    const b = bench()
    b.controller.setProjectDirInput('/work/project')
    await b.controller.applyProjectDir()
    expect(b.listSkills).toHaveBeenLastCalledWith({ projectDir: '/work/project' })
    expect(b.controller.store.getSnapshot()).toMatchObject({
      projectDir: '/work/project',
      projectDirInput: '/work/project',
    })
  })

  it('reports a failed save without clearing the dirty buffer', async () => {
    const b = bench()
    b.saveSkill.mockResolvedValueOnce({ ok: false as const, error: { code: 'settings/rejected', message: 'disk full' } } as never)
    await b.controller.readSkill(skill('alpha'))
    b.controller.setEditorContent('changed')
    expect(await b.controller.saveSkill()).toBe(false)
    expect(b.controller.store.getSnapshot().editorDirty).toBe(true)
    expect(b.controller.store.getSnapshot().error).toContain('disk full')
  })
})
