import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ActiveFileTracker, buildPostCompactRehydration } from '@deepseek-ai/dsh-compaction-basic'
import type { TouchedFileEntry } from '@deepseek-ai/dsh-compaction-basic'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-compaction-rehydrate-'))
  roots.push(root)
  return root
}

function entry(path: string, action: TouchedFileEntry['action'], touchedAt = 0): TouchedFileEntry {
  return { path, action, touchedAt }
}

function fencedContents(output: string): string[] {
  return [...output.matchAll(/```+\n([\s\S]*?)\n```+/g)].map(match => match[1] ?? '')
}

describe('ActiveFileTracker', () => {
  it('deduplicates paths and ranks writes/edits above reads and newer touches above older ones', () => {
    let now = 1_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const tracker = new ActiveFileTracker()
      tracker.record('session-a', '/read-old.ts', 'read')
      now = 2_000
      tracker.record('session-a', '/write-old.ts', 'write')
      now = 3_000
      tracker.record('session-a', '/edit-new.ts', 'edit')
      now = 4_000
      tracker.record('session-a', '/read-new.ts', 'read')
      now = 5_000
      tracker.record('session-a', '/write-old.ts', 'read')
      tracker.record('session-a', '  /write-old.ts  ', 'read')

      expect(tracker.getTopFiles('session-a').map(file => [file.path, file.action, file.touchedAt])).toEqual([
        ['/write-old.ts', 'write', 5_000],
        ['/edit-new.ts', 'edit', 3_000],
        ['/read-new.ts', 'read', 4_000],
        ['/read-old.ts', 'read', 1_000],
      ])
      expect(tracker.getTopFiles('session-a', 2).map(file => file.path))
        .toEqual(['/write-old.ts', '/edit-new.ts'])
      expect(tracker.getTopFiles('session-a')).toHaveLength(4)

      tracker.record('session-b', '/other.ts', 'read')
      expect(tracker.getTopFiles('session-b').map(file => file.path)).toEqual(['/other.ts'])

      tracker.clear('session-a')
      expect(tracker.getTopFiles('session-a')).toEqual([])
      expect(tracker.getTopFiles('missing')).toEqual([])
      expect(tracker.getTopFiles('session-b')).toHaveLength(1)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('keeps the highest-priority action when a later read revisits an edited file', () => {
    let now = 100
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const tracker = new ActiveFileTracker()
      tracker.record('s', '/file.ts', 'edit')
      now = 200
      tracker.record('s', '/file.ts', 'read')
      expect(tracker.getTopFiles('s')).toEqual([
        { path: '/file.ts', action: 'edit', touchedAt: 200 },
      ])
    } finally {
      nowSpy.mockRestore()
    }
  })
})

describe('buildPostCompactRehydration', () => {
  it('reads text files and skips missing, binary, NUL, and unreadable entries', async () => {
    const root = await tempDir()
    const notes = join(root, 'notes.md')
    const binary = join(root, 'binary.bin')
    const invalid = join(root, 'invalid.txt')
    const nul = join(root, 'nul.txt')
    await writeFile(notes, '# Notes\nhello world\n')
    await writeFile(binary, Buffer.from([0x00, 0x01, 0x02, 0xff]))
    await writeFile(invalid, Buffer.from([0xff, 0xfe, 0xfd, 0xfc]))
    await writeFile(nul, 'before\u0000after')
    const missing = join(root, 'missing.txt')

    const output = await buildPostCompactRehydration([
      entry(notes, 'edit', 4),
      entry(missing, 'write', 3),
      entry(binary, 'edit', 2),
      entry(invalid, 'read', 1),
      entry(nul, 'read', 0),
    ])

    expect(output).toBeDefined()
    expect(output).toContain('<post-compact-active-files>')
    expect(output).toContain(`### ${notes} (edit)`)
    expect(output).toContain('# Notes\nhello world')
    expect(output).toContain('</post-compact-active-files>')
    expect(output).not.toContain(missing)
    expect(output).not.toContain(binary)
    expect(output).not.toContain(invalid)
    expect(output).not.toContain(nul)
  })

  it('returns undefined when no file can be read', async () => {
    const root = await tempDir()
    const missing = join(root, 'missing.txt')
    const binary = join(root, 'binary.bin')
    await writeFile(binary, Buffer.from([0, 1, 2, 3]))
    const output = await buildPostCompactRehydration([
      entry(missing, 'read', 2),
      entry(binary, 'write', 1),
    ])
    expect(output).toBeUndefined()
  })

  it('truncates per file and enforces the total character budget', async () => {
    const root = await tempDir()
    const first = join(root, 'a.txt')
    const second = join(root, 'b.txt')
    await writeFile(first, '1'.repeat(30))
    await writeFile(second, '2'.repeat(30))

    const perFile = await buildPostCompactRehydration([entry(first, 'read', 2)], { maxCharsPerFile: 10 })
    expect(perFile).toBeDefined()
    expect(fencedContents(perFile ?? '')).toEqual(['1'.repeat(10)])

    const total = await buildPostCompactRehydration(
      [entry(first, 'write', 2), entry(second, 'edit', 1)],
      { maxCharsPerFile: 10, maxTotalChars: 15 },
    )
    expect(total).toBeDefined()
    expect(fencedContents(total ?? '')).toEqual(['1'.repeat(10), '2'.repeat(5)])
  })

  it('respects maxFiles and limits formatting to the selected files', async () => {
    const root = await tempDir()
    const first = join(root, 'one.txt')
    const second = join(root, 'two.txt')
    const third = join(root, 'three.txt')
    await writeFile(first, 'first content')
    await writeFile(second, 'second content')
    await writeFile(third, 'third content')

    const output = await buildPostCompactRehydration(
      [entry(first, 'edit', 3), entry(second, 'read', 2), entry(third, 'read', 1)],
      { maxFiles: 2 },
    )
    expect(output).toContain(first)
    expect(output).toContain(second)
    expect(output).not.toContain(third)
    expect(output).toMatch(/### .*two\.txt \(read\)/)
  })
})
