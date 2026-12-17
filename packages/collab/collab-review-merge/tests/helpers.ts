import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  SESSION_FORMAT_VERSION,
  type SessionHeader,
  type SessionId,
  SessionId as brandSessionId,
} from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import WorktreeLaneService from '@deepseek-ai/dsh-collab-worktree-lanes'
import WorktreeReviewService from '../src/index.ts'

const execute = promisify(execFile)

const CLEARED_GIT_ENV = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
])

export async function git(cwd: string, ...args: string[]): Promise<string> {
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

export async function createRepository(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'dsh-collab-review-')))
  try {
    await git(path, 'init', '-b', 'main')
    await git(path, 'config', 'core.autocrlf', 'false')
    await git(path, 'config', 'user.name', 'Review fixture')
    await git(path, 'config', 'user.email', 'review@example.invalid')
    await git(path, 'config', 'commit.gpgSign', 'false')
    await writeFile(join(path, '.gitignore'), 'node_modules\n')
    await writeFile(join(path, 'tracked.txt'), 'initial\n')
    await git(path, 'add', '.gitignore', 'tracked.txt')
    await git(path, 'commit', '-m', 'initial')
    return path
  } catch (error) {
    await rm(path, { recursive: true, force: true })
    throw error
  }
}

export async function removeTree(path: string | undefined): Promise<void> {
  if (path === undefined) return
  await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

export async function makeSession(ctx: Context, cwd: string, id = 'session-1') {
  const fixtureCtx = ctx.isolate('sessionData')
  await fixtureCtx.plugin(MemorySessionDataService)
  const sessionId = brandSessionId(id)
  const header: SessionHeader = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 0, isSeeded: false, cwd }
  return await createUnpublishedSession(fixtureCtx, { id: sessionId, seed: [], header })
}

export interface Fixture {
  readonly repository: string
  readonly ctx: Context
}

export async function setup(): Promise<Fixture> {
  const repository = await createRepository()
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(WorktreeLaneService)
  await ctx.plugin(WorktreeReviewService)
  return { repository, ctx }
}

export function provideWorker(ctx: Context, session: Awaited<ReturnType<typeof makeSession>>): UserMessage[] {
  const followups: UserMessage[] = []
  const agent = {
    id: session.id,
    session,
    followup(message: UserMessage) {
      followups.push(message)
    },
  } as unknown as Agent
  ctx.provide('agents', {
    get: (id: SessionId) => (id === session.id ? agent : undefined),
  } as never)
  return followups
}

export function messageText(message: UserMessage | undefined): string {
  if (message === undefined) return ''
  return message.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}
