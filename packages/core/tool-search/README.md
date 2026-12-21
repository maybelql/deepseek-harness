---
description: "Deferred-tool catalog with keyword search, compact prompt catalog, and per-agent on-demand tool activation."
kind: "package-library"
---

# @deepseek-ai/dsh-tool-search

## Summary

`dsh-tool-search` keeps built-in, plugin, and MCP tools out of root tool schemas until an Agent searches for and activates them. Deferred definitions stay in a shared catalog with zero schema token overhead; each Agent activates tools inside its own isolated scope under a configurable budget, so one Agent's additions never leak to another.

## Use this package

Mount `ToolSearchService` beside the tools registry and register deferred entries from any plugin:

```text
import ToolSearchService from '@deepseek-ai/dsh-tool-search'

await ctx.plugin(ToolSearchService, {
  enabled: true,
  maxActivatedPerAgent: 24,
  defaultSearchLimit: 8,
})

const dispose = ctx.toolSearch.registerDeferred({
  definition: myTool,
  namespace: 'office',
  tags: ['spreadsheet'],
  summary: 'Read spreadsheet cells',
})
```

`registerDeferred()` returns a disposer that removes the catalog entry and deactivates it for every Agent. When the `tools` service is available, the plugin registers two model-facing tools: `search_tools` searches by keyword, namespace, tag, or `select:name1,name2` exact selection, and `activate_tools` adds matching definitions to the calling Agent's own scope.

The `search_tools` guidance section renders a compact catalog of deferred namespaces and counts. Activation enforces `maxActivatedPerAgent`; activation is idempotent, and activated tools are removed when the Agent is disposed or the deferred entry is unregistered.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Register the model-facing tools and prompt catalog. |
| `maxActivatedPerAgent` | `24` | Maximum number of deferred tools one Agent may activate at once. |
| `defaultSearchLimit` | `8` | Result limit when a search omits `limit`. |
