# @deepseek-ai/dsh-exec-policy

Declarative execution policy rules, persistent rule storage, and a deterministic Guardian risk reviewer for tool calls.

## Summary

`ExecPolicyService` attaches to the `tools/pre-execute` waterfall. It evaluates layered rules (`session` > `project` > `global`) before every tool call, with explicit `deny` always taking precedence over `allow`. When no rule decides a call and a session uses the `guardian` reviewer, a built-in heuristic classifies the call as `low`, `medium`, `high`, or `critical` risk; calls within `guardianMaxAutoAllowRisk` are auto-allowed and every Guardian assessment is recorded in an in-memory audit history that can be manually overridden.

Chained shell commands are split into sub-commands before prefix matching, so an allow rule for `git status` never approves `git status && rm -rf /`.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `globalRulesPath` | `~/.dsh/exec-policy.json` | Global rule JSON file |
| `defaultReviewer` | `user` | Reviewer mode for sessions without an override (`user` or `guardian`) |
| `guardianMaxAutoAllowRisk` | `low` | Highest risk level Guardian may auto-allow (`low` or `medium`) |
| `enabled` | `true` | Whether the pre-execute policy hook is active |

Project rules live in `.dsh/exec-policy.json` under the working directory. Session rules and Guardian audit history are kept in memory.

## Rule kinds

- `command-prefix`: matches an argv token prefix (`prefix: ['git', 'status']`) against shell command arguments. Allow rules match only when every chained sub-command matches; deny rules match when any sub-command matches.
- `tool-pattern`: matches the tool name against a glob (`pattern: 'mcp_*'`).
- `path-glob`: matches `path`, `filePath`, `Path`, or `targetPath` against a glob. Globs support `*`, `**`, `?`, and Windows/POSIX slash normalization.
- `network-host`: matches hosts extracted from URL/host arguments or shell command URLs against a glob.

## Remote methods

`listRules`, `addRule`, `removeRule`, `getReviewerMode`, `setReviewerMode`, `listGuardianAudit`, and `overrideGuardianDenial` are exposed through Typert Gateway under the `execPolicy` namespace.

## Custom Guardian evaluator

`setGuardianEvaluator(evaluator)` (or the optional `guardianEvaluator` construction option) plugs in an async `GuardianEvaluator` callback so an LLM-backed reviewer can replace the built-in `assessToolRisk` heuristics.

## Security notes

- An allow rule for a command prefix applies only when every chained sub-command matches; pipes, `&&`, `||`, `;`, shells, quotes, and command/process substitution boundaries are parsed before matching.
- Explicit deny rules always win over allow rules, regardless of rule scope.
- Rule files are validated on load and replaced atomically through a sibling temp file and rename.
- Guardian assessments are deterministic heuristics; critical operations are denied and high-risk escalations are recorded with an override identifier.
