---
kind: reference
---

# `@deepseek-ai/dsh-tool-latex`

Model-facing LaTeX tools registered through `ctx.tools` over the shared `ctx.latexKit` service.

## Tools

- `latex_status`: Inspect detected or configured TeX toolchain paths, available compilers, resolved project directory, main `.tex` file, output directory, and PDF status.
- `latex_compile`: Compile a LaTeX project using the configured or overridden compiler and paths, returning structured diagnostics (`file`, `line`, `severity`, `message`), PDF path, and a bounded log excerpt.
- `latex_clean`: Remove LaTeX auxiliary build files (`.aux`, `.log`, `.out`, etc.) without deleting `.tex`, `.bib`, or `.pdf` files.

## Model Experience

### Tool schemas and results

#### What the model sees

Three tool definitions (`latex_status`, `latex_compile`, `latex_clean`) and their formatted text results summarizing resolved paths, compiler exit codes, parsed diagnostics, and bounded failure log tails.

#### Token effect

Fixed tool schema overhead while mounted, plus per-call bounded tool result output.

#### KV Cache effect

Prefix-stable across turns while the plugin stays mounted; mounting or unmounting changes the tool catalog and invalidates prior request prefixes.

## Known Limitations and Deferred Work

- **Direct PDF image inspection** — `latex_compile` returns the compiled PDF path and structured log diagnostics; inspecting rendered pages as images delegates to `document_render` or the sidebar PDF viewer.
