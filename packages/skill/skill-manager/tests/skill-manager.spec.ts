import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SkillManagerService, {
  assertAllowedSkillFile, parseSkillDocument, SKILL_NAME_PATTERN,
} from '../src/index.ts'

const tempDirs: string[] = []
const originalDshHome = process.env.DSH_HOME
const originalAgentsHome = process.env.DSH_AGENTS_HOME

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skill-manager-'))
  tempDirs.push(dir)
  return dir
}

async function boot(homes: { dshHome: string; agentsHome: string }, workspaces: string[] = [], sessionCwds: string[] = []) {
  process.env.DSH_HOME = homes.dshHome
  process.env.DSH_AGENTS_HOME = homes.agentsHome
  const ctx = new Context()
  ctx.provide('workspaceRegistry', {
    list: () => workspaces.map(path => ({ path, title: path })),
  } as never)
  ctx.provide('sessions', {
    list: () => sessionCwds.map(cwd => ({ header: { cwd } })),
  } as never)
  await ctx.plugin(SkillManagerService).await()
  return ctx.skillManager
}

afterEach(async () => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  if (originalAgentsHome === undefined) delete process.env.DSH_AGENTS_HOME
  else process.env.DSH_AGENTS_HOME = originalAgentsHome
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('@deepseek-ai/dsh-skill-manager', () => {
  it('lists global and project skills from both roots, parsing frontmatter and fallbacks', async () => {
    const root = await makeTempDir()
    const dshHome = join(root, 'home')
    const agentsHome = join(root, 'agents')
    const project = join(root, 'project')
    await mkdir(join(dshHome, 'skills', 'alpha'), { recursive: true })
    await writeFile(join(dshHome, 'skills', 'alpha', 'SKILL.md'), [
      '---',
      'name: alpha',
      'description: Alpha skill',
      'disable-model-invocation: true',
      'user-invocable: false',
      '---',
      '',
      '# Alpha',
    ].join('\n'), 'utf8')
    await mkdir(join(agentsHome, 'skills'), { recursive: true })
    await writeFile(join(agentsHome, 'skills', 'flat-skill.md'), 'Flat skill description line\n\nbody', 'utf8')
    await mkdir(join(project, '.dsh', 'skills', 'beta'), { recursive: true })
    await writeFile(join(project, '.dsh', 'skills', 'beta', 'SKILL.md'), '---\nname: beta\ndescription: Beta skill\n---\nBody', 'utf8')
    await mkdir(join(project, '.agents', 'skills'), { recursive: true })
    await writeFile(join(project, '.agents', 'skills', 'gamma.md'), '---\nname: gamma\ndescription: Gamma skill\n---\nBody', 'utf8')

    const service = await boot({ dshHome, agentsHome }, [project], [project])

    const listed = await service.listSkills({ projectDir: project })
    expect(listed.resolvedProjectDir).toBe(project)
    expect(listed.knownWorkspaces).toEqual([project])
    expect(listed.globalRoots.map(rootInfo => [rootInfo.scope, rootInfo.rootKind, rootInfo.exists])).toEqual([
      ['global', 'dsh', true], ['global', 'agents', true],
    ])
    expect(listed.globalSkills.map(skill => skill.name)).toEqual(['alpha', 'flat-skill'])
    const alpha = listed.globalSkills.find(skill => skill.name === 'alpha')
    expect(alpha).toMatchObject({
      description: 'Alpha skill', isDirectoryBundle: true, disableModelInvocation: true, userInvocable: false,
    })
    const flat = listed.globalSkills.find(skill => skill.name === 'flat-skill')
    expect(flat).toMatchObject({ description: 'Flat skill description line', isDirectoryBundle: false })
    expect(listed.projectSkills.map(skill => skill.name)).toEqual(['beta', 'gamma'])
    expect(listed.projectSkills.every(skill => skill.scope === 'project')).toBe(true)
  })

  it('creates, reads, saves, and deletes a skill with traversal rejection', async () => {
    const root = await makeTempDir()
    const dshHome = join(root, 'home')
    const agentsHome = join(root, 'agents')
    const project = join(root, 'project')
    await mkdir(project, { recursive: true })
    const service = await boot({ dshHome, agentsHome })

    const created = await service.createSkill({ scope: 'global', name: 'new-skill', description: 'Created by test' })
    expect(created.skill).toMatchObject({ name: 'new-skill', description: 'Created by test', isDirectoryBundle: true })
    const content = await readFile(created.skill.filePath, 'utf8')
    expect(content).toContain('name: new-skill')
    expect(content).toContain('description: Created by test')
    await expect(service.createSkill({ scope: 'global', name: 'new-skill' })).rejects.toThrow(/already exists/)

    const read = await service.readSkill({ filePath: created.skill.filePath })
    expect(read.content).toBe(content)

    const saved = await service.saveSkill({ filePath: created.skill.filePath, content: `${content}\nExtra\n` })
    expect(saved.bytes).toBe(Buffer.byteLength(`${content}\nExtra\n`, 'utf8'))
    expect((await stat(created.skill.filePath)).mtimeMs).toBeGreaterThan(0)

    const projectSkill = await service.createSkill({
      scope: 'project', rootKind: 'agents', projectDir: project, name: 'proj-skill', description: 'Local',
    })
    expect(projectSkill.skill).toMatchObject({ scope: 'project', rootKind: 'agents' })

    const deleted = await service.deleteSkill({ filePath: created.skill.filePath, isDirectoryBundle: true })
    expect(deleted.deletedPath).toContain('new-skill')
    await expect(stat(created.skill.filePath)).rejects.toThrow()

    const flatFile = join(project, '.dsh', 'skills', 'flat.md')
    await mkdir(join(project, '.dsh', 'skills'), { recursive: true })
    await writeFile(flatFile, '---\nname: flat\ndescription: Flat\n---\n', 'utf8')
    const flatDeleted = await service.deleteSkill({ filePath: flatFile, isDirectoryBundle: false })
    expect(flatDeleted.deletedPath).toBe(flatFile)
  })

  it('rejects invalid names and files outside skill roots', async () => {
    const root = await makeTempDir()
    const dshHome = join(root, 'home')
    const agentsHome = join(root, 'agents')
    const service = await boot({ dshHome, agentsHome })
    expect(SKILL_NAME_PATTERN.test('valid-name_1')).toBe(true)
    expect(SKILL_NAME_PATTERN.test('Bad Name')).toBe(false)
    await expect(service.createSkill({ scope: 'global', name: 'Bad Name' })).rejects.toThrow(/invalid skill name/)

    const globalRoot = join(dshHome, 'skills')
    expect(() => assertAllowedSkillFile(`${globalRoot}/../outside.md`, [globalRoot])).toThrow(/traversal/)
    expect(() => assertAllowedSkillFile(join(globalRoot, 'note.txt'), [globalRoot])).toThrow(/non-Markdown/)
    const globalRoots = [globalRoot, join(agentsHome, 'skills')]
    expect(() => assertAllowedSkillFile(join(root, 'outside.md'), globalRoots)).toThrow(/outside a skills root/)
    expect(assertAllowedSkillFile(join(globalRoot, 'ok.md'), [globalRoot])).toBe(join(globalRoot, 'ok.md'))
    expect(assertAllowedSkillFile(join(root, 'project', '.dsh', 'skills', 'x', 'SKILL.md'), [globalRoot]))
      .toBe(join(root, 'project', '.dsh', 'skills', 'x', 'SKILL.md'))
    await expect(service.readSkill({ filePath: join(root, 'outside.md') })).rejects.toThrow(/outside a skills root/)
    await expect(service.saveSkill({ filePath: join(root, 'outside.md'), content: 'x' })).rejects.toThrow(/outside a skills root/)
    await expect(service.deleteSkill({ filePath: join(root, 'outside.md'), isDirectoryBundle: false }))
      .rejects.toThrow(/outside a skills root/)
  })

  it('parses malformed frontmatter safely and falls back to content', () => {
    const parsed = parseSkillDocument('---\nname: [broken\n---\nfallback line')
    expect(parsed.frontmatter).toMatchObject({ disableModelInvocation: false, userInvocable: true })
    expect(parsed.frontmatter.name).toBeUndefined()
  })
})
