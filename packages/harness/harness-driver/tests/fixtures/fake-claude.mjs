/** Claude Code stream-json fixture: argv capture, partial streams, tool use/results, control requests, and interrupt. */

import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
const logPath = process.env.FAKE_HARNESS_LOG
const log = (entry) => {
  if (logPath !== undefined && logPath !== '') appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
}

if (args[0] !== '-p') process.exit(2)
log({ kind: 'spawn', argv: args })

const sessionIndex = args.indexOf('--session-id')
const resumeIndex = args.indexOf('--resume')
const sessionId = resumeIndex !== -1
  ? (args[resumeIndex + 1] ?? 'resumed-claude')
  : sessionIndex !== -1
    ? (args[sessionIndex + 1] ?? 'fake-claude-session')
    : 'fake-claude-session'

const readline = createInterface({ input: process.stdin })
const pendingControlRequests = new Map()
let controlCounter = 0
let hangingTurn = false

const sendControlRequest = (subtype, request) => {
  controlCounter += 1
  const requestId = `ctl-${String(controlCounter)}`
  const deferred = Promise.withResolvers()
  pendingControlRequests.set(requestId, deferred)
  emit({ type: 'control_request', request_id: requestId, request: { subtype, ...request } })
  return { requestId, promise: deferred.promise }
}

const finishResult = (isError, resultText, extra = {}) => {
  log({ kind: 'result', isError, resultText })
  emit({
    type: 'result',
    subtype: isError ? 'error_during_execution' : 'success',
    is_error: isError,
    result: resultText,
    session_id: sessionId,
    ...extra,
  })
}

const handlePrompt = async (frame) => {
  const text = (frame.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('')
  log({ kind: 'prompt', text, sessionId })
  emit({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-claude' })
  if (process.env.FAKE_CLAUDE_HANG === '1') {
    hangingTurn = true
    return
  }
  if (process.env.FAKE_CLAUDE_APPROVAL === '1') {
    const response = await sendControlRequest('can_use_tool', {
      tool_name: 'Bash',
      input: { command: 'echo hi' },
      tool_use_id: 'tool-approve',
    }).promise
    log({ kind: 'approval-response', response })
    finishResult(false, 'approved')
    return
  }
  if (process.env.FAKE_CLAUDE_QUESTION === '1') {
    const response = await sendControlRequest('can_use_tool', {
      tool_name: 'AskUserQuestion',
      input: {
        questions: [{
          question: 'Which color?',
          header: 'Color',
          options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }],
          multiSelect: false,
        }],
      },
      tool_use_id: 'tool-q',
    }).promise
    log({ kind: 'question-response', response })
    finishResult(false, 'answered')
    return
  }
  const event = (payload) => emit({ type: 'stream_event', session_id: sessionId, event: payload })
  const withUsage = process.env.FAKE_CLAUDE_USAGE === '1'
  const withResultFallback = process.env.FAKE_CLAUDE_USAGE === 'result-only'
  event({
    type: 'message_start',
    message: {
      id: 'msg-1',
      role: 'assistant',
      ...(withUsage
        ? {
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 400, cache_read_input_tokens: 1200, cache_creation_input_tokens: 100, output_tokens: 5 },
        }
        : {}),
    },
  })
  event({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } })
  event({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me think' } })
  event({ type: 'content_block_stop', index: 0 })
  event({ type: 'content_block_start', index: 1, content_block: { type: 'text' } })
  event({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello ' } })
  event({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'from Claude' } })
  event({ type: 'content_block_stop', index: 1 })
  if (withUsage) {
    event({ type: 'message_delta', usage: { output_tokens: 120 } })
    event({ type: 'message_stop' })
  }
  if (process.env.FAKE_CLAUDE_TOOL === '1') {
    event({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tool-1', name: 'Bash' } })
    event({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":' } })
    event({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"echo hi"}' } })
    event({ type: 'content_block_stop', index: 2 })
    emit({
      type: 'user',
      session_id: sessionId,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'hi', is_error: false }] },
    })
  }
  emit({
    type: 'assistant',
    session_id: sessionId,
    message: {
      id: 'msg-1',
      role: 'assistant',
      ...(withUsage
        ? {
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 400, cache_read_input_tokens: 1200, cache_creation_input_tokens: 100, output_tokens: 120 },
        }
        : {}),
      content: [{ type: 'text', text: 'Hello from Claude' }],
    },
  })
  if (withUsage) {
    finishResult(false, 'done', {
      total_cost_usd: 0.0042,
      modelUsage: { 'claude-sonnet-4-6': { contextWindow: 200000 } },
    })
  } else if (withResultFallback) {
    finishResult(false, 'done', {
      total_cost_usd: 0.015,
      usage: { input_tokens: 500, output_tokens: 250, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 },
      modelUsage: { 'claude-opus-4-6': { contextWindow: 200000 } },
    })
  } else {
    finishResult(false, 'done')
  }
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
  if (frame.type === 'control_response') {
    const response = frame.response
    const requestId = response?.request_id
    log({ kind: 'control-response', response })
    const pending = pendingControlRequests.get(requestId)
    if (pending !== undefined) {
      pendingControlRequests.delete(requestId)
      pending.resolve(frame)
    }
    return
  }
  if (frame.type === 'control_request') {
    if (frame.request?.subtype === 'interrupt') {
      log({ kind: 'interrupt', requestId: frame.request_id })
      if (hangingTurn) {
        hangingTurn = false
        finishResult(true, 'interrupted')
      }
    }
    return
  }
  if (frame.type === 'user') {
    void handlePrompt(frame).catch(error => { log({ kind: 'fixture-error', message: String(error) }) })
  }
})
