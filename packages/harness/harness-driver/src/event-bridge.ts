/**
 * Event bridge: translates the normalized external harness event stream into
 * DSH Session events (`step/start`, live assistant stream frames,
 * `assistant/message`, `tool/call`, `tool/result`, `step/end`) and guarantees
 * terminal settlement of every issued tool call on abort, failure, or exit.
 * @module
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import {
  AssistantStreamAccumulator,
  createAssistantMessage,
  createToolResultMessage,
  type AssistantMessage,
  type ContentBlock,
  type LlmAttemptId,
  type StreamChunk,
  type TokenUsage,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { HarnessInteractionRelay } from './interaction-relay.ts'
import type { ExternalApprovalEvent, ExternalHarnessEvent, ExternalQuestionEvent, HarnessApprovalOption } from './types.ts'

/** Options for one turn's event bridge. */
export interface HarnessEventBridgeOptions {
  /** Live Session receiving durable events. */
  readonly session: Session
  /** Durable turn number opened by the agent loop. */
  readonly turn: number
  /** External harness id without the `harness:` prefix. */
  readonly harnessId: string
  /** Selected model id used as the assistant message source model. */
  readonly model: string
  /** Live assistant-stream frame sink. */
  readonly emitAssistantStream: (frame: AssistantStreamFrame) => void
  /** Optional interaction relay for approvals and user questions. */
  readonly relay?: HarnessInteractionRelay
  /** Turn cancellation signal, forwarded to relay asks. */
  readonly signal?: AbortSignal
}

/** One tool call tracked across start, optional input, progress, and settlement. */
interface PendingToolCall {
  readonly callId: string
  name: string
  arguments: string
  argumentsKnown: boolean
  flushed: boolean
  resultSettled: boolean
  progress: string
  step: number
}

/** Current open text or reasoning content block inside one assistant message. */
interface OpenBlock {
  readonly kind: 'text' | 'reasoning'
  readonly index: number
  text: string
}

/** Fallback reject option id for a runtime that offers only native options. */
function rejectOptionId(options: readonly HarnessApprovalOption[]): string {
  const chosen = options.find(option => /(reject|deny|decline|cancel)/iu.test(`${option.optionId} ${option.label} ${option.kind ?? ''}`))
    ?? options.at(-1)
  return chosen?.optionId ?? 'reject'
}

/** Sum two disjoint {@link TokenUsage} observations into one step accounting record. */
function mergeTokenUsage(previous: TokenUsage | undefined, next: TokenUsage): TokenUsage {
  if (previous === undefined) return { ...next }
  const inputTokens = previous.inputTokens + next.inputTokens
  const outputTokens = previous.outputTokens + next.outputTokens
  const cacheReadTokens = previous.cacheReadTokens !== undefined || next.cacheReadTokens !== undefined
    ? (previous.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0)
    : undefined
  const cacheWriteTokens = previous.cacheWriteTokens !== undefined || next.cacheWriteTokens !== undefined
    ? (previous.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0)
    : undefined
  const reasoningTokens = previous.reasoningTokens !== undefined || next.reasoningTokens !== undefined
    ? (previous.reasoningTokens ?? 0) + (next.reasoningTokens ?? 0)
    : undefined
  const totalTokens = inputTokens + outputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  }
}

/** Translate normalized external events into one DSH Session's turn. */
export class HarnessEventBridge {
  private readonly session: Session
  private readonly turn: number
  private readonly provider: string
  private readonly modelLabel: string
  private readonly emitAssistantStream: (frame: AssistantStreamFrame) => void
  private readonly relay: HarnessInteractionRelay | undefined
  private readonly signal: AbortSignal | undefined

  private step = 0
  private stepOpen = false
  private revision = 0
  private attemptCounter = 0
  private attemptId: LlmAttemptId | undefined
  private chunkIndex = 0
  private streamStarted = false
  private streamEnded = false
  private nextBlockIndex = 0
  private blocks: ContentBlock[] = []
  private openBlock: OpenBlock | undefined
  private accumulator = new AssistantStreamAccumulator()
  private readonly tools = new Map<string, PendingToolCall>()
  private pendingUsage: TokenUsage | undefined
  private observedModel: string | undefined
  private lastContextWindow: number | undefined
  private finished = false

  /** @param options - session, turn identity, provider/model source, stream sink, and relay. */
  constructor(options: HarnessEventBridgeOptions) {
    this.session = options.session
    this.turn = options.turn
    this.provider = `harness:${options.harnessId}`
    this.modelLabel = options.model === '@default' || options.model.toLowerCase() === 'default'
      ? 'default'
      : options.model
    this.emitAssistantStream = options.emitAssistantStream
    this.relay = options.relay
    this.signal = options.signal
  }

  /**
   * Apply one normalized external event to the Session and live stream.
   * @param event - the next runtime event in stream order.
   */
  push(event: ExternalHarnessEvent): void {
    if (this.finished) return
    switch (event.type) {
      case 'reasoning-delta':
        this.appendBlockDelta('reasoning', event.text)
        break
      case 'text-delta':
        this.appendBlockDelta('text', event.text)
        break
      case 'tool-call-started':
        this.startToolCall(event.callId, event.name, event.arguments)
        break
      case 'tool-call-input': {
        const call = this.tools.get(event.callId) ?? this.createToolCall(event.callId, 'tool')
        call.arguments = event.arguments
        call.argumentsKnown = true
        if (!call.flushed) this.flushToolCall(call)
        break
      }
      case 'tool-call-progress': {
        const call = this.tools.get(event.callId)
        if (call !== undefined) call.progress += event.output
        break
      }
      case 'tool-call-ended':
        this.endToolCall(event.callId, event.output, event.isError, event.exitCode)
        break
      case 'usage':
        this.recordUsage(event.usage, event.model)
        break
      case 'context-window':
        this.recordContextWindow(event.contextWindow)
        break
      case 'approval':
        this.handleApproval(event)
        break
      case 'question':
        this.handleQuestion(event)
        break
      default:
        assertNever(event, 'ExternalHarnessEvent')
    }
  }

  /**
   * Settle the turn: close any assistant message, fail outstanding tool calls with
   * `isError: true` results, close the open step, and emit the stream terminal frame.
   * Idempotent so callers may settle on both success and error paths.
   * @param kind - why the turn is closing.
   * @param error - optional failure detail recorded in settlement results.
   * @returns nothing; all Session writes are durable before this returns.
   */
  finish(kind: 'completed' | 'aborted' | 'error', error?: unknown): void {
    if (this.finished) return
    this.finished = true
    const interrupted = kind === 'aborted'
    const errorText = error instanceof Error
      ? error.message
      : typeof error === 'string' && error !== ''
        ? error
        : (interrupted ? 'External harness turn was interrupted' : 'External harness turn failed')
    for (const call of this.tools.values()) {
      if (call.resultSettled) continue
      if (!call.flushed) {
        if (!call.argumentsKnown) call.arguments = call.arguments || '{}'
        this.flushToolCall(call)
      }
      this.appendSettlementResult(call, {
        output: errorText,
        isError: true,
        code: interrupted ? 'HARNESS_INTERRUPTED' : 'HARNESS_TURN_FAILED',
      })
    }
    if (this.openBlock !== undefined || this.blocks.length > 0 || this.streamStarted) {
      this.settleAssistantMessage(interrupted)
    }
    if (this.pendingUsage !== undefined) {
      this.flushTrailingUsage(this.pendingUsage)
      this.pendingUsage = undefined
    }
    this.closeStep()
  }

  /** Open the next DSH step lazily when the first event of a model step arrives. */
  private ensureStep(): void {
    if (this.stepOpen) return
    this.step += 1
    this.session.append('step/start', { turn: this.turn, step: this.step })
    this.stepOpen = true
  }

  /** Close the current DSH step, if one is open. */
  private closeStep(): void {
    if (!this.stepOpen) return
    this.session.append('step/end', { turn: this.turn, step: this.step })
    this.stepOpen = false
  }

  /** Allocate the next stream revision. */
  private nextRevision(): number {
    this.revision += 1
    return this.revision
  }

  /** Begin the current assistant message's stream and emit its `start` frame. */
  private ensureStreamStarted(): void {
    if (this.streamStarted) return
    this.ensureStep()
    this.attemptCounter += 1
    this.attemptId = brandString<LlmAttemptId>(`${this.session.id}:harness:${String(this.turn)}:${String(this.step)}:${String(this.attemptCounter)}`)
    this.chunkIndex = 0
    this.streamEnded = false
    this.streamStarted = true
    this.emitAssistantStream({
      type: 'start',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      turn: this.turn,
      step: this.step,
    })
  }

  /** Feed one synthesized chunk to the durable stream accumulator and live frame sink. */
  private emitChunk(chunk: StreamChunk): void {
    const attemptId = this.attemptId
    /* v8 ignore next -- emitChunk runs only after ensureStreamStarted created an attempt */
    if (attemptId === undefined) throw new Error('harness event bridge emitted a chunk before stream start')
    const time = Date.now()
    const timed = this.accumulator.push({ time, chunk })
    this.emitAssistantStream({
      type: 'chunk',
      attemptId,
      revision: this.nextRevision(),
      index: this.chunkIndex,
      time: timed.time,
      chunk: timed.chunk,
    })
    this.chunkIndex += 1
  }

  /** Emit the stream terminal frame for the currently open attempt. */
  private emitStreamEnd(committedSeq: number | undefined): void {
    const attemptId = this.attemptId
    if (attemptId === undefined || !this.streamStarted || this.streamEnded) return
    this.streamEnded = true
    this.emitAssistantStream({
      type: 'end',
      attemptId,
      revision: this.nextRevision(),
      index: this.chunkIndex,
      outcome: committedSeq === undefined
        ? { kind: 'abandoned' }
        : { kind: 'committed', eventType: 'assistant/message', seq: SessionSeq(committedSeq) },
    })
  }

  /** Close the currently open text/reasoning block and push it into the message blocks. */
  private closeOpenBlock(): void {
    const open = this.openBlock
    if (open === undefined) return
    const block: ContentBlock = open.kind === 'reasoning'
      ? { type: 'reasoning', text: open.text }
      : { type: 'text', text: open.text }
    this.emitChunk({ type: 'block-end', index: open.index, block })
    this.blocks.push(block)
    this.openBlock = undefined
  }

  /** Append one reasoning or text delta, opening a content block when the kind changes. */
  private appendBlockDelta(kind: 'text' | 'reasoning', text: string): void {
    if (text.length === 0) return
    this.ensureStreamStarted()
    const existing = this.openBlock
    if (existing?.kind === kind) {
      existing.text += text
      this.emitChunk(kind === 'text'
        ? { type: 'text-delta', index: existing.index, text }
        : { type: 'reasoning-delta', index: existing.index, text })
      return
    }
    this.closeOpenBlock()
    const index = this.nextBlockIndex
    this.nextBlockIndex += 1
    this.emitChunk({ type: 'block-start', index, blockType: kind })
    const created: OpenBlock = { kind, index, text }
    this.openBlock = created
    this.emitChunk(kind === 'text'
      ? { type: 'text-delta', index: created.index, text }
      : { type: 'reasoning-delta', index: created.index, text })
  }

  /** Register one tool call, flushing immediately when its arguments are already complete. */
  private startToolCall(callId: string, name: string, args: string | undefined): void {
    this.ensureStep()
    let call = this.tools.get(callId)
    if (call === undefined) {
      call = this.createToolCall(callId, name)
    } else if (name !== '') {
      call.name = name
    }
    if (args !== undefined) {
      call.arguments = args
      call.argumentsKnown = true
      if (!call.flushed) this.flushToolCall(call)
    }
  }

  /** Create a tool-call record bound to the currently open step. */
  private createToolCall(callId: string, name: string): PendingToolCall {
    this.ensureStep()
    const call: PendingToolCall = {
      callId,
      name,
      arguments: '',
      argumentsKnown: false,
      flushed: false,
      resultSettled: false,
      progress: '',
      step: this.step,
    }
    this.tools.set(callId, call)
    return call
  }

  /** Settle the assistant message containing the tool call and append the durable `tool/call` event. */
  private flushToolCall(call: PendingToolCall): void {
    if (call.flushed) return
    this.ensureStep()
    this.ensureStreamStarted()
    this.closeOpenBlock()
    const index = this.nextBlockIndex
    this.nextBlockIndex += 1
    const id = brandString<ToolCallId>(call.callId)
    const block: ContentBlock = { type: 'tool-call', id, name: call.name, arguments: call.arguments }
    this.emitChunk({ type: 'block-start', index, blockType: 'tool-call' })
    this.emitChunk({ type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: call.arguments })
    this.emitChunk({ type: 'block-end', index, block })
    this.blocks.push(block)
    this.settleAssistantMessage(false)
    this.session.append('tool/call', {
      turn: this.turn,
      step: call.step,
      callId: id,
      name: call.name,
      arguments: call.arguments,
    })
    call.flushed = true
  }

  /** Append one tool/result and close the step once no issued call remains unsettled. */
  private endToolCall(callId: string, output: string | undefined, isError: boolean | undefined, exitCode: number | undefined): void {
    const call = this.tools.get(callId) ?? this.createToolCall(callId, 'tool')
    if (!call.flushed) {
      if (!call.argumentsKnown) {
        call.arguments = call.arguments || '{}'
        call.argumentsKnown = true
      }
      this.flushToolCall(call)
    }
    const failed = isError === true || (exitCode !== undefined && exitCode !== 0)
    const text = output ?? (call.progress !== '' ? call.progress : '')
    this.appendSettlementResult(call, {
      output: text,
      isError: failed,
      ...(failed ? { code: exitCode === undefined ? 'HARNESS_TOOL_ERROR' : `EXIT_${String(exitCode)}` } : {}),
    })
    const pending = [...this.tools.values()].some(entry => entry.flushed && !entry.resultSettled)
    if (!pending) this.closeStep()
  }

  /** Append one durable tool/result event for a call and mark it settled. */
  private appendSettlementResult(call: PendingToolCall, result: { output: string; isError: boolean; code?: string }): void {
    const id = brandString<ToolCallId>(call.callId)
    const message = createToolResultMessage({
      callId: id,
      content: [{ type: 'text', text: result.output }],
      isError: result.isError,
    })
    this.session.append('tool/result', {
      turn: this.turn,
      step: call.step,
      message,
      ...(result.isError
        ? { error: { name: 'HarnessToolError', code: result.code ?? 'HARNESS_TOOL_ERROR', reason: result.output } }
        : {}),
    }, { surfaceOp: 'append' })
    call.resultSettled = true
  }

  /** Append the current assistant message and settle its stream; resets per-message state. */
  private settleAssistantMessage(interrupted: boolean): void {
    if (this.openBlock !== undefined) this.closeOpenBlock()
    if (this.blocks.length === 0) {
      if (this.streamStarted) this.emitStreamEnd(undefined)
      this.resetMessageState()
      return
    }
    if (!this.streamStarted) this.ensureStreamStarted()
    const message: AssistantMessage = createAssistantMessage({
      content: this.blocks,
      source: { provider: this.provider, model: this.observedModel ?? this.modelLabel },
    })
    const usage = this.pendingUsage
    this.pendingUsage = undefined
    const committed = this.session.append('assistant/message', {
      turn: this.turn,
      step: this.step,
      message,
      stream: [...this.accumulator.snapshot()],
      ...(usage === undefined ? {} : { usage }),
      ...(interrupted ? { interrupted: true } : {}),
    }, { surfaceOp: 'append' })
    this.emitStreamEnd(Number(committed.seq))
    this.resetMessageState()
  }

  /** Record step usage and forward it onto an open stream when active. */
  private recordUsage(usage: TokenUsage, model: string | undefined): void {
    if (model !== undefined && model.trim() !== '') this.observedModel = model.trim()
    this.pendingUsage = mergeTokenUsage(this.pendingUsage, usage)
    if (this.streamStarted && !this.streamEnded) {
      this.emitChunk({ type: 'usage', usage })
    }
  }

  /** Persist a newly observed positive context window via `request/context`. */
  private recordContextWindow(contextWindow: number): void {
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return
    if (contextWindow === this.lastContextWindow) return
    this.lastContextWindow = contextWindow
    this.session.append('request/context', {
      provider: this.provider,
      model: this.observedModel ?? this.modelLabel,
      contextWindow,
    })
  }

  /** Commit trailing usage that arrived after the final assistant message settled. */
  private flushTrailingUsage(usage: TokenUsage): void {
    this.ensureStep()
    const accumulator = new AssistantStreamAccumulator()
    accumulator.push({ time: Date.now(), chunk: { type: 'usage', usage } })
    this.session.append('assistant/attempt', {
      turn: this.turn,
      step: this.step,
      stream: [...accumulator.snapshot()],
    })
  }

  /** Clear per-assistant-message streaming state. */
  private resetMessageState(): void {
    this.blocks = []
    this.openBlock = undefined
    this.nextBlockIndex = 0
    this.accumulator = new AssistantStreamAccumulator()
    this.streamStarted = false
    this.streamEnded = false
    this.attemptId = undefined
    this.chunkIndex = 0
  }

  /** Relay an approval request and answer with the exact native option id. */
  private handleApproval(event: ExternalApprovalEvent): void {
    const relay = this.relay
    if (relay === undefined) {
      event.respond(rejectOptionId(event.options))
      return
    }
    void relay.approve({
      toolName: event.toolName,
      ...(event.reason === undefined ? {} : { reason: event.reason }),
      options: event.options,
      ...(this.signal === undefined ? {} : { signal: this.signal }),
    }).then(
      (optionId) => { event.respond(optionId) },
      (_approvalError: unknown) => { event.respond(rejectOptionId(event.options)) },
    )
  }

  /** Relay a user-question request and answer with the structured batch. */
  private handleQuestion(event: ExternalQuestionEvent): void {
    const relay = this.relay
    if (relay === undefined) {
      event.respond({ answers: [] })
      return
    }
    void relay.ask({
      questions: event.questions,
      ...(this.signal === undefined ? {} : { signal: this.signal }),
    }).then(
      (answer) => { event.respond(answer) },
      (_questionError: unknown) => { event.respond({ answers: [] }) },
    )
  }
}
