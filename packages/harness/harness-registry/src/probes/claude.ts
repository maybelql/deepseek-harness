/**
 * The Claude Code probe: locates `claude`, reads auth from `claude auth
 * status`, and lists models through the stream-json control channel of one
 * `claude -p` session per call.
 * @module
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessCliError } from '../cli.ts'
import type {
  HarnessAuthState, HarnessCapabilities, HarnessCliExit, HarnessId, HarnessInstallState, HarnessModelInfo,
  HarnessProbe, HarnessProbeEnvironment, HarnessReadyInstall,
} from '../types.ts'
import { failureMessage, isString, locate, runVersion } from './shared.ts'

/** The `control_response` payload this probe waits for. */
interface ClaudeControlAnswer {
  readonly request_id?: unknown
  readonly subtype?: unknown
  readonly error?: unknown
  readonly response?: { readonly models?: unknown }
}

/** Capabilities the Claude Code CLI advertises. */
const CAPABILITIES: HarnessCapabilities = {
  supportsNativeResume: true,
  supportsMidTurnSteer: true,
  supportsWithdrawQueued: false,
  supportsDynamicModelSwitch: true,
  supportsInteractiveApproval: true,
  supportsUserQuestions: true,
  mcpInjection: 'http',
  permissionModes: ['supervised', 'accept-edits', 'plan', 'full-auto'],
}

/**
 * Narrow one inbound frame to this probe's control answer: a `control_response` whose `request_id` names the
 * request this probe sent.
 * @param frame - the parsed JSON line.
 * @param requestId - the request id this probe sent.
 * @returns the answer payload, or undefined for every frame this probe ignores.
 */
function controlAnswerOf(frame: unknown, requestId: string): ClaudeControlAnswer | undefined {
  if (typeof frame !== 'object' || frame === null) return undefined
  const candidate = frame as { readonly type?: unknown; readonly response?: unknown }
  if (candidate.type !== 'control_response') return undefined
  if (typeof candidate.response !== 'object' || candidate.response === null) return undefined
  const response = candidate.response as ClaudeControlAnswer
  if (response.request_id !== requestId) return undefined
  return response
}

/**
 * Run one `claude -p` session and read its `list_models` control answer. The session always closes before this
 * call settles: the registry would close a leaked one, but the process stays alive until stdin ends.
 * @param environment - the per-call probe environment.
 * @param install - the ready Claude Code install `discover` resolved.
 * @returns the raw models array the control response carries.
 * @throws HarnessCliError `timeout` when the answer misses the environment deadline; HarnessCliError `exited`
 *   when the process ends first; an `Error` carrying the peer's message for a non-success response.
 */
async function listModelsThroughControlChannel(
  environment: HarnessProbeEnvironment,
  install: HarnessReadyInstall,
): Promise<readonly unknown[]> {
  const session = await environment.openSession(
    [install.binaryPath, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    { jsonrpc: false },
  )
  try {
    return await new Promise<readonly unknown[]>((resolve, reject) => {
      const requestId = 'dsh-list-models'
      let settled = false
      const finish = (settle: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        disposeFrame()
        settle()
      }
      const disposeFrame = session.onFrame((frame) => {
        const answer = controlAnswerOf(frame, requestId)
        if (answer === undefined) return
        if (answer.subtype !== 'success') {
          finish(() => { reject(new Error(String(answer.error))) })
          return
        }
        const models = answer.response?.models
        if (!Array.isArray(models)) {
          finish(() => { reject(new Error('list_models answered without a models array')) })
          return
        }
        finish(() => { resolve(models) })
      })
      const timer = setTimeout(() => {
        finish(() => { reject(new HarnessCliError('timeout', `list_models timed out after ${String(environment.timeoutMs)}ms`)) })
      }, environment.timeoutMs)
      // The process ending first is a failure even when its exit code is clean.
      void session.exited.then((exit: HarnessCliExit) => {
        finish(() => { reject(new HarnessCliError('exited', 'the claude process ended before answering list_models', { detail: exit.diagnostics })) })
      })
      session.write({ type: 'control_request', request_id: requestId, request: { subtype: 'list_models' } })
    })
  } finally {
    await session.close()
  }
}

const claudeProbeObject: HarnessProbe = {
  id: brandString<HarnessId>('claude'),
  order: 50,
  displayName: 'Claude Code',
  capabilities: CAPABILITIES,
  /**
   * Locate the Claude Code executable and read its version.
   * @param environment - the per-call probe environment.
   * @returns the install state the descriptor carries.
   * @throws when the located executable fails to report a version.
   */
  async discover(environment): Promise<HarnessInstallState> {
    const located = await locate(environment, 'claude')
    if (located.kind === 'missing') {
      return {
        kind: 'not-installed',
        canAutoProvision: false,
        provisionHint: 'Install Claude Code and make sure `claude` is on PATH: npm install -g @anthropic-ai/claude-code',
      }
    }
    if (located.kind === 'bad-override') {
      return { kind: 'error', message: `Configured Claude binary is not an executable file: ${located.path} (${located.cause})` }
    }
    const version = await runVersion(environment, located.path)
    return { kind: 'ready', binaryPath: located.path, version, source: located.source }
  },
  /**
   * Read the signed-in state from one `claude auth status` run. A run whose output is not one JSON object
   * reports `unknown` instead of guessing.
   * @param environment - the per-call probe environment.
   * @param install - the ready Claude Code install `discover` resolved.
   * @returns the auth state the descriptor carries.
   */
  async probeAuth(environment, install): Promise<HarnessAuthState> {
    const result = await environment.run([install.binaryPath, 'auth', 'status'])
    let parsed: unknown
    try {
      parsed = JSON.parse(result.stdout.trim()) as unknown
    } catch {
      return { kind: 'unknown' }
    }
    const record = parsed as { readonly loggedIn?: unknown; readonly authMethod?: unknown }
    if (record.loggedIn === true) {
      const method = record.authMethod
      return { kind: 'authenticated', ...(typeof method === 'string' && method !== '' ? { method } : {}) }
    }
    return { kind: 'unauthenticated', loginAction: 'cli-login' }
  },
  /**
   * Map the raw `list_models` answer into the descriptor's model entries.
   * @param environment - the per-call probe environment.
   * @param install - the ready Claude Code install `discover` resolved.
   * @returns the models in the peer's order.
   */
  async listModels(environment, install): Promise<readonly HarnessModelInfo[]> {
    const models = await listModelsThroughControlChannel(environment, install)
    return models.map((model) => {
      const entry = model as { readonly value: string; readonly displayName?: string; readonly supportedEffortLevels?: readonly unknown[] }
      const levels = (entry.supportedEffortLevels ?? []).filter(isString)
      return {
        id: entry.value,
        displayName: entry.displayName ?? entry.value,
        isDefault: entry.value === 'default',
        ...(levels.length === 0 ? {} : { effortLevels: levels }),
      }
    })
  },
  /**
   * Time one `list_models` round trip through the control channel.
   * @param environment - the per-call probe environment.
   * @param install - the ready Claude Code install `discover` resolved.
   * @returns the handshake outcome the Remote reports.
   */
  async checkConnectivity(environment, install) {
    const startedAt = Date.now()
    try {
      const models = await listModelsThroughControlChannel(environment, install)
      return { ok: true, detail: `list_models answered ${String(models.length)} models`, durationMs: Date.now() - startedAt }
    } catch (error) {
      return { ok: false, reason: failureMessage(error), durationMs: Date.now() - startedAt }
    }
  },
}

/** The Claude Code harness probe. */
export const claudeProbe: HarnessProbe = Object.freeze(claudeProbeObject)
