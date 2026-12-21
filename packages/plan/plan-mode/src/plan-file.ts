/**
 * Persistent plan-file artifact helpers. Plans are written under the Session
 * workspace so a reviewed plan survives the turn and can be revised later.
 *
 * @module @deepseek-ai/dsh-plan-mode/plan-file
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Default plan directory, relative to the session workspace. */
export const DEFAULT_PLAN_DIRECTORY = '.dsh/plans'

/** Last content this process wrote to each resolved plan-file path. */
const lastWritten = new Map<string, string>()

let tempCounter = 0

/** Sanitize a Session id into a single safe filename component. */
function safeSessionFileStem(sessionId: string): string {
  const sanitized = sessionId
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    // Never allow traversal segments or a leading dot to escape or hide the file.
    .replace(/\.{2,}/g, '_')
    .replace(/^\./, '_')
  if (sanitized === '' || sanitized === '.' || sanitized === '..') return 'session'
  return sanitized.length > 160 ? sanitized.slice(0, 160) : sanitized
}

/**
 * Resolve the plan-file path for one Session. Relative directories resolve
 * against the session workspace; the Session id is sanitized so traversal
 * cannot leave the plan directory.
 *
 * @param cwd - Session workspace directory.
 * @param sessionId - Session id used to name the markdown file.
 * @param planDirectory - Plan directory relative to `cwd`; defaults to `.dsh/plans`.
 * @returns Absolute path to the plan markdown file.
 */
export function resolvePlanFilePath(
  cwd: string,
  sessionId: string,
  planDirectory: string = DEFAULT_PLAN_DIRECTORY,
): string {
  const directory = planDirectory.trim() === '' ? DEFAULT_PLAN_DIRECTORY : planDirectory
  return path.resolve(cwd, directory, `${safeSessionFileStem(sessionId)}.md`)
}

/** Result of persisting a plan artifact. */
export interface PlanArtifactResult {
  /** Absolute path of the plan file written. */
  readonly filePath: string
  /** Whether an existing or previously written plan differed from this content. */
  readonly planWasEdited: boolean
}

/**
 * Atomically persist the submitted plan markdown. The parent directory is
 * created recursively, the content is written to a sibling temp file and
 * renamed into place, and `planWasEdited` reports whether a prior artifact
 * differed from the new content.
 *
 * @param planFilePath - Target plan markdown path.
 * @param planMarkdown - Complete plan markdown to persist.
 * @returns The written path and edit-detection flag.
 */
export async function persistPlanArtifact(
  planFilePath: string,
  planMarkdown: string,
): Promise<PlanArtifactResult> {
  const filePath = path.resolve(planFilePath)
  let existing: string | undefined
  try {
    existing = await readFile(filePath, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const previous = existing ?? lastWritten.get(filePath)
  const planWasEdited = previous !== undefined && previous !== planMarkdown

  const directory = path.dirname(filePath)
  await mkdir(directory, { recursive: true })
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${++tempCounter}.tmp`,
  )
  try {
    await writeFile(tempPath, planMarkdown, 'utf8')
    await rename(tempPath, filePath)
  } catch (error: unknown) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
  lastWritten.set(filePath, planMarkdown)
  return { filePath, planWasEdited }
}
