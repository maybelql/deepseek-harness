/**
 * Session rewind Host service: hidden-ref turn checkpoints for main sessions,
 * safe working-tree rewind with a pre-rewind safety backup, and managed Git
 * worktree enter/exit with a dirty-checkout discard guard.
 *
 * @module @deepseek-ai/dsh-session-rewind
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, type ToolDefinition, type ToolRunContext, type ToolsService } from '@deepseek-ai/dsh-tools'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { captureTurnCheckpoint, listTurnCheckpoints, rewindWorkingTreeToTurn } from './git-checkpoint.ts'
import { enterManagedWorktree, exitManagedWorktree } from './worktree.ts'
import type {
  CaptureCheckpointRequest,
  CaptureCheckpointResponse,
  EnterWorktreeRequest,
  EnterWorktreeResponse,
  ExitWorktreeRequest,
  ExitWorktreeResponse,
  ListCheckpointsRequest,
  ListCheckpointsResponse,
  RewindToTurnRequest,
  RewindToTurnResponse,
  SessionRewindConfig,
} from './types.ts'

export type * from './types.ts'
export {
  CHECKPOINT_EXCLUDE_PATTERNS,
  GitCommandError,
  captureTurnCheckpoint,
  checkpointRefPrefix,
  gitRepoRoot,
  listTurnCheckpoints,
  rewindWorkingTreeToTurn,
  runGit,
  turnCheckpointRef,
  type CaptureTurnCheckpointOptions,
  type GitCommandResult,
  type GitRunOptions,
  type RewindWorkingTreeOptions,
} from './git-checkpoint.ts'
export {
  enterManagedWorktree,
  exitManagedWorktree,
  type EnterManagedWorktreeOptions,
  type ExitManagedWorktreeOptions,
} from './worktree.ts'

/** Default configuration values for {@link SessionRewindConfig}. */
export const DEFAULT_SESSION_REWIND_CONFIG: SessionRewindConfig = {
  enabled: true,
  worktreesSubdir: '.dsh/worktrees',
  maxCheckpointsPerSession: 50,
}

/** Schemastery validation for {@link SessionRewindConfig}. */
export const Config: z<Partial<SessionRewindConfig>, SessionRewindConfig> = z.object({
  enabled: z.boolean().default(true),
  worktreesSubdir: z.string().default('.dsh/worktrees'),
  maxCheckpointsPerSession: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(50),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Hidden-ref turn checkpoints, working-tree rewind, and managed worktree enter/exit. */
    sessionRewind: SessionRewindService
  }
}

const MANAGED_WORKTREE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    path: { type: 'string', required: true },
    branch: { type: 'string', required: true },
    baseBranch: { type: 'string', required: true },
    createdAt: { type: 'string', required: true },
  },
} as const

const ENTER_WORKTREE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    worktree: MANAGED_WORKTREE_OUTPUT_SCHEMA,
    error: { type: 'string' },
  },
} as const

const EXIT_WORKTREE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    action: { type: 'string', enum: ['keep', 'remove'], required: true },
    removed: { type: 'boolean', required: true },
    hasUncommittedChanges: { type: 'boolean', required: true },
    error: { type: 'string' },
  },
} as const

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sessionCwd(exec: ToolRunContext): string {
  const cwd = exec.agent?.session.header.cwd
  return cwd !== undefined && cwd.length > 0 ? cwd : process.cwd()
}

/**
 * Host service exposing checkpoint capture/listing/rewind and managed worktree
 * entry/exit as both in-process methods and Typert Remote endpoints.
 */
export class SessionRewindService extends TypertRemoteService {
  static Config = Config

  private readonly config: SessionRewindConfig

  /**
   * @param ctx - owning Host context.
   * @param config - optional retention, directory, and enable configuration.
   */
  constructor(ctx: Context, config: Partial<SessionRewindConfig> = {}) {
    super(ctx, 'sessionRewind')
    this.config = {
      enabled: config.enabled ?? DEFAULT_SESSION_REWIND_CONFIG.enabled,
      worktreesSubdir: config.worktreesSubdir ?? DEFAULT_SESSION_REWIND_CONFIG.worktreesSubdir,
      maxCheckpointsPerSession: config.maxCheckpointsPerSession
        ?? DEFAULT_SESSION_REWIND_CONFIG.maxCheckpointsPerSession,
    }
    const tools = ctx.get('tools')
    if (tools !== undefined) {
      this.registerTools(tools)
    } else {
      ctx.inject(['tools'], (scope) => {
        const lateTools = scope.get('tools')
        if (lateTools !== undefined) this.registerTools(lateTools)
      })
    }
  }

  /**
   * List a session's turn checkpoints in ascending turn order.
   * @param request - repository working directory and session id.
   * @returns checkpoints, or a structured failure.
   */
  @Remote
  async listCheckpoints(request: ListCheckpointsRequest): Promise<ListCheckpointsResponse> {
    if (!this.config.enabled) return { ok: false, checkpoints: [], error: 'Session rewind is disabled.' }
    try {
      const checkpoints = await listTurnCheckpoints(request.cwd, request.sessionId)
      return { ok: true, checkpoints }
    } catch (error: unknown) {
      return { ok: false, checkpoints: [], error: errorMessage(error) }
    }
  }

  /**
   * Capture the current working tree as a hidden-ref turn checkpoint.
   * @param request - repository working directory, session id, turn, and optional message.
   * @returns the captured checkpoint metadata, or a structured failure.
   */
  @Remote
  async captureCheckpoint(request: CaptureCheckpointRequest): Promise<CaptureCheckpointResponse> {
    if (!this.config.enabled) return { ok: false, error: 'Session rewind is disabled.' }
    try {
      const checkpoint = await captureTurnCheckpoint(
        request.cwd,
        request.sessionId,
        request.turn,
        request.message,
        { maxCheckpointsPerSession: this.config.maxCheckpointsPerSession },
      )
      return { ok: true, checkpoint }
    } catch (error: unknown) {
      return { ok: false, error: errorMessage(error) }
    }
  }

  /**
   * Restore the working tree to a previously captured turn checkpoint.
   * @param request - repository working directory, session id, turn, and safety-backup switch.
   * @returns rewind outcome including the safety-backup ref when created.
   */
  @Remote
  async rewindToTurn(request: RewindToTurnRequest): Promise<RewindToTurnResponse> {
    if (!this.config.enabled) {
      return {
        ok: false,
        sessionId: request.sessionId,
        restoredTurn: request.turn,
        restoredCommitSha: '',
        error: 'Session rewind is disabled.',
      }
    }
    return await rewindWorkingTreeToTurn(
      request.cwd,
      request.sessionId,
      request.turn,
      request.createSafetyBackup === undefined ? {} : { createSafetyBackup: request.createSafetyBackup },
    )
  }

  /**
   * Create and enter a managed Git worktree inside the target repository.
   * @param request - repository root, optional name/branch, and optional worktree directory.
   * @returns created worktree metadata, or a structured failure.
   */
  @Remote
  async enterWorktree(request: EnterWorktreeRequest): Promise<EnterWorktreeResponse> {
    if (!this.config.enabled) return { ok: false, error: 'Session rewind is disabled.' }
    return await enterManagedWorktree(request.repoRoot, {
      ...(request.name === undefined ? {} : { name: request.name }),
      ...(request.branch === undefined ? {} : { branch: request.branch }),
      worktreesSubdir: request.worktreesSubdir ?? this.config.worktreesSubdir,
    })
  }

  /**
   * Leave a managed Git worktree, either keeping or removing it.
   * @param request - repository root, worktree path, action, and discard-changes switch.
   * @returns exit outcome with dirty-check and removal facts.
   */
  @Remote
  async exitWorktree(request: ExitWorktreeRequest): Promise<ExitWorktreeResponse> {
    return await exitManagedWorktree(request.repoRoot, request.worktreePath, {
      action: request.action,
      ...(request.discardChanges === undefined ? {} : { discardChanges: request.discardChanges }),
    })
  }

  private registerTools(tools: ToolsService): void {
    const register = (tool: ToolDefinition): void => {
      try {
        tools.register(tool)
      } catch (error: unknown) {
        this.ctx.logger.warn(`session-rewind: failed to register tool ${tool.name}: ${errorMessage(error)}`)
      }
    }
    register(defineTool({
      name: 'enter_worktree',
      description: 'Create an isolated Git worktree for the current repository under the configured worktrees directory on a new branch. Returns the worktree path, branch, base branch, and creation time; uncommitted changes stay in the current checkout. Use exit_worktree to keep or remove it.',
      parameters: {
        name: {
          type: 'string',
          description: 'Optional short name for the worktree and its directory; the default branch is dsh/wt/<name>. Omit to generate a name.',
        },
        branch: {
          type: 'string',
          description: 'Optional branch name for the new worktree; defaults to dsh/wt/<name>.',
        },
      },
      output: {
        schema: ENTER_WORKTREE_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        const result = await this.enterWorktree({
          repoRoot: sessionCwd(exec),
          ...(args.name === undefined ? {} : { name: args.name }),
          ...(args.branch === undefined ? {} : { branch: args.branch }),
          worktreesSubdir: this.config.worktreesSubdir,
        })
        exec.signal.throwIfAborted()
        return result
      },
      presentCall: args => ({ card: 'generic', title: 'enter_worktree', rawInput: args }),
    }))
    register(defineTool({
      name: 'exit_worktree',
      description: 'Leave a Git worktree created by enter_worktree. Pass the worktree path returned by enter_worktree. Keep leaves the worktree and its branch intact; remove deletes the worktree checkout and refuses when it has uncommitted changes unless discard_changes is true.',
      parameters: {
        worktree_path: {
          type: 'string',
          required: true,
          description: 'Path of the worktree returned by enter_worktree.',
        },
        action: {
          type: 'string',
          enum: ['keep', 'remove'],
          description: 'Whether to keep the worktree in place or remove its checkout. Defaults to keep.',
        },
        discard_changes: {
          type: 'boolean',
          description: 'When action is remove, allow deleting a worktree that has uncommitted changes.',
        },
      },
      output: {
        schema: EXIT_WORKTREE_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        const result = await this.exitWorktree({
          repoRoot: sessionCwd(exec),
          worktreePath: args.worktree_path,
          action: args.action ?? 'keep',
          ...(args.discard_changes === undefined ? {} : { discardChanges: args.discard_changes }),
        })
        exec.signal.throwIfAborted()
        return result
      },
      presentCall: args => ({ card: 'generic', title: 'exit_worktree', rawInput: args }),
    }))
  }
}

export default SessionRewindService
