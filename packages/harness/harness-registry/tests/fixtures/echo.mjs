/** One-shot run fixture: prints what its flags name, then exits with `--exit`. */

const args = process.argv.slice(2)

/** The value after `name` on the command line, or undefined when the flag is absent. */
const value = (name) => {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

const stdoutText = value('--stdout')
if (stdoutText !== undefined) process.stdout.write(stdoutText)
const stderrText = value('--stderr')
if (stderrText !== undefined) process.stderr.write(stderrText)
if (args.includes('--flood')) {
  // Two writes: the head-overflow flip lands mid-stream, with more chunks still to follow.
  process.stdout.write('x'.repeat(600_000))
  process.stdout.write('x'.repeat(500_000))
}
if (args.includes('--cwd')) process.stdout.write(`${process.cwd()}\n`)
const name = value('--env')
if (name !== undefined) process.stdout.write(`${process.env[name] ?? '<unset>'}\n`)
const sleepMs = Number(value('--sleep') ?? '0')
if (Number.isFinite(sleepMs) && sleepMs > 0) {
  setTimeout(() => {}, sleepMs)
}
process.exitCode = Number(value('--exit') ?? '0')
