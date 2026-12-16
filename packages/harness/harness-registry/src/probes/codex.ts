/**
 * The Codex probe: locates `codex`, reads auth and models through one shared
 * app-server JSON-RPC session per probe environment, and times a handshake
 * for the connectivity check.
 * @module
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  HarnessAuthState, HarnessCapabilities, HarnessCliSession, HarnessId, HarnessInstallState, HarnessModelInfo,
  HarnessProbe, HarnessProbeEnvironment,
} from '../types.ts'
import { failureMessage, harnessVersion, isString, locate, runVersion } from './shared.ts'

/** The `account/read` answer fields this probe reads. */
interface CodexAccountAnswer {
  /** The signed-in account; null when none. */
  readonly account?: null | { readonly type?: unknown; readonly email?: unknown }
  /** Whether the peer still wants an OpenAI sign-in. */
  readonly requiresOpenaiAuth?: unknown
}

/** One `model/list` entry this probe reads. */
interface CodexModelEntry {
  readonly id: string
  readonly model?: string
  readonly displayName?: string
  readonly hidden?: boolean
  readonly isDefault?: boolean
  readonly supportedReasoningEfforts?: readonly { readonly reasoningEffort?: unknown }[]
}

/** The `model/list` answer. */
interface CodexModelListAnswer {
  readonly data: readonly CodexModelEntry[]
}

/** The `initialize` answer fields the connectivity check reads. */
interface CodexInitializeAnswer {
  readonly userAgent?: unknown
}

/** One app-server session per probe environment, shared by the stages that need the RPC channel. */
const appServerSessions = new WeakMap<HarnessProbeEnvironment, Promise<HarnessCliSession>>()

/** Capabilities the Codex CLI advertises. */
const CAPABILITIES: HarnessCapabilities = {
  supportsNativeResume: true,
  supportsMidTurnSteer: true,
  supportsWithdrawQueued: false,
  supportsDynamicModelSwitch: true,
  supportsInteractiveApproval: true,
  supportsUserQuestions: true,
  mcpInjection: 'http',
  permissionModes: ['supervised', 'plan', 'read-only', 'full-auto'],
}

/**
 * Open (or reuse) the memoized app-server session of one probe environment: the session opens, performs the
 * `initialize` handshake, and confirms it with the `initialized` notification. A failed handshake is forgotten,
 * so a later call opens a fresh session instead of replaying a dead one. The registry closes leaked sessions
 * when the probe call ends, so nothing here closes the session.
 * @param environment - the per-call probe environment.
 * @param binaryPath - the resolved Codex executable.
 * @returns the ready session.
 */
function appServerSession(environment: HarnessProbeEnvironment, binaryPath: string): Promise<HarnessCliSession> {
  const memoized = appServerSessions.get(environment)
  if (memoized !== undefined) return memoized
  const session = (async () => {
    const opened = await environment.openSession([binaryPath, 'app-server'])
    await opened.request('initialize', { clientInfo: { name: 'deepseek-harness', version: harnessVersion() ?? '0' } })
    opened.notify('initialized')
    return opened
  })()
  appServerSessions.set(environment, session)
  // Attached at creation, so the rejection never lands unhandled; a later call then opens a fresh session.
  session.catch(() => { appServerSessions.delete(environment) })
  return session
}

/**
 * Read the signed-in account through the shared app-server session.
 * @param environment - the per-call probe environment.
 * @param install - the ready Codex install `discover` resolved.
 * @returns the auth state the descriptor carries.
 */
async function probeAuth(environment: HarnessProbeEnvironment, install: { readonly binaryPath: string }): Promise<HarnessAuthState> {
  const session = await appServerSession(environment, install.binaryPath)
  const answer = await session.request<CodexAccountAnswer>('account/read', { refreshToken: false })
  const account = answer.account
  if (account === null) {
    return answer.requiresOpenaiAuth === true
      ? { kind: 'unauthenticated', loginAction: 'cli-login' }
      : { kind: 'authenticated', method: 'api-key' }
  }
  if (account !== undefined && account.type === 'chatgpt') {
    const email = account.email
    return {
      kind: 'authenticated',
      method: 'cli-login',
      ...(typeof email === 'string' && email !== '' ? { accountLabel: email } : {}),
    }
  }
  return { kind: 'authenticated', method: 'api-key' }
}

/**
 * List the models through the shared app-server session, hidden entries dropped.
 * @param environment - the per-call probe environment.
 * @param install - the ready Codex install `discover` resolved.
 * @returns the models in the peer's order.
 */
async function listModels(
  environment: HarnessProbeEnvironment,
  install: { readonly binaryPath: string },
): Promise<readonly HarnessModelInfo[]> {
  const session = await appServerSession(environment, install.binaryPath)
  const answer = await session.request<CodexModelListAnswer>('model/list', { includeHidden: true })
  return answer.data.filter(entry => entry.hidden !== true).map((entry) => {
    const efforts = (entry.supportedReasoningEfforts ?? []).map(option => option.reasoningEffort).filter(isString)
    return {
      id: entry.model ?? entry.id,
      displayName: entry.displayName ?? String(entry.model ?? entry.id),
      isDefault: entry.isDefault === true,
      ...(efforts.length === 0 ? {} : { effortLevels: efforts }),
    }
  })
}

const codexProbeObject: HarnessProbe = {
  id: brandString<HarnessId>('codex'),
  order: 30,
  displayName: 'Codex',
  capabilities: CAPABILITIES,
  /**
   * Locate the Codex executable and read its version.
   * @param environment - the per-call probe environment.
   * @returns the install state the descriptor carries.
   * @throws when the located executable fails to report a version.
   */
  async discover(environment): Promise<HarnessInstallState> {
    const located = await locate(environment, 'codex')
    if (located.kind === 'missing') {
      return {
        kind: 'not-installed',
        canAutoProvision: false,
        provisionHint: 'Install Codex and make sure `codex` is on PATH: npm install -g @openai/codex',
      }
    }
    if (located.kind === 'bad-override') {
      return { kind: 'error', message: `Configured Codex binary is not an executable file: ${located.path} (${located.cause})` }
    }
    const version = await runVersion(environment, located.path)
    return { kind: 'ready', binaryPath: located.path, version, source: located.source }
  },
  probeAuth,
  listModels,
  /**
   * Time one `initialize` handshake over the shared session.
   * @param environment - the per-call probe environment.
   * @param install - the ready Codex install `discover` resolved.
   * @returns the handshake outcome the Remote reports.
   */
  async checkConnectivity(environment, install) {
    const startedAt = Date.now()
    try {
      const session = await appServerSession(environment, install.binaryPath)
      const answer = await session.request<CodexInitializeAnswer>(
        'initialize',
        { clientInfo: { name: 'deepseek-harness', version: harnessVersion() ?? '0' } },
      )
      return { ok: true, detail: `initialize answered by ${String(answer.userAgent)}`, durationMs: Date.now() - startedAt }
    } catch (error) {
      return { ok: false, reason: failureMessage(error), durationMs: Date.now() - startedAt }
    }
  },
}

/** The Codex harness probe. */
export const codexProbe: HarnessProbe = Object.freeze(codexProbeObject)
