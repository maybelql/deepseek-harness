/** Codex app-server fixture: JSON-RPC initialize, thread open/resume, turns, steering, interrupt, questions, and approvals. */

import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
const logPath = process.env.FAKE_HARNESS_LOG
const log = (entry) => {
  if (logPath !== undefined && logPath !== '') appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
}

if (args[0] !== 'app-server') process.exit(2)
log({ kind: 'spawn', argv: args })

const readline = createInterface({ input: process.stdin })
const pendingServerRequests = new Map()
let nextServerId = 5000
let turnCounter = 0
let activeTurn = null
let threadId = 'codex-thread-1'

const reply = (frame, result) => emit({ jsonrpc: '2.0', id: frame.id, result })

const waitServerResponse = (method, params) => {
  const id = nextServerId
  nextServerId += 1
  const deferred = Promise.withResolvers()
  pendingServerRequests.set(id, deferred)
  emit({ jsonrpc: '2.0', id, method, params })
  return deferred.promise
}

const notify = (method, params) => emit({ jsonrpc: '2.0', method, params })

const completeTurn = (turn, status, error) => {
  log({ kind: 'turn-completed', turnId: turn.turnId, status })
  notify('turn/completed', {
    threadId,
    turn: { id: turn.turnId, status, ...(error === undefined ? {} : { error: { message: error } }) },
  })
  if (activeTurn?.turnId === turn.turnId) activeTurn = null
}

const runTurn = async (turnId) => {
  notify('turn/started', { threadId, turn: { id: turnId } })
  if (process.env.FAKE_CODEX_HANG === '1') return
  if (process.env.FAKE_CODEX_QUESTION === '1') {
    const response = await waitServerResponse('item/tool/requestUserInput', {
      threadId,
      turnId,
      itemId: 'q1',
      questions: [{
        id: 'color',
        header: 'Color',
        question: 'Which color?',
        options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }],
      }],
    })
    log({ kind: 'question-response', result: response.result })
    notify('item/completed', {
      threadId,
      turnId,
      item: { type: 'agentMessage', id: 'msg-q', phase: 'final_answer', text: `Answered: ${JSON.stringify(response.result)}` },
    })
    completeTurn({ turnId }, 'completed')
    return
  }
  if (process.env.FAKE_CODEX_APPROVAL === '1') {
    const response = await waitServerResponse('item/commandExecution/requestApproval', {
      threadId,
      turnId,
      itemId: 'cmd-approve',
      command: ['echo', 'hi'],
      reason: 'Run echo',
    })
    log({ kind: 'approval-response', result: response.result })
    notify('item/completed', {
      threadId,
      turnId,
      item: { type: 'agentMessage', id: 'msg-a', text: `Approval: ${JSON.stringify(response.result)}` },
    })
    completeTurn({ turnId }, 'completed')
    return
  }
  notify('item/agentMessage/delta', { threadId, turnId, itemId: 'msg-1', delta: 'Hello ' })
  notify('item/agentMessage/delta', { threadId, turnId, itemId: 'msg-1', delta: 'from Codex' })
  notify('item/reasoning/summaryTextDelta', { threadId, turnId, itemId: 'reason-1', delta: 'Planning' })
  if (process.env.FAKE_CODEX_TOOL === '1') {
    notify('item/started', {
      threadId,
      turnId,
      item: { type: 'commandExecution', id: 'cmd-1', command: ['node', '-v'] },
    })
    notify('item/commandExecution/outputDelta', { threadId, turnId, itemId: 'cmd-1', delta: 'v1\n' })
    notify('item/completed', {
      threadId,
      turnId,
      item: { type: 'commandExecution', id: 'cmd-1', status: 'completed', exitCode: 0, aggregatedOutput: 'v1\n' },
    })
  }
  if (process.env.FAKE_CODEX_FAIL_TURN === '1') {
    completeTurn({ turnId }, 'failed', 'codex failure')
    return
  }
  notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'msg-1', text: 'Hello from Codex' } })
  if (process.env.FAKE_CODEX_USAGE === '1') {
    const step1 = { inputTokens: 2000, cachedInputTokens: 1500, outputTokens: 200, reasoningOutputTokens: 60, totalTokens: 2200 }
    const step2Total = { inputTokens: 3200, cachedInputTokens: 2500, outputTokens: 350, reasoningOutputTokens: 110, totalTokens: 3550 }
    const step2Last = { inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 150, reasoningOutputTokens: 50, totalTokens: 1350 }
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: step1, last: step1, modelContextWindow: 200000 } })
    // Duplicate identical total must be ignored.
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: step1, last: step1, modelContextWindow: 200000 } })
    // Incremental second step must emit only the delta.
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: step2Total, last: step2Last, modelContextWindow: 200000 } })
  }
  completeTurn({ turnId }, 'completed')
}

readline.on('close', () => {
  log({ kind: 'exit' })
  process.exit(0)
})

readline.on('line', (line) => {
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    return
  }
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return
  if (frame.method === undefined && frame.id !== undefined) {
    const pending = pendingServerRequests.get(frame.id)
    if (pending !== undefined) {
      pendingServerRequests.delete(frame.id)
      pending.resolve(frame)
    }
    return
  }
  if (frame.method === 'initialize') {
    log({ kind: 'initialize', params: frame.params })
    reply(frame, { userAgent: 'fake-codex 0.167.0' })
    return
  }
  if (frame.method === 'initialized') {
    log({ kind: 'initialized' })
    return
  }
  if (frame.method === 'thread/start') {
    log({ kind: 'thread/start', params: frame.params })
    if (typeof frame.params?.threadId === 'string') threadId = frame.params.threadId
    reply(frame, { thread: { id: threadId, model: frame.params?.model ?? null } })
    return
  }
  if (frame.method === 'thread/resume') {
    log({ kind: 'thread/resume', params: frame.params })
    if (typeof frame.params?.threadId === 'string') threadId = frame.params.threadId
    reply(frame, { thread: { id: threadId, model: frame.params?.model ?? null } })
    return
  }
  if (frame.method === 'turn/start') {
    turnCounter += 1
    const turnId = `turn-${turnCounter}`
    log({ kind: 'turn/start', params: frame.params, turnId })
    reply(frame, { turn: { id: turnId } })
    const turn = { turnId, threadId, frameId: frame.id }
    activeTurn = turn
    setTimeout(() => { void runTurn(turnId).catch(error => { log({ kind: 'fixture-error', message: String(error) }) }) }, 0)
    return
  }
  if (frame.method === 'turn/steer') {
    log({ kind: 'turn/steer', params: frame.params })
    reply(frame, { turnId: frame.params?.expectedTurnId ?? null })
    return
  }
  if (frame.method === 'turn/interrupt') {
    log({ kind: 'turn/interrupt', params: frame.params })
    reply(frame, {})
    const turn = activeTurn
    if (turn !== null) completeTurn(turn, 'interrupted')
    return
  }
  log({ kind: 'unhandled', method: frame.method })
})
