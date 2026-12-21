---
description: "Toggleable cross-session persistent memory with readable Markdown entries and a SQLite two-phase pipeline."
kind: "package-reference"
---

# @deepseek-ai/dsh-memory

## Summary

`dsh-memory` stores durable, cross-session memories as human-readable Markdown files and keeps extraction and consolidation state in SQLite. It exposes `ctx.memory` plus model-facing `memory_search`, `memory_save`, and `memory_delete` tools. The feature can be switched on or off globally or per workspace, both through configuration and through `setEnabled()`; while disabled, prompt injection, background extraction, and tool calls are all inert.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount the plugin where cross-session memory should be available. Entries stored in the global directory use the `global` scope; entries stored beneath a workspace's `.dsh/memory` directory use the `project` scope.

```yaml
- name: '@deepseek-ai/dsh-memory'
  config:
    enabled: true
    globalDir: '~/.dsh/memory'
    dbPath: '~/.dsh/memory/memories.sqlite'
    maxIndexEntries: 100
    maxIndexChars: 8000
```

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Initial global ON/OFF state when the database has no persisted setting |
| `globalDir` | `~/.dsh/memory` | Directory holding global memory entries and `MEMORY.md` |
| `dbPath` | `<globalDir>/memories.sqlite` | SQLite database holding toggle state and extraction state |
| `maxIndexEntries` | `100` | Maximum entries rendered into `MEMORY.md` |
| `maxIndexChars` | `8000` | Maximum characters rendered into `MEMORY.md` |

While global memory is disabled, project overrides cannot enable it; a disabled global state always wins. A persisted setting survives restarts of the service against the same database path.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The Markdown store writes one `<slug>.md` file per entry with YAML frontmatter (`id`, `name`, `description`, `type`, `scope`, `updatedAt`, optional `sourceSessionId`, and optional `tags`) and atomically regenerates `MEMORY.md` after every save or deletion. The SQLite pipeline keeps persisted settings in `memory_settings`, phase-one extraction output in `stage1_outputs`, and leased jobs with retry and fencing tokens in `memory_jobs`.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

Extraction and consolidation are deterministic passthrough operations; no model call is made to summarize raw session memory. Project-scoped entries live under `<workspaceRoot>/.dsh/memory` and do not share a single global index.
