#!/usr/bin/env node
/**
 * Zero-dependency stdio-to-HTTP MCP bridge for the DSH collaboration server.
 *
 * Usage:
 *   node dsh-collab-mcp-stdio.mjs --port <port> --ticket-file <path>
 *
 * Reads newline-delimited JSON-RPC 2.0 MCP messages from stdin, attaches the
 * Bearer token read from the ticket file, POSTs each message to
 * `http://127.0.0.1:<port>/mcp`, and writes newline-delimited JSON responses
 * to stdout. Nothing is read from environment variables or MCP headers, which
 * keeps the bridge compatible with ACP clients that reject `env`/`headers`.
 */

import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

function parseArguments(argv) {
  let portText
  let ticketFile
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--port') {
      portText = argv[index + 1]
      index += 1
    } else if (argument.startsWith('--port=')) {
      portText = argument.slice('--port='.length)
    } else if (argument === '--ticket-file') {
      ticketFile = argv[index + 1]
      index += 1
    } else if (argument.startsWith('--ticket-file=')) {
      ticketFile = argument.slice('--ticket-file='.length)
    } else if (argument === '--help' || argument === '-h') {
      process.stderr.write('usage: dsh-collab-mcp-stdio.mjs --port <port> --ticket-file <path>\n')
      process.exit(0)
    } else {
      throw new Error(`unknown argument: ${argument}`)
    }
  }
  if (portText === undefined || portText.length === 0) throw new Error('missing --port <port>')
  if (!/^[0-9]+$/u.test(portText)) throw new Error(`invalid --port: ${portText}`)
  const port = Number(portText)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error(`invalid --port: ${portText}`)
  if (ticketFile === undefined || ticketFile.length === 0) throw new Error('missing --ticket-file <path>')
  return { port, ticketFile }
}

function writeJsonLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function expectsResponse(message) {
  if (Array.isArray(message)) return message.some(item => expectsResponse(item))
  if (typeof message !== 'object' || message === null) return true
  return Object.hasOwn(message, 'id') && message.id !== undefined
}

function requestId(message) {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return null
  const id = message.id
  if (typeof id === 'string' || typeof id === 'number' || id === null) return id
  return null
}

function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

async function readTicket(ticketFile) {
  const token = (await readFile(ticketFile, 'utf8')).trim()
  if (token.length === 0) throw new Error('ticket file is empty')
  return token
}

async function forward(port, ticketFile, message) {
  const expectsReply = expectsResponse(message)
  let token
  try {
    token = await readTicket(ticketFile)
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error)
    process.stderr.write(`dsh-collab-mcp-stdio: cannot read ticket file: ${messageText}\n`)
    return expectsReply ? errorResponse(requestId(message), -32000, `cannot read ticket file: ${messageText}`) : undefined
  }
  let response
  try {
    response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(message),
    })
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error)
    process.stderr.write(`dsh-collab-mcp-stdio: request failed: ${messageText}\n`)
    return expectsReply ? errorResponse(requestId(message), -32000, `request failed: ${messageText}`) : undefined
  }
  const text = await response.text()
  if (response.status === 202 || response.status === 204 || (text.length === 0 && !expectsReply)) return undefined
  if (text.length > 0) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (parsed !== undefined) {
      const isJsonRpcError = typeof parsed === 'object' && parsed !== null && 'jsonrpc' in parsed
      if (response.ok || isJsonRpcError) return expectsReply ? parsed : undefined
    }
  }
  if (!expectsReply) return undefined
  const detail = text.length > 0 ? `: ${text}` : ''
  return errorResponse(requestId(message), -32000, `HTTP ${response.status} from collaboration MCP server${detail}`)
}

async function main() {
  let options
  try {
    options = parseArguments(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`dsh-collab-mcp-stdio: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
    return
  }
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      writeJsonLine(errorResponse(null, -32700, 'Parse error'))
      continue
    }
    if (typeof message !== 'object' || message === null) {
      writeJsonLine(errorResponse(null, -32600, 'Invalid Request'))
      continue
    }
    const response = await forward(options.port, options.ticketFile, message)
    if (response !== undefined) writeJsonLine(response)
  }
}

main().catch((error) => {
  process.stderr.write(`dsh-collab-mcp-stdio: fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
})
