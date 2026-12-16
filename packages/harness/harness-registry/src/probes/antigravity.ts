/**
 * The Antigravity probe: locates `agy`, reads auth and quota from one shared
 * `usage --json` report per probe environment, lists models from `agy models`,
 * and times one ACP `initialize` handshake for the connectivity check. Every
 * invocation pins `AGY_CLI_DISABLE_AUTO_UPDATE` so the CLI cannot replace its
 * own binary mid-run.
 * @module
 */

import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  HarnessAuthState, HarnessCapabilities, HarnessId, HarnessInstallState, HarnessModelInfo, HarnessProbe,
  HarnessProbeEnvironment, HarnessQuota, HarnessReadyInstall,
} from '../types.ts'
import { failureMessage, locate, runVersion, type WellKnown } from './shared.ts'

/** Explicit environment entries every agy invocation receives. */
const AGY_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }

/** Capabilities the Antigravity CLI advertises. */
const CAPABILITIES: HarnessCapabilities = {
  supportsNativeResume: true,
  supportsMidTurnSteer: true,
  supportsWithdrawQueued: false,
  supportsDynamicModelSwitch: true,
  supportsInteractiveApproval: true,
  supportsUserQuestions: false,
  mcpInjection: 'stdio-bridge',
  permissionModes: ['supervised', 'accept-edits', 'plan', 'full-auto'],
}

/** One usage bucket the `usage --json` report carries. */
interface UsageBucket {
  readonly window: string
  readonly remainingFraction: number
  readonly resetTime: string | undefined
}

/** The `usage --json` report one probe environment shares between its stage calls. */
interface UsageReport {
  readonly buckets: readonly UsageBucket[]
}

/** The raw `usage --json` answer shape this probe reads. */
interface UsageAnswer {
  readonly command: {
    readonly data: {
      readonly groups: readonly {
        readonly buckets: readonly {
          readonly window: string
          readonly remaining_fraction: number
          readonly reset_time?: string
        }[]
      }[]
    }
  }
}

/** The ACP `initialize` answer fields the connectivity check reads. */
interface AcpInitializeAnswer {
  readonly agentInfo?: { readonly name?: unknown; readonly version?: unknown }
}

/** One `usage --json` report per probe environment, shared by `probeAuth` and `readQuota`. */
const usageReports = new WeakMap<HarnessProbeEnvironment, Promise<UsageReport>>()

/**
 * The absolute locations an Antigravity install may occupy without a PATH entry.
 * @param environment - the per-call probe environment.
 * @returns the well-known locations in probe order.
 */
function wellKnownLocations(environment: HarnessProbeEnvironment): readonly WellKnown[] {
  const locations: WellKnown[] = []
  const localAppData = process.env.LOCALAPPDATA
  if (environment.platform === 'win32' && localAppData !== undefined) {
    locations.push({ path: join(localAppData, 'agy', 'bin', 'agy.exe'), source: 'bundled' })
  }
  locations.push({
    path: join(environment.homeDir, '.local', 'bin', environment.platform === 'win32' ? 'agy.exe' : 'agy'),
    source: 'path',
  })
  return locations
}

/**
 * Run (or reuse) the `usage --json` report of one probe environment. A nonzero exit or unparsable output yields
 * an empty report, which every reader treats as signed out.
 * @param environment - the per-call probe environment.
 * @param install - the ready Antigravity install `discover` resolved.
 * @returns the report with the buckets the CLI printed.
 */
function usageReport(environment: HarnessProbeEnvironment, install: HarnessReadyInstall): Promise<UsageReport> {
  const memoized = usageReports.get(environment)
  if (memoized !== undefined) return memoized
  const report = (async () => {
    const result = await environment.run([install.binaryPath, 'usage', '--json'], { env: AGY_ENV })
    if (result.exitCode !== 0) return { buckets: [] as readonly UsageBucket[] }
    try {
      const answer = JSON.parse(result.stdout) as UsageAnswer
      return {
        buckets: answer.command.data.groups.flatMap(group => group.buckets.map(bucket => ({
          window: bucket.window,
          remainingFraction: bucket.remaining_fraction,
          resetTime: bucket.reset_time,
        }))),
      }
    } catch {
      return { buckets: [] as readonly UsageBucket[] }
    }
  })()
  usageReports.set(environment, report)
  // Attached at creation, so the rejection never lands unhandled; a later call then retries the run.
  report.catch(() => { usageReports.delete(environment) })
  return report
}

const antigravityProbeObject: HarnessProbe = {
  id: brandString<HarnessId>('antigravity'),
  order: 20,
  displayName: 'Antigravity',
  capabilities: CAPABILITIES,
  /**
   * Locate the Antigravity executable and read its version.
   * @param environment - the per-call probe environment.
   * @returns the install state the descriptor carries.
   * @throws when the located executable fails to report a version.
   */
  async discover(environment): Promise<HarnessInstallState> {
    const located = await locate(environment, 'agy', wellKnownLocations(environment))
    if (located.kind === 'missing') {
      return {
        kind: 'not-installed',
        canAutoProvision: false,
        provisionHint: environment.platform === 'win32'
          ? 'Install the Antigravity CLI: irm https://antigravity.google/cli/install.ps1 | iex'
          : 'Install the Antigravity CLI (agy) and make sure it is on PATH',
      }
    }
    if (located.kind === 'bad-override') {
      return { kind: 'error', message: `Configured Antigravity binary is not an executable file: ${located.path} (${located.cause})` }
    }
    const version = await runVersion(environment, located.path, ['--version'], { env: AGY_ENV })
    return { kind: 'ready', binaryPath: located.path, version, source: located.source }
  },
  /**
   * Read the signed-in state from the shared usage report: any bucket means a signed-in account.
   * @param environment - the per-call probe environment.
   * @param install - the ready Antigravity install `discover` resolved.
   * @returns the auth state the descriptor carries.
   */
  async probeAuth(environment, install): Promise<HarnessAuthState> {
    const report = await usageReport(environment, install)
    return report.buckets.length > 0
      ? { kind: 'authenticated', method: 'reuse-desktop' }
      : { kind: 'unauthenticated', loginAction: 'cli-login' }
  },
  /**
   * Report the tightest usage bucket, with every bucket's percentage as the note.
   * @param environment - the per-call probe environment.
   * @param install - the ready Antigravity install `discover` resolved.
   * @returns the quota the descriptor carries, or undefined when the report has no bucket.
   */
  async readQuota(environment, install): Promise<HarnessQuota | undefined> {
    const report = await usageReport(environment, install)
    const smallest = [...report.buckets].sort((a, b) => a.remainingFraction - b.remainingFraction)[0]
    if (smallest === undefined) return undefined
    return {
      remainingPercent: Math.round(smallest.remainingFraction * 1000) / 10,
      ...(smallest.resetTime === undefined ? {} : { resetsAt: smallest.resetTime }),
      note: report.buckets
        .map(bucket => `${bucket.window}: ${Math.round(bucket.remainingFraction * 1000) / 10}%`)
        .join(', '),
    }
  },
  /**
   * List the models `agy models` prints, one `id<TAB>displayName` pair per line; the free-text status lines the
   * CLI may print do not match the two-column shape and are skipped.
   * @param environment - the per-call probe environment.
   * @param install - the ready Antigravity install `discover` resolved.
   * @returns the models in the CLI's order.
   */
  async listModels(environment, install): Promise<readonly HarnessModelInfo[]> {
    const result = await environment.run([install.binaryPath, 'models'], { env: AGY_ENV })
    const models: HarnessModelInfo[] = []
    for (const line of result.stdout.split('\n')) {
      const match = /^([^\t]+)\t([^\t]+)$/u.exec(line.trim())
      if (match === null) continue
      models.push({ id: match[1] as string, displayName: match[2] as string })
    }
    return models
  },
  /**
   * Time one ACP `initialize` handshake.
   * @param environment - the per-call probe environment.
   * @param install - the ready Antigravity install `discover` resolved.
   * @returns the handshake outcome the Remote reports.
   */
  async checkConnectivity(environment, install) {
    const startedAt = Date.now()
    try {
      const session = await environment.openSession([install.binaryPath, 'acp', '--stdio'], { env: AGY_ENV })
      try {
        const answer = await session.request<AcpInitializeAnswer>('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        })
        const agent = answer.agentInfo
        return {
          ok: true,
          detail: agent === undefined
            ? 'ACP initialize answered'
            : `ACP initialize answered by ${String(agent.name)} ${String(agent.version)}`,
          durationMs: Date.now() - startedAt,
        }
      } finally {
        await session.close()
      }
    } catch (error) {
      return { ok: false, reason: failureMessage(error), durationMs: Date.now() - startedAt }
    }
  },
}

/** The Antigravity harness probe. */
export const antigravityProbe: HarnessProbe = Object.freeze(antigravityProbeObject)
