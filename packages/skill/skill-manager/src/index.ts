/**
 * Skill manager host service (`ctx.skillManager`) and Typert Remote namespace
 * (`skillManager`): lists global and project skill files, reads and saves their
 * Markdown content, creates new directory-bundle skills, and deletes skills.
 *
 * @module @deepseek-ai/dsh-skill-manager
 */

import { relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  createSkillFile, deleteSkillEntry, describeRoot, globalSkillRootPaths, projectSkillRootPaths,
  readSkillFile, saveSkillFile, scanSkillRoot,
} from './skills-fs.ts'
import type {
  ManagedSkillEntry, SkillManagerCreateRequest, SkillManagerCreateResponse, SkillManagerDeleteRequest,
  SkillManagerDeleteResponse, SkillManagerListRequest, SkillManagerListResponse, SkillManagerReadRequest,
  SkillManagerReadResponse, SkillManagerSaveRequest, SkillManagerSaveResponse, SkillRootInfo,
} from './types.ts'

export * from './types.ts'
export {
  SKILL_NAME_PATTERN, assertAllowedSkillFile, createSkillFile, deleteSkillEntry, describeRoot, globalSkillRootPaths,
  parseSkillDocument, projectSkillRootPaths, readSkillFile, saveSkillFile, scanSkillRoot,
} from './skills-fs.ts'
export type { ParsedSkillDocument, ParsedSkillFrontmatter } from './skills-fs.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host service and `skillManager` Remote namespace for local skill files. */
    skillManager: SkillManagerService
  }
}

/**
 * Host service backing `ctx.remote.skillManager`. All file operations are
 * confined to global skill roots, project `.dsh/skills` and `.agents/skills`
 * roots, and Markdown files.
 */
export class SkillManagerService extends TypertRemoteService {
  /**
   * Create the skill manager service and bind the `skillManager` Remote namespace.
   * @param ctx - Host context where optional workspace and session services may be mounted.
   */
  constructor(ctx: Context) {
    super(ctx, 'skillManager')
  }

  /** Collect known workspace directories from mounted workspace and session services. */
  private knownWorkspaces(): string[] {
    const paths = new Set<string>()
    const registry = this.ctx.get('workspaceRegistry')
    if (registry !== undefined) {
      for (const workspace of registry.list()) {
        if (workspace.path.trim().length > 0) paths.add(resolve(workspace.path))
      }
    }
    const sessions = this.ctx.get('sessions')
    if (sessions !== undefined) {
      for (const session of sessions.list()) {
        const cwd = session.header.cwd
        if (typeof cwd === 'string' && cwd.trim().length > 0) paths.add(resolve(cwd))
      }
    }
    return [...paths].sort((left, right) => left.localeCompare(right))
  }

  /** Global root metadata, always in `dsh` then `agents` order. */
  private async globalRoots(): Promise<SkillRootInfo[]> {
    const paths = globalSkillRootPaths()
    return [
      await describeRoot('global', 'dsh', paths.dsh),
      await describeRoot('global', 'agents', paths.agents),
    ]
  }

  /** Project root metadata for a resolved project directory. */
  private async projectRoots(projectDir: string): Promise<SkillRootInfo[]> {
    const paths = projectSkillRootPaths(projectDir)
    return [
      await describeRoot('project', 'dsh', paths.dsh),
      await describeRoot('project', 'agents', paths.agents),
    ]
  }

  /** Absolute root paths accepted by the path guard. */
  private allowedRoots(projectDir: string | null): string[] {
    const global = globalSkillRootPaths()
    const roots = [global.dsh, global.agents]
    if (projectDir !== null) {
      const project = projectSkillRootPaths(projectDir)
      roots.push(project.dsh, project.agents)
    }
    return roots
  }

  /**
   * List global skills and, when a project directory is given, project skills.
   * @param request - Optional project directory to inspect.
   * @returns Roots, known workspaces, and discovered skill entries.
   */
  @Remote
  async listSkills(request: SkillManagerListRequest): Promise<SkillManagerListResponse> {
    const rawProjectDir = request.projectDir?.trim() ?? ''
    const resolvedProjectDir = rawProjectDir.length > 0 ? resolve(rawProjectDir) : null
    const globalRoots = await this.globalRoots()
    const projectRoots = resolvedProjectDir === null ? [] : await this.projectRoots(resolvedProjectDir)
    const globalSkills = (await Promise.all(globalRoots.map(root => scanSkillRoot(root)))).flat()
    const projectSkills = (await Promise.all(projectRoots.map(root => scanSkillRoot(root)))).flat()
    return {
      globalRoots,
      projectRoots,
      resolvedProjectDir,
      knownWorkspaces: this.knownWorkspaces(),
      globalSkills: sortSkills(globalSkills),
      projectSkills: sortSkills(projectSkills),
    }
  }

  /**
   * Read the full Markdown content of one skill file.
   * @param request - Absolute skill file path.
   * @returns File path, content, and modification time.
   */
  @Remote
  async readSkill(request: SkillManagerReadRequest): Promise<SkillManagerReadResponse> {
    const projectDir = this.projectDirFor(request.filePath)
    return await readSkillFile(request.filePath, this.allowedRoots(projectDir))
  }

  /**
   * Create a new skill directory bundle with generated or supplied Markdown.
   * @param request - Target scope, root kind, name, description, and optional content.
   * @returns The created skill entry.
   */
  @Remote
  async createSkill(request: SkillManagerCreateRequest): Promise<SkillManagerCreateResponse> {
    const skill = await createSkillFile(request)
    return { skill }
  }

  /**
   * Overwrite the Markdown content of one existing skill file.
   * @param request - Skill file path and replacement content.
   * @returns Saved path, byte count, and modification time.
   */
  @Remote
  async saveSkill(request: SkillManagerSaveRequest): Promise<SkillManagerSaveResponse> {
    const projectDir = this.projectDirFor(request.filePath)
    return await saveSkillFile(request.filePath, request.content, this.allowedRoots(projectDir))
  }

  /**
   * Delete one existing skill file, removing its directory for a directory bundle.
   * @param request - Skill file path and bundle flag.
   * @returns The removed filesystem path.
   */
  @Remote
  async deleteSkill(request: SkillManagerDeleteRequest): Promise<SkillManagerDeleteResponse> {
    const projectDir = this.projectDirFor(request.filePath)
    return await deleteSkillEntry(request.filePath, request.isDirectoryBundle, this.allowedRoots(projectDir))
  }

  /** Best-effort project directory owning a project skills path; null for global paths. */
  private projectDirFor(filePath: string): string | null {
    const normalized = resolve(filePath)
    for (const workspace of this.knownWorkspaces()) {
      const roots = projectSkillRootPaths(workspace)
      if (isInside(roots.dsh, normalized) || isInside(roots.agents, normalized)) return workspace
    }
    return null
  }
}

/** Whether target lies inside root. */
function isInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), target)
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep)
    && !/^[A-Za-z]:/u.test(rel)
}

/** Sort entries by name then path. */
function sortSkills(skills: readonly ManagedSkillEntry[]): ManagedSkillEntry[] {
  return [...skills].sort((left, right) => left.name.localeCompare(right.name) || left.filePath.localeCompare(right.filePath))
}

export default SkillManagerService
