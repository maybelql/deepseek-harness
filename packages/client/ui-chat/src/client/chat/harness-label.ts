/** Friendly display names for external harness providers and ids. */

/**
 * Resolve a harness id to its display name.
 * @param harnessId - harness id without the `harness:` route prefix.
 * @returns the friendly name, or the id itself when unknown.
 */
export function harnessDisplayName(harnessId: string): string {
  switch (harnessId) {
    case 'antigravity': return 'Antigravity'
    case 'codex': return 'Codex'
    case 'claude': return 'Claude Code'
    case 'dsh': return 'DSH Native'
    default: return harnessId
  }
}

/**
 * Resolve a provider route to an external harness badge label.
 * @param provider - recorded message provider route.
 * @returns the friendly harness name for `harness:<id>` routes, or undefined for native providers.
 */
export function harnessProviderName(provider: string): string | undefined {
  if (!provider.startsWith('harness:')) return undefined
  const id = provider.slice('harness:'.length)
  return id === '' ? undefined : harnessDisplayName(id)
}
