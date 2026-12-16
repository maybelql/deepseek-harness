/** Claude Code fixture: `--version`, `auth status`, and the `-p` stream-json control channel for the Claude probe suite. */

import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)

if (args[0] === '--version') {
  process.stdout.write('2.1.319 (Claude Code)\n')
  process.exit(0)
}

if (args[0] === 'auth' && args[1] === 'status') {
  if (process.env.FAKE_CLAUDE_AUTH_GARBAGE === '1') {
    process.stdout.write('not json\n')
    process.exit(1)
  }
  const loggedIn = process.env.FAKE_CLAUDE_LOGGED_IN === '1'
  const authMethod = process.env.FAKE_CLAUDE_AUTH_METHOD_BLANK === '1' ? '' : (loggedIn ? 'claude.ai' : 'none')
  process.stdout.write(`${JSON.stringify({ loggedIn, authMethod, apiProvider: 'firstParty' })}\n`)
  process.exit(loggedIn ? 0 : 1)
}

if (args[0] === '-p') {
  if (process.env.FAKE_CLAUDE_CRASH === '1') {
    process.stderr.write('fatal: broken install\n')
    process.exit(3)
  }
  const readline = createInterface({ input: process.stdin })
  readline.on('close', () => process.exit(0))
  readline.on('line', (line) => {
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      return
    }
    if (frame === null || typeof frame !== 'object' || frame.type !== 'control_request') return
    if (process.env.FAKE_CLAUDE_CONTROL_HANG === '1') return
    // The non-protocol noise a real session carries: covers the host's frame filtering before the answer.
    process.stdout.write('null\n')
    process.stdout.write('"quoted"\n')
    emit({ type: 'system', subtype: 'init' })
    emit({ type: 'control_response' })
    emit({ type: 'control_response', response: null })
    emit({ type: 'control_response', response: { request_id: 'stale', subtype: 'success', response: { models: [] } } })
    const models = [
      { value: 'default', displayName: 'Default (recommended)', supportedEffortLevels: ['low', 'high'] },
      { value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'medium', 'high'] },
      // A minimal model: no display name, no effort levels.
      { value: 'opus' },
    ]
    if (process.env.FAKE_CLAUDE_CONTROL_ERROR === '1') {
      emit({ type: 'control_response', response: { request_id: frame.request_id, subtype: 'error', error: 'no models' } })
      return
    }
    emit({ type: 'control_response', response: { request_id: frame.request_id, subtype: 'success', response: { models } } })
  })
}
