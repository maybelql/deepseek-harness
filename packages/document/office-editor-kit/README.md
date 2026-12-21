---
description: "Authorized Host read, stat, and atomic write service for editable Session workspace Office files."
kind: "package-reference"
---

# @deepseek-ai/dsh-office-editor-kit

## Summary

Expose `ctx.officeEditor` and the Typert Remote namespace `officeEditor` so the browser Office Editor can read, stat, and write `.docx`, `.pptx`, `.xlsx`, `.xls`, `.csv`, and `.tsv` files in a Session workspace. Relative paths resolve against the Session's workspace root; when `allowOutsideWorkspace` is false and a workspace root exists, the resolved path must stay inside that root. Every read and write enforces `maxFileBytes`, writes replace the target atomically through a temporary file in the same directory, and writes check `expectedVersion` against the current file version unless `force` is true.

## Remote methods

| Method | Operation | Result |
|---|---|---|
| `statDocument()` | Read file metadata without loading bytes | `OfficeStatResponse` with size, mtime, and version |
| `readDocument()` | Read complete document bytes | `OfficeReadResponse` with base64 bytes and version |
| `writeDocument()` | Replace bytes atomically with optimistic concurrency | `OfficeWriteResponse` with new version, or `conflict: true` and `currentVersion` |

The file version is `${size}:${Math.trunc(mtimeMs)}`. Every response reports failures through `ok: false` and `error` instead of throwing for expected path, extension, size, I/O, and conflict failures.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `maxFileBytes` | `33554432` | Inclusive maximum document byte size, from 1 MiB to 128 MiB. |
| `allowOutsideWorkspace` | `false` | Permit resolved paths outside the Session workspace root. |
