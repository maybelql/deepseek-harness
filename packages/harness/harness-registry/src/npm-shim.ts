/**
 * npm's Windows shims (`codex.cmd`, `claude.cmd`) cannot be started directly: the subprocess
 * seam launches programs without a shell. A shim is rewritten into the command its last
 * line forwards to.
 * @module
 */

import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, join, sep } from 'node:path'
import { HarnessCliError } from './cli.ts'

/**
 * The interpreter that runs the shim's script: the `node.exe` beside the shim when one is present, else the bare
 * `node`, which the CLI helpers resolve against PATH like any named program.
 * @param dir - the shim's directory.
 * @returns the interpreter program.
 */
async function nodeProgram(dir: string): Promise<string> {
  const beside = join(dir, 'node.exe')
  try {
    await stat(beside)
    return beside
  } catch {
    return 'node'
  }
}

/**
 * Rewrite one shim segment: the shim's directory placeholders expand to the shim's directory, and the remaining
 * backslashes become the platform separator, so a fixture shim also decodes when a test forces `win32` on another
 * operating system.
 * @param segment - one double-quoted segment of the shim's last line.
 * @param dir - the shim's directory.
 * @returns the segment rewritten for the spawn platform.
 */
function shimSegment(segment: string, dir: string): string {
  return segment.replaceAll('%~dp0', `${dir}${sep}`).replaceAll('%dp0%', dir).replaceAll('\\', sep)
}

/**
 * Rewrite one spawn request naming an npm shim into the command the shim forwards to. On any other platform, or
 * when the resolved program is not a `.cmd`/`.bat` shim, the resolved executable stands and the arguments pass
 * through. A shim is read as UTF-8 and decoded from its last non-empty line's double-quoted segments: a first
 * segment of `%_prog%` names a script run by Node, and any other first segment names the real executable.
 * @param argv - the caller's argv; `argv[0]` is the program the caller named.
 * @param resolved - the executable path the subprocess seam resolved `argv[0]` to.
 * @param platform - the platform the probe call runs on.
 * @returns the argv to spawn, with the decoded program (and script, for a Node shim) at its head.
 * @throws HarnessCliError `protocol` when the shim's last line forwards to nothing recognizable.
 */
export async function spawnableArgv(argv: readonly string[], resolved: string, platform: NodeJS.Platform): Promise<readonly string[]> {
  const extension = extname(resolved).toLowerCase()
  if (platform !== 'win32' || (extension !== '.cmd' && extension !== '.bat')) return [resolved, ...argv.slice(1)]
  const dir = dirname(resolved)
  const source = await readFile(resolved, 'utf8')
  const lines = source.split(/\r?\n/u).filter(line => line.trim() !== '')
  const last = lines[lines.length - 1] ?? ''
  const segments = (last.match(/"([^"]*)"/gu) ?? []).map(quoted => quoted.slice(1, -1))
  const first = segments[0]
  if (first === undefined) {
    throw new HarnessCliError('protocol', `${resolved} is not a recognized npm shim; point the harness binary path at its real executable`)
  }
  if (first === '%_prog%') {
    const script = segments[1]
    if (script === undefined) {
      throw new HarnessCliError('protocol', `${resolved} is not a recognized npm shim; point the harness binary path at its real executable`)
    }
    return [await nodeProgram(dir), shimSegment(script, dir), ...argv.slice(1)]
  }
  return [shimSegment(first, dir), ...argv.slice(1)]
}
