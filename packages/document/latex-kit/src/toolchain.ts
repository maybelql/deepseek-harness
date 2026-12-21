/**
 * Cross-platform TeX toolchain discovery and binary resolution.
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { LATEX_COMPILERS, type LatexCompiler, type LatexToolchainInfo } from './types.ts'

const IS_WIN = process.platform === 'win32'

function exeName(base: string): string {
  return IS_WIN ? `${base}.exe` : base
}

function isDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function findInDir(dir: string, binary: string): string | null {
  const candidate = join(dir, exeName(binary))
  if (existsSync(candidate)) return candidate
  if (IS_WIN) {
    const bat = join(dir, `${binary}.bat`)
    if (existsSync(bat)) return bat
  }
  return null
}

/** Collect candidate TeX Live / MiKTeX bin directories in priority order. */
function candidateTexBinDirs(): string[] {
  const dirs: string[] = []
  if (IS_WIN) {
    for (const root of ['D:\\texlive', 'C:\\texlive']) {
      if (!isDir(root)) continue
      let years: string[] = []
      try {
        years = readdirSync(root).filter(entry => /^\d{4}$/.test(entry)).sort().reverse()
      } catch {
        years = []
      }
      for (const year of years) {
        dirs.push(join(root, year, 'bin', 'windows'))
        dirs.push(join(root, year, 'bin', 'win32'))
      }
    }
    const localAppData = process.env.LOCALAPPDATA
    if (localAppData) {
      dirs.push(join(localAppData, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64'))
    }
    dirs.push('C:\\Program Files\\MiKTeX\\miktex\\bin\\x64')
    dirs.push('D:\\MiKTeX\\miktex\\bin\\x64')
  } else {
    dirs.push('/Library/TeX/texbin')
    for (const root of ['/usr/local/texlive', '/opt/texlive']) {
      if (!isDir(root)) continue
      let years: string[] = []
      try {
        years = readdirSync(root).filter(entry => /^\d{4}$/.test(entry)).sort().reverse()
      } catch {
        years = []
      }
      for (const year of years) {
        const binRoot = join(root, year, 'bin')
        if (!isDir(binRoot)) continue
        try {
          for (const arch of readdirSync(binRoot)) {
            dirs.push(join(binRoot, arch))
          }
        } catch {
          // Ignore unreadable arch directory.
        }
      }
    }
  }
  return dirs.filter(isDir)
}

function pathDirs(): string[] {
  const raw = process.env.PATH ?? process.env.Path ?? ''
  return raw.split(delimiter).map(s => s.trim()).filter(Boolean)
}

function probeDir(dir: string): {
  compilers: Record<LatexCompiler, string | null>
  bibtexPath: string | null
  biberPath: string | null
  synctexPath: string | null
  anyFound: boolean
} {
  const compilers = {
    xelatex: findInDir(dir, 'xelatex'),
    pdflatex: findInDir(dir, 'pdflatex'),
    lualatex: findInDir(dir, 'lualatex'),
    latexmk: findInDir(dir, 'latexmk'),
    tectonic: findInDir(dir, 'tectonic'),
  }
  const anyFound = LATEX_COMPILERS.some(c => compilers[c] !== null)
  return {
    compilers,
    bibtexPath: findInDir(dir, 'bibtex'),
    biberPath: findInDir(dir, 'biber'),
    synctexPath: findInDir(dir, 'synctex'),
    anyFound,
  }
}

/**
 * Detect available LaTeX compilers from an optional configured bin directory,
 * system `PATH`, and common TeX Live / MiKTeX installation paths.
 * @param configuredTexBinDir - explicit TeX bin directory override.
 * @returns resolved toolchain metadata and executable paths.
 */
export function detectLatexToolchain(configuredTexBinDir?: string): LatexToolchainInfo {
  const trimmed = configuredTexBinDir?.trim() ?? ''
  if (trimmed !== '') {
    if (isDir(trimmed)) {
      const probed = probeDir(trimmed)
      return {
        texBinDir: trimmed,
        source: 'configured',
        compilers: probed.compilers,
        bibtexPath: probed.bibtexPath,
        biberPath: probed.biberPath,
        synctexPath: probed.synctexPath,
        available: probed.anyFound,
      }
    }
    return {
      texBinDir: trimmed,
      source: 'configured',
      compilers: { xelatex: null, pdflatex: null, lualatex: null, latexmk: null, tectonic: null },
      bibtexPath: null,
      biberPath: null,
      synctexPath: null,
      available: false,
    }
  }

  for (const dir of pathDirs()) {
    if (!isDir(dir)) continue
    const probed = probeDir(dir)
    if (probed.anyFound) {
      return {
        texBinDir: dir,
        source: 'path',
        compilers: probed.compilers,
        bibtexPath: probed.bibtexPath,
        biberPath: probed.biberPath,
        synctexPath: probed.synctexPath,
        available: true,
      }
    }
  }

  for (const dir of candidateTexBinDirs()) {
    const probed = probeDir(dir)
    if (probed.anyFound) {
      return {
        texBinDir: dir,
        source: 'auto-detected',
        compilers: probed.compilers,
        bibtexPath: probed.bibtexPath,
        biberPath: probed.biberPath,
        synctexPath: probed.synctexPath,
        available: true,
      }
    }
  }

  return {
    texBinDir: null,
    source: 'missing',
    compilers: { xelatex: null, pdflatex: null, lualatex: null, latexmk: null, tectonic: null },
    bibtexPath: null,
    biberPath: null,
    synctexPath: null,
    available: false,
  }
}
