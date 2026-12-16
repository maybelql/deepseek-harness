import type { Context } from '@deepseek-ai/cordis'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { chatNode } from './common.ts'

/** Durable context-handoff record rendered as a Chat timeline banner. */
export interface HarnessHandoffData {
  readonly kind: 'harness-handoff'
  readonly seq: number
  readonly time: number
  readonly fromHarnessId: string
  readonly toHarnessId: string
  readonly coveredFromSeq: number
  readonly coveredThroughSeq: number
  readonly estimatedTokens: number
  readonly summaryDigest: string
  readonly changedFiles: readonly string[]
}

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Context handoff banner between two harnesses. */
    'harness-handoff': HarnessHandoffData
  }
}

function handoffState(event: {
  readonly seq: number
  readonly time: number
  readonly data: {
    readonly fromHarnessId: string
    readonly toHarnessId: string
    readonly coveredFromSeq: number
    readonly coveredThroughSeq: number
    readonly estimatedTokens: number
    readonly summaryDigest: string
    readonly changedFiles: readonly string[]
  }
}): HarnessHandoffData {
  return {
    kind: 'harness-handoff',
    seq: event.seq,
    time: event.time,
    fromHarnessId: event.data.fromHarnessId,
    toHarnessId: event.data.toHarnessId,
    coveredFromSeq: event.data.coveredFromSeq,
    coveredThroughSeq: event.data.coveredThroughSeq,
    estimatedTokens: event.data.estimatedTokens,
    summaryDigest: event.data.summaryDigest,
    changedFiles: [...event.data.changedFiles],
  }
}

/** Portable context handoff timeline banner Definition. */
export const harnessHandoffDefinition: ConversationNodeDefinition<HarnessHandoffData> = {
  kind: 'harness-handoff',
  target: 'chat',
  match: event => event.type === 'harness/context-handoff'
    ? { id: String(event.seq), role: 'start' }
    : null,
  start: (_context, match) => {
    if (match.event.type !== 'harness/context-handoff') {
      throw new Error('harness-handoff start requires harness/context-handoff')
    }
    return handoffState(match.event)
  },
  update: context => context.state,
  buildViewNode: (context) => {
    const state = context.state
    if (state === undefined) return null
    return chatNode(context, 'harness-handoff', state.seq, state, { groupTree: 'turn' })
  },
}

/**
 * Register the portable context handoff timeline contribution.
 * @param ctx - owning UI Conversation context.
 */
export function registerHarnessHandoffConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(harnessHandoffDefinition)
}
