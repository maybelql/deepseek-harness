/**
 * The probe CLI helpers over the real local subprocess runtime: bounded one-shot runs, npm shim decoding, and
 * newline-delimited JSON sessions with JSON-RPC dispatch, deadlines, diagnostics, and release.
 */
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import { createProbeCli, HarnessCliError, HarnessCliRpcError, type ProbeCli } from '../src/cli.ts'
import { spawnableArgv } from '../src/npm-shim.ts'
import type { HarnessCliInbound } from '../src/types.ts'

const echoFixture = fileURLToPath(new URL('./fixtures/echo.mjs', import.meta.url))
const rpcFixture = fileURLToPath(new URL('./fixtures/rpc.mjs', import.meta.url))

/** One probe CLI over the real local subprocess runtime, with a fresh temp home directory. */
interface ProbeCliFixture {
  cli: ProbeCli
  ctx: Context
  home: string
}

/** Options a test may pin on its fixture: the environment's abort signal and platform. */
interface ProbeCliOptions {
  signal?: AbortSignal
  platform?: NodeJS.Platform
}

/**
 * Mount one real Context with the local subprocess runtime and build the probe CLI on it.
 * @param options - the environment's signal and platform overrides.
 * @returns the CLI, its context, and the temp home directory.
 */
async function probeCli(options: ProbeCliOptions = {}): Promise<ProbeCliFixture> {
  // Registered first so it runs last: the context disposal terminates the children that hold the directory.
  const home = await mkdtemp(join(tmpdir(), 'dsh-harness-cli-'))
  onTestFinished(async () => { await rm(home, { recursive: true, force: true }) })
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LocalSubprocess)
  const cli = createProbeCli({
    subprocess: ctx.subprocess,
    signal: options.signal ?? new AbortController().signal,
    timeoutMs: 15_000,
    homeDir: home,
    platform: options.platform ?? process.platform,
  })
  return { cli, ctx, home }
}

/**
 * The rejection value of a call, for tests that branch on the error itself. The rejection handler is attached at
 * call time, so a failure that lands while the test does other work is never unhandled.
 * @param run - the call whose rejection is captured.
 * @returns the reason the call rejected.
 */
function rejectionOf(run: Promise<unknown>): Promise<unknown> {
  return run.then(() => { throw new Error('the call should have failed') }, (reason: unknown) => reason)
}

/**
 * A temporary directory registered for cleanup with the current test.
 * @param prefix - the temp directory name prefix.
 * @returns the directory path.
 */
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
  return dir
}

it('run collects stdout, stderr, and a nonzero exit code as a result, not a rejection', async () => {
  const { cli } = await probeCli()
  const result = await cli.run([process.execPath, echoFixture, '--stdout', 'hello', '--stderr', 'warned', '--exit', '3'])
  expect(result).toEqual({ exitCode: 3, signal: null, stdout: 'hello', stderr: 'warned' })
})

it('run defaults the cwd to the home directory and honors the cwd and env options', async () => {
  const { cli, home } = await probeCli()
  expect(await cli.run([process.execPath, echoFixture, '--cwd'])).toMatchObject({ stdout: `${await realpath(home)}\n` })
  const other = join(home, 'elsewhere')
  await mkdir(other)
  expect(await cli.run([process.execPath, echoFixture, '--cwd'], { cwd: other })).toMatchObject({ stdout: `${await realpath(other)}\n` })
  expect(await cli.run([process.execPath, echoFixture, '--env', 'HARNESS_FIXTURE_TOKEN'], { env: { HARNESS_FIXTURE_TOKEN: 'forwarded' } }))
    .toMatchObject({ stdout: 'forwarded\n' })
  expect(await cli.run([process.execPath, echoFixture, '--env', 'HARNESS_FIXTURE_TOKEN_ABSENT'])).toMatchObject({ stdout: '<unset>\n' })
})

it('run keeps the stderr tail in whole UTF-8 characters', async () => {
  const { cli } = await probeCli()
  // 5462 three-byte characters = 16386 bytes; the 16 KiB tail cuts two bytes into the first character.
  const result = await cli.run([process.execPath, echoFixture, '--stderr', '€'.repeat(5462)])
  expect(result.stderr).toBe('€'.repeat(5461))
})

it('run rejects with a timeout error naming the command and the deadline, carrying the stderr so far', async () => {
  const { cli } = await probeCli()
  // The run's finally awaits the process exit, so the process is gone when the rejection lands.
  const caught = await rejectionOf(cli.run([process.execPath, echoFixture, '--stderr', 'progress so far', '--sleep', '60000'], { timeoutMs: 1000 }))
  expect(caught).toBeInstanceOf(HarnessCliError)
  const error = caught as HarnessCliError
  expect(error.kind).toBe('timeout')
  expect(error.message).toContain('--stderr progress so far --sleep 60000')
  expect(error.message).toContain('timed out after 1000ms')
  expect(error.detail).toContain('progress so far')
}, 15_000)

it('run rethrows the environment abort reason instead of a HarnessCliError', async () => {
  const controller = new AbortController()
  const { cli } = await probeCli({ signal: controller.signal })
  const caught = rejectionOf(cli.run([process.execPath, echoFixture, '--sleep', '60000']))
  // Aborting after the spawn: the deadline signal terminates the child, the readers end, and the
  // environment's own reason is rethrown unwrapped.
  await new Promise((resolve) => { setTimeout(resolve, 500) })
  controller.abort(new Error('probe call cancelled'))
  const reason = await caught
  expect(reason).not.toBeInstanceOf(HarnessCliError)
  expect((reason as Error).message).toBe('probe call cancelled')
}, 15_000)

it('run rejects with the seam\'s executable-not-found error for a program that does not exist', async () => {
  const { cli, home } = await probeCli()
  await expect(cli.run([join(home, 'no-such-tool.exe'), '--version'])).rejects.toThrow('no-such-tool.exe')
})

it('run refuses a timeout hint that is zero, negative, or not a number', async () => {
  const { cli } = await probeCli()
  for (const timeoutMs of [0, -5, Number.NaN]) {
    await expect(cli.run([process.execPath, echoFixture], { timeoutMs })).rejects.toThrow('timeoutMs must be a positive finite number')
  }
})

it('run and openSession refuse an argv that names no program', async () => {
  const { cli } = await probeCli()
  await expect(cli.run([])).rejects.toMatchObject({ kind: 'protocol', message: 'argv must name a program at argv[0]' })
  await expect(cli.openSession([])).rejects.toMatchObject({ kind: 'protocol', message: 'argv must name a program at argv[0]' })
})

it('run rejects with kind output when stdout overflows its 1 MiB head', async () => {
  const { cli } = await probeCli()
  const caught = await rejectionOf(cli.run([process.execPath, echoFixture, '--flood']))
  expect(caught).toBeInstanceOf(HarnessCliError)
  expect((caught as HarnessCliError).kind).toBe('output')
  expect((caught as Error).message).toContain('wrote more than 1048576 bytes to stdout')
}, 20_000)

it('spawnableArgv passes a non-win32 platform and a non-shim path through unchanged', async () => {
  const argv = ['codex', '--version']
  expect(await spawnableArgv(argv, 'C:\\tools\\codex.CMD', 'linux')).toEqual(['C:\\tools\\codex.CMD', '--version'])
  expect(await spawnableArgv(argv, '/usr/bin/codex', 'win32')).toEqual(['/usr/bin/codex', '--version'])
})

it('spawnableArgv decodes the two npm shim shapes and rejects an unrecognized one', async () => {
  const dir = await tempDir('dsh-harness-shim-')
  const scriptShim = join(dir, 'script.cmd')
  await writeFile(scriptShim, [
    '@echo off',
    'SET "NODE_EXE=%~dp0\\node.exe"',
    'IF NOT EXIST "%NODE_EXE%" SET "NODE_EXE=node"',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\echo.mjs" %*',
    '',
  ].join('\r\n'))
  const executableShim = join(dir, 'executable.cmd')
  await writeFile(executableShim, ['@echo off', '"%dp0%\\tool.exe"   %*'].join('\r\n'))
  const executableBat = join(dir, 'executable.bat')
  await writeFile(executableBat, ['@echo off', '"%dp0%\\tool.exe"   %*'].join('\r\n'))
  const unrecognizedShim = join(dir, 'unrecognized.cmd')
  await writeFile(unrecognizedShim, ['@echo off', 'echo done'].join('\r\n'))
  const progOnlyShim = join(dir, 'prog-only.cmd')
  await writeFile(progOnlyShim, ['@echo off', '"%_prog%" %*'].join('\r\n'))
  const blankShim = join(dir, 'blank.cmd')
  await writeFile(blankShim, '   \r\n\t\n')

  // No node.exe beside the shim: the script runs under the bare `node`, which the helpers resolve against PATH.
  expect(await spawnableArgv(['tool'], scriptShim, 'win32')).toEqual(['node', join(dir, 'echo.mjs')])
  expect(await spawnableArgv(['tool'], executableShim, 'win32')).toEqual([join(dir, 'tool.exe')])
  expect(await spawnableArgv(['tool'], executableBat, 'win32')).toEqual([join(dir, 'tool.exe')])
  await expect(spawnableArgv(['tool'], unrecognizedShim, 'win32')).rejects.toMatchObject({ kind: 'protocol' })
  await expect(spawnableArgv(['tool'], progOnlyShim, 'win32')).rejects.toMatchObject({ kind: 'protocol' })
  await expect(spawnableArgv(['tool'], blankShim, 'win32')).rejects.toMatchObject({ kind: 'protocol' })

  const withNode = await tempDir('dsh-harness-shim-node-')
  await writeFile(join(withNode, 'node.exe'), 'only a file for stat to find, never spawned')
  await writeFile(join(withNode, 'script.cmd'), [
    '@echo off',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\echo.mjs" %*',
  ].join('\r\n'))
  expect(await spawnableArgv(['tool'], join(withNode, 'script.cmd'), 'win32'))
    .toEqual([join(withNode, 'node.exe'), join(withNode, 'echo.mjs')])
})

it('run end to end decodes a fixture shim and serves the decoded script through the resolved node', async () => {
  const { cli, home } = await probeCli({ platform: 'win32' })
  await writeFile(join(home, 'echo.mjs'), await readFile(echoFixture))
  const shim = join(home, 'fixture.cmd')
  await writeFile(shim, [
    '@echo off',
    'SET "NODE_EXE=%~dp0\\node.exe"',
    'IF NOT EXIST "%NODE_EXE%" SET "NODE_EXE=node"',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\echo.mjs" %*',
  ].join('\r\n'), { mode: 0o755 })
  const result = await cli.run([shim, '--stdout', 'hi'])
  expect(result.stdout).toBe('hi')
}, 15_000)

it('a spawn failure propagates unchanged and a session reports it through exited', async () => {
  const { cli, home } = await probeCli()
  const broken = join(home, 'broken-cli')
  await writeFile(broken, 'this file is not a program\n')
  await chmod(broken, 0o755)
  await expect(cli.run([broken])).rejects.toThrow()
  const session = await cli.openSession([broken])
  const exit = await session.exited
  expect(exit.exitCode).toBeNull()
  expect(exit.signal).toBeNull()
  expect(exit.diagnostics).not.toBe('')
})

it('openSession serves requests and shapes frames per the jsonrpc option', async () => {
  const { cli, home } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  const frames: unknown[] = []
  const disposeFrames = session.onFrame((frame) => { frames.push(frame) })
  expect(await session.request('echo', { value: 42 })).toEqual({ value: 42 })
  // No params: the frame carries only jsonrpc, id, and method.
  expect(await session.request('shape')).toEqual(['id', 'jsonrpc', 'method'])
  expect(await session.request('shape', { x: 1 })).toEqual(['id', 'jsonrpc', 'method', 'params'])
  const bare = await cli.openSession([process.execPath, rpcFixture, 'silent'], { jsonrpc: false, cwd: home })
  expect(await bare.request('shape')).toEqual(['id', 'method'])
  expect(await bare.request('echo', 'text')).toBe('text')
  disposeFrames()
  await session.close()
  await bare.close()
  expect(frames.length).toBeGreaterThan(0)
}, 15_000)

it('an error response rejects with HarnessCliRpcError carrying code, message, and data', async () => {
  const { cli } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  const caught = await rejectionOf(session.request('fail'))
  expect(caught).toBeInstanceOf(HarnessCliRpcError)
  const error = caught as HarnessCliRpcError
  expect(error.code).toBe(-32000)
  expect(error.message).toBe('boom')
  expect(error.data).toEqual({ x: 1 })
  await session.close()
})

it('a request deadline rejects with kind timeout, forgets the request, and keeps the session serving', async () => {
  const { cli } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  const caught = await rejectionOf(session.request('silent', undefined, { timeoutMs: 120 }))
  expect(caught).toBeInstanceOf(HarnessCliError)
  expect((caught as HarnessCliError).kind).toBe('timeout')
  expect((caught as Error).message).toBe('silent timed out after 120ms')
  // The garbage output carries a response frame for an id this side never sent; dispatch ignores it.
  expect(await session.request('garbage')).toBe('ok')
  expect(await session.request('echo', 'after')).toBe('after')
  await session.close()
})

it('notifications reach onNotification listeners until disposed', async () => {
  const { cli } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  const seen: HarnessCliInbound[] = []
  const dispose = session.onNotification((notification) => { seen.push(notification) })
  expect(await session.request('progress')).toBe('done')
  expect(seen).toEqual([{ method: 'progress', params: { n: 1 } }])
  session.notify('host/note', { n: 2 })
  dispose()
  await session.request('progress')
  expect(seen).toHaveLength(1)
  await session.close()
})

it('peer requests are answered from the handler, mapped errors included, and the disposer restores the previous one', async () => {
  const { cli } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  const seenRequests: HarnessCliInbound[] = []
  const restoreFirst = session.onRequest((request) => {
    seenRequests.push(request)
    return { pong: 1 }
  })
  expect(await session.request('ask')).toEqual({ handled: { pong: 1 }, error: null })
  expect(seenRequests[0]).toEqual({ method: 'host/ping', params: { n: 1 }, id: 1000 })

  // An async handler resolves before answering; a void result answers as null.
  const restoreSecond = session.onRequest(async (request) => {
    await Promise.resolve()
    seenRequests.push(request)
    return undefined
  })
  expect(await session.request('ask')).toEqual({ handled: null, error: null })

  const restoreThird = session.onRequest(() => {
    throw new Error('host exploded')
  })
  expect(await session.request('ask')).toEqual({ handled: null, error: { code: -32000, message: 'host exploded' } })

  const restoreFourth = session.onRequest(() => {
    throw new HarnessCliRpcError(-31234, 'custom failure', { y: 2 })
  })
  expect(await session.request('ask')).toEqual({ handled: null, error: { code: -31234, message: 'custom failure', data: { y: 2 } } })

  const restoreFifth = session.onRequest(() => {
    throw new HarnessCliRpcError(-1, 'bare')
  })
  expect(await session.request('ask')).toEqual({ handled: null, error: { code: -1, message: 'bare' } })

  // Disposers restore the handler that was active before their own call, and undefined removes the handler.
  restoreFifth()
  expect(await session.request('ask')).toEqual({ handled: null, error: { code: -31234, message: 'custom failure', data: { y: 2 } } })
  restoreFourth()
  restoreThird()
  expect(await session.request('ask')).toEqual({ handled: null, error: null })
  restoreSecond()
  expect(await session.request('ask')).toEqual({ handled: { pong: 1 }, error: null })
  restoreFirst()
  expect(await session.request('ask')).toEqual({ handled: null, error: { code: -32601, message: 'Method not found: host/ping' } })
  await session.close()
}, 15_000)

it('a process crash fails its pending request with kind exited and the later requests with kind closed', async () => {
  const { cli } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  const doomed = session.request('crash')
  const failed = expect(doomed).rejects.toMatchObject({ kind: 'exited' })
  const exit = await session.exited
  expect(exit.exitCode).toBe(3)
  expect(exit.signal).toBeNull()
  expect(exit.diagnostics).toContain('fatal: config missing')
  await failed
  const caught = await rejectionOf(doomed)
  expect((caught as Error).message).toContain('exited before answering crash (exit code 3)')
  expect((caught as HarnessCliError).detail).toContain('fatal: config missing')
  await expect(session.request('echo', 'x')).rejects.toMatchObject({ kind: 'closed', name: 'HarnessCliError' })
})

it('garbage lines land in exited diagnostics instead of breaking the session', async () => {
  const { cli } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  expect(await session.request('garbage')).toBe('ok')
  await session.close()
  const exit = await session.exited
  expect(exit.exitCode).toBe(0)
  expect(exit.diagnostics).toContain('not json')
  expect(exit.diagnostics).toContain('[1,2]')
  expect(exit.diagnostics).toContain('warn: noisy')
})

it('close ends stdin, resolves once the process exits on its own, rejects pending requests, and is idempotent', async () => {
  const { cli } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  const pending = session.request('silent')
  const failed = expect(pending).rejects.toMatchObject({ kind: 'closed' })
  await session.close()
  await session.close()
  await failed
  // The silent server exits on the closed stdin's end, well inside the default close grace.
  expect((await session.exited).exitCode).toBe(0)

  // A server that already exited: close ends stdin without terminating anything, and the second close is harmless.
  const spent = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  spent.notify('byenow')
  await spent.exited
  await spent.close()
  await spent.close()
  expect((await spent.exited).exitCode).toBe(0)
})

it('close terminates a process that ignores the closed stdin, and a broken stdin lands in diagnostics', async () => {
  const { cli } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'hang'], { closeGraceMs: 100 })
  const pending = session.request('hang')
  const failed = expect(pending).rejects.toMatchObject({ kind: 'closed' })
  // The hang server destroys its own stdin right after the request; this megabyte write stays pending in our
  // stream and then fails on the broken pipe, landing in diagnostics instead of throwing.
  session.write({ big: 'x'.repeat(1_000_000) })
  await session.close()
  await failed
  const exit = await session.exited
  expect(exit).toBeDefined()
  expect(exit.diagnostics).not.toBe('')
}, 15_000)

it('an aborted environment signal rejects pending requests with its reason and ends the process', async () => {
  const controller = new AbortController()
  const { cli } = await probeCli({ signal: controller.signal })
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  const caught = rejectionOf(session.request('silent'))
  controller.abort(new Error('probe call cancelled'))
  const reason = await caught
  expect(reason).not.toBeInstanceOf(HarnessCliError)
  expect((reason as Error).message).toBe('probe call cancelled')
  await session.exited
  await session.close()
})

it('notify and write after the session ended are no-ops, and a throwing frame listener cannot break the session', async () => {
  const { cli } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  session.notify('byenow')
  await session.exited
  expect(() => { session.notify('late') }).not.toThrow()
  expect(() => { session.write({ late: true }) }).not.toThrow()

  const other = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  other.write({ raw: true })
  other.onFrame(() => {
    throw 'listener exploded'
  })
  expect(await other.request('echo', 'still works')).toBe('still works')
  await other.close()
  expect((await other.exited).diagnostics).toContain('listener exploded')
})

it('release closes every open session and refuses later CLI calls', async () => {
  const { cli } = await probeCli()
  const session = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  await cli.release()
  await session.exited
  await expect(session.request('echo', 'x')).rejects.toMatchObject({ kind: 'closed' })
  await expect(cli.run([process.execPath, echoFixture, '--stdout', 'x'])).rejects.toMatchObject({
    name: 'HarnessCliError', kind: 'closed', message: 'the probe call that owned this CLI has finished',
  })
  await expect(cli.openSession([process.execPath, rpcFixture, 'silent'])).rejects.toMatchObject({ kind: 'closed' })
  await cli.release()
})

it('a protocol line longer than 16 MiB ends the session with kind protocol and terminates the process', async () => {
  const { cli } = await probeCli()
  // Barely over the bound: the newline arrives with the chunk that crosses it, so the emitted line is rejected.
  const overEmit = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  const floodedEmit = overEmit.request('echo', { big: 'x'.repeat(16 * 1024 * 1024 + 2048) })
  await expect(floodedEmit).rejects.toMatchObject({ kind: 'protocol' })
  await overEmit.exited

  // A megabyte over the bound: the unterminated rest crosses the bound long before any newline.
  const overRest = await cli.openSession([process.execPath, rpcFixture, 'silent'])
  const floodedRest = overRest.request('echo', { big: 'x'.repeat(16 * 1024 * 1024 + 1024 * 1024) })
  await expect(floodedRest).rejects.toMatchObject({ kind: 'protocol' })
  await overRest.exited
}, 60_000)
