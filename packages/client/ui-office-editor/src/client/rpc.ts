/** Session-file address decoding and browser-safe byte encoding for the Office editor Remote. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import type { OfficeDocumentRef, OfficeFormat } from './types.ts'

/**
 * Resolve a tab resource address to its Session id and workspace path.
 * @param address - `dsh-resource://file/session/<sessionId>/<path>` address.
 * @returns the Session and path handed to the editor Remote.
 * @throws when the address is not a session-scoped file address.
 */
export function hostFileOf(address: string): OfficeDocumentRef {
  const parsed = parseFileAddress(address)
  if (parsed?.scope !== 'session') throw new Error(`ui-office-editor: not a session file address "${address}"`)
  return { sessionId: parsed.sessionId as SessionId, path: parsed.path }
}

/**
 * Detect the Office format from a filename suffix.
 * @param path - workspace path or filename.
 * @returns the supported format.
 * @throws when the suffix is not docx, pptx, or xlsx.
 */
export function formatOfPath(path: string): OfficeFormat {
  const normalized = path.replaceAll('\\', '/')
  const name = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
  if (name.endsWith('.docx')) return 'docx'
  if (name.endsWith('.pptx')) return 'pptx'
  if (name.endsWith('.xlsx')) return 'xlsx'
  throw new Error('ui-office-editor: unsupported file format')
}

/**
 * Encode bytes as standard Base64 without Node buffers.
 * @param bytes - complete file bytes.
 * @returns Base64 text accepted by the editor Remote.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

/**
 * Decode standard Base64 into an owned byte array.
 * @param base64 - Base64 document bytes.
 * @returns the decoded bytes.
 */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}
