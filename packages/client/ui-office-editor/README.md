# @deepseek-ai/dsh-client-ui-office-editor

Client UI plugin that registers an extension-priority right-sidebar document editor for `.docx`, `.pptx`, and `.xlsx` files. It loads files through `remote.officeEditor`, renders Word, PowerPoint, and Excel editing surfaces with native comments, saves changes back with optimistic-concurrency checks, and sends single or batched comments to the DSH Agent as Markdown through `remote.session.prompt`.

## Package layout

- `src/index.ts` — empty Host entry so the plugin appears in the Loader.
- `src/client/index.ts` — registers dictionaries, the `documentPreviews` definition, and the keyed `sidebar.right.tab.document` body.
- `src/client/OfficeEditorBody.tsx` — document loading, dirty tracking, save/conflict handling, `Ctrl+S`, and the comments layout.
- `src/client/WordEditorView.tsx` — paper Word canvas with paragraph/table inline editing and comment highlights.
- `src/client/PptEditorView.tsx` — slide navigator, responsive slide canvas, inline shape/table editing, comment pins, and speaker notes.
- `src/client/ExcelEditorView.tsx` — FortuneSheet workbook with scoped styles, selection anchoring, and resize handling.
- `src/client/excel-engine.ts` — ExcelJS XLSX parsing and save-back including formulas, styles, merges, widths, and comments.
- `src/client/CommentsSidebar.tsx` — comment filters, anchor-aware composer, per-comment actions, and Agent handoff.
- `src/client/ooxml/*` — DOCX/PPTX parse and save implementation supplied separately.

## Remote contract

The plugin injects `readDocument`, `writeDocument`, `statDocument`, and `sendToAgent`. `sendToAgent` calls `ctx.remote.session.prompt` with a client-minted `requestId`, `mode: 'queue'`, and a Markdown prompt containing the exact file path, document type, anchors, quoted content, and comment instructions.
