---
description: "Settings → Skills & MCP: manage global and project skills, edit SKILL.md content, and configure, enable, probe, restart, and import MCP servers."
kind: "package-reference"
---

# `@deepseek-ai/dsh-client-ui-settings-skills`

Browser Settings section for managing local skills and MCP servers. The section registers into `settings.section` behind access to `skillManager/listSkills` and shows three tabs: global skills, project skills, and MCP servers.

## Summary

Settings section over `skillManager` and `mcp-manager` for managing global and project skills, editing `SKILL.md`, and configuring, probing, and restarting MCP servers.

## Model Experience

### Skills and MCP settings surface

#### What the model sees

None directly; this browser page manages `SKILL.md` files through `skillManager` and MCP server entries through the `mcp-manager` settings namespace and `mcpManager` stream. Skills and MCP servers reach agents through `@deepseek-ai/dsh-skill-filesystem`, `@deepseek-ai/dsh-tool-skill`, and `@deepseek-ai/dsh-mcp-manager`.

#### Token effect

No direct token effect; edits change model input only after the owning skill provider or MCP manager reconciles its catalog and tool definitions.

#### KV Cache effect

Independent of model request prefixes; the page neither assembles nor sends model requests.

## Known Limitations and Deferred Work

- **Skills edit list entries only** — The global and project tabs list `~/.dsh/skills`, `~/.agents/skills`, and project `.dsh/skills` / `.agents/skills` roots; bundled, custom-configured, or non-local environment skill roots are not shown or editable.
- **MCP JSON import merges by name** — Importing a configuration file adds or replaces configured servers with matching names; servers registered by plugins are shown for status and probe but remain owned by their plugin.
