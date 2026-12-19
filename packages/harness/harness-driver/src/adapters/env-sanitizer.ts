/**
 * Antigravity ACP environment sanitizer: removes Electron Crashpad pipe
 * variables, inherited Google credentials, and agy ACP overrides before
 * spawning `agy acp` so the CLI keeps its local `~/.gemini` / keyring login.
 * @module
 */

/** Exact Google/agy credential keys stripped from the launch environment. */
const EXACT_CREDENTIAL_KEYS = new Set([
  'GEMINI_API_KEY',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
])

/** Exact Chromium/Electron Crashpad pipe variables stripped from the launch environment. */
const CRASHPAD_EXACT_KEYS = new Set([
  'ELECTRON_CRASHPAD_PIPE_NAME',
  'CHROME_CRASHPAD_PIPE_NAME',
])

/** Saved Antigravity account types whose explicitly selected credentials may survive scrubbing. */
export type AntigravityAcpAuthMethod = 'oauth-personal' | 'gemini-api-key' | 'agent-platform'

/** Credential keys read by each saved Antigravity account type. */
const AUTH_ENVIRONMENT_KEYS: Record<AntigravityAcpAuthMethod, ReadonlySet<string>> = {
  'oauth-personal': new Set(),
  'gemini-api-key': new Set(['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL']),
  'agent-platform': new Set([
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
    'GOOGLE_CLOUD_LOCATION',
    'GOOGLE_CLOUD_QUOTA_PROJECT',
    'CLOUDSDK_CORE_PROJECT',
  ]),
}

/** Options controlling {@link scrubAntigravityAcpEnvironment}. */
export interface ScrubAntigravityAcpEnvironmentOptions {
  /** Platform deciding environment-key case sensitivity; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Keys explicitly authorized to survive credential scrubbing. */
  readonly keep?: Iterable<string>
  /** Saved-account auth method whose selected credentials are authorized. */
  readonly method?: AntigravityAcpAuthMethod
}

/** Normalize one environment key according to the target platform's case rules. */
function normalizeKey(key: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? key.toUpperCase() : key
}

/** Whether an environment key names a Chromium/Electron Crashpad pipe variable. */
function isCrashpadKey(key: string, platform: NodeJS.Platform): boolean {
  const normalized = normalizeKey(key, platform)
  return CRASHPAD_EXACT_KEYS.has(normalized) || normalized.startsWith('CRASHPAD_')
}

/** Whether an environment key names a Google credential or agy ACP override. */
function isScrubbedCredentialKey(key: string, platform: NodeJS.Platform): boolean {
  const normalized = normalizeKey(key, platform)
  return EXACT_CREDENTIAL_KEYS.has(normalized)
    || normalized.startsWith('GOOGLE_')
    || normalized.startsWith('AGY_ACP_')
}

/**
 * Strip Crashpad pipe variables and unauthorized Google/agy ACP overrides
 * from a launch environment.
 *
 * Keys are matched across both `env` and `inherited` using the target
 * platform's case semantics, and every matched key is deleted from `env`.
 * `AGY_CLI_DISABLE_AUTO_UPDATE` and unrelated entries such as `PATH` survive.
 * @param env - mutable launch environment to scrub.
 * @param inherited - ambient environment whose matching keys must also be removed.
 * @param options - platform and explicitly kept-key overrides.
 * @returns the unique environment keys matched for removal.
 */
export function scrubAntigravityAcpEnvironment(
  env: Record<string, string | undefined>,
  inherited: NodeJS.ProcessEnv,
  options: ScrubAntigravityAcpEnvironmentOptions = {},
): string[] {
  const platform = options.platform ?? process.platform
  const kept = new Set<string>()
  if (options.method !== undefined) {
    for (const key of AUTH_ENVIRONMENT_KEYS[options.method]) kept.add(normalizeKey(key, platform))
  }
  if (options.keep !== undefined) {
    for (const key of options.keep) kept.add(normalizeKey(key, platform))
  }
  const keys = new Set([...Object.keys(env), ...Object.keys(inherited)])
  const removed: string[] = []
  for (const key of keys) {
    const normalized = normalizeKey(key, platform)
    const matched = isCrashpadKey(key, platform)
      || (!kept.has(normalized) && isScrubbedCredentialKey(key, platform))
    if (!matched) continue
    removed.push(key)
    Reflect.deleteProperty(env, key)
  }
  return removed
}
