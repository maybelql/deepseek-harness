/**
 * Structured LaTeX compiler log parser extracting errors and warnings with
 * file and line references.
 */

import type { LatexDiagnostic } from './types.ts'

const FILE_LINE_ERROR_RE = /^(\.?[^\r\n:()]+?\.(?:tex|sty|cls|bib|bbl|ltx)):(\d+):\s*(.+)$/i
const CLASSIC_ERROR_RE = /^!\s+(.+)$/
const LINE_NUM_RE = /^l\.(\d+)\s*(.*)$/
const LATEX_WARNING_RE = /^(?:LaTeX|Package\s+[^\s]+|Class\s+[^\s]+)\s+Warning:\s*(.+)$/
const BOX_WARNING_RE = /^((?:Overfull|Underfull)\s+\\[hv]box\s+.+)$/
const INPUT_LINE_RE = /on input line (\d+)/i

/**
 * Parse a LaTeX `.log` or stdout/stderr stream into structured diagnostics.
 * @param log - raw compiler output or `.log` file contents.
 * @returns deduplicated list of diagnostics in appearance order.
 */
export function parseLatexLog(log: string): LatexDiagnostic[] {
  const lines = log.split(/\r?\n/)
  const diagnostics: LatexDiagnostic[] = []
  const seen = new Set<string>()

  const push = (diag: LatexDiagnostic): void => {
    const key = `${diag.severity}|${diag.file ?? ''}|${diag.line ?? ''}|${diag.message}`
    if (seen.has(key)) return
    seen.add(key)
    diagnostics.push(diag)
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''

    const fileLineMatch = FILE_LINE_ERROR_RE.exec(line)
    if (fileLineMatch) {
      const file = fileLineMatch[1]?.trim() ?? null
      const lineNum = Number.parseInt(fileLineMatch[2] ?? '', 10)
      const message = fileLineMatch[3]?.trim() ?? ''
      push({
        severity: 'error',
        file,
        line: Number.isFinite(lineNum) ? lineNum : null,
        message,
        raw: line,
      })
      continue
    }

    const classicMatch = CLASSIC_ERROR_RE.exec(line)
    if (classicMatch) {
      const message = classicMatch[1]?.trim() ?? ''
      let foundLine: number | null = null
      let context = ''
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j += 1) {
        const nextLine = lines[j] ?? ''
        const lMatch = LINE_NUM_RE.exec(nextLine)
        if (lMatch) {
          const parsed = Number.parseInt(lMatch[1] ?? '', 10)
          foundLine = Number.isFinite(parsed) ? parsed : null
          context = lMatch[2]?.trim() ?? ''
          break
        }
      }
      push({
        severity: 'error',
        file: null,
        line: foundLine,
        message: context ? `${message} (${context})` : message,
        raw: line,
      })
      continue
    }

    const warnMatch = LATEX_WARNING_RE.exec(line)
    if (warnMatch) {
      const msg = warnMatch[1]?.trim() ?? line
      const inputLineMatch = INPUT_LINE_RE.exec(msg)
      const parsedLine = inputLineMatch ? Number.parseInt(inputLineMatch[1] ?? '', 10) : Number.NaN
      push({
        severity: 'warning',
        file: null,
        line: Number.isFinite(parsedLine) ? parsedLine : null,
        message: msg,
        raw: line,
      })
      continue
    }

    const boxMatch = BOX_WARNING_RE.exec(line)
    if (boxMatch) {
      const msg = boxMatch[1]?.trim() ?? line
      const atLines = /at lines (\d+)/i.exec(msg)
      const parsedLine = atLines ? Number.parseInt(atLines[1] ?? '', 10) : Number.NaN
      push({
        severity: 'warning',
        file: null,
        line: Number.isFinite(parsedLine) ? parsedLine : null,
        message: msg,
        raw: line,
      })
    }
  }

  return diagnostics
}
