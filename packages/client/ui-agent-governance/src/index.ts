/**
 * Agent governance settings page, node half. The empty apply exists so the
 * plugin holds a Loader row; the browser half owns the page through
 * exports["./client"], discovered from the package.json dsh.client declaration.
 */

/** Host plugin body — no host-side behavior for this surface plugin. */
export function apply(): void {}
