/**
 * In-process behaviors of the harness registry: registration lifetime,
 * ordering, caching, single-flight refresh, contained probe-stage failures,
 * and the Remote methods' outcomes.
 */
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { fakeProbe, FULL_CAPABILITIES, harness, READY_INSTALL } from './harness.ts'
import type {
  HarnessCliSession, HarnessId, HarnessInstallState, HarnessProbe, HarnessProbeEnvironment, HarnessProvisionProgress,
} from '../src/types.ts'

const id = (name: string): HarnessId => brandString<HarnessId>(name)
const rpcFixture = fileURLToPath(new URL('./fixtures/rpc.mjs', import.meta.url))
const echoFixture = fileURLToPath(new URL('./fixtures/echo.mjs', import.meta.url))

/** The not-installed state the connectivity refusals quote verbatim. */
const NOT_INSTALLED: HarnessInstallState = {
  kind: 'not-installed', canAutoProvision: true, provisionHint: 'run dsh harness install',
}

it('registers probes, orders them by order with registration ties, and removes them on dispose', async () => {
  const { ctx } = await harness()
  const late = fakeProbe({ id: 'late', order: 5 })
  const lateTwin = fakeProbe({ id: 'late-twin', order: 5 })
  const early = fakeProbe({ id: 'early', order: 1 })
  const disposeLate = ctx.harnesses.register(late.probe)
  const disposeLateTwin = ctx.harnesses.register(lateTwin.probe)
  const disposeEarly = ctx.harnesses.register(early.probe)

  expect(ctx.harnesses.get(id('late'))).toBe(late.probe)
  expect(ctx.harnesses.get(id('absent'))).toBeUndefined()
  expect(ctx.harnesses.probes().map(probe => probe.id)).toEqual([id('early'), id('late'), id('late-twin')])

  // HMR safety: disposing the caller's registration removes the probe and its cached descriptor.
  disposeLate()
  expect(ctx.harnesses.get(id('late'))).toBeUndefined()
  expect(ctx.harnesses.probes()).toEqual([early.probe, lateTwin.probe])
  const rows = await ctx.harnesses.list()
  expect(rows.map(row => row.id)).toEqual([id('early'), id('late-twin')])

  disposeLate()
  disposeLateTwin()
  disposeEarly()
})

it('rejects a second probe with the same id', async () => {
  const { ctx } = await harness()
  const { probe } = fakeProbe({ id: 'duplicate' })
  const dispose = ctx.harnesses.register(probe)
  expect(() => ctx.harnesses.register(probe)).toThrow('Duplicate harness probe: duplicate')
  dispose()
})

it('removes a probe and its cached descriptor when the registering plugin unloads', async () => {
  const { ctx } = await harness()
  const { probe, calls } = fakeProbe({ id: 'plugin-owned' })
  const owner = Object.assign((scope: Context) => {
    scope.harnesses.register(probe)
  }, { inject: ['harnesses'] })
  const fiber = ctx.plugin(owner)
  await fiber
  expect(ctx.harnesses.probes().map(entry => entry.id)).toEqual([id('plugin-owned')])
  expect((await ctx.harnesses.list()).map(row => row.id)).toEqual([id('plugin-owned')])
  expect(calls.discover).toBe(1)

  await fiber.dispose()
  expect(ctx.harnesses.probes()).toEqual([])
  expect(ctx.harnesses.get(id('plugin-owned'))).toBeUndefined()
  expect(await ctx.harnesses.list()).toEqual([])
})

it('binds a registration made through a scoped inject context to that scope', async () => {
  const { ctx } = await harness()
  const { probe } = fakeProbe({ id: 'scoped' })
  const holder = ctx.inject(['harnesses'], (scope) => {
    scope.harnesses.register(probe)
  })
  await holder
  expect(ctx.harnesses.probes().map(entry => entry.id)).toEqual([id('scoped')])
  await holder.dispose()
  expect(ctx.harnesses.probes()).toEqual([])
})

it('probes every registered harness on the first list and serves the cache afterwards', async () => {
  const { ctx } = await harness()
  const beta = fakeProbe({ id: 'beta', order: 1 })
  const alpha = fakeProbe({ id: 'alpha', order: 2 })
  ctx.harnesses.register(beta.probe)
  ctx.harnesses.register(alpha.probe)

  const first = await ctx.harnesses.list()
  expect(beta.calls.discover).toBe(1)
  expect(alpha.calls.discover).toBe(1)
  expect(first.map(row => row.id)).toEqual([id('beta'), id('alpha')])
  expect(first[0]).toMatchObject({
    id: id('beta'), order: 1, displayName: 'Fake harness', brandIcon: null, capabilities: FULL_CAPABILITIES,
    install: READY_INSTALL, auth: { kind: 'authenticated', accountLabel: 'fixture@example.com', method: 'cli-login' },
    models: [{ id: 'fake-large', displayName: 'Fake Large', isDefault: true }],
    quota: { remainingPercent: 42, resetsAt: '2026-01-01T00:00:00Z' },
    errors: [],
  })

  const second = await ctx.harnesses.list()
  expect(beta.calls.discover).toBe(1)
  expect(alpha.calls.discover).toBe(1)
  expect(second).toEqual(first)
})

it('probes only the newly registered harness on a list after a late registration', async () => {
  const { ctx } = await harness()
  const alpha = fakeProbe({ id: 'alpha', order: 1 })
  ctx.harnesses.register(alpha.probe)
  const first = await ctx.harnesses.list()
  expect(first.map(row => row.id)).toEqual([id('alpha')])
  expect(alpha.calls.discover).toBe(1)

  const beta = fakeProbe({ id: 'beta', order: 2 })
  ctx.harnesses.register(beta.probe)
  const second = await ctx.harnesses.list()
  expect(second.map(row => row.id)).toEqual([id('alpha'), id('beta')])
  expect(alpha.calls.discover).toBe(1)
  expect(beta.calls.discover).toBe(1)
})

it('refreshAll re-probes every registered harness in display order', async () => {
  const { ctx } = await harness()
  const beta = fakeProbe({ id: 'beta', order: 1 })
  const alpha = fakeProbe({ id: 'alpha', order: 2 })
  ctx.harnesses.register(beta.probe)
  ctx.harnesses.register(alpha.probe)
  await ctx.harnesses.list()

  const rows = await ctx.harnesses.refreshAll()
  expect(rows.map(row => row.id)).toEqual([id('beta'), id('alpha')])
  expect(beta.calls.discover).toBe(2)
  expect(alpha.calls.discover).toBe(2)
})

it('shares one in-flight probe run between concurrent refreshes of the same harness', async () => {
  const { ctx } = await harness()
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  let discovers = 0
  const gated: HarnessProbe = {
    id: id('gated'),
    order: 1,
    displayName: 'Gated harness',
    capabilities: FULL_CAPABILITIES,
    async discover() {
      discovers++
      await gate
      return READY_INSTALL
    },
    async checkConnectivity() {
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
  }
  ctx.harnesses.register(gated)

  const first = ctx.harnesses.refresh(id('gated'))
  const second = ctx.harnesses.refresh(id('gated'))
  expect(discovers).toBe(1)
  release()
  const firstResult = await first
  await expect(second).resolves.toBe(firstResult)
  expect(discovers).toBe(1)
})

it('drains an in-flight refresh before updateConfig re-probes with the persisted overrides', async () => {
  const { ctx } = await harness()
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  let discovers = 0
  let lastOverrides: HarnessProbeEnvironment['overrides'] | undefined
  const gated: HarnessProbe = {
    id: id('gated'),
    order: 1,
    displayName: 'Gated harness',
    capabilities: FULL_CAPABILITIES,
    async discover(environment: HarnessProbeEnvironment) {
      discovers++
      lastOverrides = environment.overrides
      await gate
      return READY_INSTALL
    },
    async checkConnectivity() {
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
  }
  ctx.harnesses.register(gated)

  const inflight = ctx.harnesses.refresh(id('gated'))
  const updated = ctx.harnesses.updateConfig(id('gated'), { binaryPath: '/bin/updated' })
  expect(discovers).toBe(1)
  release()
  await inflight
  await expect(updated).resolves.toMatchObject({ id: id('gated') })
  expect(discovers).toBe(2)
  expect(lastOverrides).toEqual({ binaryPath: '/bin/updated' })
})

it('saves the config even when the drained in-flight refresh was cancelled by its caller', async () => {
  const { ctx } = await harness()
  const controller = new AbortController()
  let discovers = 0
  let lastOverrides: HarnessProbeEnvironment['overrides'] | undefined
  const gated: HarnessProbe = {
    id: id('beta'),
    order: 1,
    displayName: 'Gated harness',
    capabilities: FULL_CAPABILITIES,
    async discover(environment: HarnessProbeEnvironment) {
      discovers++
      lastOverrides = environment.overrides
      // The drained first run hangs until its caller's signal aborts; the registry then
      // rethrows the abort reason because the signal is aborted at that point.
      if (discovers === 1) {
        await new Promise<never>((_resolve, reject) => {
          const onAbort = (): void => { reject(new Error('cancelled while discover was in flight')) }
          if (environment.signal.aborted) {
            onAbort()
            return
          }
          environment.signal.addEventListener('abort', onAbort, { once: true })
        })
      }
      return READY_INSTALL
    },
    async checkConnectivity() {
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
  }
  ctx.harnesses.register(gated)

  const inflight = ctx.harnesses.refresh(id('beta'), controller.signal)
  const saved = ctx.harnesses.updateConfig(id('beta'), { binaryPath: '/custom/beta' }, undefined)
  controller.abort()
  await expect(inflight).rejects.toThrow()
  // The cancelled drained run did not fail the save, and the fresh probe saw the persisted override.
  await expect(saved).resolves.toMatchObject({ id: id('beta') })
  expect(discovers).toBe(2)
  expect(lastOverrides).toEqual({ binaryPath: '/custom/beta' })

  const after = await ctx.harnesses.refresh(id('beta'))
  expect(after.install).toEqual(READY_INSTALL)
  expect(lastOverrides).toEqual({ binaryPath: '/custom/beta' })
  expect(discovers).toBe(3)
})

it('keeps a disposed probe\'s late result out of a re-registered id\'s cache', async () => {
  const { ctx } = await harness()
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  let discovers = 0
  const outgoing: HarnessProbe = {
    id: id('replaced'),
    order: 1,
    displayName: 'Outgoing harness',
    capabilities: FULL_CAPABILITIES,
    async discover() {
      discovers++
      await gate
      return READY_INSTALL
    },
    async checkConnectivity() {
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
  }
  const dispose = ctx.harnesses.register(outgoing)
  const inflight = ctx.harnesses.refreshAll()
  dispose()

  const incoming = fakeProbe({ id: 'replaced', displayName: 'Incoming harness' })
  ctx.harnesses.register(incoming.probe)
  release()
  // The outgoing run's result is not cached for the re-registered id, and the
  // incoming probe joined the batch only as a registration, so the settled
  // refreshAll carries no descriptor for it yet.
  expect(await inflight).toEqual([])

  const rows = await ctx.harnesses.list()
  expect(rows.map(row => row.displayName)).toEqual(['Incoming harness'])
  expect(incoming.calls.discover).toBe(1)
  expect(discovers).toBe(1)
})

it('contains a failed discover as an error install without running the other stages', async () => {
  const { ctx } = await harness()
  const failed = fakeProbe({
    id: 'failed', discoverError: new Error('executable missing'), auth: { kind: 'authenticated' },
  })
  const unnamed = fakeProbe({ id: 'unnamed', order: 2, discoverError: 'bare string failure' })
  ctx.harnesses.register(failed.probe)
  ctx.harnesses.register(unnamed.probe)

  const rows = await ctx.harnesses.list()
  expect(rows[0]).toMatchObject({
    id: id('failed'),
    install: { kind: 'error', message: 'executable missing' },
    auth: { kind: 'unknown' },
    models: [],
    errors: [],
  })
  expect(failed.calls.auth).toBe(0)
  expect(failed.calls.models).toBe(0)
  expect(failed.calls.quota).toBe(0)
  expect(rows[1]).toMatchObject({
    id: id('unnamed'),
    install: { kind: 'error', message: 'bare string failure' },
  })
})

it('records a rejected optional stage as an error entry and keeps the other stages\' results', async () => {
  const { ctx } = await harness()
  const { probe, calls } = fakeProbe({
    id: 'partial',
    authError: new Error('auth probe down'),
    modelsError: new Error('model listing down'),
    quotaError: 'quota strings fail too',
  })
  ctx.harnesses.register(probe)

  const [row] = await ctx.harnesses.list()
  expect(row).toMatchObject({
    install: READY_INSTALL,
    auth: { kind: 'unknown' },
    models: [],
    errors: [
      { stage: 'auth', message: 'auth probe down' },
      { stage: 'models', message: 'model listing down' },
      { stage: 'quota', message: 'quota strings fail too' },
    ],
  })
  expect(row?.quota).toBeUndefined()
  expect(calls.auth).toBe(1)
  expect(calls.models).toBe(1)
  expect(calls.quota).toBe(1)
})

it('treats absent optional members as unknown auth, no models, and no quota', async () => {
  const { ctx } = await harness()
  const minimal: HarnessProbe = {
    id: id('minimal'),
    order: 1,
    displayName: 'Minimal harness',
    capabilities: FULL_CAPABILITIES,
    async discover() {
      return READY_INSTALL
    },
    async checkConnectivity() {
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
  }
  ctx.harnesses.register(minimal)

  const [row] = await ctx.harnesses.list()
  expect(row).toMatchObject({
    install: READY_INSTALL,
    auth: { kind: 'unknown' },
    models: [],
    errors: [],
  })
  expect(row?.quota).toBeUndefined()
})

it('omits the quota field when readQuota resolves undefined', async () => {
  const { ctx } = await harness()
  const { probe } = fakeProbe({ id: 'unmetered', quota: undefined })
  ctx.harnesses.register(probe)

  const [row] = await ctx.harnesses.list()
  expect(row).toMatchObject({ install: READY_INSTALL, errors: [] })
  expect(row?.quota).toBeUndefined()
})

it('rethrows caller cancellation instead of caching a partial descriptor', async () => {
  const { ctx } = await harness()
  const cancelled = fakeProbe({ id: 'cancelled', discoverError: new Error('cancelled mid-discover') })
  const partialStages = fakeProbe({
    id: 'stages-cancelled', order: 2,
    authError: new Error('cancelled auth'), modelsError: new Error('cancelled models'), quotaError: new Error('cancelled quota'),
  })
  ctx.harnesses.register(cancelled.probe)
  ctx.harnesses.register(partialStages.probe)
  await ctx.harnesses.list()
  expect(partialStages.calls.discover).toBe(1)

  const controller = new AbortController()
  controller.abort()
  await expect(ctx.harnesses.refresh(id('cancelled'), controller.signal)).rejects.toThrow()
  await expect(ctx.harnesses.refresh(id('stages-cancelled'), controller.signal)).rejects.toThrow()
  // A cancelled refresh leaves the previous cache entry standing.
  const rows = await ctx.harnesses.list()
  expect(rows).toHaveLength(2)
  expect(rows[0]).toMatchObject({ id: id('cancelled'), install: { kind: 'error', message: 'cancelled mid-discover' } })
})

it('answers checkConnectivity from the cached ready install', async () => {
  const { ctx } = await harness()
  const { probe, calls } = fakeProbe({ id: 'ready' })
  ctx.harnesses.register(probe)
  await ctx.harnesses.list()

  const result = await ctx.harnesses.checkConnectivity(id('ready'))
  expect(result).toEqual({ ok: true, detail: 'handshake ok', durationMs: 12 })
  expect(calls.discover).toBe(1)
  expect(calls.connectivity).toBe(1)
})

it('rediscovers a harness whose cached install is not ready and refuses without calling the probe', async () => {
  const { ctx } = await harness()
  const options: { id: string; install: HarnessInstallState } = { id: 'recoverable', install: NOT_INSTALLED }
  const { probe, calls } = fakeProbe(options)
  ctx.harnesses.register(probe)
  await ctx.harnesses.list()
  expect(calls.discover).toBe(1)

  const refused = await ctx.harnesses.checkConnectivity(id('recoverable'))
  expect(refused).toEqual({ ok: false, reason: 'run dsh harness install', durationMs: 0 })
  expect(calls.discover).toBe(2)
  expect(calls.connectivity).toBe(0)

  // A rediscover that resolves a ready install hands the probe the handshake.
  options.install = READY_INSTALL
  const result = await ctx.harnesses.checkConnectivity(id('recoverable'))
  expect(result).toEqual({ ok: true, detail: 'handshake ok', durationMs: 12 })
  expect(calls.discover).toBe(3)
  expect(calls.connectivity).toBe(1)
})

it('reports a non-ready error install as a refused connectivity check', async () => {
  const { ctx } = await harness()
  const { probe } = fakeProbe({ id: 'broken', install: { kind: 'error', message: 'spawn failed' } })
  ctx.harnesses.register(probe)

  const result = await ctx.harnesses.checkConnectivity(id('broken'))
  expect(result).toEqual({ ok: false, reason: 'spawn failed', durationMs: 0 })
})

it('reports a failed discovery as a refused connectivity check', async () => {
  const { ctx } = await harness()
  const { probe, calls } = fakeProbe({ id: 'missing', discoverError: new Error('no executable') })
  ctx.harnesses.register(probe)

  const result = await ctx.harnesses.checkConnectivity(id('missing'))
  expect(result).toEqual({ ok: false, reason: 'no executable', durationMs: 0 })
  expect(calls.connectivity).toBe(0)
})

it('rejects Remote calls for an unknown harness with the id in the details', async () => {
  const { ctx } = await harness()
  const provisioned: HarnessProvisionProgress[] = []
  const collect = async (): Promise<void> => {
    for await (const item of ctx.harnesses.provision(id('ghost'))) provisioned.push(item)
  }
  await expect(ctx.harnesses.refresh(id('ghost'))).rejects.toMatchObject({
    code: 'harnesses/unknown-harness', details: { harnessId: 'ghost' },
  })
  await expect(ctx.harnesses.updateConfig(id('ghost'), { binaryPath: '/bin/ghost' })).rejects.toMatchObject({
    code: 'harnesses/unknown-harness', details: { harnessId: 'ghost' },
  })
  await expect(ctx.harnesses.checkConnectivity(id('ghost'))).rejects.toMatchObject({
    code: 'harnesses/unknown-harness', details: { harnessId: 'ghost' },
  })
  await expect(collect()).rejects.toMatchObject({
    code: 'harnesses/unknown-harness', details: { harnessId: 'ghost' },
  })
  expect(provisioned).toEqual([])
})

it('relays a probe provision stream and falls back to one failed item without the member', async () => {
  const { ctx } = await harness()
  const streaming: HarnessProbe = {
    id: id('provisionable'),
    order: 1,
    displayName: 'Provisionable harness',
    capabilities: FULL_CAPABILITIES,
    async discover() {
      return READY_INSTALL
    },
    async checkConnectivity() {
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
    async *provision() {
      yield { harnessId: id('provisionable'), stage: 'checking', message: 'looking for the executable' }
      yield { harnessId: id('provisionable'), stage: 'done', message: 'installed' }
    },
  }
  const minimal: HarnessProbe = {
    id: id('minimal'),
    order: 2,
    displayName: 'Minimal harness',
    capabilities: FULL_CAPABILITIES,
    async discover() {
      return READY_INSTALL
    },
    async checkConnectivity() {
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
  }
  ctx.harnesses.register(streaming)
  ctx.harnesses.register(minimal)

  const streamed: HarnessProvisionProgress[] = []
  for await (const item of ctx.harnesses.provision(id('provisionable'))) streamed.push(item)
  expect(streamed.map(item => item.stage)).toEqual(['checking', 'done'])

  const fallback: HarnessProvisionProgress[] = []
  for await (const item of ctx.harnesses.provision(id('minimal'))) fallback.push(item)
  expect(fallback).toEqual([{ harnessId: id('minimal'), stage: 'failed', message: 'Harness minimal does not support provisioning' }])
})

it('relays a probe login stream and falls back to one error item without the member', async () => {
  const { ctx } = await harness()
  const streaming: HarnessProbe = {
    id: id('loggable'),
    order: 1,
    displayName: 'Loggable harness',
    capabilities: FULL_CAPABILITIES,
    async discover() {
      return READY_INSTALL
    },
    async checkConnectivity() {
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
    async *login() {
      yield { kind: 'url', text: 'https://fixture.example/login' }
      yield { kind: 'done', text: 'signed in' }
    },
  }
  const minimal: HarnessProbe = {
    id: id('minimal'),
    order: 2,
    displayName: 'Minimal harness',
    capabilities: FULL_CAPABILITIES,
    async discover() {
      return READY_INSTALL
    },
    async checkConnectivity() {
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
  }
  ctx.harnesses.register(streaming)
  ctx.harnesses.register(minimal)

  const streamed: string[] = []
  for await (const event of ctx.harnesses.login(id('loggable'))) streamed.push(event.kind)
  expect(streamed).toEqual(['url', 'done'])

  const fallback: string[] = []
  for await (const event of ctx.harnesses.login(id('minimal'))) fallback.push(`${event.kind}: ${event.text}`)
  expect(fallback).toEqual(['error: Harness minimal does not support login'])
})

it('exposes the CLI helpers run and openSession on the probe environment', async () => {
  const { ctx } = await harness()
  const { probe, calls } = fakeProbe({ id: 'cli-helpers' })
  ctx.harnesses.register(probe)
  await ctx.harnesses.list()
  expect(typeof calls.lastEnvironment?.run).toBe('function')
  expect(typeof calls.lastEnvironment?.openSession).toBe('function')
})

it('closes a session its probe left open once list settles, and refuses the captured CLI afterwards', async () => {
  const { ctx } = await harness()
  let environment: HarnessProbeEnvironment | undefined
  let session: HarnessCliSession | undefined
  let pending: Promise<unknown> | undefined
  const leaker: HarnessProbe = {
    id: id('leaker'),
    order: 1,
    displayName: 'Leaking harness',
    capabilities: FULL_CAPABILITIES,
    async discover(current: HarnessProbeEnvironment) {
      environment = current
      session = await current.openSession([rpcFixture, 'hang'], { closeGraceMs: 100 })
      pending = session.request('silent')
      // The release rejects this while list is still settling; the handler keeps that rejection observed.
      pending.catch(() => {})
      return READY_INSTALL
    },
    async checkConnectivity() {
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
  }
  ctx.harnesses.register(leaker)
  await ctx.harnesses.list()
  // The leaked hang was terminated with the release, so its exit is already settled when list returns.
  await session?.exited
  await expect(pending).rejects.toMatchObject({ kind: 'closed' })
  expect(environment).toBeDefined()
  await expect(environment!.run([echoFixture, '--stdout', 'x'])).rejects.toMatchObject({
    name: 'HarnessCliError', kind: 'closed', message: 'the probe call that owned this CLI has finished',
  })
})

it('releases the CLI sessions a probe leaks through checkConnectivity, provision, and login', async () => {
  const { ctx } = await harness()
  const leaked: HarnessCliSession[] = []
  /** Leave one silent session open, for the release to close behind the probe call. */
  const leaveOpen = async (environment: HarnessProbeEnvironment): Promise<void> => {
    leaked.push(await environment.openSession([rpcFixture, 'silent']))
  }
  const leaky: HarnessProbe = {
    id: id('leaky'),
    order: 1,
    displayName: 'Leaky harness',
    capabilities: FULL_CAPABILITIES,
    async discover() {
      return READY_INSTALL
    },
    async checkConnectivity(environment: HarnessProbeEnvironment) {
      await leaveOpen(environment)
      return { ok: true, detail: 'ok', durationMs: 1 }
    },
    async *provision(environment: HarnessProbeEnvironment) {
      await leaveOpen(environment)
      yield { harnessId: id('leaky'), stage: 'checking', message: 'leaking a session' }
    },
    async *login(environment: HarnessProbeEnvironment) {
      await leaveOpen(environment)
      yield { kind: 'done', text: 'leaked' }
    },
  }
  ctx.harnesses.register(leaky)
  await ctx.harnesses.list()

  await ctx.harnesses.checkConnectivity(id('leaky'))
  await leaked[0]?.exited

  // A consumer that stops reading early releases the generator's environment through its return.
  for await (const item of ctx.harnesses.provision(id('leaky'))) {
    expect(item.stage).toBe('checking')
    break
  }
  await leaked[1]?.exited

  const events: string[] = []
  for await (const event of ctx.harnesses.login(id('leaky'))) events.push(event.kind)
  expect(events).toEqual(['done'])
  await leaked[2]?.exited
})
