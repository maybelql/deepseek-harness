/**
 * Client-safe types for the skill manager host service and `skillManager`
 * Remote namespace. Contains no Node.js built-in imports.
 * @module @deepseek-ai/dsh-skill-manager/types
 */

/** Whether a skill root belongs to the user's home or to a project directory. */
export type SkillScope = 'global' | 'project'

/** Which configuration tree under a scope owns the skill root. */
export type SkillRootKind = 'dsh' | 'agents'

/** One skill root scanned by the manager. */
export interface SkillRootInfo {
  /** Whether the root is global (`~/.dsh/skills`, `~/.agents/skills`) or project-local. */
  readonly scope: SkillScope
  /** Whether the root belongs to DeepSeek Harness or the shared agents tree. */
  readonly rootKind: SkillRootKind
  /** Absolute filesystem path of the skills root. */
  readonly path: string
  /** Whether the root directory currently exists. */
  readonly exists: boolean
}

/** One skill entry discovered under a skill root. */
export interface ManagedSkillEntry {
  /** Stable identity composed from scope, root kind, and root-relative path. */
  readonly id: string
  /** Skill name from frontmatter, or the directory/file fallback name. */
  readonly name: string
  /** Skill description from frontmatter, or the first non-empty content line. */
  readonly description: string
  /** Scope that owns the root. */
  readonly scope: SkillScope
  /** Root kind that owns the root. */
  readonly rootKind: SkillRootKind
  /** Absolute path of the skill root. */
  readonly rootPath: string
  /** Absolute path of the skill Markdown file (`SKILL.md` or flat `.md`). */
  readonly filePath: string
  /** Whether the skill is a `<name>/SKILL.md` directory bundle rather than a flat file. */
  readonly isDirectoryBundle: boolean
  /** File size in bytes. */
  readonly sizeBytes: number
  /** File modification time in epoch milliseconds. */
  readonly mtimeMs: number
  /** Whether `disable-model-invocation` is true in frontmatter. */
  readonly disableModelInvocation: boolean
  /** Whether `user-invocable` is not false in frontmatter. */
  readonly userInvocable: boolean
}

/** Request payload for `skillManager/listSkills`. */
export interface SkillManagerListRequest {
  /** Optional project directory whose `.dsh/skills` and `.agents/skills` roots are listed. */
  readonly projectDir?: string
}

/** Response payload for `skillManager/listSkills`. */
export interface SkillManagerListResponse {
  /** Global skill roots with existence state. */
  readonly globalRoots: SkillRootInfo[]
  /** Project skill roots with existence state; empty without a project directory. */
  readonly projectRoots: SkillRootInfo[]
  /** Resolved absolute project directory, or null when none was requested. */
  readonly resolvedProjectDir: string | null
  /** Known workspace directories, deduplicated and sorted. */
  readonly knownWorkspaces: string[]
  /** Skills discovered under the global roots. */
  readonly globalSkills: ManagedSkillEntry[]
  /** Skills discovered under the project roots. */
  readonly projectSkills: ManagedSkillEntry[]
}

/** Request payload for `skillManager/readSkill`. */
export interface SkillManagerReadRequest {
  /** Absolute path of the skill Markdown file to read. */
  readonly filePath: string
}

/** Response payload for `skillManager/readSkill`. */
export interface SkillManagerReadResponse {
  /** Resolved absolute path of the read file. */
  readonly filePath: string
  /** UTF-8 file content. */
  readonly content: string
  /** File modification time in epoch milliseconds. */
  readonly mtimeMs: number
}

/** Request payload for `skillManager/createSkill`. */
export interface SkillManagerCreateRequest {
  /** Scope of the root that receives the new skill. */
  readonly scope: SkillScope
  /** Root kind to create under; defaults to `dsh`. */
  readonly rootKind?: SkillRootKind
  /** Project directory required when `scope` is `project`. */
  readonly projectDir?: string
  /** Skill name validated against the allowed name grammar. */
  readonly name: string
  /** Optional skill description used in the generated frontmatter. */
  readonly description?: string
  /** Optional complete Markdown content; omission generates a frontmatter template. */
  readonly content?: string
}

/** Response payload for `skillManager/createSkill`. */
export interface SkillManagerCreateResponse {
  /** The newly created skill entry. */
  readonly skill: ManagedSkillEntry
}

/** Request payload for `skillManager/saveSkill`. */
export interface SkillManagerSaveRequest {
  /** Absolute path of the skill file to overwrite. */
  readonly filePath: string
  /** Complete replacement UTF-8 content. */
  readonly content: string
}

/** Response payload for `skillManager/saveSkill`. */
export interface SkillManagerSaveResponse {
  /** Resolved absolute path of the saved file. */
  readonly filePath: string
  /** UTF-8 byte length of the saved content. */
  readonly bytes: number
  /** File modification time in epoch milliseconds. */
  readonly mtimeMs: number
}

/** Request payload for `skillManager/deleteSkill`. */
export interface SkillManagerDeleteRequest {
  /** Absolute path of the skill file to delete. */
  readonly filePath: string
  /** Whether the skill is a directory bundle (`<name>/SKILL.md`) to remove with its directory. */
  readonly isDirectoryBundle: boolean
}

/** Response payload for `skillManager/deleteSkill`. */
export interface SkillManagerDeleteResponse {
  /** Resolved absolute path that was removed (directory for bundles, file for flat skills). */
  readonly deletedPath: string
}
