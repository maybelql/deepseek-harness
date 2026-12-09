/** Line-delimited JSON-RPC fixture: answers each request per its `method` for the CLI session suite. */

import { createInterface } from 'node:readline'

const emit = (frame) => {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

let hangPending = false
let hostAnswer = null

const readline = createInterface({ input: process.stdin })
readline.on('close', () => {
  // A clean exit on stdin's end, except while a hang is pending.
  if (!hangPending) process.exit(0)
})

readline.on('line', (line) => {
  if (line.trim() === '') return
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    return
  }
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return
  // The host's answer to a request this fixture sent with id 1000.
  if (frame.method === undefined && frame.id === 1000 && hostAnswer !== null) {
    const answer = hostAnswer
    hostAnswer = null
    answer(frame)
    return
  }
  if (typeof frame.method !== 'string') return
  // Outbound frames echo the request's own jsonrpc field when it carried one.
  const envelope = 'jsonrpc' in frame ? { jsonrpc: frame.jsonrpc } : {}
  const reply = (payload) => {
    emit({ ...envelope, ...payload })
  }
  switch (frame.method) {
    case 'echo':
      reply({ id: frame.id, result: frame.params })
      return
    case 'shape':
      reply({ id: frame.id, result: Object.keys(frame).sort() })
      return
    case 'fail':
      reply({ id: frame.id, error: { code: -32000, message: 'boom', data: { x: 1 } } })
      return
    case 'progress':
      emit({ ...envelope, method: 'progress', params: { n: 1 } })
      reply({ id: frame.id, result: 'done' })
      return
    case 'ask':
      hostAnswer = (answer) => {
        reply('result' in answer
          ? { id: frame.id, result: { handled: answer.result, error: null } }
          : { id: frame.id, result: { handled: null, error: answer.error } })
      }
      emit({ ...envelope, id: 1000, method: 'host/ping', params: { n: 1 } })
      return
    case 'garbage': {
      process.stdout.write('not json\r\n')
      process.stdout.write('\n')
      process.stdout.write('[1,2]\n')
      process.stdout.write('null\n')
      process.stdout.write('"quoted"\n')
      process.stdout.write('{}\n')
      process.stdout.write('{"id":9999,"result":"late"}\n')
      process.stderr.write('warn: noisy\n')
      reply({ id: frame.id, result: 'ok' })
      return
    }
    case 'silent':
      return
    case 'crash':
      process.stderr.write('fatal: config missing\n', () => {
        process.exit(3)
      })
      return
    case 'hang':
      // Stop reading stdin for good: destroying the read side breaks the host's pipe.
      hangPending = true
      process.stdin.destroy()
      setInterval(() => {}, 10_000)
      return
    case 'byenow':
      process.exit(0)
      return
    default:
      return
  }
})
