/** Shared Office editor types and injected remote operations. */
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Office formats owned by this renderer. */
export type OfficeFormat = 'docx' | 'pptx' | 'xlsx'

/** Session-scoped file reference handed to the Office editor Remote. */
export interface OfficeDocumentRef {
  readonly sessionId: SessionId
  readonly path: string
}

/** Host document read payload. */
export interface ReadOfficeDocumentValue {
  readonly ok: boolean
  readonly absolutePath: string
  readonly extension: string
  readonly base64: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly version: string
  readonly error?: string
}

/** Host document write request. */
export interface WriteOfficeDocumentRequest {
  readonly sessionId: SessionId
  readonly path: string
  readonly base64: string
  readonly expectedVersion?: string
  readonly force?: boolean
}

/** Host document write outcome, including optimistic-concurrency conflicts. */
export interface WriteOfficeDocumentValue {
  readonly ok: boolean
  readonly absolutePath: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly version: string
  readonly conflict?: boolean
  readonly currentVersion?: string
  readonly error?: string
}

/** Host document metadata used to detect on-disk changes before saving. */
export interface StatOfficeDocumentValue {
  readonly ok: boolean
  readonly absolutePath: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly version: string
  readonly error?: string
}

/** Result of handing a Markdown prompt to the Session Agent. */
export type SendToAgentResult = RemoteResult<{ readonly accepted: true }>

/** Remote operations bound by the plugin registration's inject factory. */
export interface OfficeEditorInjected {
  /** @param file - addressed Session and workspace path. @param signal - cancels the read. @returns document bytes or a failure. */
  readonly readDocument: (file: OfficeDocumentRef, signal: AbortSignal) => Promise<RemoteResult<ReadOfficeDocumentValue>>
  /** @param request - bytes and optimistic-concurrency token. @param signal - cancels the write. @returns the saved version or a failure. */
  readonly writeDocument: (request: WriteOfficeDocumentRequest, signal: AbortSignal) => Promise<RemoteResult<WriteOfficeDocumentValue>>
  /** @param file - addressed Session and workspace path. @param signal - cancels the check. @returns current file metadata. */
  readonly statDocument: (file: OfficeDocumentRef, signal: AbortSignal) => Promise<RemoteResult<StatOfficeDocumentValue>>
  /** @param sessionId - Session whose Agent receives the prompt. @param text - Markdown handoff text. @returns prompt admission result. */
  readonly sendToAgent: (sessionId: SessionId, text: string) => Promise<SendToAgentResult>
}

/** Location a new comment attaches to, plus optional slide pin coordinates in percent. */
export interface CommentAnchor {
  readonly anchorRef: string
  readonly anchorLabel: string
  readonly quote?: string
  readonly x?: number
  readonly y?: number
}

/** One request to scroll a viewport to a comment anchor. */
export interface FocusCommentRequest {
  readonly commentId: string
  readonly nonce: number
}

/** Build an anchor from a comment while omitting absent optional fields. */
export function anchorOfComment(comment: {
  readonly anchorRef: string
  readonly anchorLabel: string
  readonly quote?: string
  readonly x?: number
  readonly y?: number
}): CommentAnchor {
  return {
    anchorRef: comment.anchorRef,
    anchorLabel: comment.anchorLabel,
    ...(comment.quote === undefined ? {} : { quote: comment.quote }),
    ...(comment.x === undefined ? {} : { x: comment.x }),
    ...(comment.y === undefined ? {} : { y: comment.y }),
  }
}
