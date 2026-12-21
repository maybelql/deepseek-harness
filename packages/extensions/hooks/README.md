---
description: "External command lifecycle hooks for tools, prompts, sessions, and compaction, with SHA-256 workspace trust gating."
kind: "package-reference"
---

# @deepseek-ai/dsh-hooks

## Summary

`@deepseek-ai/dsh-hooks` provides the `ctx.hooks` Host service. It loads external command hooks from a global JSON file and from trusted workspace `.dsh/hooks.json` files, bridges the Cordis tool waterfalls (`tools/pre-execute` and `tools/post-execute`), and dispatches the remaining lifecycle events (`UserPromptSubmit`, `SessionStart`, `SessionEnd`, `PreCompact`) through `ctx.hooks.dispatch()`. Project hooks run only after their exact `.dsh/hooks.json` bytes are approved by SHA-256 fingerprint, so editing a workspace hook file revokes trust until it is approved again.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

`HooksService` registers as `ctx.hooks` and validates its config with Schemastery.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master execution switch; listing still reads configured hooks. |
| `globalConfigPath` | `$DSH_HOME/hooks.json` or `~/.dsh/hooks.json` | Global hook definition file. |
| `trustStorePath` | `$DSH_HOME/hooks-trust.json` or `~/.dsh/hooks-trust.json` | Persisted workspace trust records. |
| `defaultTimeoutMs` | `15000` | Per-hook timeout when a hook sets no `timeoutMs`. |
| `maxOutputBytes` | `1048576` | Maximum captured bytes per stdout/stderr stream. |
| `trustAllWorkspaces` | `false` | Run project hooks without a trust record; intended for isolated deployments. |

### Hook configuration format

Both the global file and `<workspaceRoot>/.dsh/hooks.json` accept either a `{ "hooks": [...] }` object or a bare array of hook definitions. Each entry has:

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Unique hook identifier within one file; recorded on every execution. |
| `event` | yes | One of `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`, `PreCompact`. |
| `command` | yes | Executable spawned directly without a shell. |
| `args` | no | Argument strings passed to `command`. |
| `matcher` | no | `'*'` or absent matches all; an exact tool name or regular-expression pattern otherwise. |
| `timeoutMs` | no | Per-hook timeout; falls back to `defaultTimeoutMs`. |
| `failPolicy` | no | `'open'` (default) allows continuation after a crash or timeout; `'closed'` denies. |
| `enabled` | no | `false` disables the hook; default `true`. |
| `scope` | assigned | Forced to `'global'` for the global file and `'project'` for workspace files. |

```json
{
  "hooks": [
    {
      "id": "guard-writes",
      "event": "PreToolUse",
      "matcher": "fs_write|str_replace_editor",
      "command": "node",
      "args": ["scripts/check-write.mjs"],
      "timeoutMs": 5000,
      "failPolicy": "closed",
      "enabled": true
    }
  ]
}
```

Invalid JSON, schema violations, duplicate ids, and unreadable global files fail service construction. A present trusted project file that fails validation is logged and skipped.

### Events and extension points

`PreToolUse` and `PostToolUse` run from the Cordis `tools/pre-execute` and `tools/post-execute` waterfalls. A `PreToolUse` hook decision of `deny` or `block` returns `{ kind: 'deny', reason }`; a `PostToolUse` decision of `block` or `deny` returns `{ kind: 'block', feedback: [{ type: 'text', text }] }`. Otherwise the listener delegates to `next()`.

`dispatch(event, payload, signal?)` runs hooks for `SessionStart`, `SessionEnd`, `PreCompact`, `UserPromptSubmit`, or any other event name directly and returns the execution records in hook order. Hooks run serially in global-then-project configuration order.

### Stdin/stdout contract

The service writes one JSON `HookPayload` object to the hook's stdin:

```json
{
  "event": "PreToolUse",
  "sessionId": "session-1",
  "cwd": "/workspace/project",
  "toolName": "bash",
  "args": { "command": "ls" },
  "metadata": { "callId": "call-1" }
}
```

`PostToolUse` adds `result`; lifecycle dispatches may add `prompt` and other metadata.

A hook returns its decision by printing a JSON object on stdout. The service accepts the whole stdout when it is one JSON object, otherwise the last valid JSON object line:

```json
{ "decision": "deny", "reason": "writes outside src are blocked" }
```

`decision` is `'allow'`, `'deny'`, or `'block'`; optional fields are `reason`, `feedback`, and `additionalContext`.

Exit-code conventions:

- Exit `0`: success; structured JSON stdout is applied when present.
- Exit `2`: deliberate block; maps to `{ "decision": "deny", "reason": ... }` using the parsed reason, stderr, or stdout. This applies regardless of `failPolicy`.
- Any other non-zero exit, spawn failure, timeout, abort, or signal death records `ok: false` and an `error`. With `failPolicy: 'open'` the hook has no decision and execution continues; with `failPolicy: 'closed'` the record carries a deny decision with the failure as its reason.
- Timeout or `AbortSignal` cancellation terminates the process (soft kill, then `SIGKILL` after a short grace period). Stdout and stderr capture are each capped at `maxOutputBytes`.

### Workspace trust model

Project hooks are code from the workspace, so they are skipped until the workspace is trusted. Trust is keyed by the normalized absolute workspace root and bound to the SHA-256 fingerprint of the exact `.dsh/hooks.json` bytes.

- `setWorkspaceTrust({ workspaceRoot, trusted: true })` reads `<workspaceRoot>/.dsh/hooks.json`, hashes its bytes, and stores `{ fingerprint, trustedAt }` under that root in `trustStorePath`.
- `setWorkspaceTrust({ workspaceRoot, trusted: false })` removes the entry.
- Before every project hook load the file is re-read and re-hashed. Editing `.dsh/hooks.json` changes the fingerprint, so the old record no longer matches and the workspace must be trusted again.
- A missing, unreadable, or malformed trust store is treated as empty (fail closed).
- Setting `trustAllWorkspaces: true` bypasses the trust store for every workspace.

The trust store is a JSON map:

```json
{
  "/workspace/project": {
    "fingerprint": "64-character-sha256-hex",
    "trustedAt": "2026-01-01T00:00:00.000Z"
  }
}
```

### Remote methods

| Method | Request | Response |
|---|---|---|
| `listHooks` | `{ workspaceRoot? }` | `{ hooks, workspaceTrusted, trusted, workspaceRoot?, fingerprint? }` |
| `setWorkspaceTrust` | `{ workspaceRoot, trusted }` | `{ workspaceRoot, trusted, fingerprint?, trustedAt? }` |
| `listHookRuns` | `{ hookId?, event?, limit? }` | `{ runs }` in chronological order |

Execution records retain the most recent 500 runs in memory; each record carries `id`, `hookId`, `event`, optional `toolName`, `ok`, `exitCode`, `durationMs`, optional `decision` and `error`, and an ISO-8601 `timestamp`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The service loads the global configuration during construction and parses workspace files on demand so trust fingerprint changes are observed without restarting. Tool waterfall listeners resolve the Session working directory from the calling Agent's Session header, select hooks by event, enabled flag, and matcher, and run them serially through the direct-spawn runner. Disposal aborts the service lifetime and waits for active hook processes to settle.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Workspace hook files are untrusted input until their bytes match a stored SHA-256 fingerprint; the trust store itself fails closed when unreadable or malformed. Hook processes spawn without a shell, receive only the JSON payload on stdin, and keep bounded stdout/stderr capture so a noisy hook cannot grow Host memory.

</details>
