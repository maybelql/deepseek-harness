/**
 * Host half for the Office editor client plugin. The empty apply lets the Host
 * Loader compose the package; the browser half ships via `exports["./client"]`
 * and is discovered through the package's `dsh.client` declaration.
 */

/** Cordis plugin name. */
export const name = 'client-ui-office-editor'

/** Host plugin body — this package contributes browser presentation only. */
export function apply(): void {}
