/** Authorized Office document reads, stats, atomic writes, and concurrency checks. */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import OfficeEditorKitService, { Config, computeFileVersion } from '../src/index.ts'

const sessionId = brandString<SessionId>('office-editor-session')

let root: string
let workspace: string
let outside: string
const contexts: Context[] = []

async function mount(config: Partial<Config> = {}): Promise<OfficeEditorKitService> {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('sessions', {
    get: (id: SessionId) => (id === sessionId ? { header: { cwd: workspace } } : undefined),
  } as never)
  await ctx.plugin(OfficeEditorKitService, config)
  return ctx.officeEditor
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-office-editor-kit-'))
  workspace = join(root, 'workspace')
  outside = join(root, 'outside')
  await mkdir(workspace, { recursive: true })
  await mkdir(outside, { recursive: true })
})

afterEach(async () => {
  try {
    while (contexts.length > 0) await contexts.pop()!.fiber.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

describe('configuration', () => {
  it('fills the default limits and rejects out-of-range values', () => {
    expect(Config({})).toEqual({ maxFileBytes: 32 * 1024 * 1024, allowOutsideWorkspace: false })
    expect(() => Config({ maxFileBytes: 1024 * 1024 - 1 })).toThrow()
    expect(() => Config({ maxFileBytes: 128 * 1024 * 1024 + 1 })).toThrow()
    expect(Config({ allowOutsideWorkspace: true }).allowOutsideWorkspace).toBe(true)
  })
})

describe('readDocument and statDocument', () => {
  it.each(['docx', 'pptx', 'xlsx', 'xls', 'csv', 'tsv'] as const)(
    'reads a valid .%s file and returns base64, metadata, and version',
    async (extension) => {
      const bytes = Buffer.from(`office-document-${extension}`)
      const absolutePath = join(workspace, `sample.${extension}`)
      await writeFile(absolutePath, bytes)
      const info = await stat(absolutePath)
      const editor = await mount()

      const result = await editor.readDocument({ sessionId, path: `sample.${extension}` })
      expect(result).toMatchObject({
        ok: true,
        absolutePath,
        extension,
        base64: bytes.toString('base64'),
        sizeBytes: bytes.length,
        mtimeMs: info.mtimeMs,
        version: computeFileVersion(info),
      })
      expect(result.error).toBeUndefined()
      expect(Buffer.from(result.base64, 'base64').equals(bytes)).toBe(true)

      const metadata = await editor.statDocument({ sessionId, path: absolutePath })
      expect(metadata).toMatchObject({
        ok: true,
        absolutePath,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
        version: computeFileVersion(info),
      })
      expect(metadata.error).toBeUndefined()
    },
  )

  it('returns structured failures for missing files, directories, and relative paths without a Session', async () => {
    const editor = await mount()
    const missing = await editor.readDocument({ sessionId, path: 'missing.docx' })
    expect(missing.ok).toBe(false)
    expect(missing.error).toMatch(/Failed to read document/i)

    const missingStat = await editor.statDocument({ sessionId, path: 'missing.docx' })
    expect(missingStat.ok).toBe(false)
    expect(missingStat.error).toMatch(/Failed to stat document/i)

    await mkdir(join(workspace, 'folder.docx'))
    const directory = await editor.readDocument({ sessionId, path: 'folder.docx' })
    expect(directory.ok).toBe(false)
    expect(directory.error).toMatch(/not a regular file/i)

    const noSession = await editor.readDocument({ path: 'relative.docx' })
    expect(noSession.ok).toBe(false)
    expect(noSession.error).toMatch(/Session workspace/i)

    const unknownSession = await editor.readDocument({ sessionId: 'unknown-session', path: 'relative.docx' })
    expect(unknownSession.ok).toBe(false)
    expect(unknownSession.error).toMatch(/Session workspace/i)
  })
})

describe('writeDocument', () => {
  it('writes updated bytes atomically and returns the new version', async () => {
    const absolutePath = join(workspace, 'report.docx')
    const initial = Buffer.from('initial document bytes')
    await writeFile(absolutePath, initial)
    const editor = await mount()
    const read = await editor.readDocument({ sessionId, path: 'report.docx' })
    expect(read.ok).toBe(true)

    const updated = Buffer.from('updated document bytes with a different length')
    const written = await editor.writeDocument({
      sessionId,
      path: 'report.docx',
      base64: updated.toString('base64'),
      expectedVersion: read.version,
    })
    expect(written.ok).toBe(true)
    expect(written.absolutePath).toBe(absolutePath)
    expect(written.sizeBytes).toBe(updated.length)
    expect(written.conflict).toBeUndefined()
    expect(written.error).toBeUndefined()

    const info = await stat(absolutePath)
    expect(written.mtimeMs).toBe(info.mtimeMs)
    expect(written.version).toBe(computeFileVersion(info))
    expect((await readFile(absolutePath)).equals(updated)).toBe(true)
    expect(await readdir(workspace)).toEqual(['report.docx'])

    const reread = await editor.readDocument({ sessionId, path: 'report.docx' })
    expect(reread.ok).toBe(true)
    expect(reread.version).toBe(written.version)
    expect(Buffer.from(reread.base64, 'base64').equals(updated)).toBe(true)
  })

  it('creates a new document when no expected version is supplied', async () => {
    const editor = await mount()
    const bytes = Buffer.from('new presentation')
    const written = await editor.writeDocument({
      sessionId,
      path: 'deck.pptx',
      base64: bytes.toString('base64'),
    })
    expect(written.ok).toBe(true)
    expect((await readFile(join(workspace, 'deck.pptx'))).equals(bytes)).toBe(true)
  })

  it('detects expected-version conflicts without overwriting and allows force', async () => {
    const absolutePath = join(workspace, 'sheet.xlsx')
    const first = Buffer.from('version one')
    const second = Buffer.from('version two changed on disk')
    const third = Buffer.from('forced overwrite')
    await writeFile(absolutePath, first)
    const editor = await mount()
    const original = await editor.readDocument({ sessionId, path: 'sheet.xlsx' })
    expect(original.ok).toBe(true)
    await writeFile(absolutePath, second)
    const currentInfo = await stat(absolutePath)
    const currentVersion = computeFileVersion(currentInfo)

    const conflict = await editor.writeDocument({
      sessionId,
      path: 'sheet.xlsx',
      base64: third.toString('base64'),
      expectedVersion: original.version,
    })
    expect(conflict.ok).toBe(false)
    expect(conflict.conflict).toBe(true)
    expect(conflict.currentVersion).toBe(currentVersion)
    expect(conflict.version).toBe(currentVersion)
    expect(conflict.error).toMatch(/conflict/i)
    expect((await readFile(absolutePath)).equals(second)).toBe(true)

    const forced = await editor.writeDocument({
      sessionId,
      path: 'sheet.xlsx',
      base64: third.toString('base64'),
      expectedVersion: original.version,
      force: true,
    })
    expect(forced.ok).toBe(true)
    expect(forced.conflict).toBeUndefined()
    expect((await readFile(absolutePath)).equals(third)).toBe(true)
    expect(await readdir(workspace)).toEqual(['sheet.xlsx'])
  })

  it('reports a conflict when expectedVersion is supplied for a missing file', async () => {
    const editor = await mount()
    const conflict = await editor.writeDocument({
      sessionId,
      path: 'absent.docx',
      base64: Buffer.from('data').toString('base64'),
      expectedVersion: '1:1',
    })
    expect(conflict.ok).toBe(false)
    expect(conflict.conflict).toBe(true)
    expect(conflict.currentVersion).toBeUndefined()
    expect(conflict.version).toBe('')
    expect(await readdir(workspace)).toEqual([])
  })

  it('removes the temporary file when the atomic rename fails', async () => {
    await mkdir(join(workspace, 'blocked.docx'))
    const editor = await mount()
    const result = await editor.writeDocument({
      sessionId,
      path: 'blocked.docx',
      base64: Buffer.from('replacement').toString('base64'),
    })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/Failed to write document/i)
    expect(await readdir(workspace)).toEqual(['blocked.docx'])
  })
})

describe('authorization and size limits', () => {
  it.each(['malware.exe', 'notes.txt', 'archive.zip', 'noextension'])(
    'rejects unsupported extension %s for read, stat, and write',
    async (name) => {
      const editor = await mount()
      await writeFile(join(workspace, name), 'unsupported')

      const read = await editor.readDocument({ sessionId, path: name })
      expect(read.ok).toBe(false)
      expect(read.error).toMatch(/Unsupported document extension/i)

      const metadata = await editor.statDocument({ sessionId, path: name })
      expect(metadata.ok).toBe(false)
      expect(metadata.error).toMatch(/Unsupported document extension/i)

      const write = await editor.writeDocument({
        sessionId,
        path: name,
        base64: Buffer.from('blocked').toString('base64'),
      })
      expect(write.ok).toBe(false)
      expect(write.error).toMatch(/Unsupported document extension/i)
      expect(await readFile(join(workspace, name), 'utf8')).toBe('unsupported')
    },
  )

  it('rejects path traversal and absolute paths outside the workspace', async () => {
    const outsideFile = join(outside, 'secret.docx')
    await writeFile(outsideFile, 'secret')
    const editor = await mount()

    for (const path of ['../outside/secret.docx', 'nested/../../outside/secret.docx', outsideFile]) {
      const read = await editor.readDocument({ sessionId, path })
      expect(read.ok).toBe(false)
      expect(read.error).toMatch(/outside the Session workspace/i)

      const metadata = await editor.statDocument({ sessionId, path })
      expect(metadata.ok).toBe(false)
      expect(metadata.error).toMatch(/outside the Session workspace/i)

      const write = await editor.writeDocument({
        sessionId,
        path: path.replace('secret.docx', 'new.docx'),
        base64: Buffer.from('exfiltrated').toString('base64'),
      })
      expect(write.ok).toBe(false)
      expect(write.error).toMatch(/outside the Session workspace/i)
    }
    expect(await readdir(outside)).toEqual(['secret.docx'])
    expect(await readdir(workspace)).toEqual([])
  })

  it('allows outside paths when allowOutsideWorkspace is true', async () => {
    const outsideFile = join(outside, 'allowed.docx')
    await writeFile(outsideFile, 'allowed')
    const editor = await mount({ allowOutsideWorkspace: true })
    const read = await editor.readDocument({ sessionId, path: outsideFile })
    expect(read.ok).toBe(true)
    expect(Buffer.from(read.base64, 'base64').toString()).toBe('allowed')

    const written = await editor.writeDocument({
      sessionId,
      path: '../outside/written.docx',
      base64: Buffer.from('written outside').toString('base64'),
    })
    expect(written.ok).toBe(true)
    expect((await readFile(join(outside, 'written.docx'), 'utf8'))).toBe('written outside')
  })

  it('rejects reads and writes above maxFileBytes', async () => {
    const maxFileBytes = 1024 * 1024
    const oversized = Buffer.alloc(maxFileBytes + 1, 0x41)
    const editor = await mount({ maxFileBytes })

    const write = await editor.writeDocument({
      sessionId,
      path: 'oversized.docx',
      base64: oversized.toString('base64'),
    })
    expect(write.ok).toBe(false)
    expect(write.error).toMatch(/exceeds/i)
    expect(await readdir(workspace)).toEqual([])

    const path = join(workspace, 'existing.xlsx')
    await writeFile(path, oversized)
    const read = await editor.readDocument({ sessionId, path: 'existing.xlsx' })
    expect(read.ok).toBe(false)
    expect(read.error).toMatch(/exceeds/i)
    expect(read.base64).toBe('')
  })
})
