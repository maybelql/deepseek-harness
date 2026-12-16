/** Shared provider display order for the composer and command model pickers. */

const HARNESS_ORDER: readonly string[] = [
  'harness:antigravity',
  'harness:codex',
  'harness:claude',
]

/**
 * Rank a provider group for display: DeepSeek account and official providers
 * first, then external harness groups in fixed order, then every other provider.
 * @param id - provider group id.
 * @returns numeric rank; equal ranks preserve catalog order.
 */
function providerRank(id: string): number {
  if (id === 'deepseek-account') return 0
  if (id === 'deepseek-official') return 1
  if (id.startsWith('harness:')) {
    const index = HARNESS_ORDER.indexOf(id)
    return 2 + (index === -1 ? HARNESS_ORDER.length : index)
  }
  return 2 + HARNESS_ORDER.length + 1
}

/**
 * Put the account and official providers first, followed by harness groups in
 * fixed order, preserving every other relative order.
 * @param groups - Provider groups in catalog order.
 * @returns a sorted copy; model order within each group is unchanged.
 */
export function orderModelProviders<T extends { readonly id: string }>(groups: readonly T[]): T[] {
  return groups.toSorted((left, right) => providerRank(left.id) - providerRank(right.id))
}
