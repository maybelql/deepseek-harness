/**
 * Mode B (multi-pane workbench) cross-session `@` routing: parses `@member`,
 * `@harness:<id>`, and `@all` mentions, resolves them to target sessions, and
 * delivers messages through `followup` or `steer`.
 */

import type { HarnessId } from '@deepseek-ai/dsh-harness-registry'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  CrossSessionRouteTarget,
  ParsedMention,
  ResolveRouteOptions,
  RouteAgentLike,
  RouteAgentLookup,
  RouteDeliveryMode,
  RouteDeliveryResult,
  RouteMember,
  RouteMentionRequest,
} from './types.ts'

/** Error thrown for invalid routing input or undeliverable targets. */
export class CrossSessionRoutingError extends Error {
  readonly code: string

  constructor(message: string, code = 'CROSS_SESSION_ROUTING_ERROR') {
    super(message)
    this.name = 'CrossSessionRoutingError'
    this.code = code
  }
}

/** Options accepted by the positional `routeMention` overload. */
export interface RouteMentionPositionalOptions extends ResolveRouteOptions {
  /** Message body to deliver; defaults to the original text. */
  readonly body?: string
}

/** Routing input accepted by `resolveRouteTargets`. */
export type RouteTargetInput = string | readonly (string | ParsedMention | CrossSessionRouteTarget)[]

const MEMBER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const HARNESS_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const MENTION_SCAN = /@([A-Za-z0-9][A-Za-z0-9._:-]*)/gu
const TRAILING_PUNCTUATION = /[.,;:!?]+$/u

function asHarnessId(value: string): HarnessId {
  return value as HarnessId
}

/**
 * Parse one `@` mention token.
 * @param token - token such as `@codex-api`, `@harness:codex`, or `@all`.
 * @returns the parsed mention, or undefined when the token is not a valid mention.
 */
export function parseMention(token: string): ParsedMention | undefined {
  const trimmed = token.trim()
  if (!trimmed.startsWith('@')) return undefined
  const cleaned = trimmed.slice(1).replace(TRAILING_PUNCTUATION, '')
  if (cleaned.length === 0 || cleaned.includes('@') || /\s/u.test(cleaned)) return undefined
  if (cleaned.toLowerCase() === 'all') return { token: '@all', kind: 'all', value: 'all' }
  const harnessMatch = /^harness:(.+)$/iu.exec(cleaned)
  if (harnessMatch !== null) {
    const id = harnessMatch[1]
    if (id === undefined || !HARNESS_ID.test(id)) return undefined
    return { token: `@harness:${id}`, kind: 'harness', value: id }
  }
  if (!MEMBER_NAME.test(cleaned)) return undefined
  return { token: `@${cleaned}`, kind: 'member', value: cleaned }
}

/**
 * Extract every `@` mention from a message body.
 * @param text - message text that may mention members, harnesses, or `@all`.
 * @returns unique parsed mentions in appearance order.
 */
export function parseMentions(text: string): ParsedMention[] {
  const mentions: ParsedMention[] = []
  const seen = new Set<string>()
  MENTION_SCAN.lastIndex = 0
  for (let match = MENTION_SCAN.exec(text); match !== null; match = MENTION_SCAN.exec(text)) {
    const preceding = match.index > 0 ? text[match.index - 1] : undefined
    if (preceding !== undefined && /[A-Za-z0-9._%+-]/u.test(preceding)) continue
    const raw = match[0]
    const parsed = parseMention(raw)
    if (parsed === undefined) continue
    const key = `${parsed.kind}:${parsed.value.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    mentions.push(parsed)
  }
  return mentions
}

/** Alias matching the `@`-mention naming used by callers. */
export const parseAtMentions = parseMentions

function mentionInputs(input: RouteTargetInput): Array<{ parsed: ParsedMention; delivery?: RouteDeliveryMode }> {
  if (typeof input === 'string') {
    return parseMentions(input).map(parsed => ({ parsed }))
  }
  const collected: Array<{ parsed: ParsedMention; delivery?: RouteDeliveryMode }> = []
  for (const item of input) {
    if (typeof item === 'string') {
      const parsed = parseMention(item)
      if (parsed !== undefined) {
        collected.push({ parsed })
        continue
      }
      for (const mention of parseMentions(item)) collected.push({ parsed: mention })
      continue
    }
    const delivery = 'delivery' in item ? item.delivery : undefined
    collected.push({
      parsed: { token: item.token, kind: item.kind, value: item.value },
      ...(delivery === undefined ? {} : { delivery }),
    })
  }
  return collected
}

function excludedSessionIds(options: ResolveRouteOptions): Set<string> {
  const excluded = new Set<string>()
  if (options.senderSessionId !== undefined) excluded.add(String(options.senderSessionId))
  if (options.excludeSessionId !== undefined) excluded.add(String(options.excludeSessionId))
  return excluded
}

function memberMatchesName(member: RouteMember, value: string): boolean {
  const wanted = value.toLowerCase()
  if (member.name.toLowerCase() === wanted) return true
  if (String(member.sessionId) === value) return true
  return member.role !== undefined && member.role.toLowerCase() === wanted
}

function memberMatchesHarness(member: RouteMember, value: string): boolean {
  return member.harnessId !== undefined && String(member.harnessId).toLowerCase() === value.toLowerCase()
}

function buildRouteTarget(
  parsed: ParsedMention,
  delivery: RouteDeliveryMode,
  member?: RouteMember,
): CrossSessionRouteTarget {
  const harness = member?.harnessId
    ?? (parsed.kind === 'harness' ? asHarnessId(parsed.value) : undefined)
  return {
    kind: parsed.kind,
    token: parsed.token,
    value: parsed.value,
    delivery,
    ...(member === undefined ? {} : { name: member.name, sessionId: member.sessionId }),
    ...(harness === undefined ? {} : { harnessId: harness }),
  }
}

/**
 * Resolve `@member`, `@harness:<id>`, and `@all` mentions to target sessions.
 * @param input - mention text, mention token, or list of tokens/targets.
 * @param members - members available for name and harness matching.
 * @param options - sender exclusion, delivery override, and strict matching switch.
 * @returns resolved targets in mention order, deduplicated by session.
 */
export function resolveRouteTargets(
  input: RouteTargetInput,
  members: readonly RouteMember[],
  options: ResolveRouteOptions = {},
): CrossSessionRouteTarget[] {
  const excluded = excludedSessionIds(options)
  const targets: CrossSessionRouteTarget[] = []
  const seen = new Set<string>()
  const pushTarget = (parsed: ParsedMention, delivery: RouteDeliveryMode, member?: RouteMember): void => {
    if (member !== undefined && excluded.has(String(member.sessionId))) return
    const key = member === undefined ? `${parsed.kind}:${parsed.value}` : String(member.sessionId)
    if (seen.has(key)) return
    seen.add(key)
    targets.push(buildRouteTarget(parsed, delivery, member))
  }
  for (const entry of mentionInputs(input)) {
    const { parsed } = entry
    const delivery = options.delivery ?? entry.delivery ?? 'followup'
    if (parsed.kind === 'all') {
      for (const member of members) pushTarget(parsed, delivery, member)
      continue
    }
    const matched = parsed.kind === 'harness'
      ? members.filter(member => memberMatchesHarness(member, parsed.value))
      : members.filter(member => memberMatchesName(member, parsed.value))
    if (matched.length === 0) {
      if (options.strict === true) {
        throw new CrossSessionRoutingError(
          `no member or harness matches mention "${parsed.token}"`,
          'MENTION_TARGET_NOT_FOUND',
        )
      }
      continue
    }
    for (const member of matched) pushTarget(parsed, delivery, member)
  }
  return targets
}

/** Alias for callers that resolve mentions by name. */
export const resolveMentions = resolveRouteTargets

function isAgentArray(value: RouteAgentLookup): value is readonly RouteAgentLike[] {
  return Array.isArray(value)
}

function isAgentMap(value: RouteAgentLookup): value is ReadonlyMap<SessionId, RouteAgentLike> {
  return value instanceof Map
}

function isAgentRegistry(
  value: RouteAgentLookup,
): value is { readonly get: (sessionId: SessionId) => RouteAgentLike | undefined } {
  return typeof value === 'object'
    && typeof (value as { readonly get?: unknown }).get === 'function'
}

function lookupAgent(agents: RouteAgentLookup, sessionId: SessionId): RouteAgentLike | undefined {
  if (isAgentArray(agents)) return agents.find(agent => agent.id === sessionId)
  if (isAgentMap(agents)) return agents.get(sessionId)
  if (isAgentRegistry(agents)) {
    const found = agents.get(sessionId)
    if (found !== undefined) return found
  }
  const record = agents as Readonly<Record<string, RouteAgentLike | undefined>>
  return record[String(sessionId)]
}

function createRouteMessage(text: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function deliverMessage(
  agent: RouteAgentLike,
  message: UserMessage,
  mode: RouteDeliveryMode,
  label: string,
): RouteDeliveryMode {
  if (mode === 'steer') {
    if (typeof agent.steer === 'function') {
      agent.steer(message)
      return 'steer'
    }
    if (typeof agent.send === 'function') {
      agent.send(message, 'next-step', true)
      return 'steer'
    }
    throw new CrossSessionRoutingError(`agent "${label}" does not support steer delivery`, 'ROUTE_DELIVERY_FAILED')
  }
  if (typeof agent.followup === 'function') {
    agent.followup(message)
    return 'followup'
  }
  if (typeof agent.send === 'function') {
    agent.send(message, 'next-turn', true)
    return 'followup'
  }
  throw new CrossSessionRoutingError(`agent "${label}" does not support followup delivery`, 'ROUTE_DELIVERY_FAILED')
}

/**
 * Deliver one message to every resolved target agent.
 * @param targets - targets produced by `resolveRouteTargets` or supplied by a caller.
 * @param agents - live agents keyed by session id.
 * @param content - message text or a prepared UserMessage.
 * @param options - delivery override and strict switch for missing agents.
 * @returns one delivery result per target that accepted the message.
 */
export function deliverRouteTargets(
  targets: readonly CrossSessionRouteTarget[],
  agents: RouteAgentLookup,
  content: string | UserMessage,
  options: ResolveRouteOptions = {},
): RouteDeliveryResult[] {
  const results: RouteDeliveryResult[] = []
  for (const target of targets) {
    if (target.sessionId === undefined) {
      if (options.strict === true) {
        throw new CrossSessionRoutingError(`route target "${target.token}" is unresolved`, 'ROUTE_TARGET_NOT_FOUND')
      }
      continue
    }
    const agent = lookupAgent(agents, target.sessionId)
    if (agent === undefined) {
      if (options.strict === false) continue
      throw new CrossSessionRoutingError(
        `no live agent for session "${String(target.sessionId)}"`,
        'ROUTE_TARGET_NOT_FOUND',
      )
    }
    const mode = options.delivery ?? target.delivery
    const message = typeof content === 'string' ? createRouteMessage(content) : content
    const delivered = deliverMessage(agent, message, mode, String(target.sessionId))
    results.push({
      target,
      sessionId: target.sessionId,
      mode: delivered,
      messageId: message.id,
    })
  }
  return results
}

/**
 * Parse mentions in a message, resolve them to member agents, and deliver the
 * message through `followup` or `steer`.
 * @param request - mention text, roster members, agents, and delivery options.
 * @returns delivery results for each resolved target.
 */
export function routeMention(request: RouteMentionRequest): RouteDeliveryResult[]
export function routeMention(
  text: string,
  members: readonly RouteMember[],
  agents: RouteAgentLookup,
  options?: RouteMentionPositionalOptions,
): RouteDeliveryResult[]
export function routeMention(
  input: RouteMentionRequest | string,
  membersArg?: readonly RouteMember[],
  agentsArg?: RouteAgentLookup,
  optionsArg: RouteMentionPositionalOptions = {},
): RouteDeliveryResult[] {
  if (typeof input === 'string') {
    if (agentsArg === undefined) {
      throw new CrossSessionRoutingError('routeMention requires an agent lookup', 'ROUTE_DELIVERY_FAILED')
    }
    const targets = resolveRouteTargets(input, membersArg ?? [], optionsArg)
    const body = optionsArg.body ?? input
    return deliverRouteTargets(targets, agentsArg, body, optionsArg)
  }
  const resolveOptions: ResolveRouteOptions = {
    ...(input.senderSessionId === undefined ? {} : { senderSessionId: input.senderSessionId }),
    ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
    ...(input.strict === undefined ? {} : { strict: input.strict }),
  }
  const targets = resolveRouteTargets(input.text, input.members, resolveOptions)
  const body = input.body ?? input.text
  return deliverRouteTargets(targets, input.agents, body, resolveOptions)
}
