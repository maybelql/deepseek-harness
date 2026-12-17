import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  type Session,
  type SessionHeader,
  type SessionId,
  SessionId as brandSessionId,
} from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import WorktreeLaneService from '@deepseek-ai/dsh-collab-worktree-lanes'
import WorktreeReviewService from '@deepseek-ai/dsh-collab-review-merge'
import ArenaService from '../src/index.ts'

const execute = promisify(execFile)

const CLEARED_GIT_ENV = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
])

const roots: string[] = []
const disposers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  for (const root of roots.splice(0)) await removeTree(root)
})

async function git(cwd: string, ...args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !CLEARED_GIT_ENV.has(key)),
  )
  const result = await execute('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env,
    windowsHide: true,
  })
  return result.stdout.trim()
}

async function createRepository(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'dsh-collab-arena-')))
  try {
    await git(path, 'init', '-b', 'main')
    await git(path, 'config', 'core.autocrlf', 'false')
    await git(path, 'config', 'user.name', 'Arena fixture')
    await git(path, 'config', 'user.email', 'arena@example.invalid')
    await git(path, 'config', 'commit.gpgSign', 'false')
    await writeFile(join(path, '.gitignore'), 'node_modules\n')
    await writeFile(join(path, 'tracked.txt'), 'initial\n')
    await git(path, 'add', '.gitignore', 'tracked.txt')
    await git(path, 'commit', '-m', 'initial')
    return path
  } catch (error) {
    await removeTree(path)
    throw error
  }
}

async function removeTree(path: string | undefined): Promise<void> {
  if (path === undefined) return
  await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

async function createSession(ctx: Context, cwd: string, id: string): Promise<Session> {
  const fixtureCtx = ctx.isolate('sessionData')
  await fixtureCtx.plugin(MemorySessionDataService)
  const sessionId = brandSessionId(id)
  const header: SessionHeader = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 0, isSeeded: false, cwd }
  return await createUnpublishedSession(fixtureCtx, { id: sessionId, seed: [], header })
}

function messageText(message: UserMessage | undefined): string {
  if (message === undefined) return ''
  return message.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

interface CreatedAgentRecord {
  readonly options: CreateAgentOptions
  readonly session: Session
  readonly followups: UserMessage[]
  readonly agent: Agent
}

interface ArenaFixture {
  readonly repository: string
  readonly ctx: Context
  readonly parent: Session
  readonly created: CreatedAgentRecord[]
}

async function setup(): Promise<ArenaFixture> {
  const repository = await createRepository()
  roots.push(repository)
  const ctx = new Context()
  disposers.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(WorktreeLaneService)
  await ctx.plugin(WorktreeReviewService)
  await ctx.plugin(ArenaService)
  const parent = await createSession(ctx, repository, 'parent-session')
  const created: CreatedAgentRecord[] = []
  const agents = new Map<SessionId, Agent>()
  const sessions = new Map<SessionId, Session>()
  sessions.set(parent.id, parent)
  const parentAgent = {
    id: parent.id,
    session: parent,
    status: 'idle',
    followup: () => undefined,
  } as unknown as Agent
  agents.set(parent.id, parentAgent)
  ctx.provide('sessions', {
    get: (id: SessionId) => sessions.get(id),
    list: () => [...sessions.values()],
  } as never)
  ctx.provide('agents', {
    get: (id: SessionId) => agents.get(id),
    create: async (options: CreateAgentOptions): Promise<AgentHandle> => {
      const cwd = options.meta?.cwd ?? repository
      const session = await createSession(ctx, cwd, String(options.sessionId))
      const followups: UserMessage[] = []
      const agent = {
        id: options.sessionId,
        session,
        status: 'idle',
        followup: (message: UserMessage) => { followups.push(message) },
        steer: () => undefined,
      } as unknown as Agent
      const handle: AgentHandle = {
        agent,
        dispose: async () => {
          agents.delete(session.id)
          sessions.delete(session.id)
        },
      }
      agents.set(session.id, agent)
      sessions.set(session.id, session)
      created.push({ options, session, followups, agent })
      return handle
    },
  } as never)
  return { repository, ctx, parent, created }
}

async function commitInWorktree(worktree: string, message: string, file: string, content: string): Promise<string> {
  await writeFile(join(worktree, file), content)
  await git(worktree, 'add', '-A')
  await git(worktree, 'commit', '-m', message)
  return await git(worktree, 'rev-parse', 'HEAD')
}

const WINNER_VERIFY_COMMAND
  = 'node -e "const fs=require(\'fs\');process.exit(fs.existsSync(\'winner.txt\')?0:1)"'

describe('ArenaService', () => {
  it('starts contestants in isolated arena worktrees and publishes state and projection', async () => {
    const { repository, ctx, parent, created } = await setup()
    const baseCommit = await git(repository, 'rev-parse', 'HEAD')
    const result = await ctx.arena.start({
      parentSessionId: parent.id,
      prompt: 'Implement the shared feature',
      contestants: [
        { harnessId: 'codex' as never },
        { harnessId: 'claude' as never, model: 'claude-sonnet-5' },
      ],
      verifyCommand: WINNER_VERIFY_COMMAND,
    })

    expect(result.arenaId).toMatch(/^arena-/u)
    expect(result.contestantSessionIds).toHaveLength(2)

    const lanes = ctx.worktreeLanes.listLanes()
    expect(lanes).toHaveLength(2)
    for (const lane of lanes) {
      expect(lane.branch.startsWith('dsh/arena/')).toBe(true)
      expect(lane.baseCommit).toBe(baseCommit)
      expect(lane.access).toBe('write')
      expect(existsSync(lane.worktreePath)).toBe(true)
    }

    const arena = await ctx.arena.getArena(result.arenaId)
    expect(arena).toMatchObject({
      arenaId: result.arenaId,
      parentSessionId: parent.id,
      prompt: 'Implement the shared feature',
      baseCommit,
      verifyCommand: WINNER_VERIFY_COMMAND,
      status: 'running',
    })
    expect(arena?.contestants.map(contestant => contestant.harnessId)).toEqual(['codex', 'claude'])
    expect(arena?.contestants[0]?.model).toBe('@default')
    expect(arena?.contestants[1]?.model).toBe('claude-sonnet-5')

    expect(created).toHaveLength(2)
    const first = created[0]!
    const second = created[1]!
    expect(first.options.agentOptions).toEqual({ provider: 'harness:codex', model: '@default' })
    expect(first.options.meta?.cwd).toBe(lanes[0]?.worktreePath)
    expect(messageText(first.followups[0])).toBe('Implement the shared feature')
    expect(second.options.agentOptions).toEqual({ provider: 'harness:claude', model: 'claude-sonnet-5' })
    expect(second.options.meta?.cwd).toBe(lanes[1]?.worktreePath)
    expect(messageText(second.followups[0])).toBe('Implement the shared feature')

    const contestants = arena!.contestants.map(contestant => ({
      sessionId: contestant.sessionId,
      harnessId: contestant.harnessId,
      model: contestant.model,
      laneId: contestant.laneId,
    }))
    const events = parent.snapshotEvents().filter(event => event.type === 'collab/arena-state')
    expect(events).toHaveLength(1)
    expect(events[0]?.data).toEqual({
      arenaId: result.arenaId,
      prompt: 'Implement the shared feature',
      baseCommit,
      verifyCommand: WINNER_VERIFY_COMMAND,
      contestants,
    })
    expect(ctx.sessionProjections.snapshot(parent, ['arena']).values.arena).toEqual({
      arenaId: result.arenaId,
      status: 'running',
      contestants,
    })
    expect((await ctx.arena.listArenas()).map(record => record.arenaId)).toContain(result.arenaId)
    expect((await ctx.arena.listRosterPresets()).map(preset => preset.id))
      .toEqual(['all-star', 'dual-code', 'dsh-native'])
  }, 30_000)

  it('runs verification, judges diffs, and merges the winner while cleaning losers', async () => {
    const { repository, ctx, parent, created } = await setup()
    const result = await ctx.arena.start({
      parentSessionId: parent.id,
      prompt: 'Add the winning feature file',
      contestants: [
        { harnessId: 'codex' as never },
        { harnessId: 'claude' as never, model: 'claude-sonnet-5' },
      ],
      verifyCommand: WINNER_VERIFY_COMMAND,
    })
    const arenaId = result.arenaId
    const [winnerSessionId, loserSessionId] = result.contestantSessionIds
    if (winnerSessionId === undefined || loserSessionId === undefined) throw new Error('missing contestants')
    const started = await ctx.arena.getArena(arenaId)
    const winnerContestant = started!.contestants.find(item => item.sessionId === winnerSessionId)!
    const loserContestant = started!.contestants.find(item => item.sessionId === loserSessionId)!
    const winnerLane = ctx.worktreeLanes.getLane(winnerContestant.laneId)!
    const loserLane = ctx.worktreeLanes.getLane(loserContestant.laneId)!
    const createdBeforeJudge = created.length

    const winnerSha = await commitInWorktree(winnerLane.worktreePath, 'winner change', 'winner.txt', 'winner\n')
    await commitInWorktree(loserLane.worktreePath, 'loser change', 'loser.txt', 'loser\n')

    const winnerVerify = await ctx.arena.runVerifyCommand(arenaId, winnerSessionId)
    expect(winnerVerify).toMatchObject({
      sessionId: winnerSessionId,
      harnessId: 'codex',
      verifyStatus: 'pass',
      status: 'pass',
      exitCode: 0,
    })
    const loserVerify = await ctx.arena.runVerifyCommand(arenaId, loserSessionId)
    expect(loserVerify).toMatchObject({
      sessionId: loserSessionId,
      harnessId: 'claude',
      verifyStatus: 'fail',
      status: 'fail',
    })
    expect(loserVerify.exitCode).not.toBe(0)

    const afterVerify = await ctx.arena.getArena(arenaId)
    expect(afterVerify?.contestants.find(item => item.sessionId === winnerSessionId)?.verifyStatus).toBe('pass')
    expect(afterVerify?.contestants.find(item => item.sessionId === loserSessionId)?.verifyStatus).toBe('fail')
    const projectedAfterVerify = ctx.sessionProjections.snapshot(parent, ['arena']).values.arena
    expect(projectedAfterVerify?.contestants.find(item => item.sessionId === winnerSessionId)?.verifyStatus)
      .toBe('pass')

    const judge = await ctx.arena.runJudge({
      arenaId,
      judgeHarness: 'dsh' as never,
      judgeModel: 'deepseek-flash',
      criteria: 'Prefer the solution that passes verification',
    })
    expect(created).toHaveLength(createdBeforeJudge + 1)
    const judgeRecord = created.find(record => String(record.options.sessionId) === String(judge.judgeSessionId))
    expect(judgeRecord).toBeDefined()
    expect(judgeRecord!.options.agentOptions).toEqual({ provider: 'harness:dsh', model: 'deepseek-flash' })
    expect(judgeRecord!.options.meta?.cwd).toBe(repository)
    expect(judgeRecord!.session.snapshotEvents().find(event => event.type === 'harness/permission-mode')?.data)
      .toEqual({ mode: 'read-only' })
    const judgePrompt = messageText(judgeRecord!.followups[0])
    expect(judgePrompt).toContain(arenaId)
    expect(judgePrompt).toContain('Prefer the solution that passes verification')
    expect(judgePrompt).toContain('winner.txt')
    expect(judgePrompt).toContain('loser.txt')
    expect(judgePrompt).toContain('+winner')
    expect(judgePrompt).toContain('+loser')
    expect(judgePrompt).toContain('Verify status: pass')
    expect(judgePrompt).toContain('Verify status: fail')
    expect((await ctx.arena.getArena(arenaId))?.status).toBe('reviewing')
    expect(ctx.sessionProjections.snapshot(parent, ['arena']).values.arena?.status).toBe('reviewing')

    await ctx.arena.pickWinner({
      arenaId,
      winnerSessionId,
      mergeStrategy: 'squash',
      commitMessage: 'feat: adopt arena winner',
      cleanupLosers: true,
    })

    expect(await readFile(join(repository, 'winner.txt'), 'utf8')).toBe('winner\n')
    expect(existsSync(join(repository, 'loser.txt'))).toBe(false)
    expect(await git(repository, 'log', '-1', '--format=%s')).toBe('feat: adopt arena winner')
    expect(await git(repository, 'rev-parse', 'HEAD^')).toBe(started!.baseCommit)
    expect(winnerSha).not.toBe(await git(repository, 'rev-parse', 'HEAD'))
    expect(ctx.worktreeLanes.getLane(winnerLane.laneId)).toBeUndefined()
    expect(ctx.worktreeLanes.getLane(loserLane.laneId)).toBeUndefined()
    expect(existsSync(winnerLane.worktreePath)).toBe(false)
    expect(existsSync(loserLane.worktreePath)).toBe(false)
    expect(await git(repository, 'branch', '--list', winnerLane.branch)).toBe('')
    expect(await git(repository, 'branch', '--list', loserLane.branch)).toBe('')

    const finalArena = await ctx.arena.getArena(arenaId)
    expect(finalArena).toMatchObject({ winnerSessionId, status: 'completed' })
    const finalProjection = ctx.sessionProjections.snapshot(parent, ['arena']).values.arena
    expect(finalProjection).toMatchObject({ winnerSessionId, status: 'completed' })
    const lastEvent = parent.snapshotEvents().filter(event => event.type === 'collab/arena-state').at(-1)
    expect(lastEvent?.data).toMatchObject({ arenaId, winnerSessionId, status: 'completed' })
  }, 30_000)

  it('keeps losing lanes and branches when cleanupLosers is false', async () => {
    const { repository, ctx, parent } = await setup()
    const result = await ctx.arena.start({
      parentSessionId: parent.id,
      prompt: 'Keep the loser lane',
      contestants: [
        { harnessId: 'codex' as never },
        { harnessId: 'claude' as never },
      ],
    })
    const arenaId = result.arenaId
    const [winnerSessionId, loserSessionId] = result.contestantSessionIds
    if (winnerSessionId === undefined || loserSessionId === undefined) throw new Error('missing contestants')
    const started = await ctx.arena.getArena(arenaId)
    const winnerContestant = started!.contestants.find(item => item.sessionId === winnerSessionId)!
    const loserContestant = started!.contestants.find(item => item.sessionId === loserSessionId)!
    const winnerLane = ctx.worktreeLanes.getLane(winnerContestant.laneId)!
    const loserLane = ctx.worktreeLanes.getLane(loserContestant.laneId)!
    await commitInWorktree(winnerLane.worktreePath, 'winner change', 'winner.txt', 'winner\n')

    await ctx.arena.pickWinner({
      arenaId,
      winnerSessionId,
      mergeStrategy: 'squash',
      commitMessage: 'feat: merge without loser cleanup',
      cleanupLosers: false,
    })

    expect(await readFile(join(repository, 'winner.txt'), 'utf8')).toBe('winner\n')
    expect(ctx.worktreeLanes.getLane(winnerLane.laneId)).toBeUndefined()
    expect(ctx.worktreeLanes.getLane(loserLane.laneId)).toEqual(loserLane)
    expect(existsSync(loserLane.worktreePath)).toBe(true)
    expect(await git(repository, 'branch', '--list', loserLane.branch)).toContain(loserLane.branch)
  }, 30_000)
})
