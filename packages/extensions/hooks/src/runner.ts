/**
 * Hook matcher and cross-platform command runner. Commands spawn directly
 * without a shell, receive the JSON payload on stdin, capture bounded output,
 * and enforce timeout and abort cancellation.
 * @module @deepseek-ai/dsh-hooks/runner
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { HookDecisionOutput, HookDefinition, HookExecutionRecord, HookPayload } from './types.ts'

/** Exit code reserved for a deliberate hook block with a stderr/stdout reason. */
const BLOCKING_EXIT_CODE = 2

/** Delay before escalating a soft kill to SIGKILL. */
const KILL_GRACE_MS = 250

/** Options controlling one command hook execution. */
export interface RunCommandHookOptions {
  /** Working directory for the hook process; omission inherits the parent directory. */
  cwd?: string
  /** Default timeout in milliseconds when the hook defines none. */
  timeoutMs: number
  /** Maximum captured bytes per output stream. */
  maxOutputBytes: number
  /** Caller cancellation; abort kills the running hook process. */
  signal?: AbortSignal
}

/** Bounded byte collector that keeps draining the stream after its limit. */
class BoundedBuffer {
  private readonly chunks: Buffer[] = []
  private stored = 0

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    if (this.stored >= this.limit) return
    const remaining = this.limit - this.stored
    const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining)
    this.chunks.push(slice)
    this.stored += slice.length
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error: unknown) {
    void error
    return undefined
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function decisionFromObject(value: Record<string, unknown>): HookDecisionOutput | undefined {
  const output: HookDecisionOutput = {}
  const decision = value['decision']
  if (decision === 'allow' || decision === 'deny' || decision === 'block') output.decision = decision
  const reason = value['reason']
  if (typeof reason === 'string') output.reason = reason
  const feedback = value['feedback']
  if (typeof feedback === 'string') output.feedback = feedback
  const additionalContext = value['additionalContext']
  if (typeof additionalContext === 'string') output.additionalContext = additionalContext
  return Object.keys(output).length === 0 ? undefined : output
}

/**
 * Parse a structured decision from hook stdout, preferring the whole output
 * when it is one JSON object and otherwise the last valid JSON object line.
 * @param stdout - Captured hook stdout text.
 * @returns Recognized decision fields, or `undefined` when none are present.
 */
function parseDecisionOutput(stdout: string): HookDecisionOutput | undefined {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return undefined
  const whole = parseJsonObject(trimmed)
  if (whole !== undefined) {
    const decision = decisionFromObject(whole)
    if (decision !== undefined) return decision
  }
  let result: HookDecisionOutput | undefined
  for (const line of trimmed.split(/\r?\n/)) {
    const trimmedLine = line.trim()
    if (!trimmedLine.startsWith('{')) continue
    const object = parseJsonObject(trimmedLine)
    if (object === undefined) continue
    const decision = decisionFromObject(object)
    if (decision !== undefined) result = decision
  }
  return result
}

/**
 * Test a hook matcher against a target name. Absent, empty, and `'*'` match
 * everything; an exact name matches itself; other patterns compile as regular
 * expressions and malformed patterns are contained as non-matches.
 * @param matcher - Configured matcher pattern.
 * @param target - Tool name or other matcher subject.
 * @returns `true` when the matcher selects the target.
 */
export function matchesHook(matcher: string | undefined, target: string | undefined): boolean {
  if (matcher === undefined || matcher === '' || matcher === '*') return true
  if (target === undefined) return false
  if (matcher === target) return true
  try {
    return new RegExp(matcher).test(target)
  } catch (error: unknown) {
    void error
    return false
  }
}

/**
 * Execute one command hook and record its decision or failure. The hook always
 * resolves to an execution record; spawn errors, timeouts, aborts, and
 * unexpected exit codes never reject, and `failPolicy: 'closed'` turns them
 * into a deny decision.
 * @param hook - Hook definition naming the command, arguments, timeout, and failure policy.
 * @param payload - JSON payload written to the hook process's stdin.
 * @param options - Working directory, timeout default, output budget, and cancellation.
 * @returns The recorded execution outcome.
 */
export function runCommandHook(
  hook: HookDefinition,
  payload: HookPayload,
  options: RunCommandHookOptions,
): Promise<HookExecutionRecord> {
  const timeoutMs = hook.timeoutMs ?? options.timeoutMs
  const startedAt = performance.now()
  const timestamp = new Date().toISOString()
  const makeRecord = (fields: {
    ok: boolean
    exitCode: number | null
    decision?: HookDecisionOutput
    error?: string
  }): HookExecutionRecord => ({
    id: randomUUID(),
    hookId: hook.id,
    event: payload.event,
    ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
    ok: fields.ok,
    exitCode: fields.exitCode,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    ...(fields.decision === undefined ? {} : { decision: fields.decision }),
    ...(fields.error === undefined ? {} : { error: fields.error }),
    timestamp,
  })
  const failure = (message: string, exitCode: number | null = null): HookExecutionRecord => {
    const decision = (hook.failPolicy ?? 'open') === 'closed' ? { decision: 'deny' as const, reason: message } : undefined
    return makeRecord({
      ok: false,
      exitCode,
      error: message,
      ...(decision === undefined ? {} : { decision }),
    })
  }

  if (options.signal?.aborted === true) {
    return Promise.resolve(failure(`Hook "${hook.id}" was aborted`))
  }
  let input: string
  try {
    input = JSON.stringify(payload)
  } catch (error: unknown) {
    return Promise.resolve(failure(`Hook "${hook.id}" payload is not JSON-serializable: ${errorMessage(error)}`))
  }
  let child: ChildProcess
  try {
    child = spawn(hook.command, hook.args === undefined ? [] : [...hook.args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      windowsHide: true,
      shell: false,
    })
  } catch (error: unknown) {
    return Promise.resolve(failure(`Failed to start hook "${hook.id}": ${errorMessage(error)}`))
  }

  return new Promise<HookExecutionRecord>((resolve) => {
    const stdout = new BoundedBuffer(options.maxOutputBytes)
    const stderr = new BoundedBuffer(options.maxOutputBytes)
    let settled = false
    let terminating = false
    let timedOut = false
    let aborted = false
    let spawnError: Error | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined

    function cleanup(): void {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    function settle(record: HookExecutionRecord): void {
      if (settled) return
      settled = true
      cleanup()
      resolve(record)
    }

    function killProcess(): void {
      if (settled || terminating) return
      terminating = true
      try {
        child.kill()
      } catch (error: unknown) {
        // The process already exited; the close event settles the record.
        void error
      }
      killTimer = setTimeout(() => {
        if (settled) return
        try {
          child.kill('SIGKILL')
        } catch (error: unknown) {
          // The force-kill raced with process exit; the close event settles the record.
          void error
        }
      }, KILL_GRACE_MS)
    }

    function onAbort(): void {
      if (settled) return
      aborted = true
      killProcess()
    }

    function buildResult(code: number | null, exitSignal: NodeJS.Signals | null): HookExecutionRecord {
      if (spawnError !== undefined) return failure(`Failed to start hook "${hook.id}": ${spawnError.message}`)
      if (timedOut) return failure(`Hook "${hook.id}" timed out after the ${timeoutMs}ms timeout`)
      if (aborted) return failure(`Hook "${hook.id}" was aborted`)
      if (exitSignal !== null) return failure(`Hook "${hook.id}" terminated by signal ${exitSignal}`)
      const out = stdout.text()
      const err = stderr.text()
      if (code === BLOCKING_EXIT_CODE) {
        const parsed = parseDecisionOutput(out)
        const reason = parsed?.reason
          ?? parsed?.feedback
          ?? (err.trim() || (parsed === undefined ? out.trim() : '') || `Hook "${hook.id}" exited with code ${BLOCKING_EXIT_CODE}`)
        const decision: HookDecisionOutput = { ...(parsed ?? {}), decision: 'deny', reason }
        return makeRecord({ ok: true, exitCode: code, decision })
      }
      if (code === 0) {
        const parsed = parseDecisionOutput(out)
        return makeRecord({
          ok: true,
          exitCode: 0,
          ...(parsed === undefined ? {} : { decision: parsed }),
        })
      }
      const detail = err.trim() || out.trim()
      const message = detail.length > 0
        ? `Hook "${hook.id}" exited with code ${code ?? 'unknown'}: ${detail}`
        : `Hook "${hook.id}" exited with code ${code ?? 'unknown'}`
      return failure(message, code)
    }

    child.stdout?.on('data', (chunk: Buffer) => { stdout.push(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr.push(chunk) })
    child.stdin?.on('error', (error: Error) => {
      // A hook that exits before reading stdin closes the pipe; its exit status decides the outcome.
      void error
    })
    child.on('error', (error: Error) => {
      spawnError = error
      settle(failure(`Failed to start hook "${hook.id}": ${error.message}`))
    })
    child.on('close', (code: number | null, exitSignal: NodeJS.Signals | null) => {
      settle(buildResult(code, exitSignal))
    })

    if (options.signal !== undefined) {
      options.signal.addEventListener('abort', onAbort, { once: true })
    }
    timeoutTimer = setTimeout(() => {
      if (settled) return
      timedOut = true
      killProcess()
    }, timeoutMs)
    try {
      child.stdin?.end(input)
    } catch (error: unknown) {
      // The process exited before stdin was written; the close event settles the record.
      void error
    }
  })
}
