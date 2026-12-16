/**
 * Shared adapter utilities: bounded CLI sessions through the managed subprocess
 * seam, cancellation bridging, model-default suppression, record narrowing, and
 * quota notice parsing.
 * @module
 */

import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { createProbeCli, type ProbeCli } from '@deepseek-ai/dsh-harness-registry'
import type { HarnessAdapterDependencies, HarnessOpenSessionOptions } from '../types.ts'

/** Deadline sent on long-running prompt RPCs; cancellation still ends them promptly. */
export const LONG_REQUEST_TIMEOUT_MS = MAX_TIMER_DELAY_MS

/** Grace milliseconds a runtime gets to honor a cancel request before its process is terminated. */
export const CANCEL_GRACE_MS = 500

/** Narrow an unknown value to a plain JSON record. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Human-readable message of any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Resolve a model selection to the value a CLI accepts, dropping `@default` and `default`
 * so the runtime keeps its configured model instead of receiving a literal placeholder.
 * @param model - selected model id.
 * @returns the model id to transmit, or undefined to omit model arguments.
 */
export function modelArgument(model: string | undefined): string | undefined {
  if (model === undefined) return undefined
  const trimmed = model.trim()
  if (trimmed === '' || trimmed === '@default' || trimmed.toLowerCase() === 'default') return undefined
  return trimmed
}

/**
 * Resolve the executable argv[0] for one open call: open override, then adapter override, then bare PATH name.
 * @param deps - adapter dependencies.
 * @param options - per-open options.
 * @param bareName - default bare executable name resolved on PATH.
 * @returns the argv[0] string to pass to the CLI helper.
 */
export function binaryProgram(
  deps: HarnessAdapterDependencies,
  options: HarnessOpenSessionOptions,
  bareName: string,
): string {
  return options.binaryPath ?? deps.binaryPath ?? bareName
}

/**
 * Merge configured and per-open environment layers; later layers win.
 * @param layers - environment maps from lowest to highest precedence.
 * @returns one explicit environment map.
 */
export function mergeEnvironment(
  ...layers: readonly (Readonly<Record<string, string>> | undefined)[]
): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const layer of layers) {
    if (layer === undefined) continue
    for (const [key, value] of Object.entries(layer)) merged[key] = value
  }
  return merged
}

/**
 * Build the per-session CLI helper over the managed subprocess runtime.
 * @param deps - adapter dependencies.
 * @param signal - session lifetime signal terminating the child and pending calls.
 * @returns the CLI helper owned by one opened runtime session.
 */
export function openAdapterCli(deps: HarnessAdapterDependencies, signal: AbortSignal): ProbeCli {
  return createProbeCli({
    subprocess: deps.subprocess,
    signal,
    timeoutMs: deps.requestTimeoutMs,
    homeDir: deps.homeDir,
    platform: deps.platform,
  })
}

/** Result of quota notice parsing. */
export interface QuotaNotice {
  /** Original text that matched the quota notice. */
  readonly message: string
  /** ISO reset timestamp when the notice carried a parseable countdown. */
  readonly resetsAt?: string
}

const QUOTA_PATTERN = /Individual quota reached/iu
const RESET_PATTERN = /Resets in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/u

/**
 * Recognize an external harness quota-exhausted notice, including its countdown.
 * @param text - error message or assistant notice text.
 * @param now - current epoch milliseconds used for countdown arithmetic.
 * @returns parsed notice facts, or undefined when the text is not a quota notice.
 */
export function detectQuotaExhaustion(text: string, now: number = Date.now()): QuotaNotice | undefined {
  if (!QUOTA_PATTERN.test(text)) return undefined
  const match = RESET_PATTERN.exec(text)
  if (match === null) return { message: text }
  const hours = Number(match[1] ?? 0)
  const minutes = Number(match[2] ?? 0)
  const seconds = Number(match[3] ?? 0)
  if (hours === 0 && minutes === 0 && seconds === 0) return { message: text }
  return { message: text, resetsAt: new Date(now + ((hours * 3600) + (minutes * 60) + seconds) * 1000).toISOString() }
}

/**
 * Bridge turn cancellation to a runtime's cooperative cancel request, escalating
 * to process termination when the runtime does not settle within the grace window.
 * Early cancellation before the runtime confirms prompt receipt is held until
 * {@link TurnAbortBridge.confirm} runs.
 */
/** Read a signal's abort state through a helper so callers keep re-checks after awaits. */
export function signalAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

/** Read a turn abort bridge's external abort state through a helper. */
export function turnAborted(bridge: TurnAbortBridge): boolean {
  return bridge.aborted
}

export interface TurnAbortBridge {
  /** Internal signal passed to the CLI helper; aborts only after the grace window or explicit disposal. */
  readonly signal: AbortSignal
  /** Whether the caller's turn signal was aborted. */
  readonly aborted: boolean
  /**
   * Install the runtime-specific cancel sender.
   * @param handler - sends the protocol cancel request.
   */
  setCancelHandler(handler: () => void): void
  /** Mark that the runtime confirmed prompt receipt; sends a held early cancel. */
  confirm(): void
  /** Release timers and the external abort listener. */
  dispose(): void
}

/**
 * Create a cancellation bridge for one turn.
 * @param external - turn cancellation signal owned by the agent loop.
 * @param graceMs - milliseconds to wait for cooperative cancel before aborting the process.
 * @returns the bridge controlling the CLI helper's lifetime signal.
 */
export function createTurnAbort(external: AbortSignal, graceMs: number = CANCEL_GRACE_MS): TurnAbortBridge {
  const controller = new AbortController()
  let cancelHandler: (() => void) | undefined
  let pending = false
  let confirmed = false
  let cancelRequested = false
  let timer: ReturnType<typeof setTimeout> | undefined
  if (external.aborted) {
    controller.abort(external.reason)
  }
  const fireCancel = (): void => {
    if (cancelRequested) return
    if (cancelHandler === undefined) return
    cancelRequested = true
    try {
      cancelHandler()
    } catch (_cancelSendError: unknown) {
      // The process may already be gone; termination remains the fallback.
    }
  }
  const onAbort = (): void => {
    pending = true
    if (confirmed) fireCancel()
    timer = setTimeout(() => {
      controller.abort(external.reason)
    }, graceMs)
    timer.unref()
  }
  if (!external.aborted) external.addEventListener('abort', onAbort, { once: true })
  return {
    signal: controller.signal,
    get aborted() { return external.aborted },
    setCancelHandler(handler) {
      cancelHandler = handler
      if (pending && confirmed) fireCancel()
    },
    confirm() {
      confirmed = true
      if (pending) fireCancel()
    },
    dispose() {
      external.removeEventListener('abort', onAbort)
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

/**
 * Extract plain text from a message-like content payload used by runtime protocols.
 * @param content - string, record, or array of content parts.
 * @returns joined text, or undefined when no text is present.
 */
export function textOfContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = content
      .map(item => textOfContent(item))
      .filter((item): item is string => item !== undefined && item.length > 0)
    return parts.length === 0 ? undefined : parts.join('')
  }
  const record = asRecord(content)
  if (record === undefined) return undefined
  if (typeof record.text === 'string') return record.text
  if (typeof record.content === 'string') return record.content
  if (record.content !== undefined) return textOfContent(record.content)
  return undefined
}

/**
 * Extract readable text from a tool result payload used by runtime protocols.
 * @param content - tool output value.
 * @returns readable text, or an empty string when none is present.
 */
export function toolOutputText(content: unknown): string {
  const text = textOfContent(content)
  return text ?? ''
}

/**
 * Convert an arbitrary input payload into a stable JSON argument string.
 * @param input - raw input value from a runtime.
 * @returns JSON text when the input is present; otherwise `{}`.
 */
export function inputArguments(input: unknown): string {
  if (input === undefined || input === null) return '{}'
  if (typeof input === 'string') return input
  try {
    return JSON.stringify(input)
  } catch (_serializationError: unknown) {
    return '{}'
  }
}
