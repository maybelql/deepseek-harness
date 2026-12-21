---
description: "Detect and import non-secret Claude Code and Codex skills, rules, instructions, memories, and MCP server entries into DeepSeek Harness."
kind: "package-reference"
---

# @deepseek-ai/dsh-external-agent-importer

## Summary

`dsh-external-agent-importer` inspects local Claude Code (`~/.claude`) and Codex (`~/.codex`) configuration trees, previews the non-secret items it finds, and imports selected items into a DSH home or a workspace `.dsh` directory with persisted history. Imports are idempotent: previously imported items are marked `alreadyImported`, existing files are skipped, and merged policy and MCP files avoid duplicate entries.

## Use this package

Mount the Host service with optional path overrides:

```yaml
- name: '@deepseek-ai/dsh-external-agent-importer'
  config:
    claudeHome: ~/.claude
    codexHome: ~/.codex
    dshHome: ~/.dsh
```

The service registers as `ctx.externalAgentImporter` and exposes three `@Remote` methods:

| Method | Request | Response | Behavior |
|---|---|---|---|
| `detect` | `DetectRequest` | `DetectResponse` | Returns detected items, optionally filtered by source, kind, and workspace root; sets `alreadyImported: true` for items handled by prior non-dry-run imports |
| `importItems` | `ImportRequest` | `ImportResponse` | Imports selected item IDs; `dryRun: true` reports results and target paths with zero writes |
| `listHistory` | none | `ListHistoryResponse` | Returns persisted `ExternalImportHistoryRecord` entries |

### Detected items

| Source | Kind | Locations |
|---|---|---|
| Claude Code | `skill` | `<claudeHome>/skills/*/SKILL.md` frontmatter `name` and `description` |
| Claude Code | `rule` | `<claudeHome>/settings.json` `permissions.allow` and `permissions.deny` |
| Claude Code | `instruction` | `<claudeHome>/CLAUDE.md` and optional `<workspaceRoot>/CLAUDE.md` |
| Claude Code | `memory` | `<claudeHome>/projects/*/memory/*.md`, excluding empty files |
| Claude Code | `mcp` | `<claudeHome>/settings.json` `mcpServers` |
| Codex | `skill` | `<codexHome>/skills/**/SKILL.md` up to two directory levels |
| Codex | `rule` | `<codexHome>/rules/*.rules` `prefix_rule(pattern=[...], decision="allow"\|"deny")` |
| Codex | `instruction` | `<codexHome>/AGENTS.md` and optional `<workspaceRoot>/AGENTS.md` |
| Codex | `memory` | `<codexHome>/memories/*.md`, excluding empty files |
| Codex | `mcp` | `<codexHome>/config.toml` `[mcp_servers.<name>]` sections |

### Import targets

| Kind | Target |
|---|---|
| `skill` | `<base>/imported-skills/<source>-<name>/` copied from the skill folder |
| `rule` | Merged into `<base>/exec-policy.json` under `rules` with deterministic rule IDs |
| `instruction` | `<base>/imported-instructions/<source>-<basename>` |
| `memory` | `<base>/memory/imported-<source>-<slug>.md` with an origin header |
| `mcp` | Merged into `<base>/imported-mcp-servers.json` under `servers` |

`<base>` is `dshHome`, or `<targetWorkspace>/.dsh` when `targetWorkspace` is supplied. History is stored atomically at `<dshHome>/external-import-history.json`.

### Security

- `auth.json`, `.credentials.yaml`, credential files, and environment files are never read as configuration sources and are excluded when a skill folder is copied.
- MCP environment keys or values matching `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, or `AUTH`, and bearer-like values, are redacted to `""`; sensitive headers such as `Authorization` are omitted entirely.
- Detection previews carry no MCP environment or header values, and `redactedSecrets: true` marks items where redaction or omission occurred.
- Dry runs never create directories, write files, or append history.

## Known limitations

- Only the documented detection locations are scanned; arbitrary Claude Code or Codex plugins, hooks, and credential stores are out of scope.
- Imported MCP servers are written as a redacted manifest; the importer does not connect to or enable those servers.
- Skill folder copies exclude sensitive file names but do not inspect file contents for unrelated secrets.
