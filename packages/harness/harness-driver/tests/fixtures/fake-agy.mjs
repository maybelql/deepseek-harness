/** Antigravity ACP fixture: ACP handshake, session open/resume, prompt updates, permissions, cancel, and quota notice. */

import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
const logPath = process.env.FAKE_HARNESS_LOG
const log = (entry) => {
  if (logPath !== undefined && logPath !== '') appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
}

if (args[0] !== 'acp') process.exit(2)
log({
  kind: 'spawn',
  argv: args,
  autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
  geminiApiKey: process.env.GEMINI_API_KEY ?? null,
  googleCloudProject: process.env.GOOGLE_CLOUD_PROJECT ?? null,
  crashpadPipe: process.env.ELECTRON_CRASHPAD_PIPE_NAME
    ?? process.env.CHROME_CRASHPAD_PIPE_NAME
    ?? null,
})

const readline = createInterface({ input: process.stdin })
const pendingServerRequests = new Map()
let nextServerId = 1000
let pendingPrompt = null
let nativeSessionId = 'agy-native-1'

const reply = (frame, result) => emit({ jsonrpc: '2.0', id: frame.id, result })

const sendUpdate = (update) => {
  emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: nativeSessionId, update } })
}

const waitServerResponse = (method, params) => {
  const id = nextServerId
  nextServerId += 1
  const deferred = Promise.withResolvers()
  pendingServerRequests.set(id, deferred)
  emit({ jsonrpc: '2.0', id, method, params })
  return deferred.promise
}

const finishPrompt = (frame, stopReason, extra = {}) => {
  log({ kind: 'prompt-reply', stopReason })
  reply(frame, { stopReason, ...extra })
  if (pendingPrompt?.id === frame.id) pendingPrompt = null
}

const handlePrompt = async (frame) => {
  const promptText = (frame.params?.prompt ?? []).map(block => block.text ?? '').join('')
  log({ kind: 'prompt', text: promptText, sessionId: frame.params?.sessionId })
  if (process.env.FAKE_AGY_QUOTA === '1') {
    sendUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h2m3s.' },
    })
    finishPrompt(frame, 'end_turn')
    return
  }
  if (process.env.FAKE_AGY_HANG === '1' || process.env.FAKE_AGY_EARLY_CANCEL === '1') {
    pendingPrompt = frame
    if (process.env.FAKE_AGY_EARLY_CANCEL === '1') return
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } })
    return
  }
  const delay = Number(process.env.FAKE_AGY_DELAY_MS ?? '0')
  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
  sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking about it' } })
  if (process.env.FAKE_AGY_TOOL === '1') {
    sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Bash', rawInput: { command: 'echo hi' } })
    sendUpdate({
      sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'hi' } }],
    })
  }
  sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } })
  sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from Antigravity' } })
  if (process.env.FAKE_AGY_REQUEST_PERMISSION === '1') {
    const response = await waitServerResponse('session/request_permission', {
      sessionId: nativeSessionId,
      toolCall: { toolCallId: 'perm-tool', title: 'Bash', rawInput: { command: 'rm -rf tmp' } },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    log({ kind: 'permission-response', result: response.result })
  }
  if (process.env.FAKE_AGY_USAGE === '1') {
    sendUpdate({ sessionUpdate: 'usage_update', used: 4200, size: 1000000 })
    finishPrompt(frame, 'end_turn', {
      usage: { inputTokens: 4000, cachedReadTokens: 3000, outputTokens: 300, thoughtTokens: 90, totalTokens: 4300 },
    })
    return
  }
  finishPrompt(frame, 'end_turn')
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
    reply(frame, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: 'Fake Antigravity', version: '1.5.27' },
      authMethods: [],
    })
    return
  }
  if (frame.method === 'session/new') {
    log({ kind: 'session/new', params: frame.params })
    reply(frame, { sessionId: nativeSessionId })
    return
  }
  if (frame.method === 'session/resume') {
    log({ kind: 'session/resume', params: frame.params })
    if (typeof frame.params?.sessionId === 'string') nativeSessionId = frame.params.sessionId
    reply(frame, { sessionId: nativeSessionId })
    return
  }
  if (frame.method === 'session/set_config_option') {
    log({ kind: 'session/set_config_option', params: frame.params })
    reply(frame, { configOptions: [{ id: 'model', currentValue: frame.params?.value }] })
    return
  }
  if (frame.method === 'session/prompt') {
    void handlePrompt(frame)
    return
  }
  if (frame.method === 'session/cancel') {
    log({ kind: 'session/cancel', params: frame.params })
    if (pendingPrompt !== null) {
      const pending = pendingPrompt
      pendingPrompt = null
      finishPrompt(pending, 'cancelled')
    }
    return
  }
})
