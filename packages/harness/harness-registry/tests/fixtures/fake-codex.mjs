/** Codex fixture: a `--version` print plus a line-delimited JSON-RPC `app-server` for the Codex probe suite. */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const emit = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)

if (args[0] === '--version') {
  if (process.env.FAKE_CODEX_VERSION_FAIL === '1') {
    process.stderr.write('codex: broken install\n')
    process.exit(1)
  }
  process.stdout.write('codex-cli 0.167.0\n')
  process.exit(0)
}

if (args[0] !== 'app-server') process.exit(1)

// One marker file per app-server process, so a suite can count the sessions the probes opened.
const sessionDir = process.env.FAKE_CODEX_SESSION_DIR
if (sessionDir !== undefined) {
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, `${String(process.pid)}.session`), '')
}

const MODELS = [
  {
    id: 'm1',
    model: 'gpt-test-1',
    displayName: 'GPT Test 1',
    hidden: false,
    isDefault: true,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'high', description: '' }],
  },
  {
    id: 'm2',
    model: 'gpt-test-2',
    displayName: 'GPT Test 2',
    hidden: true,
    isDefault: false,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [],
  },
  // A minimal entry: no model, no display name, no effort options, so the host's optional-field mapping is
  // exercised on every axis the full entries above cannot reach.
  { id: 'm3', hidden: false, isDefault: false },
]

const accountAnswer = () => {
  const mode = process.env.FAKE_CODEX_ACCOUNT
  if (mode === 'chatgpt') return { account: { type: 'chatgpt', email: 'dev@example.com', planType: 'pro' }, requiresOpenaiAuth: true }
  if (mode === 'chatgpt-plain') return { account: { type: 'chatgpt' }, requiresOpenaiAuth: true }
  if (mode === 'chatgpt-empty') return { account: { type: 'chatgpt', email: '' }, requiresOpenaiAuth: true }
  if (mode === 'apikey') return { account: { type: 'apiKey' }, requiresOpenaiAuth: false }
  if (mode === 'absent') return { requiresOpenaiAuth: false }
  return { account: null, requiresOpenaiAuth: process.env.FAKE_CODEX_OPENAI_REQUIRED === '1' }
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
  if (frame === null || typeof frame !== 'object' || frame.method === undefined || frame.id === undefined) return
  if (frame.method === 'initialize') {
    if (process.env.FAKE_CODEX_FAIL_INIT === '1') {
      emit({ id: frame.id, error: { code: -32000, message: 'boom' } })
      return
    }
    emit({
      id: frame.id,
      result: {
        userAgent: 'dsh/0.167.0 (test)',
        codexHome: `/sessions/${String(process.pid)}`,
        platformFamily: 'windows',
        platformOs: 'test OS',
      },
    })
    return
  }
  if (frame.method === 'account/read') {
    emit({ id: frame.id, result: accountAnswer() })
    return
  }
  if (frame.method === 'model/list') {
    // With no account switch set, the log noise a real server writes on exit lands on stderr.
    if (process.env.FAKE_CODEX_ACCOUNT === undefined) process.stderr.write('\u001b[31mERROR\u001b[0m noisy log\n')
    emit({ id: frame.id, result: { data: MODELS, nextCursor: null } })
    return
  }
  emit({ id: frame.id, error: { code: -32601, message: `Method not found: ${String(frame.method)}` } })
})
