/**
 * The CLI helpers of one probe call: bounded one-shot runs and newline-delimited JSON sessions over a harness
 * CLI's stdio, built on the managed subprocess seam. Probes never touch the runtime directly; the registry
 * releases everything a probe call started when the call ends, so a forgotten session never outlives its probe.
 * @module
 */

import { isAbsolute } from 'node:path'
import { addAbortSignal, type Readable, type Writable } from 'node:stream'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { MAX_TIMER_DELAY_MS, clampTimeout, deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { spawnableArgv } from './npm-shim.ts'
import type {
  HarnessCliExit, HarnessCliInbound, HarnessCliResult, HarnessCliRunOptions, HarnessCliSession,
  HarnessCliSessionOptions, HarnessProbeEnvironment,
} from './types.ts'

/** Head of stdout one run keeps, in UTF-8 bytes. */
const STDOUT_HEAD_BYTES = 1_048_576
/** Tail of stderr one run keeps, in UTF-8 bytes. */
const STDERR_TAIL_BYTES = 16_384
/** Bounded diagnostics tail of one session, in UTF-8 bytes. */
const DIAGNOSTICS_TAIL_BYTES = 16_384
/** Length in bytes beyond which one protocol line with no newline ends a session. */
const MAX_LINE_BYTES = 16_777_216
/** Grace in milliseconds the runtime gives a terminated run before escalating. */
const TERMINATE_GRACE_MS = 2_000
/** Time in milliseconds the pipes are still read after the process exit, for a descendant that inherited them. */
const DRAIN_AFTER_EXIT_MS = 2_000
/** Time in milliseconds stdin may stay closed before a session's process is terminated. */
const CLOSE_GRACE_MS = 2_000
/** Capability-owned deadline code stamped onto the timeout reason of a run. */
const TIMEOUT_CODE = 'HARNESS_CLI_TIMEOUT'

/** Why a CLI call failed; callers branch on `kind`. */
export type HarnessCliErrorKind = 'timeout' | 'output' | 'exited' | 'closed' | 'protocol'

/** `ErrorOptions` plus the bounded diagnostic tail. */
export interface HarnessCliErrorOptions extends ErrorOptions {
  /** The bounded non-protocol output when the process is the cause. */
  readonly detail?: string
}

/** A failed CLI run or session; `detail` carries the bounded non-protocol output when the process is the cause. */
export class HarnessCliError extends Error {
  override readonly name = 'HarnessCliError'
  /** The bounded non-protocol output when the process is the cause. */
  readonly detail?: string

  /**
   * @param kind - the failure class callers branch on.
   * @param message - what failed and the safe next step.
   * @param options - standard `cause` chaining plus the bounded diagnostic tail.
   */
  constructor(readonly kind: HarnessCliErrorKind, message: string, options?: HarnessCliErrorOptions) {
    super(message, options)
    if (options?.detail !== undefined) this.detail = options.detail
  }
}

/** The peer answered a request with a JSON-RPC error object. */
export class HarnessCliRpcError extends Error {
  override readonly name = 'HarnessCliRpcError'

  /**
   * @param code - the peer's error code.
   * @param message - the peer's error message.
   * @param data - the peer's error payload, when present.
   */
  constructor(readonly code: number | string, message: string, readonly data?: unknown) {
    super(message)
  }
}

/** Human-readable message of any thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The longest suffix of `text` that fits in `maxBytes` UTF-8 bytes, cut at a character boundary.
 * @param text - decoded text, which holds no partial character.
 * @param maxBytes - the byte limit, at least 4 so a whole character always fits.
 * @returns `text` itself when it fits.
 */
function utf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let start = bytes.length - maxBytes
  // UTF-8 continuation bytes are 0b10xxxxxx; the first other byte starts a character.
  while ((bytes.readUInt8(start) & 0xc0) === 0x80) start++
  return bytes.toString('utf8', start)
}

/**
 * The stream one piped spawn provides: every spawn spec in this module requests each stream it needs as `'pipe'`,
 * and the seam yields each piped stream on the handle.
 * @param stream - the handle's stream slot.
 * @returns the piped stream.
 */
function piped<T>(stream: T | undefined): T {
  return stream as T
}

/** The program a rewritten argv names at its head; `spawnableArgv` names a program at its head in every branch. */
function programOf(rewritten: readonly string[]): string {
  return rewritten[0] as string
}

/** The bounded text one pipe yielded, plus whether bytes were dropped. */
interface StreamText {
  text: string
  overflowed: boolean
}

/**
 * Drain one piped output stream until it ends, errors, or `cut` aborts, keeping its head up to `maxBytes` UTF-8
 * bytes or, for a tail, its last `maxBytes`. A stream error ends the read with the output collected so far: the
 * process outcome, not the pipe, decides the caller's result.
 * @param stream - the piped stream.
 * @param keep - which side of the stream the cap keeps.
 * @param maxBytes - the cap in UTF-8 bytes.
 * @param cut - aborts the read; the drain timer cuts a descendant that holds the pipe open.
 * @returns the bounded text and whether bytes were dropped.
 */
function readStream(stream: Readable, keep: 'head' | 'tail', maxBytes: number, cut: AbortSignal): Promise<StreamText> {
  const result: StreamText = { text: '', overflowed: false }
  let headBytes = 0
  addAbortSignal(cut, stream)
  stream.setEncoding('utf8')
  return new Promise((resolve) => {
    const finish = (): void => { resolve(result) }
    stream.on('data', (chunk: string) => {
      if (keep === 'tail') {
        result.text = utf8Tail(result.text + chunk, maxBytes)
      } else if (!result.overflowed) {
        headBytes += Buffer.byteLength(chunk)
        if (headBytes > maxBytes) result.overflowed = true
        else result.text += chunk
      }
    })
    stream.once('end', finish)
    stream.once('close', finish)
    stream.once('error', finish)
  })
}

/**
 * Decode one piped protocol stream and hand over every line: chunks split at `\n`, and an unterminated rest longer
 * than `maxLineBytes` bytes ends the session through `onOverlong` instead of growing without bound.
 * @param stream - the child's stdout.
 * @param maxLineBytes - the line length bound in bytes.
 * @param onLine - receives each complete line, without its terminator.
 * @param onOverlong - runs once when an unterminated line outgrows the bound.
 * @param cut - aborts the read once the session ended.
 * @returns resolves when the stream ends, errors, or `cut` aborts.
 */
function pumpLines(
  stream: Readable,
  maxLineBytes: number,
  onLine: (line: string) => void,
  onOverlong: () => void,
  cut: AbortSignal,
): Promise<void> {
  addAbortSignal(cut, stream)
  stream.setEncoding('utf8')
  return new Promise((resolve) => {
    let rest = ''
    let restBytes = 0
    const finish = (): void => { resolve() }
    stream.on('data', (chunk: string) => {
      rest += chunk
      restBytes += Buffer.byteLength(chunk)
      let index = rest.indexOf('\n')
      while (index !== -1) {
        const finished = rest.slice(0, index)
        const finishedBytes = Buffer.byteLength(finished)
        restBytes -= finishedBytes + 1
        if (finishedBytes > maxLineBytes) {
          onOverlong()
          stream.destroy()
          return
        }
        onLine(finished)
        rest = rest.slice(index + 1)
        index = rest.indexOf('\n')
      }
      if (restBytes > maxLineBytes) {
        onOverlong()
        stream.destroy()
      }
    })
    stream.once('end', finish)
    stream.once('close', finish)
    stream.once('error', finish)
  })
}

/**
 * Drain one piped diagnostics stream into `append` as its bytes arrive, until it ends, errors, or `cut` aborts.
 * @param stream - the child's stderr.
 * @param cut - aborts the read once the session ended.
 * @param append - receives each decoded chunk.
 * @returns resolves when the stream ends, errors, or `cut` aborts.
 */
function pumpText(stream: Readable, cut: AbortSignal, append: (text: string) => void): Promise<void> {
  addAbortSignal(cut, stream)
  stream.setEncoding('utf8')
  return new Promise((resolve) => {
    const finish = (): void => { resolve() }
    stream.on('data', (chunk: string) => { append(chunk) })
    stream.once('end', finish)
    stream.once('close', finish)
    stream.once('error', finish)
  })
}

/**
 * Wait for `settled` at most `ms` milliseconds, clearing the bound's timer whichever arm wins.
 * @param settled - the promise whose completion is awaited.
 * @param ms - the bound in milliseconds.
 * @returns resolves when `settled` settles or the bound elapses.
 */
async function bounded(settled: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms) })
  await Promise.race([settled, bound])
  clearTimeout(timer)
}

/** Seams the CLI helpers run on; the registry builds one set per probe call. */
export interface ProbeCliSeams {
  readonly subprocess: SubprocessRuntime
  /** Aborts everything the helpers started. */
  readonly signal: AbortSignal
  /** Default deadline in milliseconds for one command or one request. */
  readonly timeoutMs: number
  /** Default working directory. */
  readonly homeDir: string
  readonly platform: NodeJS.Platform
}

/** The CLI helpers of one probe call plus the release that ends everything they started. */
export interface ProbeCli {
  /**
   * Run one CLI command to exit; a nonzero exit is the caller's to interpret.
   * @param argv - the program and its arguments; `argv[0]` is an absolute path or a bare PATH name.
   * @param options - the working directory, environment entries, and deadline choices.
   * @returns the exit facts and the bounded output.
   */
  readonly run: HarnessProbeEnvironment['run']
  /**
   * Open a newline-delimited JSON session over one CLI's stdio.
   * @param argv - the program and its arguments; `argv[0]` as for `run`.
   * @param options - the working directory, environment entries, framing, and close grace.
   * @returns the session's protocol face.
   */
  readonly openSession: HarnessProbeEnvironment['openSession']
  /**
   * Refuse new calls and close every session still open.
   * @returns resolves once their processes are gone.
   */
  release(): Promise<void>
}

/** One pending JSON-RPC request awaiting its response frame. */
interface PendingRequest {
  readonly method: string
  readonly resolve: (result: unknown) => void
  readonly reject: (error: unknown) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * One running CLI stdio server speaking one JSON object per line, over one managed subprocess. Responses settle
 * pending requests; notifications and peer requests reach their listeners; anything unparsable lands in a bounded
 * diagnostics tail. The environment's abort signal terminates the process; a single request's deadline never does.
 */
class CliSession implements HarnessCliSession {
  private readonly pending = new Map<number, PendingRequest>()
  private readonly frames = new Set<(frame: unknown) => void>()
  private readonly notifications = new Set<(notification: HarnessCliInbound) => void>()
  private requestHandler: ((request: HarnessCliInbound) => unknown) | undefined
  private nextId = 1
  private open = true
  private diagnosticTail = ''
  private closePromise: Promise<void> | undefined
  private readonly stdin: Writable
  private readonly jsonrpcField: { readonly jsonrpc: string } | Record<string, never>
  private readonly exitedResolve: (exit: HarnessCliExit) => void
  /** Resolves once the process has ended and its pipes are drained; never rejects. */
  readonly exited: Promise<HarnessCliExit>
  private readonly cut = new AbortController()
  private readonly piped: Promise<void[]>
  private readonly onAbort = (): void => {
    this.open = false
    this.settlePending(() => this.seams.signal.reason)
  }

  /**
   * @param seams - the seams this session runs on; their signal terminates the process.
   * @param handle - the spawned CLI's handle.
   * @param commandLine - the command, named in errors and messages.
   * @param jsonrpc - whether outbound frames carry `"jsonrpc":"2.0"`.
   * @param closeGraceMs - how long stdin may stay closed before the process is terminated.
   * @param onEnded - runs once when the session ended, so the owner can forget it.
   */
  constructor(
    private readonly seams: ProbeCliSeams,
    private readonly handle: SubprocessHandle,
    private readonly commandLine: string,
    jsonrpc: boolean,
    private readonly closeGraceMs: number,
    private readonly onEnded: (session: CliSession) => void,
  ) {
    this.stdin = piped(handle.stdin)
    this.jsonrpcField = jsonrpc ? { jsonrpc: '2.0' } : {}
    const exited = Promise.withResolvers<HarnessCliExit>()
    this.exited = exited.promise
    this.exitedResolve = exited.resolve
    this.piped = Promise.all([
      pumpLines(
        piped(handle.stdout), MAX_LINE_BYTES,
        (line) => { this.handleLine(line) },
        () => { this.endByProtocol() },
        this.cut.signal,
      ),
      pumpText(piped(handle.stderr), this.cut.signal, (text) => { this.appendDiagnostic(text) }),
    ])
    // A write to the dead child's stdin reports here instead of becoming an unhandled stream error.
    this.stdin.on('error', (error) => { this.appendDiagnostic(`${messageOf(error)}\n`) })
    handle.done.then(
      (outcome) => { void this.endSession(outcome.exitCode, outcome.signal) },
      (error: unknown) => {
        this.appendDiagnostic(`${messageOf(error)}\n`)
        void this.endSession(null, null)
      },
    )
    this.seams.signal.addEventListener('abort', this.onAbort, { once: true })
  }

  /**
   * Send one JSON-RPC request and await its `result`.
   * @param method - the method name.
   * @param params - the params field; omitted from the frame when `undefined`.
   * @param options - a per-request deadline, defaulting to the environment's `timeoutMs`.
   * @returns the response's `result`.
   * @throws HarnessCliRpcError for an error response; HarnessCliError `timeout`, `closed` (this side ended the
   *   session), or `exited` (the process ended first); the environment's abort reason when the probe call was
   *   cancelled.
   */
  request<T = unknown>(method: string, params?: unknown, options?: { readonly timeoutMs?: number }): Promise<T> {
    if (!this.open) {
      return Promise.reject(new HarnessCliError('closed', `${this.commandLine} closed before answering ${method}`))
    }
    const timeoutMs = clampTimeout(options?.timeoutMs, this.seams.timeoutMs, MAX_TIMER_DELAY_MS, 'timeoutMs')
    const id = this.nextId
    this.nextId += 1
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        // The request is forgotten here, so its late answer falls through dispatch as an unknown id.
        this.pending.delete(id)
        reject(new HarnessCliError('timeout', `${method} timed out after ${String(timeoutMs)}ms`, { detail: this.diagnosticTail }))
      }, timeoutMs)
      this.pending.set(id, { method, resolve, reject, timer })
      this.sendFrame({ ...this.jsonrpcField, id, method, ...(params === undefined ? {} : { params }) })
    }) as Promise<T>
  }

  /**
   * Send one JSON-RPC notification; no response is expected.
   * @param method - the method name.
   * @param params - the params field; omitted from the frame when `undefined`.
   */
  notify(method: string, params?: unknown): void {
    if (!this.open) return
    this.sendFrame({ ...this.jsonrpcField, method, ...(params === undefined ? {} : { params }) })
  }

  /**
   * Send one pre-built JSON object as a single line, for protocols other than JSON-RPC 2.0.
   * @param frame - the object to write as one line.
   */
  write(frame: object): void {
    if (!this.open) return
    this.sendFrame(frame)
  }

  /**
   * Observe every parsed JSON line before the JSON-RPC dispatch.
   * @param listener - receives each parsed object frame.
   * @returns a disposer removing the listener.
   */
  onFrame(listener: (frame: unknown) => void): () => void {
    this.frames.add(listener)
    return () => {
      this.frames.delete(listener)
    }
  }

  /**
   * Observe inbound notifications.
   * @param listener - receives each notification.
   * @returns a disposer removing the listener.
   */
  onNotification(listener: (notification: HarnessCliInbound) => void): () => void {
    this.notifications.add(listener)
    return () => {
      this.notifications.delete(listener)
    }
  }

  /**
   * Install the handler for requests the peer sends.
   * @param handler - returns (or resolves to) the result; a thrown `HarnessCliRpcError` becomes its error response
   *   and any other throw becomes code `-32000`. `undefined` removes the handler, so the peer receives `-32601`.
   * @returns a disposer restoring the handler that was active before this call.
   */
  onRequest(handler: ((request: HarnessCliInbound) => unknown) | undefined): () => void {
    const previous = this.requestHandler
    this.requestHandler = handler
    return () => {
      this.requestHandler = previous
    }
  }

  /**
   * End stdin, give the process `closeGraceMs` to exit, then terminate it.
   * @returns resolves once the process is gone and its pipes are drained; idempotent.
   */
  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    this.open = false
    this.settlePending(method => new HarnessCliError('closed', `${this.commandLine} closed before answering ${method}`))
    this.closePromise = (async () => {
      this.stdin.end()
      await bounded(this.exited, this.closeGraceMs)
      this.handle.terminate()
      await this.exited
      await this.handle.waitForExit()
    })()
    return this.closePromise
  }

  /**
   * Write one frame as one line; a write to the dead child's stdin lands in diagnostics instead of throwing.
   * @param frame - the object to write as one line.
   */
  private sendFrame(frame: object): void {
    this.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  /**
   * Append one diagnostic fragment, keeping the last `DIAGNOSTICS_TAIL_BYTES` UTF-8 bytes.
   * @param text - the fragment to append.
   */
  private appendDiagnostic(text: string): void {
    this.diagnosticTail = utf8Tail(this.diagnosticTail + text, DIAGNOSTICS_TAIL_BYTES)
  }

  /**
   * Run one listener set, keeping a throw from breaking the session.
   * @param listeners - the listeners to run.
   * @param value - the value each listener observes.
   */
  private safeEmit<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
    for (const listener of listeners) {
      try {
        listener(value)
      } catch (error) {
        this.appendDiagnostic(`${messageOf(error)}\n`)
      }
    }
  }

  /**
   * Parse one decoded line: a trailing `\r` is trimmed and an empty line skipped; a line that is not a JSON object
   * lands in diagnostics, everything else goes to the frame listeners and the dispatch.
   * @param rawLine - one complete line without its `\n`.
   */
  private handleLine(rawLine: string): void {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') return
    let frame: unknown
    try {
      frame = JSON.parse(line) as unknown
    } catch {
      this.appendDiagnostic(`${line}\n`)
      return
    }
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
      this.appendDiagnostic(`${line}\n`)
      return
    }
    const record = frame as Record<string, unknown>
    this.safeEmit(this.frames, record)
    this.dispatchFrame(record)
  }

  /**
   * Route one parsed object: a frame with no string method is a response (or a foreign object), a method without
   * an id a notification, and a method with an id a request from the peer; anything else is ignored.
   * @param frame - the parsed frame.
   */
  private dispatchFrame(frame: Record<string, unknown>): void {
    const method = frame.method
    if (typeof method !== 'string') {
      const id = frame.id
      if (typeof id !== 'number') return
      const pending = this.pending.get(id)
      // A response whose request timed out already, or an id this side never sent, is ignored.
      if (pending === undefined) return
      this.pending.delete(id)
      clearTimeout(pending.timer)
      const peerError = frame.error as { code: number | string; message: unknown; data?: unknown } | undefined
      if (peerError !== undefined) {
        pending.reject(new HarnessCliRpcError(peerError.code, String(peerError.message), peerError.data))
      } else {
        pending.resolve(frame.result)
      }
      return
    }
    const id = frame.id
    if (id === undefined) {
      this.safeEmit(this.notifications, { method, params: frame.params })
      return
    }
    // Answered on the microtask queue so one slow handler cannot stall the pump.
    void this.answer(method, id as number | string, frame.params)
  }

  /**
   * Answer one peer request with the handler's result, or the mapped error when it throws or none is installed.
   * @param method - the method the peer named.
   * @param id - the id the peer expects the answer under.
   * @param params - the request's params.
   */
  private async answer(method: string, id: number | string, params: unknown): Promise<void> {
    const handler = this.requestHandler
    if (handler === undefined) {
      this.sendFrame({ ...this.jsonrpcField, id, error: { code: -32601, message: `Method not found: ${method}` } })
      return
    }
    try {
      const result = await handler({ method, params, id })
      // JSON has no undefined; the protocol's answer for a void result is null.
      this.sendFrame({ ...this.jsonrpcField, id, result: result === undefined ? null : result })
    } catch (error) {
      if (error instanceof HarnessCliRpcError) {
        this.sendFrame({
          ...this.jsonrpcField,
          id,
          error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) },
        })
      } else {
        this.sendFrame({ ...this.jsonrpcField, id, error: { code: -32000, message: messageOf(error) } })
      }
    }
  }

  /**
   * Forget every pending request and reject it with the error its method builds.
   * @param build - maps a pending request's method to its rejection value.
   */
  private settlePending(build: (method: string) => unknown): void {
    const requests = [...this.pending.values()]
    this.pending.clear()
    for (const request of requests) {
      clearTimeout(request.timer)
      request.reject(build(request.method))
    }
  }

  /** End the session because the peer wrote a line no protocol can carry: pending requests fail and the process is terminated. */
  private endByProtocol(): void {
    this.open = false
    this.settlePending(
      method => new HarnessCliError('protocol', `${this.commandLine} wrote a line longer than ${MAX_LINE_BYTES} bytes; ${method} will not be answered`),
    )
    this.handle.terminate()
  }

  /**
   * Observe the process end: drain the pipes for a descendant that may hold them, fail the requests the process
   * left unanswered, settle `exited`, and detach from the environment's signal and the owner's set.
   * @param exitCode - the exit facts the runtime reported; null for a failure that ended the process.
   * @param signal - the terminating signal, or null.
   */
  private async endSession(exitCode: number | null, signal: string | null): Promise<void> {
    this.seams.signal.removeEventListener('abort', this.onAbort)
    this.open = false
    await bounded(this.piped, DRAIN_AFTER_EXIT_MS)
    this.cut.abort()
    await this.piped
    this.settlePending(
      method => new HarnessCliError(
        'exited',
        `${this.commandLine} exited before answering ${method} (exit code ${String(exitCode)})`,
        { detail: this.diagnosticTail },
      ),
    )
    this.exitedResolve({ exitCode, signal, diagnostics: this.diagnosticTail })
    this.onEnded(this)
  }
}

/** The CLI helpers of one probe call: released once, sessions tracked until their processes end. */
class ProbeCliImpl {
  private readonly sessions = new Set<CliSession>()
  private released = false

  /**
   * @param seams - the seams the helpers run on.
   */
  constructor(private readonly seams: ProbeCliSeams) {}

  /**
   * Run one CLI command to exit; a nonzero exit resolves, whatever the code.
   * @param argv - the program and its arguments; `argv[0]` is an absolute path or a bare PATH name.
   * @param options - the working directory, environment entries, and deadline choices.
   * @returns the exit facts and the bounded output: stdout keeps its first MiB, stderr its last 16 KiB.
   * @throws HarnessCliError `closed` after release; `protocol` when argv names no program; `timeout` when the
   *   deadline elapses; `output` when stdout overflows; the environment's abort reason when the probe call was
   *   cancelled; the subprocess seam's error when lookup or spawn fails.
   */
  async run(argv: readonly string[], options?: HarnessCliRunOptions): Promise<HarnessCliResult> {
    const named = this.programNamed(argv)
    const timeoutMs = clampTimeout(options?.timeoutMs, this.seams.timeoutMs, MAX_TIMER_DELAY_MS, 'timeoutMs')
    using limit = deadline(this.seams.signal, timeoutMs, TIMEOUT_CODE)
    const commandLine = argv.join(' ')
    const executable = await this.seams.subprocess.resolveExecutable(named, options?.env, limit.signal)
    const rewritten = await spawnableArgv(argv, executable, this.seams.platform)
    const spawnArgv = await this.spawnable(rewritten, options?.env, limit.signal)
    const handle = this.seams.subprocess.spawn({
      argv: spawnArgv,
      cwd: options?.cwd ?? this.seams.homeDir,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      graceMs: TERMINATE_GRACE_MS,
      signal: limit.signal,
      env: options?.env,
    })
    const cut = new AbortController()
    const readers = [
      readStream(piped(handle.stdout), 'head', STDOUT_HEAD_BYTES, cut.signal),
      readStream(piped(handle.stderr), 'tail', STDERR_TAIL_BYTES, cut.signal),
    ] as const
    let drain: ReturnType<typeof setTimeout> | undefined
    try {
      const outcome = await handle.done
      // A descendant that inherited the pipes can keep them open after the exit, so reading stops 2 seconds later.
      drain = setTimeout(cut.abort.bind(cut), DRAIN_AFTER_EXIT_MS)
      const [out, err] = await Promise.all(readers)
      if (limit.signal.aborted) {
        const timeout = timeoutOf(limit.signal, TIMEOUT_CODE)
        if (timeout !== undefined) {
          throw new HarnessCliError('timeout', `${commandLine} timed out after ${String(timeoutMs)}ms`, { cause: timeout, detail: err.text })
        }
        // The environment's own signal aborted first: caller cancellation is never wrapped.
        throw limit.signal.reason
      }
      if (out.overflowed) throw new HarnessCliError('output', `${commandLine} wrote more than ${STDOUT_HEAD_BYTES} bytes to stdout`)
      return { exitCode: outcome.exitCode, signal: outcome.signal, stdout: out.text, stderr: err.text }
    } finally {
      clearTimeout(drain)
      handle.terminate()
      cut.abort()
      await Promise.allSettled(readers)
      await handle.waitForExit()
    }
  }

  /**
   * Open a newline-delimited JSON session over one CLI's stdio.
   * @param argv - the program and its arguments; `argv[0]` as for `run`.
   * @param options - the working directory, environment entries, framing, and close grace.
   * @returns the session's protocol face.
   * @throws HarnessCliError `closed` after release; `protocol` when argv names no program; the environment's abort
   *   reason when the probe call was cancelled; the subprocess seam's error when lookup or spawn fails.
   */
  async openSession(argv: readonly string[], options?: HarnessCliSessionOptions): Promise<HarnessCliSession> {
    const named = this.programNamed(argv)
    const closeGraceMs = clampTimeout(options?.closeGraceMs, CLOSE_GRACE_MS, MAX_TIMER_DELAY_MS, 'closeGraceMs')
    const commandLine = argv.join(' ')
    // The session's lifetime follows the probe call, never one request's deadline.
    const executable = await this.seams.subprocess.resolveExecutable(named, options?.env, this.seams.signal)
    const rewritten = await spawnableArgv(argv, executable, this.seams.platform)
    const spawnArgv = await this.spawnable(rewritten, options?.env, this.seams.signal)
    const handle = this.seams.subprocess.spawn({
      argv: spawnArgv,
      cwd: options?.cwd ?? this.seams.homeDir,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: closeGraceMs,
      signal: this.seams.signal,
      env: options?.env,
    })
    const session = new CliSession(
      this.seams, handle, commandLine, options?.jsonrpc ?? true, closeGraceMs,
      (ended) => {
        this.sessions.delete(ended)
      },
    )
    this.sessions.add(session)
    return session
  }

  /**
   * Refuse new calls and close every session still open.
   * @returns resolves once every session's process is gone.
   */
  async release(): Promise<void> {
    this.released = true
    await Promise.all([...this.sessions].map(session => session.close()))
  }

  /**
   * Check the preconditions both CLI calls share.
   * @param argv - the caller's argv; its head names the program.
   * @returns the program the caller named.
   * @throws HarnessCliError `closed` after release; `protocol` when argv names no program.
   */
  private programNamed(argv: readonly string[]): string {
    if (this.released) throw new HarnessCliError('closed', 'the probe call that owned this CLI has finished')
    const [named] = argv
    if (named === undefined) throw new HarnessCliError('protocol', 'argv must name a program at argv[0]')
    return named
  }

  /**
   * Resolve the rewritten program when it is a bare name — the decoded `node` of a shim without a beside
   * interpreter; an absolute path stands.
   * @param rewritten - the argv `spawnableArgv` produced; its head names the program.
   * @param env - the explicit environment entries for the lookup.
   * @param signal - the signal bounding the lookup.
   * @returns the final argv to spawn.
   */
  private async spawnable(
    rewritten: readonly string[],
    env: Readonly<Record<string, string>> | undefined,
    signal: AbortSignal,
  ): Promise<readonly string[]> {
    const program = programOf(rewritten)
    const head = isAbsolute(program) ? program : await this.seams.subprocess.resolveExecutable(program, env, signal)
    return [head, ...rewritten.slice(1)]
  }
}

/**
 * Build the CLI helpers of one probe call. The returned functions are closures, so they keep working when a probe
 * destructures its environment.
 * @param seams - the seams the helpers run on.
 * @returns the helpers plus the release that ends everything they started.
 */
export function createProbeCli(seams: ProbeCliSeams): ProbeCli {
  const impl = new ProbeCliImpl(seams)
  return {
    run: (argv, options) => impl.run(argv, options),
    openSession: (argv, options) => impl.openSession(argv, options),
    release: () => impl.release(),
  }
}
