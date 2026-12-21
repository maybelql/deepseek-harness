/** Request and response types for the Host Office editor file service. */

/** Document extensions the Office editor reads and writes. */
export const OFFICE_EDITOR_EXTENSIONS = ['docx', 'pptx', 'xlsx', 'xls', 'csv', 'tsv'] as const

/** One supported Office editor document extension. */
export type OfficeEditorExtension = (typeof OFFICE_EDITOR_EXTENSIONS)[number]

/** Deployment limits and workspace containment policy of the Office editor file service. */
export interface OfficeEditorConfig {
  /** Inclusive maximum byte size of one read or written document. */
  readonly maxFileBytes: number
  /** Whether paths resolving outside the Session workspace are allowed. */
  readonly allowOutsideWorkspace: boolean
}

/** Read one workspace document. */
export interface OfficeReadRequest {
  /** Session whose workspace resolves relative paths and bounds containment. */
  readonly sessionId?: string
  /** Absolute path or path resolved against the Session workspace root. */
  readonly path: string
}

/** Complete document bytes and concurrency version. */
export interface OfficeReadResponse {
  readonly ok: boolean
  readonly absolutePath: string
  readonly extension: OfficeEditorExtension
  /** Base64-encoded complete document bytes; empty on failure. */
  readonly base64: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  /** Opaque version derived from size and modification time. */
  readonly version: string
  readonly error?: string
}

/** Replace one workspace document with expected-version concurrency checking. */
export interface OfficeWriteRequest {
  /** Session whose workspace resolves relative paths and bounds containment. */
  readonly sessionId?: string
  /** Absolute path or path resolved against the Session workspace root. */
  readonly path: string
  /** Complete replacement bytes encoded as base64. */
  readonly base64: string
  /** Version observed by the editor; a mismatch returns a conflict unless `force` is true. */
  readonly expectedVersion?: string
  /** Overwrite despite an `expectedVersion` mismatch. */
  readonly force?: boolean
}

/** Result of an atomic document replacement or conflict refusal. */
export interface OfficeWriteResponse {
  readonly ok: boolean
  readonly absolutePath: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly version: string
  /** True when `expectedVersion` did not match the file on disk. */
  readonly conflict?: boolean
  /** Version currently on disk when a conflict was detected. */
  readonly currentVersion?: string
  readonly error?: string
}

/** Inspect one workspace document's metadata without reading its bytes. */
export interface OfficeStatRequest {
  /** Session whose workspace resolves relative paths and bounds containment. */
  readonly sessionId?: string
  /** Absolute path or path resolved against the Session workspace root. */
  readonly path: string
}

/** Current document metadata and concurrency version. */
export interface OfficeStatResponse {
  readonly ok: boolean
  readonly absolutePath: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly version: string
  readonly error?: string
}
