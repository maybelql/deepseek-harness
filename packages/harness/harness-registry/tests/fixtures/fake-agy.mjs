/** Antigravity fixture: `--version`, `models`, `usage --json`, and the `acp --stdio` JSON-RPC handshake for the Antigravity probe suite. */

import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)

if (args[0] === '--version') {
  if (process.env.FAKE_AGY_VERSION_FAIL === '1') process.exit(1)
  if (process.env.FAKE_AGY_VERSION_STDERR === '1') {
    process.stderr.write('agy version 1.5.27\n')
    process.exit(0)
  }
  if (process.env.FAKE_AGY_VERSION_NONE === '1') {
    process.stdout.write('ready\n')
    process.exit(0)
  }
  process.stdout.write('1.5.27\n')
  process.exit(0)
}

if (args[0] === 'models') {
  process.stdout.write('Fetching available models...\n')
  process.stdout.write('gemini-x\tGemini X\n')
  process.stdout.write('gemini-y\tGemini Y\n')
  if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE === 'true') process.stdout.write('update-flag\tauto-update disabled\n')
  process.exit(0)
}

if (args[0] === 'usage' && args[1] === '--json') {
  if (process.env.FAKE_AGY_USAGE_GARBAGE === '1') {
    process.stdout.write('not json\n')
    process.exit(0)
  }
  if (process.env.FAKE_AGY_LOGGED_OUT === '1') {
    process.stdout.write(`${JSON.stringify({ status: 'error', command: { name: 'usage', data: { groups: [] } } })}\n`)
    process.exit(1)
  }
  const buckets = process.env.FAKE_AGY_NO_RESET === '1'
    ? [
        { id: 'b1', window: '5h', remaining_fraction: 0.25 },
        { id: 'b2', window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-12-13T05:00:00Z' },
      ]
    : [
        { id: 'b1', window: '5h', remaining_fraction: 0.25, reset_time: '2026-12-11T05:00:00Z' },
        { id: 'b2', window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-12-13T05:00:00Z' },
      ]
  process.stdout.write(`${JSON.stringify({ status: 'success', command: { name: 'usage', data: { groups: [{ name: 'Antigravity', buckets }] } } })}\n`)
  process.exit(0)
}

if (args[0] === 'acp' && args[1] === '--stdio') {
  if (process.env.FAKE_AGY_ACP_EXIT === '1') process.exit(2)
  const readline = createInterface({ input: process.stdin })
  readline.on('close', () => process.exit(0))
  readline.on('line', (line) => {
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      return
    }
    if (frame === null || typeof frame !== 'object' || frame.method !== 'initialize' || frame.id === undefined) return
    emit(process.env.FAKE_AGY_ACP_BARE === '1'
      ? { id: frame.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } }
      : {
          id: frame.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
            authMethods: [],
          },
        })
  })
} else {
  process.exit(1)
}
