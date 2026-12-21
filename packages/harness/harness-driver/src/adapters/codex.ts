/**
 * Codex CLI adapter over `codex app-server --listen stdio://`: JSON-RPC
 * initialize, thread/start and thread/resume, turn/start, turn/steer,
 * turn/interrupt, requestUserInput, approval requests, and item updates.
 * @module
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { HarnessCliSession } from '@deepseek-ai/dsh-harness-registry'
import type { HarnessPermissionMode } from '@deepseek-ai/dsh-harness-registry'
import type {
  ExternalHarnessEvent, HarnessAdapterDependencies, HarnessApprovalOption,
  HarnessQuestion, HarnessQuestionAnswer, HarnessOpenSessionOptions, HarnessRuntimeAdapter,
  HarnessRuntimeSession, HarnessTurnInput, HarnessTurnResult,
} from '../types.ts'
import {
  asRecord, binaryProgram, createTurnAbort, detectQuotaExhaustion, errorMessage, inputArguments,
  LONG_REQUEST_TIMEOUT_MS, mergeEnvironment, modelArgument, openAdapterCli, signalAborted, textOfContent,
  toolOutputText, turnAborted, type TurnAbortBridge,
} from './shared.ts'

/** Codex tool item types that correspond to a tool invocation. */
const TOOL_ITEM_TYPES = new Set([
  'commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'sleep', 'collabAgentToolCall',
])

/** Server request methods that ask for an approval decision. */
const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval', 'applyPatchApproval', 'execCommandApproval',
])

/** Default native approval options reported to the interaction relay. */
const APPROVAL_OPTIONS: readonly HarnessApprovalOption[] = [
  { optionId: 'accept', label: 'Allow', kind: 'allow_once' },
  { optionId: 'acceptForSession', label: 'Allow for this session', kind: 'allow_always' },
  { optionId: 'decline', label: 'Deny', kind: 'reject_once' },
]

/** Cumulative raw counters from Codex `thread/tokenUsage/updated`. */
interface CodexRawTokenCounters {
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningOutputTokens: number
}

/** Read a non-negative integer counter from a Codex usage record. */
function codexCount(record: Record<string, unknown> | undefined, ...keys: readonly string[]): number {
  if (record === undefined) return 0
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  }
  return 0
}

/** Extract raw Codex token counters from a `total` or `last` usage object. */
function parseCodexCounters(record: Record<string, unknown> | undefined): CodexRawTokenCounters | undefined {
  if (record === undefined) return undefined
  const inputTokens = codexCount(record, 'inputTokens', 'input_tokens')
  const cachedInputTokens = codexCount(record, 'cachedInputTokens', 'cached_input_tokens')
  const outputTokens = codexCount(record, 'outputTokens', 'output_tokens')
  const reasoningOutputTokens = codexCount(record, 'reasoningOutputTokens', 'reasoning_output_tokens')
  if (inputTokens === 0 && cachedInputTokens === 0 && outputTokens === 0 && reasoningOutputTokens === 0) return undefined
  return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens }
}

/** Convert OpenAI/Codex inclusive input counters into disjoint {@link TokenUsage} buckets. */
function codexCountersToUsage(counters: CodexRawTokenCounters): TokenUsage | undefined {
  const cacheReadTokens = Math.min(counters.cachedInputTokens, counters.inputTokens)
  const uncachedInput = Math.max(0, counters.inputTokens - cacheReadTokens)
  const outputTokens = counters.outputTokens
  const totalTokens = uncachedInput + cacheReadTokens + outputTokens
  if (totalTokens <= 0) return undefined
  return {
    inputTokens: uncachedInput,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(counters.reasoningOutputTokens > 0 ? { reasoningTokens: counters.reasoningOutputTokens } : {}),
  }
}

/** Active turn state shared by notification and server-request handlers. */
interface CodexActiveTurn {
  readonly emit: (event: ExternalHarnessEvent) => void
  readonly signal: AbortSignal
  turnId: string | undefined
  pendingCancel: boolean
  cancelSent: boolean
  settled: boolean
  accumulatedText: string
  readonly streamedMessages: Set<string>
  readonly startedTools: Set<string>
  lastError: string | undefined
  finish(result: HarnessTurnResult): void
}

/** Map a permission mode to Codex approval policy and sandbox settings. */
function codexPermissionParams(mode: HarnessPermissionMode): { approvalPolicy: string; sandbox: string } {
  switch (mode) {
    case 'full-auto':
      return { approvalPolicy: 'never', sandbox: 'danger-full-access' }
    case 'read-only':
      return { approvalPolicy: 'never', sandbox: 'read-only' }
    case 'supervised':
    case 'accept-edits':
    case 'plan':
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write' }
    default:
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write' }
  }
}

/** Build one Codex item's argument JSON string. */
function codexItemArguments(item: Record<string, unknown>): string {
  const type = typeof item['type'] === 'string' ? item['type'] : ''
  if (type === 'commandExecution') return inputArguments({ command: item['command'] })
  if (type === 'fileChange') return inputArguments({ changes: item['changes'] ?? item['patch'] ?? item['diff'] })
  if (type === 'mcpToolCall') return inputArguments(item['arguments'] ?? item['input'])
  return inputArguments(item['input'] ?? item['arguments'] ?? {})
}

/** Read a Codex tool item's display name. */
function codexItemName(item: Record<string, unknown>): string {
  const type = typeof item['type'] === 'string' ? item['type'] : 'tool'
  if (type === 'mcpToolCall' && typeof item['tool'] === 'string' && item['tool'] !== '') return item['tool']
  return type === '' ? 'tool' : type
}

/** Read a Codex tool item's output text. */
function codexItemOutput(item: Record<string, unknown>): string {
  for (const key of ['aggregatedOutput', 'output', 'content', 'result'] as const) {
    const value = item[key]
    if (value === undefined || value === null) continue
    const text = toolOutputText(value)
    if (text !== '') return text
  }
  return ''
}

/** Read a completed Codex agent message text. */
function codexMessageText(item: Record<string, unknown>): string {
  if (typeof item['text'] === 'string') return item['text']
  return toolOutputText(item['content'])
}

/** Extract reasoning text from a raw Codex reasoning item. */
function codexReasoningText(item: Record<string, unknown>): string {
  const parts: string[] = []
  for (const key of ['summary', 'content'] as const) {
    const value = item[key]
    if (!Array.isArray(value)) continue
    for (const entry of value) {
      const record = asRecord(entry)
      if (record === undefined) continue
      const text = textOfContent(record)
      if (text !== undefined && text !== '') parts.push(text)
    }
  }
  return parts.join('')
}

/** Decode Codex requestUserInput questions into the relay vocabulary. */
function codexQuestions(params: Record<string, unknown>): HarnessQuestion[] {
  const list = Array.isArray(params['questions']) ? params['questions'] : []
  const questions: HarnessQuestion[] = []
  for (const [index, entry] of list.entries()) {
    const question = asRecord(entry)
    if (question === undefined) continue
    const id = typeof question['id'] === 'string' && question['id'] !== '' ? question['id'] : `q${String(index)}`
    const text = typeof question['question'] === 'string'
      ? question['question']
      : typeof question['text'] === 'string'
        ? question['text']
        : `Question ${String(index + 1)}`
    const options = Array.isArray(question['options'])
      ? question['options'].flatMap((option) => {
        const record = asRecord(option)
        if (record === undefined) return []
        const label = typeof record['label'] === 'string' ? record['label'] : typeof record['text'] === 'string' ? record['text'] : ''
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
  return questions
}

/** Encode relay answers into Codex's `{ answers: { [id]: { answers: string[] } } }` result. */
function codexAnswerResult(answer: HarnessQuestionAnswer): { answers: Record<string, { answers: string[] }> } {
  const answers: Record<string, { answers: string[] }> = {}
  for (const item of answer.answers) {
    const words = [
      ...item.selected,
      ...(item.custom === undefined || item.custom === '' ? [] : [`user_note: ${item.custom}`]),
    ]
    answers[item.id] = { answers: words }
  }
  return { answers }
}

/** Readable error detail including CLI diagnostics when present. */
function adapterErrorDetail(error: unknown): string {
  const message = errorMessage(error)
  const record = asRecord(error)
  const data = record?.['data']
  if (data !== undefined && data !== null) {
    const suffix = typeof data === 'string' ? data : inputArguments(data)
    return `${message} (${suffix})`
  }
  return message
}

/** Build the Codex `config.mcp_servers` payload for a prepared HTTP injection. */
function codexMcpConfig(
  injection: HarnessOpenSessionOptions['mcpInjection'],
): Record<string, unknown> | undefined {
  if (injection === undefined || injection.kind !== 'codex-http') return undefined
  return { mcp_servers: injection.mcpServers }
}

/** Build a Codex runtime adapter. */
export function createCodexAdapter(deps: HarnessAdapterDependencies): HarnessRuntimeAdapter {
  return {
    harnessId: 'codex',
    async openSession(options): Promise<HarnessRuntimeSession> {
      if (options.signal.aborted) {
        await options.mcpInjection?.cleanup()
        throw new Error('Codex session cancelled before start')
      }
      const abort: TurnAbortBridge = createTurnAbort(options.signal)
      const cli = openAdapterCli(deps, abort.signal)
      const binary = binaryProgram(deps, options, 'codex')
      const env = mergeEnvironment(deps.env, options.env)
      const injection = options.mcpInjection
      const mcpConfig = codexMcpConfig(injection)
      let session: HarnessCliSession
      try {
        session = await cli.openSession([binary, 'app-server', '--listen', 'stdio://'], { cwd: options.cwd, env })
        await session.request('initialize', {
          clientInfo: { name: 'deepseek-harness', version: '0' },
          capabilities: { experimentalApi: true },
        }, { timeoutMs: deps.requestTimeoutMs })
        session.notify('initialized', {})
      } catch (error) {
        await cli.release()
        abort.dispose()
        await injection?.cleanup()
        throw error
      }

      let nativeSessionId: string
      let observedModel: string | undefined = modelArgument(options.model)
      try {
        const permission = codexPermissionParams(options.permissionMode)
        const model = modelArgument(options.model)
        const baseParams: Record<string, unknown> = {
          cwd: options.cwd,
          ...(model === undefined ? {} : { model }),
          approvalPolicy: permission.approvalPolicy,
          sandbox: permission.sandbox,
          ...(mcpConfig === undefined ? {} : { config: mcpConfig }),
        }
        if (options.resume !== undefined) {
          const answer = asRecord(await session.request('thread/resume', {
            threadId: options.resume.nativeSessionId,
            ...baseParams,
          }, { timeoutMs: deps.requestTimeoutMs }))
          const threadRecord = asRecord(answer?.['thread'])
          const replyModel = answer?.['model'] ?? threadRecord?.['model']
          if (typeof replyModel === 'string' && replyModel !== '') observedModel = replyModel
          const threadId = threadRecord?.['id'] ?? answer?.['threadId'] ?? options.resume.nativeSessionId
          if (typeof threadId !== 'string' || threadId === '') {
            throw new Error('Codex thread/resume returned no thread id')
          }
          nativeSessionId = threadId
        } else {
          const answer = asRecord(await session.request('thread/start', {
            ...baseParams,
            experimentalRawEvents: true,
          }, { timeoutMs: deps.requestTimeoutMs }))
          const threadRecord = asRecord(answer?.['thread'])
          const replyModel = answer?.['model'] ?? threadRecord?.['model']
          if (typeof replyModel === 'string' && replyModel !== '') observedModel = replyModel
          const threadId = threadRecord?.['id'] ?? answer?.['threadId']
          if (typeof threadId !== 'string' || threadId === '') {
            throw new Error('Codex thread/start returned no thread id')
          }
          nativeSessionId = threadId
        }
      } catch (error) {
        await cli.release()
        abort.dispose()
        await injection?.cleanup()
        throw error
      }

      let activeTurn: CodexActiveTurn | undefined
      let previousTotalCounters: CodexRawTokenCounters | undefined

      const sendInterrupt = (turn: CodexActiveTurn): void => {
        if (turn.cancelSent) return
        if (turn.turnId === undefined) {
          turn.pendingCancel = true
          return
        }
        turn.cancelSent = true
        turn.pendingCancel = false
        void session.request('turn/interrupt', {
          threadId: nativeSessionId,
          turnId: turn.turnId,
        }, { timeoutMs: deps.requestTimeoutMs }).catch((_interruptError: unknown) => {
          // Termination remains the fallback when an interrupt RPC cannot be delivered.
        })
      }

      const confirmTurn = (turn: CodexActiveTurn, turnId: string | undefined): void => {
        if (typeof turnId === 'string' && turnId !== '') turn.turnId = turnId
        abort.confirm()
        if (turn.pendingCancel) {
          turn.pendingCancel = false
          sendInterrupt(turn)
        }
      }

      abort.setCancelHandler(() => {
        if (activeTurn === undefined) return
        sendInterrupt(activeTurn)
      })

      session.onNotification((notification) => {
        const params = asRecord(notification.params) ?? {}
        const threadId = params['threadId']
        if (typeof threadId === 'string' && threadId !== '' && threadId !== nativeSessionId) return
        if (notification.method === 'thread/settings/updated') {
          const nextModel = params['model']
          if (typeof nextModel === 'string' && nextModel !== '') observedModel = nextModel
          return
        }
        if (notification.method === 'thread/tokenUsage/updated') {
          const tokenUsage = asRecord(params['tokenUsage'])
          const total = parseCodexCounters(asRecord(tokenUsage?.['total']))
          const last = parseCodexCounters(asRecord(tokenUsage?.['last']))
          const contextWindow = codexCount(tokenUsage, 'modelContextWindow', 'model_context_window')
          const turn = activeTurn
          if (turn === undefined || turn.settled) {
            if (total !== undefined) previousTotalCounters = total
            return
          }
          if (contextWindow > 0) turn.emit({ type: 'context-window', contextWindow })
          let deltaCounters: CodexRawTokenCounters | undefined
          if (total !== undefined && previousTotalCounters !== undefined) {
            const dInput = total.inputTokens - previousTotalCounters.inputTokens
            const dCached = total.cachedInputTokens - previousTotalCounters.cachedInputTokens
            const dOutput = total.outputTokens - previousTotalCounters.outputTokens
            const dReasoning = total.reasoningOutputTokens - previousTotalCounters.reasoningOutputTokens
            if (dInput >= 0 && dCached >= 0 && dOutput >= 0 && dReasoning >= 0) {
              if (dInput > 0 || dCached > 0 || dOutput > 0 || dReasoning > 0) {
                deltaCounters = {
                  inputTokens: dInput,
                  cachedInputTokens: dCached,
                  outputTokens: dOutput,
                  reasoningOutputTokens: dReasoning,
                }
              }
            } else if (last !== undefined) {
              deltaCounters = last
            }
            previousTotalCounters = total
          } else {
            deltaCounters = last ?? total
            if (total !== undefined) previousTotalCounters = total
          }
          const usage = deltaCounters === undefined ? undefined : codexCountersToUsage(deltaCounters)
          if (usage !== undefined) {
            turn.emit({
              type: 'usage',
              usage,
              ...(observedModel === undefined ? {} : { model: observedModel }),
            })
          }
          return
        }
        const turn = activeTurn
        if (turn === undefined || turn.settled) return
        switch (notification.method) {
          case 'turn/started': {
            const turnRecord = asRecord(params['turn'])
            const turnId = typeof turnRecord?.['id'] === 'string'
              ? turnRecord['id']
              : typeof params['turnId'] === 'string'
                ? params['turnId']
                : undefined
            confirmTurn(turn, turnId)
            return
          }
          case 'item/agentMessage/delta': {
            const delta = params['delta']
            if (typeof delta !== 'string' || delta === '') return
            const itemId = typeof params['itemId'] === 'string' ? params['itemId'] : undefined
            if (itemId !== undefined) turn.streamedMessages.add(itemId)
            turn.accumulatedText += delta
            turn.emit({ type: 'text-delta', text: delta })
            return
          }
          case 'item/reasoning/summaryTextDelta':
          case 'item/reasoning/textDelta':
          case 'item/reasoning/delta': {
            const delta = params['delta']
            if (typeof delta !== 'string' || delta === '') return
            turn.emit({ type: 'reasoning-delta', text: delta })
            return
          }
          case 'item/commandExecution/outputDelta': {
            const itemId = params['itemId']
            const delta = params['delta']
            if (typeof itemId !== 'string' || typeof delta !== 'string' || delta === '') return
            turn.emit({ type: 'tool-call-progress', callId: itemId, output: delta })
            return
          }
          case 'item/started': {
            const item = asRecord(params['item'])
            if (item === undefined) return
            const type = typeof item['type'] === 'string' ? item['type'] : ''
            if (!TOOL_ITEM_TYPES.has(type)) return
            const callId = typeof item['id'] === 'string' && item['id'] !== '' ? item['id'] : `item-${type}`
            const name = codexItemName(item)
            turn.startedTools.add(callId)
            turn.emit({
              type: 'tool-call-started',
              callId,
              name,
              arguments: codexItemArguments(item),
            })
            return
          }
          case 'item/completed': {
            const item = asRecord(params['item'])
            if (item === undefined) return
            const type = typeof item['type'] === 'string' ? item['type'] : ''
            if (type === 'agentMessage') {
              const itemId = typeof item['id'] === 'string' ? item['id'] : ''
              if (itemId !== '' && turn.streamedMessages.has(itemId)) return
              const text = codexMessageText(item)
              if (text === '') return
              if (itemId !== '') turn.streamedMessages.add(itemId)
              turn.accumulatedText += text
              turn.emit({ type: 'text-delta', text })
              return
            }
            if (!TOOL_ITEM_TYPES.has(type)) return
            const callId = typeof item['id'] === 'string' && item['id'] !== '' ? item['id'] : `item-${type}`
            if (!turn.startedTools.has(callId)) {
              turn.startedTools.add(callId)
              turn.emit({
                type: 'tool-call-started',
                callId,
                name: codexItemName(item),
                arguments: codexItemArguments(item),
              })
            }
            const exitCode = typeof item['exitCode'] === 'number' ? item['exitCode'] : undefined
            const failed = item['status'] === 'failed'
              || item['error'] !== undefined
              || (exitCode !== undefined && exitCode !== 0)
            const output = codexItemOutput(item)
            turn.emit({
              type: 'tool-call-ended',
              callId,
              ...(output === '' ? {} : { output }),
              ...(failed ? { isError: true } : {}),
              ...(exitCode === undefined ? {} : { exitCode }),
            })
            return
          }
          case 'rawResponseItem/completed': {
            const item = asRecord(params['item'])
            if (item === undefined || item['type'] !== 'reasoning') return
            const text = codexReasoningText(item)
            if (text !== '') turn.emit({ type: 'reasoning-delta', text })
            return
          }
          case 'turn/completed': {
            const turnRecord = asRecord(params['turn'])
            const status = typeof turnRecord?.['status'] === 'string' ? turnRecord['status'] : 'completed'
            const errorRecord = asRecord(turnRecord?.['error']) ?? asRecord(params['error'])
            const detail = typeof errorRecord?.['message'] === 'string'
              ? errorRecord['message']
              : turn.lastError
            if (status === 'interrupted' || turn.signal.aborted || abort.aborted) {
              turn.finish({ outcome: 'aborted' })
              return
            }
            const text = [detail ?? '', turn.accumulatedText].filter(part => part !== '').join('\n')
            const quota = detectQuotaExhaustion(text)
            if (quota !== undefined) {
              turn.finish({
                outcome: 'quota_exhausted',
                error: quota.message,
                ...(quota.resetsAt === undefined ? {} : { quotaResetsAt: quota.resetsAt }),
              })
              return
            }
            if (status === 'failed') {
              turn.finish({ outcome: 'failed', error: detail ?? 'Codex turn failed' })
              return
            }
            turn.finish({ outcome: 'completed' })
            return
          }
          case 'error': {
            const errorRecord = asRecord(params['error'])
            const message = typeof errorRecord?.['message'] === 'string' ? errorRecord['message'] : undefined
            const details = typeof errorRecord?.['additionalDetails'] === 'string' ? errorRecord['additionalDetails'] : undefined
            if (message !== undefined || details !== undefined) {
              turn.lastError = [message ?? '', details ?? ''].filter(part => part !== '').join(': ')
            }
            return
          }
          default:
            return
        }
      })

      session.onRequest(async (request) => {
        const turn = activeTurn
        const params = asRecord(request.params) ?? {}
        if (request.method === 'item/tool/requestUserInput') {
          if (turn === undefined || turn.settled) return { answers: {} }
          const questions = codexQuestions(params)
          const deferred = Promise.withResolvers<HarnessQuestionAnswer>()
          turn.emit({
            type: 'question',
            requestId: String(request.id ?? 'question'),
            questions,
            respond: (answer) => { deferred.resolve(answer) },
          })
          try {
            const answer = await deferred.promise
            return codexAnswerResult(answer)
          } catch (_questionFailure: unknown) {
            return { answers: {} }
          }
        }
        if (APPROVAL_METHODS.has(request.method)) {
          if (turn === undefined || turn.settled) return { decision: 'decline' }
          const deferred = Promise.withResolvers<string>()
          const reason = typeof params['reason'] === 'string'
            ? params['reason']
            : params['command'] !== undefined
              ? inputArguments(params['command'])
              : undefined
          const toolName = request.method.includes('fileChange')
            ? 'file_change'
            : request.method.includes('commandExecution') || request.method === 'execCommandApproval'
              ? 'command_execution'
              : request.method === 'applyPatchApproval'
                ? 'apply_patch'
                : 'permissions'
          turn.emit({
            type: 'approval',
            requestId: String(request.id ?? 'approval'),
            toolName,
            ...(reason === undefined || reason === '' ? {} : { reason }),
            options: APPROVAL_OPTIONS,
            respond: (optionId) => { deferred.resolve(optionId) },
          })
          const optionId = await deferred.promise
          if (request.method === 'item/permissions/requestApproval') {
            return optionId === 'accept' || optionId === 'acceptForSession'
              ? { permissions: params['permissions'] ?? {} }
              : { permissions: {} }
          }
          return { decision: optionId === '' ? 'decline' : optionId }
        }
        throw new Error(`Unsupported Codex server request: ${request.method}`)
      })

      void session.exited.then((exit) => {
        if (activeTurn === undefined || activeTurn.settled) return
        if (signalAborted(activeTurn.signal) || turnAborted(abort)) {
          activeTurn.finish({ outcome: 'aborted' })
          return
        }
        const tail = exit.diagnostics.trim().slice(-300)
        activeTurn.finish({
          outcome: 'failed',
          error: `Codex app-server exited (code ${String(exit.exitCode)})${tail === '' ? '' : `: ${tail}`}`,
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
          if (activeTurn !== undefined) throw new Error('Codex session already has an active turn')
          if (signalAborted(input.signal) || turnAborted(abort)) return { outcome: 'aborted' }
          const deferred = Promise.withResolvers<HarnessTurnResult>()
          const turn: CodexActiveTurn = {
            emit: input.emit,
            signal: input.signal,
            turnId: undefined,
            pendingCancel: false,
            cancelSent: false,
            settled: false,
            accumulatedText: '',
            streamedMessages: new Set<string>(),
            startedTools: new Set<string>(),
            lastError: undefined,
            finish: (result) => {
              if (turn.settled) return
              turn.settled = true
              deferred.resolve(result)
            },
          }
          activeTurn = turn
          try {
            void session.request('turn/start', {
              threadId: nativeSessionId,
              input: [{ type: 'text', text: input.prompt }],
            }, { timeoutMs: LONG_REQUEST_TIMEOUT_MS }).then(
              (reply) => {
                const replyRecord = asRecord(reply)
                const replyTurn = asRecord(replyRecord?.['turn'])
                const replyTurnId = replyRecord?.['turnId']
                const turnId = typeof replyTurn?.['id'] === 'string'
                  ? replyTurn['id']
                  : typeof replyTurnId === 'string'
                    ? replyTurnId
                    : undefined
                if (turn.turnId === undefined) confirmTurn(turn, turnId)
              },
              (error: unknown) => {
                if (turn.settled) return
                if (signalAborted(turn.signal) || turnAborted(abort)) {
                  turn.finish({ outcome: 'aborted' })
                  return
                }
                const detail = adapterErrorDetail(error)
                const quota = detectQuotaExhaustion(detail)
                if (quota !== undefined) {
                  turn.finish({
                    outcome: 'quota_exhausted',
                    error: quota.message,
                    ...(quota.resetsAt === undefined ? {} : { quotaResetsAt: quota.resetsAt }),
                  })
                  return
                }
                turn.finish({ outcome: 'failed', error: detail })
              },
            )
            return await deferred.promise
          } finally {
            activeTurn = undefined
          }
        },
        async steer(text: string): Promise<boolean> {
          const turn = activeTurn
          if (turn === undefined || turn.settled || turn.turnId === undefined) return false
          try {
            await session.request('turn/steer', {
              threadId: nativeSessionId,
              input: [{ type: 'text', text }],
              expectedTurnId: turn.turnId,
            }, { timeoutMs: deps.requestTimeoutMs })
            return true
          } catch (_steerRefusal: unknown) {
            return false
          }
        },
        dispose,
      }
    },
  }
}
