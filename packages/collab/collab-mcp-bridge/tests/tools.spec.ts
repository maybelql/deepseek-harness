import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { CollabMcpToolRuntime } from '../src/index.ts'
import { asArray, asRecord, runtimeCall } from './helpers.ts'

function makeRuntime(): { readonly ctx: Context; readonly runtime: CollabMcpToolRuntime } {
  const ctx = new Context()
  return { ctx, runtime: new CollabMcpToolRuntime(ctx) }
}

describe('collab_capabilities', () => {
  it('filters harnesses to ready, authenticated, in-quota descriptors and reports unavailable services', async () => {
    const { ctx, runtime } = makeRuntime()
    const unavailable = await runtimeCall(runtime, 'collab_capabilities', {})
    expect(unavailable.isError).toBe(true)
    expect(unavailable.value).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', service: 'harnesses' },
    })

    ctx.provide('harnesses', {
      list: () => Promise.resolve([
        {
          id: 'codex',
          displayName: 'Codex',
          capabilities: { mcpInjection: 'http', supportsNativeResume: true },
          install: { kind: 'ready', binaryPath: 'codex' },
          auth: { kind: 'authenticated', method: 'api-key' },
          models: [{ id: 'gpt-5', displayName: 'GPT-5', isDefault: true, effortLevels: ['high'], contextWindow: 200000 }],
          tags: ['coding'],
        },
        {
          id: 'antigravity',
          displayName: 'Antigravity',
          capabilities: {},
          install: { kind: 'not-installed', canAutoProvision: true, provisionHint: 'install agy' },
          auth: { kind: 'authenticated' },
          models: [],
        },
        {
          id: 'claude',
          displayName: 'Claude Code',
          capabilities: {},
          install: { kind: 'ready', binaryPath: 'claude' },
          auth: { kind: 'unauthenticated', loginAction: 'cli-login' },
          models: [],
        },
        {
          id: 'exhausted',
          displayName: 'Exhausted',
          capabilities: {},
          install: { kind: 'ready', binaryPath: 'exhausted' },
          auth: { kind: 'authenticated' },
          quota: { remainingPercent: 0 },
          models: [],
        },
        {
          id: 'dsh',
          displayName: 'DSH Native',
          capabilities: { mcpInjection: 'none' },
          install: { kind: 'ready', binaryPath: 'dsh' },
          auth: { kind: 'unknown' },
          models: [{ id: 'deepseek-chat' }],
        },
      ]),
    })
    const outcome = await runtimeCall(runtime, 'collab_capabilities', { taskKind: 'implementation' })
    expect(outcome.isError).toBe(false)
    const result = asRecord(outcome.value)
    expect(result.taskKind).toBe('implementation')
    const harnesses = asArray(result.harnesses).map(asRecord)
    expect(harnesses.map(harness => harness.id)).toEqual(['codex', 'dsh'])
    expect(asArray(harnesses[0]?.models)).toHaveLength(1)
    expect(asRecord(asArray(harnesses[0]?.models)[0])).toMatchObject({
      id: 'gpt-5',
      displayName: 'GPT-5',
      isDefault: true,
      effortLevels: ['high'],
      contextWindow: 200000,
    })
    expect(harnesses[0]?.tags).toEqual(['coding'])
  })
})

describe('collab_delegate_worker', () => {
  it('creates a worktree lane for write tasks and starts a continuable worker immediately', async () => {
    const { ctx, runtime } = makeRuntime()
    const lane = {
      laneId: 'lane-1',
      repositoryRoot: '/repo',
      worktreePath: '/repo/.agents/worktrees/backend-codex',
      branch: 'dsh/team/backend-codex',
      baseBranch: 'main',
      baseCommit: 'abc123',
      sharedDeps: ['node_modules'],
      access: 'write',
    }
    const createCalls: Record<string, unknown>[] = []
    const startCalls: Record<string, unknown>[] = []
    const caller = { id: 'caller-1', session: { header: { cwd: '/repo' } }, status: 'idle' }
    ctx.provide('agents', { get: (id: string) => id === 'caller-1' ? caller : undefined })
    ctx.provide('worktreeLanes', {
      createLane: (options: Record<string, unknown>) => {
        createCalls.push(options)
        return Promise.resolve(lane)
      },
      removeLane: () => Promise.resolve(),
    })
    ctx.provide('subagents', {
      startActivation: (spec: Record<string, unknown>) => {
        startCalls.push(spec)
        return Promise.resolve({ childId: 'child-1', name: 'backend-codex', messageId: 'msg-1' })
      },
    })
    const outcome = await runtimeCall(runtime, 'collab_delegate_worker', {
      name: 'backend-codex',
      harness: 'codex',
      model: 'gpt-5',
      task: 'implement the API',
      baseRef: 'main',
      taskId: 'task-1',
    })
    expect(outcome.isError).toBe(false)
    expect(outcome.value).toMatchObject({
      sessionId: 'child-1',
      name: 'backend-codex',
      harness: 'codex',
      access: 'write',
      laneId: 'lane-1',
      worktreeBranch: 'dsh/team/backend-codex',
      worktreePath: '/repo/.agents/worktrees/backend-codex',
      messageId: 'msg-1',
      status: 'started',
    })
    expect(createCalls).toEqual([{
      repoRoot: '/repo',
      slug: 'backend-codex',
      mode: 'team',
      access: 'write',
      baseRef: 'main',
    }])
    expect(startCalls).toHaveLength(1)
    expect(startCalls[0]).toMatchObject({
      provider: 'codex',
      parent: caller,
      label: 'backend-codex',
      name: 'backend-codex',
      prompt: [{ type: 'text', text: 'implement the API' }],
      delivery: 'parent',
      cwd: '/repo/.agents/worktrees/backend-codex',
      agentOptions: { model: 'gpt-5' },
    })
    expect(startCalls[0]?.signal).toBeInstanceOf(AbortSignal)
    expect(runtime.listWorkers()).toMatchObject([{
      name: 'backend-codex',
      sessionId: 'child-1',
      laneId: 'lane-1',
      teamId: 'caller-1',
    }])
  })

  it('shares the checkout for read-only workers and supports reviewing an existing lane', async () => {
    const { ctx, runtime } = makeRuntime()
    const lane = {
      laneId: 'lane-review',
      worktreePath: '/repo/.agents/worktrees/review-lane',
      branch: 'dsh/team/review-lane',
    }
    const startCalls: Record<string, unknown>[] = []
    let createLaneCalled = false
    ctx.provide('agents', {
      get: (id: string) => ({
        id,
        session: { header: { cwd: '/repo' } },
        status: 'idle',
      }),
    })
    ctx.provide('worktreeLanes', {
      createLane: () => {
        createLaneCalled = true
        return Promise.resolve(undefined)
      },
      getLane: (laneId: string) => laneId === 'lane-review' ? lane : undefined,
    })
    ctx.provide('subagents', {
      startActivation: (spec: Record<string, unknown>) => {
        startCalls.push(spec)
        return Promise.resolve({ childId: 'child-ro', name: 'reviewer' })
      },
    })
    const readOnly = await runtimeCall(runtime, 'collab_delegate_worker', {
      name: 'reviewer',
      harness: 'claude',
      task: 'review the change',
      access: 'read-only',
      reviewTargetLaneId: 'lane-review',
    })
    expect(readOnly.isError).toBe(false)
    expect(createLaneCalled).toBe(false)
    expect(startCalls[0]).toMatchObject({
      provider: 'claude',
      cwd: '/repo/.agents/worktrees/review-lane',
    })
    expect(readOnly.value).toMatchObject({
      sessionId: 'child-ro',
      worktreeBranch: 'dsh/team/review-lane',
      worktreePath: '/repo/.agents/worktrees/review-lane',
    })

    const shared = await runtimeCall(runtime, 'collab_delegate_worker', {
      name: 'researcher',
      harness: 'codex',
      task: 'research options',
      access: 'read-only',
    })
    expect(shared.isError).toBe(false)
    expect(startCalls[1]).toMatchObject({ provider: 'codex', cwd: '/repo' })
    expect(shared.value).toMatchObject({ worktreeBranch: null, worktreePath: '/repo' })
  })

  it('rolls back a lane when the worker fails to start and rejects invalid or forbidden requests', async () => {
    const { ctx, runtime } = makeRuntime()
    const removed: { laneId: string; options: unknown }[] = []
    ctx.provide('agents', {
      get: (id: string) => ({ id, session: { header: { cwd: '/repo' } }, status: 'idle' }),
    })
    ctx.provide('worktreeLanes', {
      createLane: () => Promise.resolve({ laneId: 'lane-fail', worktreePath: '/repo/wt', branch: 'dsh/team/fail' }),
      removeLane: (laneId: string, options: unknown) => {
        removed.push({ laneId, options })
        return Promise.resolve()
      },
    })
    ctx.provide('subagents', {
      startActivation: () => Promise.reject(new Error('provider missing')),
    })
    const failed = await runtimeCall(runtime, 'collab_delegate_worker', {
      name: 'worker-fail',
      harness: 'codex',
      task: 'do work',
    })
    expect(failed.isError).toBe(true)
    expect(failed.value).toMatchObject({ error: { code: 'WORKER_START_FAILED', message: 'provider missing' } })
    expect(removed).toEqual([{ laneId: 'lane-fail', options: { force: true } }])

    const forbidden = await runtimeCall(runtime, 'collab_delegate_worker', {
      name: 'worker-write',
      harness: 'codex',
      task: 'do work',
    }, 'caller-1', { maxPermissionCeiling: 'read-only' })
    expect(forbidden.isError).toBe(true)
    expect(forbidden.value).toMatchObject({ error: { code: 'PERMISSION_DENIED' } })

    const invalidName = await runtimeCall(runtime, 'collab_delegate_worker', {
      name: 'Bad_Name',
      harness: 'codex',
      task: 'do work',
    })
    expect(invalidName.isError).toBe(true)
    expect(invalidName.value).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } })
  })

  it('reports unavailable worktreeLanes for write tasks and unavailable subagents', async () => {
    const { ctx, runtime } = makeRuntime()
    ctx.provide('agents', {
      get: (id: string) => ({ id, session: { header: { cwd: '/repo' } }, status: 'idle' }),
    })
    const noLanes = await runtimeCall(runtime, 'collab_delegate_worker', {
      name: 'writer',
      harness: 'codex',
      task: 'edit files',
    })
    expect(noLanes.isError).toBe(true)
    expect(noLanes.value).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', service: 'subagents' },
    })

    const second = makeRuntime()
    second.ctx.provide('agents', {
      get: (id: string) => ({ id, session: { header: { cwd: '/repo' } }, status: 'idle' }),
    })
    second.ctx.provide('subagents', { startActivation: () => Promise.resolve({ childId: 'x' }) })
    const noLanesWithSubagents = await runtimeCall(second.runtime, 'collab_delegate_worker', {
      name: 'writer',
      harness: 'codex',
      task: 'edit files',
    })
    expect(noLanesWithSubagents.isError).toBe(true)
    expect(noLanesWithSubagents.value).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', service: 'worktreeLanes' },
    })
  })
})

describe('collab_send_message', () => {
  it('delivers through subagents with the ticket-bound sender and supports group targets', async () => {
    const { ctx, runtime } = makeRuntime()
    const captured: { senderId: string; targetId: string; text: string }[] = []
    let interruptedTarget: string | undefined
    ctx.provide('agents', {
      get: (id: string) => ({ id, session: { header: { cwd: '/repo' } }, status: 'idle' }),
    })
    ctx.provide('subagents', {
      resolveName: (_caller: unknown, name: string) => Promise.resolve(name === 'backend-codex' ? 'child-1' : name),
      sendMessage: (
        sender: { id: string },
        targetId: string,
        content: readonly { type: string; text?: string }[],
      ) => {
        captured.push({ senderId: sender.id, targetId, text: content[0]?.text ?? '' })
        return Promise.resolve('msg-2')
      },
      interrupt: (targetId: string) => { interruptedTarget = targetId },
    })
    const outcome = await runtimeCall(runtime, 'collab_send_message', {
      to: 'backend-codex',
      body: 'please rebase',
      mode: 'interrupt',
      senderSessionId: 'spoofed',
    }, 'lead-1', { teamId: 'team-1' })
    expect(outcome.isError).toBe(false)
    expect(outcome.value).toMatchObject({
      delivered: true,
      senderSessionId: 'lead-1',
      mode: 'interrupt',
      messageId: 'msg-2',
    })
    expect(captured).toEqual([{ senderId: 'lead-1', targetId: 'child-1', text: 'please rebase' }])
    expect(interruptedTarget).toBe('child-1')

    const group = await runtimeCall(runtime, 'collab_send_message', {
      to: '@all',
      body: 'sync',
    }, 'lead-1', { teamId: 'team-1' })
    expect(group.isError).toBe(false)
    expect(captured.at(-1)?.targetId).toBe('team-1')
  })

  it('falls back to live agent inbox methods and reports missing services or targets', async () => {
    const { ctx, runtime } = makeRuntime()
    const unavailable = await runtimeCall(runtime, 'collab_send_message', { to: 'target-1', body: 'hello' })
    expect(unavailable.isError).toBe(true)
    expect(unavailable.value).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', service: 'agents' },
    })

    const messages: unknown[] = []
    ctx.provide('agents', {
      get: (id: string) => {
        if (id === 'caller-1') return { id, session: { header: { cwd: '/repo' } }, status: 'idle' }
        if (id === 'target-1') {
          return {
            id,
            status: 'idle',
            followup: (message: unknown) => { messages.push(message) },
          }
        }
        return undefined
      },
    })
    const delivered = await runtimeCall(runtime, 'collab_send_message', { to: 'target-1', body: 'hello' })
    expect(delivered.isError).toBe(false)
    expect(messages).toHaveLength(1)
    const message = asRecord(messages[0])
    expect(message.role).toBe('user')
    expect(asArray(message.content)[0]).toEqual({ type: 'text', text: 'hello' })

    const missing = await runtimeCall(runtime, 'collab_send_message', { to: 'ghost', body: 'hello' })
    expect(missing.isError).toBe(true)
    expect(missing.value).toMatchObject({ error: { code: 'TARGET_NOT_FOUND' } })
  })
})

describe('collab_ask_decision', () => {
  it('records a pending decision and notifies the Lead when messaging is available', async () => {
    const { ctx, runtime } = makeRuntime()
    const standalone = await runtimeCall(runtime, 'collab_ask_decision', {
      question: 'Use REST or GraphQL?',
      options: ['REST', 'GraphQL'],
    })
    expect(standalone.isError).toBe(false)
    expect(standalone.value).toMatchObject({
      status: 'pending',
      blocking: true,
      notified: false,
      question: 'Use REST or GraphQL?',
      options: ['REST', 'GraphQL'],
    })
    expect(asRecord(standalone.value).decisionId).toMatch(/^decision-/u)
    expect(runtime.listDecisions()).toHaveLength(1)

    const sent: { senderId: string; targetId: string; text: string }[] = []
    ctx.provide('agents', {
      get: (id: string) => ({ id, session: { header: { cwd: '/repo' } }, status: 'idle' }),
    })
    ctx.provide('subagents', {
      sendMessage: (sender: { id: string }, targetId: string, content: readonly { text?: string }[]) => {
        sent.push({ senderId: sender.id, targetId, text: content[0]?.text ?? '' })
        return Promise.resolve('msg-lead')
      },
    })
    const notified = await runtimeCall(runtime, 'collab_ask_decision', {
      question: 'Ship now?',
      blocking: true,
    }, 'worker-1', { teamId: 'team-1' })
    expect(notified.value).toMatchObject({ notified: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ senderId: 'worker-1', targetId: 'team-1' })
    expect(sent[0]?.text).toContain('Ship now?')
  })
})

describe('collab_task_board', () => {
  it('lists and mutates the shared task DAG through agentTeams with CAS revisions', async () => {
    const { ctx, runtime } = makeRuntime()
    ctx.provide('agents', {
      get: (id: string) => ({ id, session: { header: { cwd: '/repo' } }, status: 'idle' }),
    })
    const noTeams = await runtimeCall(runtime, 'collab_task_board', { action: 'list' })
    expect(noTeams.isError).toBe(true)
    expect(noTeams.value).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', service: 'agentTeams' },
    })

    const task = {
      id: 't-1',
      revision: 1,
      subject: 'Build',
      description: 'Implement it',
      status: 'pending',
      blockedBy: [],
      writeScopes: [],
    }
    const created: Record<string, unknown>[] = []
    const updated: Record<string, unknown>[] = []
    ctx.provide('agentTeams', {
      listTasks: () => Promise.resolve([task]),
      getTask: (_caller: unknown, id: string) => id === 't-1' ? task : undefined,
      createTask: (_caller: unknown, request: Record<string, unknown>) => {
        created.push(request)
        return Promise.resolve({ ...task, id: 't-2', ...request })
      },
      updateTask: (_caller: unknown, request: Record<string, unknown>) => {
        updated.push(request)
        return Promise.resolve({ ...task, ...request, revision: 2 })
      },
    })
    const list = await runtimeCall(runtime, 'collab_task_board', { action: 'list' })
    expect(list.isError).toBe(false)
    expect(asArray(asRecord(list.value).tasks)).toHaveLength(1)

    const createdOutcome = await runtimeCall(runtime, 'collab_task_board', {
      action: 'create',
      subject: 'Review',
      description: 'Review the API',
      blockedBy: ['t-1'],
      writeScopes: ['src/api/**'],
    })
    expect(createdOutcome.isError).toBe(false)
    expect(created).toEqual([{
      subject: 'Review',
      description: 'Review the API',
      blockedBy: ['t-1'],
      writeScopes: ['src/api/**'],
    }])

    const claim = await runtimeCall(runtime, 'collab_task_board', { action: 'claim', taskId: 't-1' })
    expect(claim.isError).toBe(false)
    expect(updated.at(-1)).toMatchObject({ taskId: 't-1', expectedRevision: 1, action: 'claim' })

    const complete = await runtimeCall(runtime, 'collab_task_board', {
      action: 'complete',
      taskId: 't-1',
      expectedRevision: 2,
    })
    expect(complete.isError).toBe(false)
    expect(updated.at(-1)).toMatchObject({ taskId: 't-1', expectedRevision: 2, action: 'complete' })

    const block = await runtimeCall(runtime, 'collab_task_board', {
      action: 'block',
      taskId: 't-1',
      expectedRevision: 2,
    })
    expect(block.isError).toBe(false)
    expect(updated.at(-1)).toMatchObject({ action: 'release' })

    const reassign = await runtimeCall(runtime, 'collab_task_board', {
      action: 'reassign',
      taskId: 't-1',
      expectedRevision: 2,
      owner: 'lead',
    }, 'worker-1', { teamId: 'team-1' })
    expect(reassign.isError).toBe(false)
    expect(updated.at(-1)).toMatchObject({
      taskId: 't-1',
      action: 'reassign',
      owner: 'team-1',
    })

    const notFound = await runtimeCall(runtime, 'collab_task_board', { action: 'claim', taskId: 'missing' })
    expect(notFound.isError).toBe(true)
    expect(notFound.value).toMatchObject({ error: { code: 'TASK_NOT_FOUND' } })
  })
})

describe('collab_inspect_lane', () => {
  it('reads lane status, diff summaries, diffs, check runs, and recent messages', async () => {
    const { ctx, runtime } = makeRuntime()
    const lane = {
      laneId: 'lane-1',
      repositoryRoot: '/repo',
      worktreePath: '/repo/.agents/worktrees/lane-1',
      branch: 'dsh/team/lane-1',
      baseBranch: 'main',
      baseCommit: 'abc123',
      sharedDeps: ['node_modules'],
      access: 'write',
      sessionId: 'child-1',
    }
    ctx.provide('worktreeLanes', {
      getLane: (laneId: string) => laneId === 'lane-1' ? lane : undefined,
      listLanes: () => [lane],
    })
    ctx.provide('agents', {
      get: (id: string) => id === 'child-1'
        ? {
          id,
          session: {
            snapshotEvents: () => [
              { type: 'user/message', data: { content: [{ type: 'text', text: 'first' }] } },
              { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'one' }] } } },
              { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'two' }] } } },
              { type: 'turn/end', data: { turn: 1 } },
            ],
          },
        }
        : undefined,
    })

    const status = await runtimeCall(runtime, 'collab_inspect_lane', { target: 'lane-1' })
    expect(status.isError).toBe(false)
    expect(status.value).toMatchObject({ target: 'lane-1', lane: { laneId: 'lane-1', branch: 'dsh/team/lane-1' } })

    const missing = await runtimeCall(runtime, 'collab_inspect_lane', { target: 'ghost-lane' })
    expect(missing.isError).toBe(true)
    expect(missing.value).toMatchObject({ error: { code: 'LANE_NOT_FOUND' } })

    const unavailableDiff = await runtimeCall(runtime, 'collab_inspect_lane', {
      target: 'lane-1',
      view: 'diff-stat',
    })
    expect(unavailableDiff.isError).toBe(true)
    expect(unavailableDiff.value).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', service: 'worktreeReview' },
    })

    ctx.provide('worktreeReview', {
      inspectLane: (laneId: string) => Promise.resolve({
        laneId,
        mergeability: 'clean',
        files: [{ path: 'src/a.ts', status: 'modified', insertions: 3, deletions: 1 }],
      }),
      readDiff: () => Promise.resolve('diff --git a/src/a.ts b/src/a.ts'),
      checkRuns: () => Promise.resolve([{ name: 'unit', status: 'passed' }]),
    })
    const diffStat = await runtimeCall(runtime, 'collab_inspect_lane', { target: 'lane-1', view: 'diff-stat' })
    expect(diffStat.isError).toBe(false)
    expect(diffStat.value).toMatchObject({
      laneId: 'lane-1',
      summary: { mergeability: 'clean' },
    })

    const fullDiff = await runtimeCall(runtime, 'collab_inspect_lane', { target: 'lane-1', view: 'full-diff' })
    expect(fullDiff.value).toMatchObject({ laneId: 'lane-1', diff: 'diff --git a/src/a.ts b/src/a.ts' })

    const checks = await runtimeCall(runtime, 'collab_inspect_lane', { target: 'lane-1', view: 'check-runs' })
    expect(checks.value).toMatchObject({ laneId: 'lane-1', checks: [{ name: 'unit', status: 'passed' }] })

    const recent = await runtimeCall(runtime, 'collab_inspect_lane', {
      target: 'lane-1',
      view: 'recent-messages',
      limit: 2,
    })
    expect(recent.isError).toBe(false)
    expect(recent.value).toMatchObject({
      sessionId: 'child-1',
      messages: [
        { role: 'assistant', text: 'one' },
        { role: 'assistant', text: 'two' },
      ],
    })
  })

  it('reports unavailable lane services when no lane can be resolved', async () => {
    const { runtime } = makeRuntime()
    const noServices = await runtimeCall(runtime, 'collab_inspect_lane', { target: 'lane-1' })
    expect(noServices.isError).toBe(true)
    expect(noServices.value).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', service: 'worktreeLanes' },
    })
  })
})

describe('collab_submit_review and collab_merge_lane', () => {
  it('forwards normalized review submissions and merge requests to worktreeReview', async () => {
    const { ctx, runtime } = makeRuntime()
    const unavailable = await runtimeCall(runtime, 'collab_submit_review', {
      laneId: 'lane-1',
      verdict: 'approve',
      summary: 'ok',
    })
    expect(unavailable.isError).toBe(true)
    expect(unavailable.value).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', service: 'worktreeReview' },
    })

    const reviews: Record<string, unknown>[] = []
    const merges: Record<string, unknown>[] = []
    ctx.provide('worktreeReview', {
      submitReview: (request: Record<string, unknown>) => {
        reviews.push(request)
        return Promise.resolve({ reviewId: 'review-1', dispatchedMessageId: 'msg-fix' })
      },
      mergeLane: (request: Record<string, unknown>) => {
        merges.push(request)
        return Promise.resolve({ ok: true, commitSha: 'deadbeef' })
      },
    })
    const review = await runtimeCall(runtime, 'collab_submit_review', {
      laneId: 'lane-1',
      verdict: 'request-changes',
      summary: 'fix the edge case',
      comments: [{ file: 'src/a.ts', line: 12, body: 'rename this' }],
      autoDispatchFix: true,
    }, 'reviewer-1')
    expect(review.isError).toBe(false)
    expect(review.value).toMatchObject({ reviewId: 'review-1', dispatchedMessageId: 'msg-fix' })
    expect(reviews).toEqual([{
      laneId: 'lane-1',
      verdict: 'request-changes',
      summary: 'fix the edge case',
      comments: [{ file: 'src/a.ts', startLine: 12, endLine: 12, body: 'rename this', line: 12 }],
      autoDispatchFix: true,
      reviewerSessionId: 'reviewer-1',
    }])

    const merge = await runtimeCall(runtime, 'collab_merge_lane', {
      laneId: 'lane-1',
      strategy: 'squash',
      commitMessage: 'feat: merge lane',
      targetBranch: 'main',
      cleanupWorktree: true,
    }, 'lead-1')
    expect(merge.isError).toBe(false)
    expect(merge.value).toEqual({ ok: true, commitSha: 'deadbeef' })
    expect(merges).toEqual([{
      laneId: 'lane-1',
      strategy: 'squash',
      callerSessionId: 'lead-1',
      commitMessage: 'feat: merge lane',
      targetBranch: 'main',
      cleanupWorktree: true,
    }])

    const forbidden = await runtimeCall(runtime, 'collab_merge_lane', {
      laneId: 'lane-1',
      strategy: 'squash',
    }, 'reader-1', { maxPermissionCeiling: 'read-only' })
    expect(forbidden.isError).toBe(true)
    expect(forbidden.value).toMatchObject({ error: { code: 'PERMISSION_DENIED' } })
  })
})
