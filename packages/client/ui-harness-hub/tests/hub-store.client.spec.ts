/**
 * The hub controller against scripted `harnesses` Remote answers: roster reads
 * (success, refusal, in-flight refusal), per-harness actions (replace-in-place,
 * self-check outcomes, config writes, busy refusal), transport throws treated
 * as refusals, and roster reloads pruning keyed entries of vanished ids.
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { RemoteError, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import type { HarnessDescriptor, HarnessId } from '@deepseek-ai/dsh-api-remotes/client'
import { HarnessHubController } from '../src/client/hub-store.ts'

const asId = (id: string): HarnessId => id as HarnessId

/** One ready, signed-in descriptor fixture. */
function descriptor(id: string, overrides: Partial<HarnessDescriptor> = {}): HarnessDescriptor {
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

/** Handler scripts for the `harnesses` Remote face; absent handlers fall back to a permissive default. */
interface FaceHandlers {
  list?: () => Promise<unknown>
  refreshAll?: () => Promise<unknown>
  refresh?: (id: string) => Promise<unknown>
  updateConfig?: (id: string, patch: { binaryPath?: string | null; defaultPermissionMode?: string | null }) => Promise<unknown>
  checkConnectivity?: (id: string) => Promise<unknown>
  provision?: (id: string) => AsyncIterable<unknown>
  login?: (id: string) => AsyncIterable<unknown>
}

/** The spec's bench: one Context whose `harnesses` Remote answers through `handlers`, and a controller over it. */
async function bench(handlers: FaceHandlers = {}) {
  const calls: string[] = []
  const face = {
    list: () => {
      calls.push('list')
      return (handlers.list ?? (() => Promise.resolve({ ok: true, value: [] })))()
    },
    refreshAll: () => {
      calls.push('refreshAll')
      return (handlers.refreshAll ?? (() => Promise.resolve({ ok: true, value: [] })))()
    },
    refresh: (id: string) => {
      calls.push(`refresh:${id}`)
      return (handlers.refresh ?? ((scriptId: string) => Promise.resolve({ ok: true, value: descriptor(scriptId) })))(id)
    },
    updateConfig: (id: string, patch: { binaryPath?: string | null; defaultPermissionMode?: string | null }) => {
      calls.push(`updateConfig:${id}:${JSON.stringify(patch)}`)
      return (handlers.updateConfig ?? ((scriptId: string) => Promise.resolve({ ok: true, value: descriptor(scriptId) })))(id, patch)
    },
    checkConnectivity: (id: string) => {
      calls.push(`check:${id}`)
      return (handlers.checkConnectivity ?? (() => Promise.resolve({
        ok: true,
        value: { ok: true, detail: 'handshake ok', durationMs: 5 },
      })))(id)
    },
    provision: (id: string) => {
      calls.push(`provision:${id}`)
      return (handlers.provision ?? (() => (async function* () {
        yield { harnessId: asId(id), stage: 'done', message: 'installed' }
      })()))(id)
    },
    login: (id: string) => {
      calls.push(`login:${id}`)
      return (handlers.login ?? (() => (async function* () {
        yield { kind: 'done', text: id }
      })()))(id)
    },
  }
  const ctx = new Context()
  new TestRemote(ctx, { harnesses: face })
  return { ctx, calls, controller: new HarnessHubController(ctx) }
}

describe('HarnessHubController', () => {
  it('loads the roster into the ready state', async () => {
    const b = await bench({ list: () => Promise.resolve({ ok: true, value: [descriptor('dsh'), descriptor('codex')] }) })

    await b.controller.load()

    const state = b.controller.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.error).toBeNull()
    expect(state.harnesses.map(row => row.id)).toEqual([asId('dsh'), asId('codex')])
    expect(state.busy).toEqual([])
  })

  it('reports a refused load as the section error', async () => {
    const b = await bench({
      list: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'host refused', {}) }),
    })

    await b.controller.load()

    expect(b.controller.store.getSnapshot()).toMatchObject({ status: 'error', error: 'host refused' })
  })

  it('refuses a second roster read while one is in flight', async () => {
    const gate = Promise.withResolvers<undefined>()
    const b = await bench({ list: () => gate.promise.then(() => ({ ok: true as const, value: [descriptor('dsh')] })) })
    const first = b.controller.load()

    await b.controller.load()

    gate.resolve(undefined)
    await first
    expect(b.calls).toEqual(['list'])
    expect(b.controller.store.getSnapshot().harnesses.map(row => row.id)).toEqual([asId('dsh')])
  })

  it('treats a thrown roster read as a refusal', async () => {
    const b = await bench({ list: () => Promise.reject(new Error('connection lost')) })

    await b.controller.load()

    expect(b.controller.store.getSnapshot()).toMatchObject({ status: 'error', error: 'connection lost' })
  })

  it('formats a thrown non-Error failure through its string form', async () => {
    const b = await bench({ list: () => Promise.reject('string failure') })

    await b.controller.load()

    expect(b.controller.store.getSnapshot()).toMatchObject({ status: 'error', error: 'string failure' })
  })

  it('re-reads the roster on refreshAll', async () => {
    const roster = [descriptor('dsh'), descriptor('codex'), descriptor('claude')]
    const b = await bench({ refreshAll: () => Promise.resolve({ ok: true, value: roster }) })

    await b.controller.refreshAll()

    expect(b.calls).toEqual(['refreshAll'])
    expect(b.controller.store.getSnapshot()).toMatchObject({ status: 'ready', error: null })
    expect(b.controller.store.getSnapshot().harnesses.map(row => row.id)).toEqual(roster.map(row => row.id))
  })

  it('reports a refused refreshAll as the section error', async () => {
    const b = await bench({
      refreshAll: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 're-probe refused', {}) }),
    })

    await b.controller.refreshAll()

    expect(b.controller.store.getSnapshot()).toMatchObject({ status: 'error', error: 're-probe refused' })
  })

  it('refuses a refreshAll while a roster read is in flight', async () => {
    const gate = Promise.withResolvers<undefined>()
    const b = await bench({ refreshAll: () => gate.promise.then(() => ({ ok: true as const, value: [descriptor('dsh')] })) })
    const first = b.controller.refreshAll()

    await b.controller.refreshAll()

    gate.resolve(undefined)
    await first
    expect(b.calls).toEqual(['refreshAll'])
    expect(b.controller.store.getSnapshot().harnesses.map(row => row.id)).toEqual([asId('dsh')])
  })

  it('drops keyed entries for ids that vanished from the roster', async () => {
    let roster = [descriptor('dsh'), descriptor('codex')]
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: roster }),
      updateConfig: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'write refused', {}) }),
    })
    await b.controller.load()
    await b.controller.check('dsh')
    await b.controller.savePermissionMode('codex', 'plan')
    expect(b.controller.store.getSnapshot().checks.dsh).toBeDefined()
    expect(b.controller.store.getSnapshot().actionErrors.codex).toBe('write refused')

    roster = [descriptor('dsh')]
    await b.controller.load()

    const state = b.controller.store.getSnapshot()
    expect(Object.keys(state.checks)).toEqual(['dsh'])
    expect(Object.keys(state.actionErrors)).toEqual(['dsh'])
  })

  it('replaces one descriptor in place on refresh', async () => {
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: [descriptor('dsh'), descriptor('codex')] }),
      refresh: id => Promise.resolve({ ok: true, value: descriptor(id, { order: 99 }) }),
    })
    await b.controller.load()

    await b.controller.refresh('codex')

    const harnesses = b.controller.store.getSnapshot().harnesses
    expect(harnesses.map(row => row.order)).toEqual([10, 99])
    expect(b.controller.store.getSnapshot().busy).toEqual([])
  })

  it('records a refused refresh in actionErrors', async () => {
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: [descriptor('codex')] }),
      refresh: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'probe refused', {}) }),
    })
    await b.controller.load()

    await b.controller.refresh('codex')

    const state = b.controller.store.getSnapshot()
    expect(state.actionErrors.codex).toBe('probe refused')
    expect(state.busy).toEqual([])
  })

  it('refuses a per-harness action while its harness is busy', async () => {
    const gate = Promise.withResolvers<undefined>()
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: [descriptor('dsh')] }),
      refresh: () => gate.promise.then(() => ({ ok: true as const, value: descriptor('dsh') })),
    })
    await b.controller.load()
    const running = b.controller.refresh('dsh')

    await b.controller.refresh('dsh')

    gate.resolve(undefined)
    await running
    expect(b.calls.filter(call => call.startsWith('refresh:'))).toEqual(['refresh:dsh'])
    expect(b.controller.store.getSnapshot().actionErrors.dsh).toBeUndefined()
  })

  it('treats a thrown per-harness action as a refusal', async () => {
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: [descriptor('dsh')] }),
      refresh: () => Promise.reject(new Error('socket closed')),
    })
    await b.controller.load()

    await b.controller.refresh('dsh')

    const state = b.controller.store.getSnapshot()
    expect(state.actionErrors.dsh).toBe('socket closed')
    expect(state.busy).toEqual([])
  })

  it('stores ok and failed self-check outcomes per harness', async () => {
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: [descriptor('dsh'), descriptor('codex')] }),
      checkConnectivity: id => Promise.resolve({
        ok: true as const,
        value: id === 'dsh'
          ? { ok: true as const, detail: 'handshake ok', durationMs: 12 }
          : { ok: false as const, reason: 'timed out', durationMs: 30 },
      }),
    })
    await b.controller.load()

    await b.controller.check('dsh')
    await b.controller.check('codex')

    expect(b.controller.store.getSnapshot().checks).toEqual({
      dsh: { ok: true, detail: 'handshake ok', durationMs: 12 },
      codex: { ok: false, reason: 'timed out', durationMs: 30 },
    })
  })

  it('records a refused check in actionErrors', async () => {
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: [descriptor('dsh')] }),
      checkConnectivity: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'check refused', {}) }),
    })
    await b.controller.load()

    await b.controller.check('dsh')

    const state = b.controller.store.getSnapshot()
    expect(state.actionErrors.dsh).toBe('check refused')
    expect(state.checks.dsh).toBeUndefined()
  })

  it('writes a binary path and replaces the descriptor in place', async () => {
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: [descriptor('dsh'), descriptor('codex')] }),
      updateConfig: (id, patch) => Promise.resolve({
        ok: true,
        value: descriptor(id, {
          overrides: typeof patch.binaryPath === 'string' ? { binaryPath: patch.binaryPath } : {},
        }),
      }),
    })
    await b.controller.load()

    await b.controller.saveBinaryPath('codex', '/custom/codex')

    expect(b.calls).toContain('updateConfig:codex:{"binaryPath":"/custom/codex"}')
    const harnesses = b.controller.store.getSnapshot().harnesses
    expect(harnesses.map(row => row.id)).toEqual([asId('dsh'), asId('codex')])
    expect(harnesses[1]!.overrides.binaryPath).toBe('/custom/codex')
  })

  it('clears a binary path with null', async () => {
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: [descriptor('dsh', { overrides: { binaryPath: '/custom/dsh' } })] }),
    })
    await b.controller.load()

    await b.controller.saveBinaryPath('dsh', null)

    expect(b.calls).toContain('updateConfig:dsh:{"binaryPath":null}')
  })

  it('writes a permission mode and clears it with null', async () => {
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: [descriptor('dsh')] }),
      updateConfig: (id, patch) => Promise.resolve({
        ok: true,
        value: descriptor(id, { overrides: { defaultPermissionMode: (patch.defaultPermissionMode ?? undefined) as never } }),
      }),
    })
    await b.controller.load()

    await b.controller.savePermissionMode('dsh', 'accept-edits')
    expect(b.calls).toContain('updateConfig:dsh:{"defaultPermissionMode":"accept-edits"}')
    expect(b.controller.store.getSnapshot().harnesses[0]!.overrides.defaultPermissionMode).toBe('accept-edits')

    await b.controller.savePermissionMode('dsh', null)
    expect(b.calls).toContain('updateConfig:dsh:{"defaultPermissionMode":null}')
  })

  it('records a save refusal and clears it on the next success', async () => {
    let refuse = true
    const b = await bench({
      list: () => Promise.resolve({ ok: true, value: [descriptor('dsh')] }),
      updateConfig: (id, patch) => refuse
        ? Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'write refused', {}) })
        : Promise.resolve({
          ok: true,
          value: descriptor(id, { overrides: { defaultPermissionMode: (patch.defaultPermissionMode ?? undefined) as never } }),
        }),
    })
    await b.controller.load()

    await b.controller.savePermissionMode('dsh', 'plan')
    expect(b.controller.store.getSnapshot().actionErrors.dsh).toBe('write refused')

    refuse = false
    await b.controller.savePermissionMode('dsh', 'plan')
    expect(b.controller.store.getSnapshot().actionErrors.dsh).toBeUndefined()
    expect(b.controller.store.getSnapshot().harnesses[0]!.overrides.defaultPermissionMode).toBe('plan')
  })

  it('streams provisioning progress and records a failed stage', async () => {
    const b = await bench({
      provision: () => (async function* () {
        yield { harnessId: asId('codex'), stage: 'checking', message: 'Checking tools' }
        yield { harnessId: asId('codex'), stage: 'downloading', message: 'Fetching', percent: 40 }
      })(),
    })

    await b.controller.provision('codex')

    expect(b.calls).toEqual(['provision:codex'])
    expect(b.controller.store.getSnapshot()).toMatchObject({
      provisioning: { codex: { harnessId: asId('codex'), stage: 'downloading', message: 'Fetching', percent: 40 } },
      busy: [],
    })
    expect(b.controller.store.getSnapshot().actionErrors.codex).toBeUndefined()

    const failed = await bench({
      provision: () => (async function* () {
        yield { harnessId: asId('codex'), stage: 'failed', message: 'npm failed' }
      })(),
    })
    await failed.controller.provision('codex')
    expect(failed.controller.store.getSnapshot().provisioning.codex).toMatchObject({ stage: 'failed', message: 'npm failed' })
    expect(failed.controller.store.getSnapshot().actionErrors.codex).toBe('npm failed')
    expect(failed.controller.store.getSnapshot().busy).toEqual([])
  })

  it('streams login URL, device code, completion, and failure events', async () => {
    const b = await bench({
      login: () => (async function* () {
        yield { kind: 'url', text: 'https://login.example.com/device' }
        yield { kind: 'code', text: 'ABCD-1234' }
        yield { kind: 'done', text: 'ok' }
      })(),
    })

    await b.controller.login('codex')

    expect(b.calls).toEqual(['login:codex'])
    expect(b.controller.store.getSnapshot().logins.codex).toEqual({
      url: 'https://login.example.com/device', code: 'ABCD-1234', done: true,
    })
    expect(b.controller.store.getSnapshot().busy).toEqual([])

    const failed = await bench({
      login: () => (async function* () {
        yield { kind: 'error', text: 'login refused' }
      })(),
    })
    await failed.controller.login('codex')
    expect(failed.controller.store.getSnapshot().logins.codex).toMatchObject({ error: 'login refused', done: false })
    expect(failed.controller.store.getSnapshot().actionErrors.codex).toBe('login refused')
    expect(failed.controller.store.getSnapshot().busy).toEqual([])
  })

  it('treats a thrown stream as a refusal and refuses re-entry while busy', async () => {
    const gate = Promise.withResolvers<undefined>()
    const b = await bench({
      provision: () => (async function* () {
        await gate.promise
        throw new Error('stream lost')
      })(),
    })
    const running = b.controller.provision('codex')
    await b.controller.provision('codex')
    gate.resolve(undefined)
    await running
    expect(b.calls).toEqual(['provision:codex'])
    expect(b.controller.store.getSnapshot().actionErrors.codex).toBe('stream lost')
    expect(b.controller.store.getSnapshot().busy).toEqual([])
  })
})
