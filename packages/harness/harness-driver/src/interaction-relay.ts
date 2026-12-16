/**
 * Interaction relay: routes external harness approval and user-question requests
 * through the host `approval` and `userQuestions` services while preserving the
 * harness-native `optionId` on approval replies.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {
  HarnessApprovalOption, HarnessQuestion, HarnessQuestionAnswer,
} from './types.ts'

/** Wire-safe approval or question event ids. */
export interface HarnessApprovalQuery {
  /** Tool the runtime wants to use. */
  readonly toolName: string
  /** Optional runtime-supplied reason or command summary. */
  readonly reason?: string
  /** Tool call already streamed for this request, when the runtime names one. */
  readonly callId?: string
  /** Native options offered by the runtime. */
  readonly options: readonly HarnessApprovalOption[]
  /** Cancellation of the pending ask. */
  readonly signal?: AbortSignal
}

/** Wire-safe question query. */
export interface HarnessQuestionQuery {
  /** Questions to present. */
  readonly questions: readonly HarnessQuestion[]
  /** Cancellation of the pending ask. */
  readonly signal?: AbortSignal
}

/** Constructor options of {@link HarnessInteractionRelay}. */
export interface HarnessInteractionRelayOptions {
  /** Host context providing the optional `approval` and `userQuestions` services. */
  readonly ctx: Context
  /** Agent the turn runs for; scopes UI cards and approval audit events. */
  readonly agent: Agent
  /** Turn cancellation signal. */
  readonly signal?: AbortSignal
}

/** Choose the native option id matching one approval outcome without rewriting native ids. */
function selectApprovalOption(options: readonly HarnessApprovalOption[], outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'): string {
  if (options.length === 0) return outcome === 'allowed-once' ? 'allow' : 'reject'
  const label = (option: HarnessApprovalOption): string =>
    `${option.optionId} ${option.label} ${option.kind ?? ''}`.toLowerCase()
  if (outcome === 'allowed-once') {
    const once = options.find(option =>
      /(allow[_-]?once|accept[_-]?once|approve)/u.test(label(option)) && !/(always|session)/u.test(label(option)))
    const allow = options.find(option =>
      /(allow|accept|approve)/u.test(label(option)) && !/(always|session)/u.test(label(option)))
    const anyAllow = options.find(option => /(allow|accept|approve)/u.test(label(option)))
    const chosen = once ?? allow ?? anyAllow ?? options[0]
    return (chosen as HarnessApprovalOption).optionId
  }
  const reject = options.find(option => /(reject|deny|decline)/u.test(label(option)))
  const cancel = options.find(option => /(cancel)/u.test(label(option)))
  const chosen = outcome === 'cancelled'
    ? (cancel ?? reject ?? options.at(-1))
    : (reject ?? cancel ?? options.at(-1))
  return (chosen as HarnessApprovalOption).optionId
}

/** Relay external runtime interactions through the host interaction seams. */
export class HarnessInteractionRelay {
  /** @param options - host context, calling agent, and turn signal. */
  constructor(private readonly options: HarnessInteractionRelayOptions) {}

  /**
   * Ask the host approval seam for one decision and translate it into the native option id.
   * Missing or failing approval services fail closed to the runtime's reject option.
   * @param query - tool identity, reason, native options, and cancellation.
   * @returns the exact native `optionId` to return to the runtime.
   */
  async approve(query: HarnessApprovalQuery): Promise<string> {
    const { ctx, agent } = this.options
    const signal = query.signal ?? this.options.signal
    const rejected = selectApprovalOption(query.options, 'rejected')
    if (signal?.aborted === true) return selectApprovalOption(query.options, 'cancelled')
    const approval = ctx.get('approval')
    if (approval === undefined) return rejected
    try {
      const outcome = await approval.request({
        agent,
        toolName: query.toolName,
        ...(query.callId === undefined ? {} : { callId: brandString<ToolCallId>(query.callId) }),
        ...(query.reason === undefined ? {} : { reason: query.reason }),
        ...(signal === undefined ? {} : { signal }),
      })
      return selectApprovalOption(query.options, outcome)
    } catch (_approvalFailure: unknown) {
      return rejected
    }
  }

  /**
   * Ask the host user-questions seam for structured answers.
   * @param query - normalized questions and cancellation.
   * @returns the user's answer batch in the relay's wire-safe shape.
   * @throws when no user-questions service is mounted or the answerer fails.
   */
  async ask(query: HarnessQuestionQuery): Promise<HarnessQuestionAnswer> {
    const service = this.options.ctx.get('userQuestions')
    if (service === undefined) {
      throw new Error('No user-questions service is available to answer an external harness question')
    }
    const signal = query.signal ?? this.options.signal
    const questions = query.questions.map(question => ({
      id: question.id,
      question: question.question,
      ...(question.header === undefined ? {} : { header: question.header }),
      ...(question.detail === undefined ? {} : { detail: question.detail }),
      ...(question.options === undefined
        ? {}
        : {
          options: question.options.map(option => ({
            label: option.label,
            ...(option.description === undefined ? {} : { description: option.description }),
          })),
        }),
      ...(question.multiSelect === true ? { multiSelect: true } : {}),
    }))
    const answer = await service.ask({
      agent: this.options.agent,
      questions,
      ...(signal === undefined ? {} : { signal }),
    })
    return {
      answers: answer.answers.map(item => ({
        id: item.id,
        selected: [...item.selected],
        ...(item.custom === undefined ? {} : { custom: item.custom }),
      })),
    }
  }
}
