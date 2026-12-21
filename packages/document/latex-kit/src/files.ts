/**
 * Safe LaTeX project file discovery, reading, writing, and workspace path
 * resolution helpers.
 */

import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import type { LatexFileEntry } from './types.ts'

const LATEX_EXTENSIONS = new Set(['.tex', '.bib', '.cls', '.sty', '.bst', '.dtx'])
const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'out', 'dist', '.cache'])
const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_SCAN_DEPTH = 5

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

/**
 * Resolve a relative file path safely within `projectDir`, rejecting traversal
 * outside the project root.
 * @param projectDir - absolute project root directory.
 * @param targetPath - relative path inside `projectDir`.
 * @returns normalized absolute path inside `projectDir`.
 */
export function resolveSafeProjectPath(projectDir: string, targetPath: string): string {
  const root = resolve(projectDir)
  const resolved = resolve(root, targetPath)
  const rel = relative(root, resolved)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path "${targetPath}" escapes LaTeX project directory "${root}".`)
  }
  return resolved
}

/**
 * Compute a POSIX path relative to `workspaceDir` if `targetPath` lies inside
 * it, or `null` otherwise (case-insensitive on Windows).
 * @param workspaceDir - session workspace root, or null.
 * @param targetPath - absolute target file path.
 * @returns POSIX relative path inside `workspaceDir`, or `null`.
 */
export function computeWorkspaceRelativePath(workspaceDir: string | null, targetPath: string): string | null {
  if (!workspaceDir) return null
  const root = resolve(workspaceDir)
  const target = resolve(targetPath)
  const rel = relative(root, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
  return toPosix(rel)
}

async function hasDocumentClass(filePath: string): Promise<boolean> {
  try {
    const content = await readFile(filePath, 'utf8')
    return /\\documentclass(?:\[[^\]]*\])?\{/.test(content.slice(0, 8192))
  } catch {
    return false
  }
}

/**
 * Scan a LaTeX project directory for editable `.tex`/`.bib`/`.cls`/`.sty` files
 * and identify the most likely main `.tex` entry file.
 * @param projectDir - absolute project directory.
 * @returns sorted file entries and detected main `.tex` relative path.
 */
export async function listLatexFiles(
  projectDir: string,
): Promise<{ files: LatexFileEntry[]; detectedMainFile: string | null }> {
  const root = resolve(projectDir)
  const files: LatexFileEntry[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.isDirectory()) continue
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          await walk(join(dir, entry.name), depth + 1)
        }
        continue
      }
      if (!entry.isFile()) continue
      const ext = extname(entry.name).toLowerCase()
      if (!LATEX_EXTENSIONS.has(ext)) continue
      const fullPath = join(dir, entry.name)
      let info
      try {
        info = await stat(fullPath)
      } catch {
        continue
      }
      const relPath = toPosix(relative(root, fullPath))
      const isMainCandidate = ext === '.tex' ? await hasDocumentClass(fullPath) : false
      files.push({
        path: relPath,
        name: entry.name,
        ext,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
        isMainCandidate,
      })
    }
  }

  await walk(root, 0)
  files.sort((a, b) => a.path.localeCompare(b.path))

  const mainTexRoot = files.find(f => f.path.toLowerCase() === 'main.tex')
  const firstRootCandidate = files.find(f => f.isMainCandidate && !f.path.includes('/'))
  const firstCandidate = files.find(f => f.isMainCandidate)
  const firstTex = files.find(f => f.ext === '.tex')
  const detectedMainFile = (mainTexRoot ?? firstRootCandidate ?? firstCandidate ?? firstTex)?.path ?? null

  return { files, detectedMainFile }
}

/** Read a UTF-8 LaTeX source file safely within `projectDir`. */
export async function readLatexFile(
  projectDir: string,
  relPath: string,
): Promise<{ path: string; absolutePath: string; content: string; mtimeMs: number }> {
  const absolutePath = resolveSafeProjectPath(projectDir, relPath)
  const info = await stat(absolutePath)
  if (info.size > MAX_FILE_BYTES) {
    throw new Error(`File "${relPath}" exceeds the 5 MiB editor limit.`)
  }
  const content = await readFile(absolutePath, 'utf8')
  return {
    path: toPosix(relative(resolve(projectDir), absolutePath)),
    absolutePath,
    content,
    mtimeMs: info.mtimeMs,
  }
}

/** Write UTF-8 content to a LaTeX source file safely within `projectDir`. */
export async function writeLatexFile(
  projectDir: string,
  relPath: string,
  content: string,
): Promise<{ path: string; absolutePath: string; bytes: number; mtimeMs: number }> {
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_FILE_BYTES) {
    throw new Error(`Content for "${relPath}" exceeds the 5 MiB editor limit.`)
  }
  const absolutePath = resolveSafeProjectPath(projectDir, relPath)
  await writeFile(absolutePath, content, 'utf8')
  const info = await stat(absolutePath)
  return {
    path: toPosix(relative(resolve(projectDir), absolutePath)),
    absolutePath,
    bytes,
    mtimeMs: info.mtimeMs,
  }
}
