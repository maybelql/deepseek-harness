/**
 * Claude Code adapter over print-mode stream-json: session creation/resume,
 * partial-message streaming, tool use/result frames, `can_use_tool` approval
 * and AskUserQuestion control requests, and early-stop interruption.
 * @module
 */

import { randomUUID } from 'node:crypto'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { HarnessCliSession } from '@deepseek-ai/dsh-harness-registry'
import type {
  ExternalHarnessEvent, HarnessAdapterDependencies, HarnessApprovalOption, HarnessOpenSessionOptions,
  HarnessQuestion, HarnessQuestionAnswer, HarnessRuntimeAdapter, HarnessRuntimeSession, HarnessTurnInput,
  HarnessTurnResult,
} from '../types.ts'
import {
  asRecord, binaryProgram, createTurnAbort, detectQuotaExhaustion, errorMessage, inputArguments,
  mergeEnvironment, modelArgument, openAdapterCli, signalAborted, toolOutputText, turnAborted, type TurnAbortBridge,
} from './shared.ts'

/** Claude approval options mapped onto native `behavior: allow/deny` replies. */
const CLAUDE_APPROVAL_OPTIONS: readonly HarnessApprovalOption[] = [
  { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
]

/** One streamed tool_use block tracked while its input JSON streams. */
interface ToolUseBlock {
  readonly type: 'tool_use'
  readonly callId: string
  readonly name: string
  args: string
  inputSent: boolean
}

/** Streamed usage accumulator for one Anthropic message_start → message_delta → message_stop cycle. */
interface ClaudeStreamMessageUsage {
  readonly id?: string
  readonly model?: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  hasAny: boolean
}

/** Active Claude turn state shared by the frame and control-request handlers. */
interface ClaudeActiveTurn {
  readonly emit: (event: ExternalHarnessEvent) => void
  readonly signal: AbortSignal
  settled: boolean
  cancelSent: boolean
  accumulatedText: string
  sawPartialText: boolean
  sawPartialThinking: boolean
  streamUsage: ClaudeStreamMessageUsage | undefined
  emittedAnyUsage: boolean
  readonly emittedUsageMessageIds: Set<string>
  readonly blockStates: Map<number, ToolUseBlock>
  readonly startedTools: Set<string>
  readonly emittedToolInputs: Set<string>
  finish(result: HarnessTurnResult): void
}

/** Read a non-negative integer count from a raw JSON usage field. */
function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

/** Parse one Anthropic/Claude usage object into disjoint {@link TokenUsage} buckets. */
function parseClaudeUsage(raw: Record<string, unknown> | undefined): TokenUsage | undefined {
  if (raw === undefined) return undefined
  const inputTokens = nonNegInt(raw['input_tokens']) ?? nonNegInt(raw['inputTokens']) ?? 0
  const outputTokens = nonNegInt(raw['output_tokens']) ?? nonNegInt(raw['outputTokens']) ?? 0
  const cacheReadTokens = nonNegInt(raw['cache_read_input_tokens']) ?? nonNegInt(raw['cacheReadInputTokens'])
  const cacheWriteTokens = nonNegInt(raw['cache_creation_input_tokens']) ?? nonNegInt(raw['cacheCreationInputTokens'])
  const totalTokens = inputTokens + outputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
  if (totalTokens <= 0) return undefined
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  }
}

/** Convert a completed stream-message accumulator into a {@link TokenUsage} record. */
function streamUsageToTokenUsage(entry: ClaudeStreamMessageUsage): TokenUsage | undefined {
  const totalTokens = entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens
  if (!entry.hasAny || totalTokens <= 0) return undefined
  return {
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    totalTokens,
    ...(entry.cacheReadTokens > 0 ? { cacheReadTokens: entry.cacheReadTokens } : {}),
    ...(entry.cacheWriteTokens > 0 ? { cacheWriteTokens: entry.cacheWriteTokens } : {}),
  }
}

/** Map a harness permission mode to Claude CLI permission flags. */
function permissionArgs(mode: HarnessOpenSessionOptions['permissionMode']): string[] {
  if (mode === 'full-auto') return ['--dangerously-skip-permissions']
  const mapped = mode === 'accept-edits'
    ? 'acceptEdits'
    : mode === 'plan' || mode === 'read-only'
      ? 'plan'
      : 'default'
  return ['--permission-mode', mapped, '--permission-prompt-tool', 'stdio']
}

/** Build the argv for one Claude CLI process. */
function claudeArgv(binary: string, options: HarnessOpenSessionOptions, nativeSessionId: string): string[] {
  const argv = [
    binary, '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose', '--include-partial-messages',
  ]
  if (options.resume !== undefined) argv.push('--resume', options.resume.nativeSessionId)
  else argv.push('--session-id', nativeSessionId)
  const model = modelArgument(options.model)
  if (model !== undefined) argv.push('--model', model)
  argv.push(...permissionArgs(options.permissionMode))
  const injection = options.mcpInjection
  if (injection?.kind === 'claude-config-file') argv.push('--mcp-config', injection.configPath)
  return argv
}

/** Map Claude AskUserQuestion input into relay questions, remembering original question text by id. */
function claudeQuestions(input: Record<string, unknown>): { questions: HarnessQuestion[]; textById: Map<string, string> } {
  const list = Array.isArray(input['questions']) ? input['questions'] : []
  const questions: HarnessQuestion[] = []
  const textById = new Map<string, string>()
  for (const [index, entry] of list.entries()) {
    const question = asRecord(entry)
    if (question === undefined) continue
    const text = typeof question['question'] === 'string'
      ? question['question']
      : typeof question['text'] === 'string'
        ? question['text']
        : `Question ${String(index + 1)}`
    const id = `q${String(index)}`
    textById.set(id, text)
    const options = Array.isArray(question['options'])
      ? question['options'].flatMap((option) => {
        const record = asRecord(option)
        if (record === undefined) return []
        const label = typeof record['label'] === 'string' ? record['label'] : ''
        if (label === '') return []
        return [{
          label,
          ...(typeof record['description'] === 'string' ? { description: record['description'] } : {}),
        }]
      })
      : undefined
    questions.push({
      id,
      question: text,
      ...(typeof question['header'] === 'string' ? { header: question['header'] } : {}),
      ...(options === undefined || options.length === 0 ? {} : { options }),
      ...(question['multiSelect'] === true ? { multiSelect: true } : {}),
    })
  }
  return { questions, textById }
}

/** Readable error detail including CLI diagnostics when present. */
function adapterErrorDetail(error: unknown): string {
  const message = errorMessage(error)
  const record = asRecord(error)
  const detail = record?.['detail']
  if (typeof detail === 'string' && detail.trim() !== '') {
    return `${message} — ${detail.trim().slice(-300)}`
  }
  return message
}

/** Build a Claude Code runtime adapter. */
export function createClaudeAdapter(deps: HarnessAdapterDependencies): HarnessRuntimeAdapter {
  return {
    harnessId: 'claude',
    async openSession(options): Promise<HarnessRuntimeSession> {
      if (options.signal.aborted) {
        await options.mcpInjection?.cleanup()
        throw new Error('Claude session cancelled before start')
      }
      const abort: TurnAbortBridge = createTurnAbort(options.signal)
      const cli = openAdapterCli(deps, abort.signal)
      const binary = binaryProgram(deps, options, 'claude')
      const env = mergeEnvironment(deps.env, options.env)
      const nativeSessionId = options.resume?.nativeSessionId ?? randomUUID()
      const injection = options.mcpInjection
      let session: HarnessCliSession
      try {
        session = await cli.openSession(claudeArgv(binary, options, nativeSessionId), {
          cwd: options.cwd,
          env,
          jsonrpc: false,
        })
      } catch (error) {
        await cli.release()
        abort.dispose()
        await injection?.cleanup()
        throw error
      }

      let activeTurn: ClaudeActiveTurn | undefined
      let interruptCounter = 0

      const writeControlResponse = (requestId: string, response: Record<string, unknown>): void => {
        session.write({
          type: 'control_response',
          response: { subtype: 'success', request_id: requestId, response },
        })
      }

      const sendInterrupt = (turn: ClaudeActiveTurn): void => {
        if (turn.settled || turn.cancelSent) return
        turn.cancelSent = true
        interruptCounter += 1
        session.write({
          type: 'control_request',
          request_id: `dsh-interrupt-${String(interruptCounter)}`,
          request: { subtype: 'interrupt' },
        })
      }

      abort.setCancelHandler(() => {
        const turn = activeTurn
        if (turn !== undefined) sendInterrupt(turn)
      })

      const handleControlRequest = async (record: Record<string, unknown>): Promise<void> => {
        const turn = activeTurn
        const requestId = typeof record['request_id'] === 'string' ? record['request_id'] : ''
        const request = asRecord(record['request']) ?? {}
        const subtype = typeof request['subtype'] === 'string' ? request['subtype'] : ''
        if (subtype === 'elicitation') {
          writeControlResponse(requestId, { action: 'decline' })
          return
        }
        if (subtype !== 'can_use_tool') {
          session.write({
            type: 'control_response',
            response: {
              subtype: 'error',
              request_id: requestId,
              error: `Unsupported Claude control request: ${subtype}`,
            },
          })
          return
        }
        const input = asRecord(request['input']) ?? {}
        const toolName = typeof request['tool_name'] === 'string' ? request['tool_name'] : 'tool'
        if (turn === undefined || turn.settled) {
          writeControlResponse(requestId, { behavior: 'deny', message: 'No active harness turn to approve this tool.' })
          return
        }
        if (toolName === 'AskUserQuestion') {
          const { questions, textById } = claudeQuestions(input)
          if (questions.length === 0) {
            writeControlResponse(requestId, { behavior: 'deny', message: 'AskUserQuestion carried no questions.' })
            return
          }
          const deferred = Promise.withResolvers<HarnessQuestionAnswer>()
          turn.emit({
            type: 'question',
            requestId,
            questions,
            respond: (answer) => { deferred.resolve(answer) },
          })
          try {
            const answer = await deferred.promise
            const answers: Record<string, string> = {}
            for (const item of answer.answers) {
              const text = textById.get(item.id) ?? item.id
              const words = [
                ...item.selected,
                ...(item.custom === undefined || item.custom === '' ? [] : [item.custom]),
              ]
              if (words.length > 0) answers[text] = words.join(', ')
            }
            writeControlResponse(requestId, {
              behavior: 'allow',
              updatedInput: { ...input, answers },
            })
          } catch (_questionFailure: unknown) {
            writeControlResponse(requestId, { behavior: 'deny', message: 'The user declined to answer.' })
          }
          return
        }
        const reason = typeof input['command'] === 'string' ? input['command'] : inputArguments(input)
        const deferred = Promise.withResolvers<string>()
        turn.emit({
          type: 'approval',
          requestId,
          toolName,
          reason,
          options: CLAUDE_APPROVAL_OPTIONS,
          respond: (optionId) => { deferred.resolve(optionId) },
        })
        const optionId = await deferred.promise
        if (optionId === 'allow') {
          writeControlResponse(requestId, { behavior: 'allow', updatedInput: input })
        } else {
          writeControlResponse(requestId, { behavior: 'deny', message: 'The user denied this tool call.' })
        }
      }

      const handleStreamEvent = (turn: ClaudeActiveTurn, event: Record<string, unknown>): void => {
        switch (String(event['type'])) {
          case 'message_start': {
            turn.blockStates.clear()
            turn.sawPartialText = false
            turn.sawPartialThinking = false
            const message = asRecord(event['message'])
            const rawUsage = asRecord(message?.['usage'])
            const id = typeof message?.['id'] === 'string' && message['id'] !== '' ? message['id'] : undefined
            const model = typeof message?.['model'] === 'string' && message['model'] !== '' ? message['model'] : undefined
            const parsed = parseClaudeUsage(rawUsage)
            turn.streamUsage = {
              ...(id === undefined ? {} : { id }),
              ...(model === undefined ? {} : { model }),
              inputTokens: parsed?.inputTokens ?? 0,
              outputTokens: parsed?.outputTokens ?? 0,
              cacheReadTokens: parsed?.cacheReadTokens ?? 0,
              cacheWriteTokens: parsed?.cacheWriteTokens ?? 0,
              hasAny: parsed !== undefined,
            }
            return
          }
          case 'message_delta': {
            const rawUsage = asRecord(event['usage'])
            if (rawUsage === undefined) return
            const entry = turn.streamUsage ?? {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              hasAny: false,
            }
            const input = nonNegInt(rawUsage['input_tokens'])
            const output = nonNegInt(rawUsage['output_tokens'])
            const cacheRead = nonNegInt(rawUsage['cache_read_input_tokens'])
            const cacheWrite = nonNegInt(rawUsage['cache_creation_input_tokens'])
            if (input !== undefined) { entry.inputTokens = Math.max(entry.inputTokens, input); entry.hasAny = true }
            if (output !== undefined) { entry.outputTokens = Math.max(entry.outputTokens, output); entry.hasAny = true }
            if (cacheRead !== undefined) { entry.cacheReadTokens = Math.max(entry.cacheReadTokens, cacheRead); entry.hasAny = true }
            if (cacheWrite !== undefined) { entry.cacheWriteTokens = Math.max(entry.cacheWriteTokens, cacheWrite); entry.hasAny = true }
            turn.streamUsage = entry
            return
          }
          case 'message_stop': {
            const entry = turn.streamUsage
            turn.streamUsage = undefined
            if (entry === undefined) return
            if (entry.id !== undefined && turn.emittedUsageMessageIds.has(entry.id)) return
            const usage = streamUsageToTokenUsage(entry)
            if (usage === undefined) return
            if (entry.id !== undefined) turn.emittedUsageMessageIds.add(entry.id)
            turn.emittedAnyUsage = true
            turn.emit({
              type: 'usage',
              usage,
              ...(entry.model === undefined ? {} : { model: entry.model }),
            })
            return
          }
          case 'content_block_start': {
            const index = typeof event['index'] === 'number' ? event['index'] : -1
            const block = asRecord(event['content_block'])
            if (index < 0 || block === undefined) return
            if (block['type'] === 'tool_use') {
              const callId = typeof block['id'] === 'string' && block['id'] !== ''
                ? block['id']
                : `tool-${String(Date.now())}-${String(index)}`
              const name = typeof block['name'] === 'string' && block['name'] !== '' ? block['name'] : 'tool'
              const state: ToolUseBlock = { type: 'tool_use', callId, name, args: '', inputSent: false }
              turn.blockStates.set(index, state)
              if (!turn.startedTools.has(callId)) {
                turn.startedTools.add(callId)
                turn.emit({ type: 'tool-call-started', callId, name })
              }
            }
            return
          }
          case 'content_block_delta': {
            const index = typeof event['index'] === 'number' ? event['index'] : -1
            const delta = asRecord(event['delta'])
            if (delta === undefined) return
            if (delta['type'] === 'text_delta') {
              const text = typeof delta['text'] === 'string' ? delta['text'] : ''
              if (text === '') return
              turn.sawPartialText = true
              turn.accumulatedText += text
              turn.emit({ type: 'text-delta', text })
              return
            }
            if (delta['type'] === 'thinking_delta') {
              const text = typeof delta['thinking'] === 'string'
                ? delta['thinking']
                : typeof delta['text'] === 'string'
                  ? delta['text']
                  : ''
              if (text === '') return
              turn.sawPartialThinking = true
              turn.emit({ type: 'reasoning-delta', text })
              return
            }
            if (delta['type'] === 'input_json_delta') {
              const partial = typeof delta['partial_json'] === 'string' ? delta['partial_json'] : ''
              const state = index >= 0 ? turn.blockStates.get(index) : undefined
              if (state !== undefined) state.args += partial
            }
            return
          }
          case 'content_block_stop': {
            const index = typeof event['index'] === 'number' ? event['index'] : -1
            const state = index >= 0 ? turn.blockStates.get(index) : undefined
            if (state === undefined || state.inputSent) return
            state.inputSent = true
            turn.emittedToolInputs.add(state.callId)
            turn.emit({
              type: 'tool-call-input',
              callId: state.callId,
              arguments: state.args === '' ? '{}' : state.args,
            })
            return
          }
          default:
            return
        }
      }

      const handleAssistant = (turn: ClaudeActiveTurn, record: Record<string, unknown>): void => {
        const message = asRecord(record['message'])
        const messageId = typeof message?.['id'] === 'string' && message['id'] !== '' ? message['id'] : undefined
        const model = typeof message?.['model'] === 'string' && message['model'] !== '' ? message['model'] : undefined
        const usage = parseClaudeUsage(asRecord(message?.['usage']))
        if (usage !== undefined && (messageId === undefined || !turn.emittedUsageMessageIds.has(messageId))) {
          // If stream_event is still accumulating this same message id, wait for message_stop.
          if (messageId === undefined || turn.streamUsage?.id !== messageId) {
            if (messageId !== undefined) turn.emittedUsageMessageIds.add(messageId)
            turn.emittedAnyUsage = true
            turn.emit({
              type: 'usage',
              usage,
              ...(model === undefined ? {} : { model }),
            })
          }
        }
        const content = Array.isArray(message?.['content']) ? message['content'] : []
        for (const entry of content) {
          const block = asRecord(entry)
          if (block === undefined) continue
          const type = block['type']
          if (type === 'text') {
            const text = typeof block['text'] === 'string' ? block['text'] : ''
            if (text === '' || turn.sawPartialText) continue
            turn.accumulatedText += text
            turn.emit({ type: 'text-delta', text })
            continue
          }
          if (type === 'thinking') {
            const text = typeof block['thinking'] === 'string'
              ? block['thinking']
              : typeof block['text'] === 'string'
                ? block['text']
                : ''
            if (text === '' || turn.sawPartialThinking) continue
            turn.sawPartialThinking = true
            turn.emit({ type: 'reasoning-delta', text })
            continue
          }
          if (type === 'tool_use') {
            const callId = typeof block['id'] === 'string' && block['id'] !== '' ? block['id'] : 'tool'
            const name = typeof block['name'] === 'string' && block['name'] !== '' ? block['name'] : 'tool'
            const args = inputArguments(block['input'])
            if (!turn.startedTools.has(callId)) {
              turn.startedTools.add(callId)
              turn.emittedToolInputs.add(callId)
              turn.emit({ type: 'tool-call-started', callId, name, arguments: args })
            } else if (!turn.emittedToolInputs.has(callId)) {
              turn.emittedToolInputs.add(callId)
              turn.emit({ type: 'tool-call-input', callId, arguments: args })
            }
          }
        }
      }

      const handleUser = (turn: ClaudeActiveTurn, record: Record<string, unknown>): void => {
        const message = asRecord(record['message'])
        const content = Array.isArray(message?.['content']) ? message['content'] : []
        for (const entry of content) {
          const block = asRecord(entry)
          if (block === undefined || block['type'] !== 'tool_result') continue
          const callId = typeof block['tool_use_id'] === 'string' ? block['tool_use_id'] : ''
          if (callId === '') continue
          const output = toolOutputText(block['content'])
          turn.emit({
            type: 'tool-call-ended',
            callId,
            ...(output === '' ? {} : { output }),
            isError: block['is_error'] === true,
          })
        }
      }

      const handleResult = (turn: ClaudeActiveTurn, record: Record<string, unknown>): void => {
        if (turn.settled) return
        const modelUsage = asRecord(record['modelUsage'])
        let resultModel: string | undefined
        if (modelUsage !== undefined) {
          for (const [modelName, rawEntry] of Object.entries(modelUsage)) {
            if (resultModel === undefined && modelName.trim() !== '') resultModel = modelName
            const entry = asRecord(rawEntry)
            const contextWindow = nonNegInt(entry?.['contextWindow'])
            if (contextWindow !== undefined && contextWindow > 0) {
              turn.emit({ type: 'context-window', contextWindow })
              break
            }
          }
        }
        if (!turn.emittedAnyUsage) {
          const fallbackUsage = parseClaudeUsage(asRecord(record['usage']))
          const costUsd = typeof record['total_cost_usd'] === 'number' && Number.isFinite(record['total_cost_usd'])
            ? record['total_cost_usd']
            : undefined
          if (fallbackUsage !== undefined) {
            turn.emittedAnyUsage = true
            turn.emit({
              type: 'usage',
              usage: fallbackUsage,
              ...(resultModel === undefined ? {} : { model: resultModel }),
              ...(costUsd === undefined ? {} : { costUsd }),
            })
          }
        }
        if (signalAborted(turn.signal) || turnAborted(abort) || turn.cancelSent) {
          turn.finish({ outcome: 'aborted' })
          return
        }
        const isError = record['is_error'] === true
          || (typeof record['subtype'] === 'string' && record['subtype'].startsWith('error'))
        const detailParts: string[] = []
        if (typeof record['result'] === 'string' && record['result'] !== '') detailParts.push(record['result'])
        if (Array.isArray(record['errors'])) {
          for (const item of record['errors']) {
            const text = typeof item === 'string' ? item : errorMessage(item)
            if (text !== '') detailParts.push(text)
          }
        }
        const detail = detailParts.join('; ')
        const quota = detectQuotaExhaustion(`${detail}\n${turn.accumulatedText}`)
        if (quota !== undefined) {
          turn.finish({
            outcome: 'quota_exhausted',
            error: quota.message,
            ...(quota.resetsAt === undefined ? {} : { quotaResetsAt: quota.resetsAt }),
          })
          return
        }
        if (isError) {
          turn.finish({ outcome: 'failed', error: detail === '' ? 'Claude turn failed' : detail })
          return
        }
        turn.finish({ outcome: 'completed' })
      }

      session.onFrame((frame) => {
        const record = asRecord(frame)
        if (record === undefined) return
        switch (record['type']) {
          case 'system': {
            abort.confirm()
            return
          }
          case 'stream_event': {
            abort.confirm()
            const turn = activeTurn
            const event = asRecord(record['event'])
            if (turn === undefined || event === undefined) return
            handleStreamEvent(turn, event)
            return
          }
          case 'assistant': {
            abort.confirm()
            if (activeTurn !== undefined) handleAssistant(activeTurn, record)
            return
          }
          case 'user': {
            abort.confirm()
            if (activeTurn !== undefined) handleUser(activeTurn, record)
            return
          }
          case 'result': {
            abort.confirm()
            if (activeTurn !== undefined) handleResult(activeTurn, record)
            return
          }
          case 'control_request':
            void handleControlRequest(record)
            return
          default:
            return
        }
      })

      void session.exited.then((exit) => {
        const turn = activeTurn
        if (turn === undefined || turn.settled) return
        if (signalAborted(turn.signal) || turnAborted(abort)) {
          turn.finish({ outcome: 'aborted' })
          return
        }
        const tail = exit.diagnostics.trim().slice(-300)
        turn.finish({
          outcome: 'failed',
          error: `Claude CLI exited (code ${String(exit.exitCode)})${tail === '' ? '' : `: ${tail}`}`,
        })
      })

      let disposePromise: Promise<void> | undefined
      const dispose = (): Promise<void> => {
        disposePromise ??= (async () => {
          abort.dispose()
          try {
            await cli.release()
          } finally {
            await injection?.cleanup()
          }
        })()
        return disposePromise
      }

      return {
        nativeSessionId,
        async runTurn(input: HarnessTurnInput): Promise<HarnessTurnResult> {
          if (activeTurn !== undefined) throw new Error('Claude session already has an active turn')
          if (signalAborted(input.signal) || turnAborted(abort)) return { outcome: 'aborted' }
          const deferred = Promise.withResolvers<HarnessTurnResult>()
          const turn: ClaudeActiveTurn = {
            emit: input.emit,
            signal: input.signal,
            settled: false,
            cancelSent: false,
            accumulatedText: '',
            sawPartialText: false,
            sawPartialThinking: false,
            streamUsage: undefined,
            emittedAnyUsage: false,
            emittedUsageMessageIds: new Set<string>(),
            blockStates: new Map<number, ToolUseBlock>(),
            startedTools: new Set<string>(),
            emittedToolInputs: new Set<string>(),
            finish: (result) => {
              if (turn.settled) return
              turn.settled = true
              deferred.resolve(result)
            },
          }
          activeTurn = turn
          try {
            session.write({
              type: 'user',
              message: { role: 'user', content: [{ type: 'text', text: input.prompt }] },
            })
            return await deferred.promise
          } catch (error) {
            if (signalAborted(input.signal) || turnAborted(abort)) return { outcome: 'aborted' }
            return { outcome: 'failed', error: adapterErrorDetail(error) }
          } finally {
            activeTurn = undefined
          }
        },
        steer(text: string): Promise<boolean> {
          if (activeTurn === undefined || activeTurn.settled) return Promise.resolve(false)
          session.write({
            type: 'user',
            message: { role: 'user', content: [{ type: 'text', text }] },
          })
          return Promise.resolve(true)
        },
        dispose,
      }
    },
  }
}
