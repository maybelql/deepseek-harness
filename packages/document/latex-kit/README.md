---
kind: reference
---

# `@deepseek-ai/dsh-latex-kit`

Host service (`ctx.latex`) and Typert Remote namespace (`latex`) providing configurable TeX toolchain detection, LaTeX compilation, structured log parsing, project file read/write, auxiliary artifact cleanup, and PDF retrieval.

## Configuration

- `texBinDir`: TeX toolchain `bin` directory override (blank = auto-detect TeX Live, MiKTeX, or `PATH`).
- `compiler`: Default compiler (`xelatex`, `pdflatex`, `lualatex`, `latexmk`, or `tectonic`).
- `projectDir`: Default LaTeX project directory (blank = active session workspace).
- `mainFile`: Default main `.tex` file (blank = auto-detect).
- `outputDir`: Build output directory for PDF and auxiliary files (default `build`).
- `extraArgs`: Extra CLI arguments forwarded to the compiler.
- `timeoutMs`: Per-compile timeout in milliseconds (default `120000`).
- `runBibtex`: Whether to run BibTeX/Biber and extra passes for single-pass compilers.

## Model Experience

Indirectly, through `@deepseek-ai/dsh-tool-latex`, which exposes `latex_status`, `latex_compile`, and `latex_clean` over `ctx.latex`.

#### KV Cache effect

Independent of model request prefixes; this host service adds no prompt sections or tool schemas directly.

## Known Limitations and Deferred Work

- **Local toolchain requirement** — Compilation requires a local TeX distribution (TeX Live, MiKTeX, or Tectonic) reachable via `texBinDir` or `PATH`.
