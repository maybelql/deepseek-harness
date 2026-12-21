/**
 * Antigravity CLI adapter over `agy acp --process-per-session`: ACP JSON-RPC
 * session open/resume, prompt, cancel, permission relay, tool updates, and
 * Gemini quota-notice detection.
 * @module
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { HarnessCliSession } from '@deepseek-ai/dsh-harness-registry'
import type {
  ExternalHarnessEvent, HarnessAdapterDependencies, HarnessApprovalOption, HarnessOpenSessionOptions,
  HarnessRuntimeAdapter, HarnessRuntimeSession, HarnessTurnInput, HarnessTurnResult,
} from '../types.ts'
import { scrubAntigravityAcpEnvironment } from './env-sanitizer.ts'
import {
  asRecord, binaryProgram, createTurnAbort, detectQuotaExhaustion, errorMessage, inputArguments,
  LONG_REQUEST_TIMEOUT_MS, mergeEnvironment, modelArgument, openAdapterCli, signalAborted, textOfContent,
  toolOutputText, turnAborted, type TurnAbortBridge,
} from './shared.ts'

/** Environment entry that disables agy's background self-updater. */
const DISABLE_AUTO_UPDATE_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } as const

/** Read a non-negative integer count from the first matching key in a raw usage object. */
function acpCount(record: Record<string, unknown>, ...keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  }
  return undefined
}

/** Parse optional ACP prompt or update `usage` payload into disjoint {@link TokenUsage}. */
function parseAcpUsage(raw: Record<string, unknown> | undefined): TokenUsage | undefined {
  if (raw === undefined) return undefined
  const rawInput = acpCount(raw, 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens') ?? 0
  const outputTokens = acpCount(raw, 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens') ?? 0
  const cacheReadTokens = acpCount(raw, 'cacheReadTokens', 'cachedReadTokens', 'cache_read_input_tokens', 'cachedTokens', 'cached_input_tokens')
  const cacheWriteTokens = acpCount(raw, 'cacheWriteTokens', 'cachedWriteTokens', 'cache_creation_input_tokens')
  const reasoningTokens = acpCount(raw, 'reasoningTokens', 'thoughtTokens', 'reasoning_tokens', 'thoughtsTokenCount')
  // Gemini/ACP may report cachedReadTokens inside inputTokens when rawInput >= cacheReadTokens and totalTokens === rawInput + outputTokens.
  const reportedTotal = acpCount(raw, 'totalTokens', 'total_tokens')
  const cacheReadIncluded = cacheReadTokens !== undefined
    && rawInput >= cacheReadTokens
    && reportedTotal !== undefined
    && reportedTotal === rawInput + outputTokens
  const uncachedInput = cacheReadIncluded ? rawInput - cacheReadTokens : rawInput
  const totalTokens = uncachedInput + outputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
  if (totalTokens <= 0) return undefined
  return {
    inputTokens: uncachedInput,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  }
}

/** Active turn state shared by the notification and server-request handlers. */
interface ActiveTurn {
  readonly emit: (event: ExternalHarnessEvent) => void
  accumulatedText: string
}

/** Build the argv for an Antigravity ACP session. */
function antigravityArgv(binary: string, options: HarnessOpenSessionOptions): string[] {
  const argv = [binary, 'acp', '--process-per-session']
  if (options.permissionMode === 'full-auto') argv.push('--dangerously-skip-permissions')
  return argv
}

/** Read the tool name from one ACP tool update. */
function toolNameOf(update: Record<string, unknown>): string {
  for (const key of ['name', 'toolName', 'title', 'kind'] as const) {
    const value = update[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return 'tool'
}

/** Read readable output text from one ACP tool update. */
function acpToolOutput(update: Record<string, unknown>): string | undefined {
  const contentText = toolOutputText(update['content'])
  if (contentText !== '') return contentText
  const rawOutput = update['rawOutput']
  if (typeof rawOutput === 'string') return rawOutput === '' ? undefined : rawOutput
  if (rawOutput !== undefined && rawOutput !== null) return inputArguments(rawOutput)
  return undefined
}

/** Decode one ACP permission request into native options. */
function permissionOptions(params: Record<string, unknown>): HarnessApprovalOption[] {
  const list = Array.isArray(params['options']) ? params['options'] : []
  const options: HarnessApprovalOption[] = []
  for (const [index, item] of list.entries()) {
    const record = asRecord(item)
    if (record === undefined) continue
    const optionId = typeof record['optionId'] === 'string'
      ? record['optionId']
      : typeof record['id'] === 'string'
        ? record['id']
        : `option-${String(index)}`
    const label = typeof record['name'] === 'string'
      ? record['name']
      : typeof record['label'] === 'string'
        ? record['label']
        : optionId
    options.push({
      optionId,
      label,
      ...(typeof record['kind'] === 'string' ? { kind: record['kind'] } : {}),
      ...(typeof record['description'] === 'string' ? { description: record['description'] } : {}),
    })
  }
  return options
}

/** Build an Antigravity runtime adapter. */
export function createAntigravityAdapter(deps: HarnessAdapterDependencies): HarnessRuntimeAdapter {
  return {
    harnessId: 'antigravity',
    async openSession(options): Promise<HarnessRuntimeSession> {
      if (options.signal.aborted) {
        await options.mcpInjection?.cleanup()
        throw new Error('Antigravity session cancelled before start')
      }
      const abort: TurnAbortBridge = createTurnAbort(options.signal)
      const cli = openAdapterCli(deps, abort.signal)
      const binary = binaryProgram(deps, options, 'agy')
      const env: Record<string, string | undefined> = {
        ...mergeEnvironment(deps.env, options.env, DISABLE_AUTO_UPDATE_ENV),
      }
      const removed = scrubAntigravityAcpEnvironment(env, process.env)
      for (const key of removed) env[key] = undefined
      // Undefined entries are explicit tombstones that childEnv removes from the inherited environment.
      const spawnEnv = env as unknown as Readonly<Record<string, string>>
      const injection = options.mcpInjection
      const mcpServers = injection?.kind === 'acp-stdio' ? [injection.server] : []
      let session: HarnessCliSession
      try {
        session = await cli.openSession(antigravityArgv(binary, options), { cwd: options.cwd, env: spawnEnv })
        await session.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'deepseek-harness', version: '0' },
        }, { timeoutMs: deps.requestTimeoutMs })
      } catch (error) {
        await cli.release()
        abort.dispose()
        await injection?.cleanup()
        throw error
      }

      let nativeSessionId: string
      try {
        if (options.resume !== undefined) {
          const answer = asRecord(await session.request('session/resume', {
            sessionId: options.resume.nativeSessionId,
            cwd: options.cwd,
            mcpServers,
          }, { timeoutMs: deps.requestTimeoutMs }))
          const resumedId = answer?.['sessionId']
          nativeSessionId = typeof resumedId === 'string' && resumedId !== ''
            ? resumedId
            : options.resume.nativeSessionId
        } else {
          const answer = asRecord(await session.request('session/new', {
            cwd: options.cwd,
            mcpServers,
          }, { timeoutMs: deps.requestTimeoutMs }))
          const createdId = answer?.['sessionId']
          if (typeof createdId !== 'string' || createdId === '') {
            throw new Error('Antigravity session/new returned no sessionId')
          }
          nativeSessionId = createdId
        }
        const model = modelArgument(options.model)
        if (model !== undefined) {
          await session.request('session/set_config_option', {
            sessionId: nativeSessionId,
            configId: 'model',
            value: model,
          }, { timeoutMs: deps.requestTimeoutMs })
        }
      } catch (error) {
        await cli.release()
        abort.dispose()
        await injection?.cleanup()
        throw error
      }

      let activeTurn: ActiveTurn | undefined
      let steerId = 0
      const toolNames = new Map<string, string>()

      const emitToolUpdate = (update: Record<string, unknown>): void => {
        if (activeTurn === undefined) return
        const kind = typeof update['sessionUpdate'] === 'string' ? update['sessionUpdate'] : ''
        if (kind === 'usage_update') {
          const size = acpCount(update, 'size', 'contextWindow', 'context_window')
          const used = acpCount(update, 'used', 'usedTokens', 'used_tokens')
          if (size !== undefined && size > 0) {
            activeTurn.emit({
              type: 'context-window',
              contextWindow: size,
              ...(used === undefined ? {} : { usedTokens: used }),
            })
          }
          const updateUsage = parseAcpUsage(asRecord(update['usage']))
          if (updateUsage !== undefined) {
            activeTurn.emit({ type: 'usage', usage: updateUsage })
          }
          return
        }
        if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
          const text = textOfContent(update['content']) ?? (typeof update['text'] === 'string' ? update['text'] : '')
          if (text === '') return
          if (kind === 'agent_message_chunk') {
            activeTurn.accumulatedText += text
            activeTurn.emit({ type: 'text-delta', text })
          } else {
            activeTurn.emit({ type: 'reasoning-delta', text })
          }
          return
        }
        if (kind !== 'tool_call' && kind !== 'tool_call_update') return
        const callId = typeof update['toolCallId'] === 'string' ? update['toolCallId'] : undefined
        if (callId === undefined || callId === '') return
        const rawInput = update['rawInput'] ?? update['input']
        if (kind === 'tool_call') {
          const name = toolNameOf(update)
          toolNames.set(callId, name)
          activeTurn.emit({
            type: 'tool-call-started',
            callId,
            name,
            arguments: inputArguments(rawInput),
          })
          return
        }
        if (!toolNames.has(callId)) {
          const name = toolNameOf(update)
          toolNames.set(callId, name)
          activeTurn.emit({ type: 'tool-call-started', callId, name, arguments: inputArguments(rawInput) })
        }
        const status = typeof update['status'] === 'string' ? update['status'] : undefined
        const output = acpToolOutput(update)
        if (status === 'completed' || status === 'failed' || status === 'cancelled') {
          activeTurn.emit({
            type: 'tool-call-ended',
            callId,
            ...(output === undefined ? {} : { output }),
            isError: status === 'failed',
          })
          return
        }
        if (output !== undefined) {
          activeTurn.emit({ type: 'tool-call-progress', callId, output })
          return
        }
        if (rawInput !== undefined) {
          activeTurn.emit({ type: 'tool-call-input', callId, arguments: inputArguments(rawInput) })
        }
      }

      session.onNotification((notification) => {
        if (notification.method !== 'session/update') return
        const params = asRecord(notification.params)
        if (params === undefined) return
        abort.confirm()
        const update = asRecord(params['update']) ?? params
        emitToolUpdate(update)
      })

      session.onRequest(async (request) => {
        if (request.method === 'session/request_permission') {
          const params = asRecord(request.params) ?? {}
          const toolCall = asRecord(params['toolCall']) ?? {}
          const toolName = typeof toolCall['title'] === 'string'
            ? toolCall['title']
            : typeof toolCall['name'] === 'string'
              ? toolCall['name']
              : typeof toolCall['toolName'] === 'string'
                ? toolCall['toolName']
                : 'tool'
          const rawOptions = permissionOptions(params)
          const options: readonly HarnessApprovalOption[] = rawOptions.length > 0
            ? rawOptions
            : [
              { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', label: 'Reject', kind: 'reject_once' },
            ]
          const deferred = Promise.withResolvers<string>()
          const emit = activeTurn?.emit
          if (emit === undefined) return { outcome: { outcome: 'cancelled' } }
          emit({
            type: 'approval',
            requestId: String(request.id ?? 'permission'),
            toolName,
            ...(typeof toolCall['rawInput'] === 'string'
              ? { reason: toolCall['rawInput'] }
              : toolCall['rawInput'] !== undefined
                ? { reason: inputArguments(toolCall['rawInput']) }
                : {}),
            options,
            respond: (optionId) => { deferred.resolve(optionId) },
          })
          const optionId = await deferred.promise
          if (optionId === '' || optionId === 'cancelled') return { outcome: { outcome: 'cancelled' } }
          return { outcome: { outcome: 'selected', optionId } }
        }
        throw new Error(`Unsupported ACP request: ${request.method}`)
      })

      abort.setCancelHandler(() => {
        try {
          session.notify('session/cancel', { sessionId: nativeSessionId })
        } catch (_cancelWriteError: unknown) {
          // The process may already be gone; the abort grace escalates to termination.
        }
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
          if (activeTurn !== undefined) throw new Error('Antigravity session already has an active turn')
          if (signalAborted(input.signal) || turnAborted(abort)) return { outcome: 'aborted' }
          const turn: ActiveTurn = { emit: input.emit, accumulatedText: '' }
          activeTurn = turn
          try {
            const reply = asRecord(await session.request('session/prompt', {
              sessionId: nativeSessionId,
              prompt: [{ type: 'text', text: input.prompt }],
            }, { timeoutMs: LONG_REQUEST_TIMEOUT_MS }))
            abort.confirm()
            const promptUsage = parseAcpUsage(asRecord(reply?.['usage']))
            if (promptUsage !== undefined) {
              turn.emit({ type: 'usage', usage: promptUsage })
            }
            if (signalAborted(input.signal) || turnAborted(abort)) return { outcome: 'aborted' }
            if (reply?.['stopReason'] === 'cancelled') return { outcome: 'aborted' }
            const quota = detectQuotaExhaustion(turn.accumulatedText)
            if (quota !== undefined) {
              return {
                outcome: 'quota_exhausted',
                error: quota.message,
                ...(quota.resetsAt === undefined ? {} : { quotaResetsAt: quota.resetsAt }),
              }
            }
            return { outcome: 'completed' }
          } catch (error) {
            if (signalAborted(input.signal) || turnAborted(abort)) return { outcome: 'aborted' }
            const detail = adapterErrorDetail(error)
            const quota = detectQuotaExhaustion(detail) ?? detectQuotaExhaustion(turn.accumulatedText)
            if (quota !== undefined) {
              return {
                outcome: 'quota_exhausted',
                error: quota.message,
                ...(quota.resetsAt === undefined ? {} : { quotaResetsAt: quota.resetsAt }),
              }
            }
            return { outcome: 'failed', error: detail }
          } finally {
            activeTurn = undefined
          }
        },
        steer(text: string): Promise<boolean> {
          if (activeTurn === undefined) return Promise.resolve(false)
          steerId += 1
          // A steered prompt is sent as its own request; its answer is ignored because JSON-RPC ids are strings.
          session.write({
            jsonrpc: '2.0',
            id: `dsh-steer-${String(steerId)}`,
            method: 'session/prompt',
            params: { sessionId: nativeSessionId, prompt: [{ type: 'text', text }] },
          })
          return Promise.resolve(true)
        },
        dispose,
      }
    },
  }
}

/** Readable error detail including CLI diagnostics when the transport provides them. */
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
