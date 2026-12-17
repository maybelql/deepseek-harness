/**
 * `ArenaService`: runs a multi-harness Arena contest (mode C) by giving every
 * contestant an isolated worktree lane, sending the shared prompt, running the
 * optional verification command, starting a judge session that inspects every
 * contestant's diff, and merging the chosen winner while cleaning losing lanes.
 * @module @deepseek-ai/dsh-collab-orchestrator
 */

import { exec, execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-collab-review-merge'
import type {} from '@deepseek-ai/dsh-collab-worktree-lanes'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import {
  SessionId,
  type Session,
  type SessionEventMap,
} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { arenaProjectionDefinition } from './projection.ts'
import { listRosterPresets as rosterPresetList } from './roster.ts'
import type {
  ArenaContestantRequest,
  ArenaContestantState,
  ArenaPickWinnerRequest,
  ArenaRecord,
  ArenaRunJudgeRequest,
  ArenaRunJudgeResult,
  ArenaStartRequest,
  ArenaStartResult,
  ArenaVerifyResult,
  TeamRosterPreset,
} from './types.ts'

export type * from './types.ts'
export { arenaProjectionDefinition } from './projection.ts'
export type { ArenaProjectionState } from './projection.ts'
export {
  getRosterPreset,
  listRosterPresets,
  pickReadyTasks,
  ROSTER_PRESETS,
} from './roster.ts'
export {
  CrossSessionRoutingError,
  deliverRouteTargets,
  parseAtMentions,
  parseMention,
  parseMentions,
  resolveMentions,
  resolveRouteTargets,
  routeMention,
} from './routing.ts'
export type { RouteMentionPositionalOptions, RouteTargetInput } from './routing.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Multi-harness Arena contest controller. */
    arena: ArenaService
  }
}

/** Error thrown for invalid Arena operations. */
export class ArenaError extends Error {
  readonly code: string

  constructor(message: string, code = 'ARENA_ERROR') {
    super(message)
    this.name = 'ArenaError'
    this.code = code
  }
}

const CLEARED_GIT_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
] as const

const executeFile = promisify(execFile)
const executeShell = promisify(exec)

interface StoredArena {
  record: ArenaRecord
  readonly repoRoot: string
  readonly parentSession: Session | undefined
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const cleared = new Set<string>(CLEARED_GIT_ENV)
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !cleared.has(key)),
  )
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

async function resolveCommit(repoRoot: string, revision: string): Promise<string> {
  try {
    const result = await executeFile(
      'git',
      ['-C', repoRoot, 'rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
      { env: cleanGitEnv(), windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    )
    const commit = result.stdout.trim()
    if (commit.length === 0) throw new Error('empty commit id')
    return commit
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ArenaError(`cannot resolve base revision "${revision}": ${detail}`, 'ARENA_BASE_COMMIT')
  }
}

interface ShellResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

async function runVerifyCommand(command: string, cwd: string): Promise<ShellResult> {
  try {
    const result = await executeShell(command, {
      cwd,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
    return {
      exitCode: 0,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
    }
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown }
    const exitCode = typeof failure.code === 'number' ? failure.code : 1
    const stdout = typeof failure.stdout === 'string' ? failure.stdout : ''
    const stderr = typeof failure.stderr === 'string'
      ? failure.stderr
      : error instanceof Error ? error.message : String(error)
    return { exitCode, stdout, stderr }
  }
}

function slugPart(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^[^A-Za-z0-9]+/u, '')
  return sanitized.length > 0 ? sanitized : 'contestant'
}

function markReadOnly(handle: AgentHandle): void {
  try {
    handle.agent.session.append('harness/permission-mode', { mode: 'read-only' })
  } catch (_error) {
    // Agent doubles may omit the durable session; the judge prompt still requests a read-only review.
  }
}

function buildJudgePrompt(
  request: ArenaRunJudgeRequest,
  record: ArenaRecord,
  contestantSections: readonly string[],
): string {
  const lines = [
    `You are the judge for arena "${record.arenaId}".`,
    `Task prompt: ${record.prompt}`,
  ]
  if (record.verifyCommand !== undefined) lines.push(`Verification command: ${record.verifyCommand}`)
  if (request.criteria !== undefined && request.criteria.length > 0) {
    lines.push(`Judging criteria: ${request.criteria}`)
  }
  lines.push(
    '',
    'Compare every contestant below using the file statistics, verification result, and unified diff. Explain trade-offs and pick the best contestant.',
    '',
  )
  lines.push(...contestantSections)
  return lines.join('\n')
}

/**
 * Cordis service owning Arena contests. Mount it to provide `ctx.arena`.
 */
export class ArenaService extends TypertRemoteService {
  static inject = ['worktreeLanes', 'worktreeReview']

  private readonly arenas = new Map<string, StoredArena>()
  private readonly handles = new Map<SessionId, AgentHandle>()

  constructor(ctx: Context) {
    super(ctx, 'arena')
    this.ctx.effect(() => () => { this.disposeHandles() }, 'arena.handles()')
  }

  protected async [Service.init](): Promise<void> {
    const binding = this.ctx.inject(['sessionProjections'], async (scope) => {
      const handle = await scope.sessionProjections.register(arenaProjectionDefinition)
      return () => { void handle.dispose() }
    })
    if (this.ctx.get('sessionProjections') !== undefined) await binding
  }

  /**
   * Start a multi-harness Arena contest: create one isolated worktree lane and
   * contestant session per harness, send the shared prompt, and record the
   * Arena state on the parent Session.
   * @param request - parent Session, prompt, contestants, and optional verification command.
   * @returns the generated Arena id and contestant Session ids.
   */
  @Remote
  async start(request: ArenaStartRequest): Promise<ArenaStartResult> {
    await Promise.resolve()
    if (typeof request.prompt !== 'string' || request.prompt.trim().length === 0) {
      throw new ArenaError('arena prompt must be a non-empty string', 'ARENA_INVALID_ARGUMENT')
    }
    if (!Array.isArray(request.contestants) || request.contestants.length === 0) {
      throw new ArenaError('arena requires at least one contestant', 'ARENA_INVALID_ARGUMENT')
    }
    const parentSession = this.findSession(request.parentSessionId)
    const repoRoot = request.repoRoot ?? parentSession?.header.cwd
    if (repoRoot === undefined) {
      throw new ArenaError(
        `cannot resolve repository root for parent session "${String(request.parentSessionId)}"`,
        'ARENA_NO_REPO',
      )
    }
    const agents = this.ctx.get('agents')
    if (agents === undefined) {
      throw new ArenaError('agent registry is unavailable', 'ARENA_NO_AGENTS')
    }
    const baseRevision = request.baseCommit ?? request.baseRef ?? request.baseBranch ?? 'HEAD'
    const baseCommit = await resolveCommit(repoRoot, baseRevision)
    const suffix = randomBytes(4).toString('hex')
    const arenaId = `arena-${suffix}`
    const contestants: ArenaContestantState[] = []
    const createdLanes: string[] = []
    const createdHandles: AgentHandle[] = []
    const createdSessionIds: SessionId[] = []
    const usedLaneIds = new Set<string>()
    const requestedContestants: readonly ArenaContestantRequest[] = request.contestants
    try {
      for (const [index, contestant] of requestedContestants.entries()) {
        const rawHarness = String(contestant.harnessId)
        if (rawHarness.length === 0) {
          throw new ArenaError('contestant harnessId must be non-empty', 'ARENA_INVALID_ARGUMENT')
        }
        const harnessSlug = slugPart(rawHarness)
        const baseLaneId = `${arenaId}-${harnessSlug}`
        const laneId = usedLaneIds.has(baseLaneId) ? `${baseLaneId}-${index + 1}` : baseLaneId
        usedLaneIds.add(laneId)
        const contestantSessionId = SessionId(`${laneId}-session`)
        const model = contestant.model ?? '@default'
        const lane = await this.ctx.worktreeLanes.createLane({
          repoRoot,
          laneId,
          slug: laneId,
          mode: 'arena',
          baseCommit,
          access: 'write',
          sessionId: String(contestantSessionId),
        })
        createdLanes.push(laneId)
        const agentOptions = {
          provider: `harness:${rawHarness}`,
          model,
          ...(contestant.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: contestant.reasoningEffort as ReasoningEffortId }),
        }
        const handle = await agents.create({
          sessionId: contestantSessionId,
          meta: { cwd: lane.worktreePath, parentSession: request.parentSessionId },
          agentOptions,
        })
        createdHandles.push(handle)
        createdSessionIds.push(contestantSessionId)
        this.handles.set(contestantSessionId, handle)
        handle.agent.followup(createUserMessage({
          content: [{ type: 'text', text: request.prompt }],
          source: { kind: 'user' },
        }))
        contestants.push({
          sessionId: contestantSessionId,
          harnessId: contestant.harnessId,
          model,
          laneId,
        })
      }
      const record: ArenaRecord = {
        arenaId,
        parentSessionId: request.parentSessionId,
        prompt: request.prompt,
        baseCommit,
        ...(request.verifyCommand === undefined ? {} : { verifyCommand: request.verifyCommand }),
        contestants,
        status: 'running',
        repositoryRoot: repoRoot,
      }
      const stored: StoredArena = { record, repoRoot, parentSession }
      this.arenas.set(arenaId, stored)
      this.emitArenaState(stored)
      return {
        arenaId,
        contestantSessionIds: contestants.map(contestant => contestant.sessionId),
      }
    } catch (error) {
      for (const laneId of createdLanes) {
        await this.ctx.worktreeLanes.removeLane(laneId, { force: true }).catch(() => undefined)
      }
      for (const handle of createdHandles) await handle.dispose().catch(() => undefined)
      for (const sessionId of createdSessionIds) this.handles.delete(sessionId)
      throw error
    }
  }

  /**
   * Run the Arena verification command in one contestant's worktree and record
   * the resulting `pass` or `fail` status.
   * @param arenaId - Arena identifier.
   * @param sessionId - contestant Session whose lane runs the command.
   * @returns the updated contestant verification result.
   */
  async runVerifyCommand(arenaId: string, sessionId: SessionId | string): Promise<ArenaVerifyResult> {
    await Promise.resolve()
    const stored = this.requireArena(arenaId)
    const verifyCommand = stored.record.verifyCommand
    if (verifyCommand === undefined || verifyCommand.trim().length === 0) {
      throw new ArenaError(`arena ${arenaId} has no verifyCommand`, 'ARENA_NO_VERIFY_COMMAND')
    }
    const wanted = String(sessionId)
    const contestant = stored.record.contestants.find(item => String(item.sessionId) === wanted)
    if (contestant === undefined) {
      throw new ArenaError(`contestant session not found in arena ${arenaId}: ${wanted}`, 'ARENA_CONTESTANT_NOT_FOUND')
    }
    const lane = this.ctx.worktreeLanes.getLane(contestant.laneId)
    if (lane === undefined) {
      throw new ArenaError(`worktree lane not found: ${contestant.laneId}`, 'ARENA_LANE_NOT_FOUND')
    }
    const run = await runVerifyCommand(verifyCommand, lane.worktreePath)
    const verifyStatus: 'pass' | 'fail' = run.exitCode === 0 ? 'pass' : 'fail'
    const updatedContestant: ArenaContestantState = { ...contestant, verifyStatus }
    stored.record = {
      ...stored.record,
      contestants: stored.record.contestants.map(item =>
        item.sessionId === contestant.sessionId ? updatedContestant : item),
    }
    this.emitArenaState(stored)
    return {
      sessionId: updatedContestant.sessionId,
      harnessId: updatedContestant.harnessId,
      model: updatedContestant.model,
      laneId: updatedContestant.laneId,
      verifyStatus,
      status: verifyStatus,
      exitCode: run.exitCode,
      stdout: run.stdout,
      stderr: run.stderr,
    }
  }

  /**
   * Start a judge harness session that reviews every contestant's lane diff
   * and verification status.
   * @param request - Arena, judge harness/model, and optional criteria.
   * @returns the new judge Session id.
   */
  @Remote
  async runJudge(request: ArenaRunJudgeRequest): Promise<ArenaRunJudgeResult> {
    await Promise.resolve()
    const stored = this.requireArena(request.arenaId)
    const agents = this.ctx.get('agents')
    if (agents === undefined) {
      throw new ArenaError('agent registry is unavailable', 'ARENA_NO_AGENTS')
    }
    const sections: string[] = []
    for (const contestant of stored.record.contestants) {
      const summary = await this.ctx.worktreeReview.inspectLane(contestant.laneId)
      let diff = ''
      try {
        diff = await this.ctx.worktreeReview.readDiff(contestant.laneId)
      } catch (error) {
        diff = error instanceof Error ? `Diff unavailable: ${error.message}` : 'Diff unavailable'
      }
      const fileLines = summary.files.map(file =>
        `- ${file.path} (${file.status}, +${file.insertions} -${file.deletions})`)
      const lines = [
        `### Contestant ${String(contestant.harnessId)} (${contestant.model})`,
        `Session: ${String(contestant.sessionId)}`,
        `Lane: ${contestant.laneId}`,
        `Verify status: ${contestant.verifyStatus ?? 'pending'}`,
        `Mergeability: ${summary.mergeability}`,
        'Files:',
        ...(fileLines.length === 0 ? ['- (no changed files)'] : fileLines),
        'Diff:',
        diff.length === 0 ? '(empty diff)' : diff,
        '',
      ]
      sections.push(lines.join('\n'))
    }
    const prompt = buildJudgePrompt(request, stored.record, sections)
    const judgeSessionId = SessionId(`judge-${randomUUID()}`)
    const handle = await agents.create({
      sessionId: judgeSessionId,
      meta: { cwd: stored.repoRoot, parentSession: stored.record.parentSessionId },
      agentOptions: {
        provider: `harness:${String(request.judgeHarness)}`,
        model: request.judgeModel ?? '@default',
      },
    })
    this.handles.set(judgeSessionId, handle)
    markReadOnly(handle)
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'user' },
    }))
    stored.record = { ...stored.record, status: 'reviewing', judgeSessionId }
    this.emitArenaState(stored)
    return { judgeSessionId }
  }

  /**
   * Adopt a contestant as the winner: merge its lane into the base branch with
   * worktree cleanup, remove losing lanes unless disabled, and record the winner.
   * @param request - Arena, winner Session, merge strategy, commit message, and cleanup switch.
   */
  @Remote
  async pickWinner(request: ArenaPickWinnerRequest): Promise<void> {
    await Promise.resolve()
    const stored = this.requireArena(request.arenaId)
    const wanted = String(request.winnerSessionId)
    const winner = stored.record.contestants.find(item => String(item.sessionId) === wanted)
    if (winner === undefined) {
      throw new ArenaError(
        `winner session not found in arena ${request.arenaId}: ${wanted}`,
        'ARENA_CONTESTANT_NOT_FOUND',
      )
    }
    const mergeResult = await this.ctx.worktreeReview.mergeLane({
      laneId: winner.laneId,
      strategy: request.mergeStrategy,
      ...(request.commitMessage === undefined ? {} : { commitMessage: request.commitMessage }),
      cleanupWorktree: true,
    })
    if (!mergeResult.ok) {
      const conflicts = mergeResult.conflictFiles?.join(', ')
      const detail = conflicts !== undefined && conflicts.length > 0
        ? ` (${conflicts})`
        : ''
      throw new ArenaError(
        `winner lane "${winner.laneId}" could not be merged: ${mergeResult.reason}${detail}`,
        'ARENA_MERGE_FAILED',
      )
    }
    if (request.cleanupLosers !== false) {
      for (const contestant of stored.record.contestants) {
        if (contestant.sessionId === winner.sessionId) continue
        if (this.ctx.worktreeLanes.getLane(contestant.laneId) === undefined) continue
        await this.ctx.worktreeLanes.removeLane(contestant.laneId)
      }
    }
    stored.record = {
      ...stored.record,
      winnerSessionId: winner.sessionId,
      status: 'completed',
    }
    this.emitArenaState(stored)
  }

  /**
   * Read one tracked Arena record.
   * @param arenaId - Arena identifier.
   * @returns the Arena record, or undefined when no Arena has that id.
   */
  @Remote
  async getArena(arenaId: string): Promise<ArenaRecord | undefined> {
    await Promise.resolve()
    return this.arenas.get(arenaId)?.record
  }

  /**
   * List all tracked Arena records in creation order.
   * @returns Arena records.
   */
  @Remote
  async listArenas(): Promise<ArenaRecord[]> {
    await Promise.resolve()
    return [...this.arenas.values()].map(stored => stored.record)
  }

  /**
   * List the built-in mode A team roster presets.
   * @returns roster presets in display order.
   */
  @Remote
  async listRosterPresets(): Promise<TeamRosterPreset[]> {
    await Promise.resolve()
    return rosterPresetList()
  }

  private findSession(sessionId: SessionId): Session | undefined {
    const stored = this.ctx.get('sessions')?.get(sessionId)
    if (stored !== undefined) return stored
    return this.ctx.get('agents')?.get(sessionId)?.session
  }

  private requireArena(arenaId: string): StoredArena {
    const stored = this.arenas.get(arenaId)
    if (stored === undefined) throw new ArenaError(`arena not found: ${arenaId}`, 'ARENA_NOT_FOUND')
    return stored
  }

  private emitArenaState(stored: StoredArena): void {
    if (stored.parentSession === undefined) return
    const record = stored.record
    const data: SessionEventMap['collab/arena-state'] = {
      arenaId: record.arenaId,
      prompt: record.prompt,
      baseCommit: record.baseCommit,
      ...(record.verifyCommand === undefined ? {} : { verifyCommand: record.verifyCommand }),
      contestants: record.contestants.map(contestant => ({
        sessionId: contestant.sessionId,
        harnessId: contestant.harnessId,
        model: contestant.model,
        laneId: contestant.laneId,
        ...(contestant.verifyStatus === undefined ? {} : { verifyStatus: contestant.verifyStatus }),
      })),
      ...(record.winnerSessionId === undefined ? {} : { winnerSessionId: record.winnerSessionId }),
      ...(record.status === 'running' ? {} : { status: record.status }),
    }
    stored.parentSession.append('collab/arena-state', data)
  }

  private disposeHandles(): void {
    for (const handle of this.handles.values()) {
      void handle.dispose().catch(() => undefined)
    }
    this.handles.clear()
  }
}

export default ArenaService
