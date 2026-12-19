// @vitest-environment jsdom
/**
 * The section against hand-built store snapshots: loading, error, empty, and a
 * mixed roster (ready+signed-in with quota and models, not-installed, error
 * install, unauthenticated, unknown auth), busy disabling, self-check
 * outcomes, action errors, and every card action wiring.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate, responsiveHooks, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { HarnessDescriptor, HarnessId } from '@deepseek-ai/dsh-api-remotes/client'
import { HarnessHubSection } from '../src/client/HarnessHubSection.tsx'
import type { HarnessHubState } from '../src/client/hub-store.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const asId = (id: string): HarnessId => id as HarnessId

/** One descriptor fixture: ready, signed in, with the section's permission modes. */
function harness(id: string, overrides: Partial<HarnessDescriptor> = {}): HarnessDescriptor {
  return {
    id: asId(id),
    order: 10,
    displayName: id,
    brandIcon: null,
    capabilities: {
      supportsNativeResume: true,
      supportsMidTurnSteer: true,
      supportsWithdrawQueued: true,
      supportsDynamicModelSwitch: true,
      supportsInteractiveApproval: true,
      supportsUserQuestions: true,
      mcpInjection: 'http',
      permissionModes: ['supervised', 'accept-edits'],
    },
    install: { kind: 'ready', binaryPath: `/usr/bin/${id}`, version: '1.0.0', source: 'path' },
    auth: { kind: 'authenticated' },
    models: [],
    overrides: {},
    errors: [],
    ...overrides,
  }
}

/** The card element for one harness id. */
function card(id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-harness-id="${id}"]`)
  if (found === null) throw new Error(`no card for ${id}`)
  return found
}

/** Render the section with hand-built store state and recording actions. */
function view(partial: Partial<HarnessHubState> = {}) {
  const store = createSnapshotStore<HarnessHubState>({
    status: 'ready', error: null, harnesses: [], busy: [], checks: {}, provisioning: {}, logins: {}, actionErrors: {}, ...partial,
  })
  const actions = {
    load: vi.fn(async () => {}),
    refreshAll: vi.fn(async () => {}),
    refresh: vi.fn(async (_id: string) => {}),
    check: vi.fn(async (_id: string) => {}),
    saveBinaryPath: vi.fn(async (_id: string, _value: string | null) => {}),
    savePermissionMode: vi.fn(async (_id: string, _mode: string | null) => {}),
    provision: vi.fn(async (_id: string) => {}),
    login: vi.fn(async (_id: string) => {}),
  }
  const unusedHook = (): never => { throw new Error('This section does not read global slot sources') }
  const props: ComponentProps<typeof HarnessHubSection> = {
    close: () => {},
    ...actions,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(),
    ...themeHooks(),
    usePanelInfo: unusedHook, useWorkspaces: unusedHook, useSessions: unusedHook,
    useSessionStatus: unusedHook, useSessionRetainInfo: unusedHook, useResource: unusedHook,
    useHarnessHub: bindSnapshotSelector(store),
    t: makeTranslate(en),
  }
  render(<HarnessHubSection {...props} />)
  return { ...actions, store }
}

const READY_SIGNED_IN = harness('dsh', {
  displayName: 'DeepSeek CLI',
  capabilities: {
    supportsNativeResume: true,
    supportsMidTurnSteer: true,
    supportsWithdrawQueued: true,
    supportsDynamicModelSwitch: true,
    supportsInteractiveApproval: true,
    supportsUserQuestions: true,
    mcpInjection: 'http',
    permissionModes: ['supervised', 'accept-edits', 'plan', 'full-auto', 'read-only'],
  },
  install: { kind: 'ready', binaryPath: '/usr/local/bin/dsh', version: '2.1.0', source: 'managed' },
  auth: { kind: 'authenticated', accountLabel: 'me@example.com', method: 'oauth' },
  quota: { remainingPercent: 42, resetsAt: '2026-12-11T00:00:00Z', note: 'Resets monthly' },
  models: [
    { id: 'model-pro', displayName: 'Pro', effortLevels: ['high', 'mid'] },
    { id: 'model-chat', displayName: 'Chat', isDefault: true },
  ],
  overrides: { binaryPath: '/custom/dsh', defaultPermissionMode: 'plan' },
})
const NOT_INSTALLED = harness('codex', {
  order: 20,
  install: { kind: 'not-installed', canAutoProvision: true, provisionHint: 'npm install -g codex' },
  auth: { kind: 'unknown' },
})
const DETECTION_ERROR = harness('claude', {
  order: 30,
  capabilities: {
    supportsNativeResume: false, supportsMidTurnSteer: false, supportsWithdrawQueued: false,
    supportsDynamicModelSwitch: false, supportsInteractiveApproval: false, supportsUserQuestions: false,
    mcpInjection: 'none', permissionModes: [],
  },
  install: { kind: 'error', message: 'spawn failed' },
  auth: { kind: 'unauthenticated', loginAction: 'api-key' },
})
const UNSIGNED_WITH_NOTES = harness('zcode', {
  order: 40,
  install: { kind: 'ready', binaryPath: '/usr/bin/zcode', source: 'path' },
  auth: { kind: 'unauthenticated', loginAction: 'cli-login' },
  errors: [
    { stage: 'auth', message: 'credentials file unreadable' },
    { stage: 'quota', message: 'rate limited' },
  ],
})

it('renders the loading line and disables the refresh-all button while loading', () => {
  const actions = view({ status: 'loading' })
  expect(screen.getByText(en.loading)).toBeTruthy()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: en.refreshAll }).disabled).toBe(true)
  expect(screen.queryByText(en.noHarnesses)).toBeNull()
  expect(actions.load).toHaveBeenCalledExactlyOnceWith()
})

it('renders the section error as an alert without the empty line', () => {
  view({ status: 'error', error: 'host unreachable' })
  expect(screen.getByRole('alert').textContent).toBe('host unreachable')
  expect(screen.queryByText(en.noHarnesses)).toBeNull()
})

it('renders the empty line for a ready roster with no harnesses and refreshes all on demand', () => {
  const actions = view()
  expect(screen.getByText(en.noHarnesses)).toBeTruthy()
  const refreshAll = screen.getByRole<HTMLButtonElement>('button', { name: en.refreshAll })
  expect(refreshAll.disabled).toBe(false)
  fireEvent.click(refreshAll)
  expect(actions.refreshAll).toHaveBeenCalledExactlyOnceWith()
})

it('renders a mixed roster: ready signed-in, not-installed, error install, unsigned, and unknown auth', () => {
  view({ harnesses: [READY_SIGNED_IN, NOT_INSTALLED, DETECTION_ERROR, UNSIGNED_WITH_NOTES] })

  // Status dots: green signed-in, grey otherwise, red on a failed detection.
  expect(within(card('dsh')).getByRole('img', { name: en.statusReady })).toBeTruthy()
  expect(within(card('codex')).getByRole('img', { name: en.statusUnsigned })).toBeTruthy()
  expect(within(card('claude')).getByRole('img', { name: en.statusOff })).toBeTruthy()
  expect(within(card('zcode')).getByRole('img', { name: en.statusUnsigned })).toBeTruthy()

  // Brand badge and display name.
  expect(within(card('dsh')).getByText('DeepSeek CLI')).toBeTruthy()

  // Executable lines.
  expect(within(card('dsh')).getByText('/usr/local/bin/dsh').getAttribute('title')).toBe('/usr/local/bin/dsh')
  expect(within(card('dsh')).getByText(`${en.version}: 2.1.0`)).toBeTruthy()
  expect(within(card('zcode')).getByText(en.unknownVersion)).toBeTruthy()
  expect(within(card('codex')).getByText(en.notInstalled)).toBeTruthy()
  expect(within(card('codex')).getByText(`${en.installHint} npm install -g codex`)).toBeTruthy()
  expect(within(card('claude')).getByText(en.installFailed)).toBeTruthy()
  expect(within(card('claude')).getByText('spawn failed')).toBeTruthy()

  // Sign-in lines.
  expect(within(card('dsh')).getByText(en.signedIn)).toBeTruthy()
  expect(within(card('dsh')).getByText('me@example.com')).toBeTruthy()
  expect(within(card('dsh')).getByText('oauth')).toBeTruthy()
  const percent = within(card('dsh')).getByText('42%')
  expect(percent.getAttribute('title')).toBe('2026-12-11T00:00:00Z')
  expect(within(card('dsh')).getByText(en.quota)).toBeTruthy()
  expect(within(card('dsh')).getByText('Resets monthly')).toBeTruthy()
  expect(within(card('codex')).getByText(en.authUnknown)).toBeTruthy()
  expect(within(card('claude')).getByText(en.signedOut)).toBeTruthy()
  expect(within(card('claude')).getByText(en.loginApiKey)).toBeTruthy()
  expect(within(card('zcode')).getByText(en.signedOut)).toBeTruthy()
  expect(within(card('zcode')).getByText(en.loginCliLogin)).toBeTruthy()
  expect(within(card('codex')).getByRole('button', { name: en.installNow })).toBeTruthy()
  expect(within(card('claude')).queryByRole('button', { name: en.signIn })).toBeNull()
  expect(within(card('zcode')).getByRole('button', { name: en.signIn })).toBeTruthy()

  // Models: the default model leads regardless of roster order.
  expect(within(card('dsh')).getByText(`${en.models}: 2`)).toBeTruthy()
  const pro = within(card('dsh')).getByText('Pro')
  const chat = within(card('dsh')).getByText('Chat')
  expect(Boolean(chat.compareDocumentPosition(pro) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
  expect(within(card('dsh')).getByText(en.defaultModel)).toBeTruthy()
  expect(within(card('dsh')).getByText('high / mid')).toBeTruthy()
  expect(within(card('codex')).getByText(`${en.models}: 0`)).toBeTruthy()
  expect(within(card('codex')).getByText(en.noModels)).toBeTruthy()

  // Probe notes, verbatim stage-prefixed lines.
  expect(within(card('zcode')).getByText(en.probeNotes)).toBeTruthy()
  expect(within(card('zcode')).getByText('auth: credentials file unreadable')).toBeTruthy()
  expect(within(card('zcode')).getByText('quota: rate limited')).toBeTruthy()

  // Actions: the self-check needs a ready install; a mode-less select is disabled.
  expect(within(card('codex')).getByRole<HTMLButtonElement>('button', { name: en.selfCheck }).disabled).toBe(true)
  expect(within(card('codex')).getByRole<HTMLButtonElement>('button', { name: en.refresh }).disabled).toBe(false)
  expect(within(card('claude')).getByRole<HTMLSelectElement>('combobox').disabled).toBe(true)

  // Stored overrides: no "use default" option, and a clear-path affordance.
  expect(within(card('dsh')).queryByText(en.useDefault)).toBeNull()
  expect((within(card('dsh')).getByRole('combobox') as HTMLSelectElement).value).toBe('plan')
  expect(within(card('dsh')).getByRole('button', { name: en.clearPath })).toBeTruthy()
  expect(within(card('codex')).queryByRole('button', { name: en.clearPath })).toBeNull()

  // No self-check outcome and no action failure anywhere yet.
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('reports authenticated quota variants: percent without note, note without percent, and no quota', () => {
  view({ harnesses: [
    harness('alpha', { auth: { kind: 'authenticated' }, quota: { note: 'quota note only' } }),
    harness('beta', { auth: { kind: 'authenticated' }, quota: { remainingPercent: 7 } }),
    harness('gamma', { auth: { kind: 'authenticated' } }),
  ] })
  expect(within(card('alpha')).getByText('quota note only')).toBeTruthy()
  expect(within(card('alpha')).queryByText('7%')).toBeNull()
  expect(within(card('beta')).getByText('7%')).toBeTruthy()
  expect(within(card('beta')).queryByText('quota note only')).toBeNull()
  expect(within(card('gamma')).queryByText(en.quota)).toBeNull()
})

it('disables every per-harness action while the harness is busy', () => {
  view({ harnesses: [READY_SIGNED_IN], busy: [asId('dsh')] })
  const dsh = card('dsh')
  expect(within(dsh).getByRole<HTMLButtonElement>('button', { name: en.refresh }).disabled).toBe(true)
  expect(within(dsh).getByRole<HTMLButtonElement>('button', { name: en.selfCheck }).disabled).toBe(true)
  expect(within(dsh).getByRole<HTMLButtonElement>('button', { name: en.setPath }).disabled).toBe(true)
  expect(within(dsh).getByRole<HTMLButtonElement>('button', { name: en.clearPath }).disabled).toBe(true)
  expect(within(dsh).getByRole<HTMLSelectElement>('combobox').disabled).toBe(true)
  expect(screen.getByRole<HTMLButtonElement>('button', { name: en.refreshAll }).disabled).toBe(false)
})

it('renders ok and failed self-check outcomes', () => {
  view({
    harnesses: [READY_SIGNED_IN, DETECTION_ERROR],
    checks: {
      dsh: { ok: true, detail: 'handshake ok', durationMs: 12 },
      claude: { ok: false, reason: 'timed out', durationMs: 30 },
    },
  })
  expect(within(card('dsh')).getByRole('status').textContent)
    .toBe(`${en.selfCheckOk} · handshake ok · 12 ms`)
  expect(within(card('claude')).getByRole('status').textContent)
    .toBe(`${en.selfCheckFailed} · timed out`)
})

it('renders an action error as an alert inside its card', () => {
  view({ harnesses: [READY_SIGNED_IN], actionErrors: { dsh: 'write refused' } })
  expect(within(card('dsh')).getByRole('alert').textContent).toBe(`${en.actionFailed}: write refused`)
})

it('wires the refresh and self-check buttons and the permission select to their actions', () => {
  const actions = view({ harnesses: [READY_SIGNED_IN, UNSIGNED_WITH_NOTES] })
  fireEvent.click(within(card('dsh')).getByRole('button', { name: en.refresh }))
  expect(actions.refresh).toHaveBeenCalledWith('dsh')
  fireEvent.click(within(card('dsh')).getByRole('button', { name: en.selfCheck }))
  expect(actions.check).toHaveBeenCalledWith('dsh')
  const dshSelect = within(card('dsh')).getByRole<HTMLSelectElement>('combobox')
  fireEvent.change(dshSelect, { target: { value: 'supervised' } })
  expect(actions.savePermissionMode).toHaveBeenCalledWith('dsh', 'supervised')
  const zcodeSelect = within(card('zcode')).getByRole<HTMLSelectElement>('combobox')
  expect(within(card('zcode')).getByText(en.useDefault)).toBeTruthy()
  fireEvent.change(zcodeSelect, { target: { value: 'accept-edits' } })
  expect(actions.savePermissionMode).toHaveBeenCalledWith('zcode', 'accept-edits')
  fireEvent.change(zcodeSelect, { target: { value: '' } })
  expect(actions.savePermissionMode).toHaveBeenCalledWith('zcode', null)
})

it('edits the binary path through the inline form, including clearing it', () => {
  const actions = view({ harnesses: [READY_SIGNED_IN, UNSIGNED_WITH_NOTES] })
  expect(within(card('dsh')).queryByPlaceholderText(en.pathPlaceholder)).toBeNull()

  // Opening stages the stored path; saving trims and forwards it.
  fireEvent.click(within(card('dsh')).getByRole('button', { name: en.setPath }))
  const input = within(card('dsh')).getByPlaceholderText(en.pathPlaceholder) as HTMLInputElement
  expect(input.value).toBe('/custom/dsh')
  fireEvent.change(input, { target: { value: '  /new/path  ' } })
  fireEvent.click(within(card('dsh')).getByRole('button', { name: en.savePath }))
  expect(actions.saveBinaryPath).toHaveBeenCalledWith('dsh', '/new/path')
  expect(within(card('dsh')).queryByPlaceholderText(en.pathPlaceholder)).toBeNull()

  // An empty draft clears the override instead of writing whitespace.
  fireEvent.click(within(card('dsh')).getByRole('button', { name: en.setPath }))
  fireEvent.change(within(card('dsh')).getByPlaceholderText(en.pathPlaceholder), { target: { value: '   ' } })
  fireEvent.click(within(card('dsh')).getByRole('button', { name: en.savePath }))
  expect(actions.saveBinaryPath).toHaveBeenCalledWith('dsh', null)

  // Cancel closes the form without writing.
  fireEvent.click(within(card('zcode')).getByRole('button', { name: en.setPath }))
  fireEvent.change(within(card('zcode')).getByPlaceholderText(en.pathPlaceholder), { target: { value: '/tmp/z' } })
  fireEvent.click(within(card('zcode')).getByRole('button', { name: en.cancel }))
  expect(within(card('zcode')).queryByPlaceholderText(en.pathPlaceholder)).toBeNull()
  expect(actions.saveBinaryPath).not.toHaveBeenCalledWith('zcode', expect.anything())

  // The stored override offers a one-click clear.
  fireEvent.click(within(card('dsh')).getByRole('button', { name: en.clearPath }))
  expect(actions.saveBinaryPath).toHaveBeenCalledWith('dsh', null)
})

it('wires one-click install and sign-in, showing streamed progress and login details', () => {
  const actions = view({ harnesses: [NOT_INSTALLED, UNSIGNED_WITH_NOTES] })

  fireEvent.click(within(card('codex')).getByRole('button', { name: en.installNow }))
  expect(actions.provision).toHaveBeenCalledWith('codex')
  fireEvent.click(within(card('zcode')).getByRole('button', { name: en.signIn }))
  expect(actions.login).toHaveBeenCalledWith('zcode')

  act(() => {
    actions.store.set({
      ...actions.store.getSnapshot(),
      provisioning: {
        codex: { harnessId: asId('codex'), stage: 'downloading', message: 'Fetching package', percent: 35 },
      },
      logins: {
        zcode: { url: 'https://login.example.com/device', code: 'ABCD-1234', done: false },
      },
    })
  })
  expect(within(card('codex')).getByRole('status').textContent).toBe('downloading · Fetching package · 35%')
  expect(within(card('codex')).getByRole('button', { name: en.installing })).toBeTruthy()
  expect(within(card('zcode')).getByText('https://login.example.com/device')).toBeTruthy()
  expect(within(card('zcode')).getByText('ABCD-1234')).toBeTruthy()
  expect(within(card('zcode')).getByRole('button', { name: en.signingIn })).toBeTruthy()

  act(() => {
    actions.store.set({
      ...actions.store.getSnapshot(),
      logins: { zcode: { url: 'https://login.example.com/device', code: 'ABCD-1234', done: true } },
    })
  })
  expect(within(card('zcode')).getByRole('status').textContent).toBe(en.loginDone)
})
