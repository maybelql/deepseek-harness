/** Friendly display names for external harness provider routes. */

const HARNESS_NAMES: Readonly<Record<string, string>> = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude Code',
  dsh: 'DSH Native',
}

/**
 * Tell whether a provider route addresses an external harness.
 * @param provider - model selection provider route.
 * @returns true for `harness:<id>` routes.
 */
export function isHarnessProvider(provider: string): boolean {
  return provider.startsWith('harness:')
}

/**
 * Resolve the display name of an external harness provider route.
 * @param provider - model selection provider route.
 * @param fallback - catalog group name to use when it differs from the raw route.
 * @returns the friendly harness name, or undefined for non-harness routes.
 */
export function harnessProviderName(provider: string, fallback?: string): string | undefined {
  if (!isHarnessProvider(provider)) return undefined
  const id = provider.slice('harness:'.length)
  const known = HARNESS_NAMES[id]
  if (known !== undefined) return known
  return fallback !== undefined && fallback !== '' && fallback !== provider ? fallback : id
}
