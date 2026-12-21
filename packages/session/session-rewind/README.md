---
description: "Hidden-ref turn checkpoints, safe working-tree rewind, and managed Git worktree enter/exit for main sessions."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-rewind

## Summary

`dsh-session-rewind` promotes Git turn checkpoints and managed worktrees into a first-class main-session capability. Turn checkpoints are stored as commit objects under hidden refs (`refs/dsh/checkpoints/<sessionId>/turn-<N>`) built from a temporary index, so capturing a checkpoint never moves `HEAD`, creates or modifies user branches, or changes the repository index. Rewinding restores the working tree to an earlier checkpoint, snapshots the current state to a `pre-rewind-<timestamp>` hidden ref by default, and never touches excluded directories such as `node_modules`, `.venv`, `venv`, `.dsh/worktrees`, or `.agents/worktrees`. Managed worktrees are created under `.dsh/worktrees/<name>` on `dsh/wt/<name>` (or a requested branch) and can be kept or removed through a dirty-checkout discard guard.

## Use this package

Mount `@deepseek-ai/dsh-session-rewind` in a Cordis Host composition as `sessionRewind`. The service exposes in-process functions and Typert Remote methods:

| Method | Operation |
|---|---|
| `listCheckpoints(request)` | List `refs/dsh/checkpoints/<sessionId>/turn-*` sorted by turn ascending |
| `captureCheckpoint(request)` | Snapshot the working tree to a hidden-ref turn checkpoint |
| `rewindToTurn(request)` | Restore the working tree to a turn checkpoint with an optional safety backup |
| `enterWorktree(request)` | Create an isolated managed worktree on a new branch |
| `exitWorktree(request)` | Keep or remove a managed worktree, refusing dirty removal unless `discardChanges` is true |

The exported helpers `captureTurnCheckpoint`, `listTurnCheckpoints`, `rewindWorkingTreeToTurn`, `enterManagedWorktree`, and `exitManagedWorktree` provide the same operations to in-process callers. When `ctx.get('tools')` is present, the service also registers the model-facing `enter_worktree` and `exit_worktree` tools.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Whether checkpoint capture, rewind, and worktree entry are enabled. |
| `worktreesSubdir` | `.dsh/worktrees` | Repository-relative directory holding managed worktrees. |
| `maxCheckpointsPerSession` | `50` | Maximum number of turn checkpoints retained per session; older turns are pruned. |

### Checkpoint contents

Each snapshot stages the working tree through a temporary `GIT_INDEX_FILE` with a temporary `core.excludesFile` that excludes `node_modules`, `.venv`, `venv`, `.dsh/worktrees`, and `.agents/worktrees`. The tree is written with `git write-tree`, wrapped by `git commit-tree`, and stored under the hidden ref without changing `HEAD`. Every Git command runs with inherited `GIT_DIR`, `GIT_INDEX_FILE`, command-line configuration, and replacement-ref selectors cleared.

### Rewind safety

`rewindWorkingTreeToTurn(cwd, sessionId, turn)` validates that the target ref exists, snapshots the current working tree to `refs/dsh/checkpoints/<sessionId>/pre-rewind-<timestamp>` unless `createSafetyBackup` is `false`, removes files present in the current snapshot but absent from the target tree, and writes the target tree back into the working tree. Ignored and excluded directories are never deleted or rewritten. `HEAD`, user branches, and the repository index remain untouched.

### Worktree safety

`enterManagedWorktree` validates that the repository is a Git working tree, sanitizes the worktree name, creates the worktree inside `<repoRoot>/<worktreesSubdir>/<safeName>` on a new branch from `HEAD`, and returns its path, branch, base branch, and creation time. `exitManagedWorktree` verifies the path is a registered worktree of the repository, inspects `git status --porcelain`, and refuses `action: 'remove'` when the worktree is dirty unless `discardChanges: true` is explicitly passed. Removal runs `git worktree remove --force`.

## Testing

The spec in [`tests/session-rewind.spec.ts`](tests/session-rewind.spec.ts) creates temporary Git repositories and verifies checkpoint capture/list without moving `HEAD`, pruning, working-tree rewind with safety backups and excluded-directory preservation, and the managed worktree dirty-removal guard.
