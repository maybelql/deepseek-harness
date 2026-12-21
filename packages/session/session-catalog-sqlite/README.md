---
description: "Split-domain SQLite session catalog with incremental JSONL history projection, durable queues, and goal budgets."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-catalog-sqlite

## Summary

This Host service, mounted as `ctx.sessionCatalog`, owns two independent SQLite databases under a configured `dataDir`. `catalog.sqlite` stores the hot session catalog, spawn edges, read receipts, durable queued inputs with trigger-maintained revisions, and goal budgets; `history-projection.sqlite` stores the incrementally tailed JSONL turn and item projection with byte-offset cursors. Both databases use WAL mode and can be used through the Remote service methods or directly through the exported `CatalogDatabase` and `HistoryDatabase` classes.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `dataDir` | required | Directory holding `catalog.sqlite` and `history-projection.sqlite`; `:memory:` opens two independent in-memory databases |
| `enabled` | `true` | When false, the service creates neither database and method calls reject until re-enabled |

## Databases

`catalog.sqlite` contains the `sessions`, `session_spawn_edges`, `session_read_receipts`, `queued_items`, `queued_revisions`, and `goal_budgets` tables. The partial index `idx_sessions_visible_recency` covers visible sessions with a non-empty preview ordered by descending recency and id. SQLite triggers on `queued_items` advance a global monotonic revision clock and update the owning session's `queued_revisions` row on insert, update, and delete; the session's revision survives removing its last queued item. Goal budgets track a separate user-authorized token and time ceiling so an `automatic` mutation cannot raise a budget above the latest `user`-authorized ceiling, and recording usage at or above a configured budget transitions a non-complete goal to `budget_limited`. `verifyGoalCompletion` runs an independent `GoalEvaluator` and marks a goal `complete` only when it reports `passed === true`; otherwise it records the verification summary while preserving a non-complete status.

`history-projection.sqlite` contains `projection_cursors`, `session_turns`, and `session_items`. `syncFromJsonl` reads only bytes starting at the stored `next_byte_offset`, parses complete newline-terminated JSONL lines, leaves a partial trailing line pending, applies turn and item rows and the cursor in one transaction, and preserves assigned ordinals across syncs. Turn lines use `{"type":"turn","turnId":"...","status":"inProgress|completed|interrupted|failed","startedAtMs":...,"completedAtMs":...}`; item lines use `{"type":"item","turnId":"...","itemId":"...","itemType":"...","payload":...,"createdAtMs":...}`. `listTurns` paginates forward with `ordinal > cursorOrdinal`; backwards pagination selects `ordinal <= cursorOrdinal`, re-including the anchor turn so concurrent updates to it are not missed.

## Remote Methods

The service exposes `listCatalog`, `upsertSession`, `syncJsonl`, `listTurns`, `enqueueMessage`, `dequeueMessage`, `getQueueRevision`, `setGoalBudget`, `getGoalBudget`, and `recordGoalUsage` through `@Remote`. `dispose()` closes both SQLite handles and is also registered as a Cordis effect.
