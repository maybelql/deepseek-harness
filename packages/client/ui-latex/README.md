---
kind: reference
---

# `@deepseek-ai/dsh-client-ui-latex`

Browser UI plugin providing a right-Sidebar LaTeX workspace tab (source editor, configurable toolchain/project/output paths, compile trigger, structured diagnostic jump-to-line, and PDF preview handoff) and a Plugins settings page bound to the `latex-kit` configuration namespace.

## Model Experience

None, as this package only renders browser UI surfaces over `latex/*` Remote calls and `latex-kit` configuration forms.

#### KV Cache effect

Independent of model request prefixes; does not invalidate KV cache reuse.

## Known Limitations and Deferred Work

- **Embedded preview for out-of-workspace PDFs** — PDFs generated inside the session workspace open in the native document preview tab; PDFs generated under an external directory render inside an embedded browser PDF frame via `latex/readPdf`.
