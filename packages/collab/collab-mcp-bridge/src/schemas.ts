/**
 * JSON Schema definitions for the eight `collab_*` MCP tools.
 *
 * Every `inputSchema` is a root object schema with an explicit `properties`
 * map and `additionalProperties: false`; no root schema uses `anyOf`/`oneOf`,
 * which external MCP clients (including Antigravity) reject at discovery time.
 * @module @deepseek-ai/dsh-collab-mcp-bridge/schemas
 */

import type { CollabToolDefinition, CollabToolName } from './types.ts'

/** Canonical order of the collaboration tools returned by `tools/list`. */
export const COLLAB_TOOL_NAMES: readonly CollabToolName[] = [
  'collab_capabilities',
  'collab_delegate_worker',
  'collab_send_message',
  'collab_ask_decision',
  'collab_task_board',
  'collab_inspect_lane',
  'collab_submit_review',
  'collab_merge_lane',
]

/** Tool definitions exposed by the collaboration MCP server. */
export const COLLAB_TOOL_DEFINITIONS: readonly CollabToolDefinition[] = [
  {
    name: 'collab_capabilities',
    description: 'List the locally ready coding harnesses (installed, signed in, and within quota) with their available models '
      + 'and capability flags. Use this before choosing a harness for collab_delegate_worker.',
    inputSchema: {
      type: 'object',
      properties: {
        taskKind: {
          type: 'string',
          description: 'Optional task kind hint, for example "implementation", "review", or "research".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'collab_delegate_worker',
    description: 'Spawn a continuable teammate session on a specific coding harness (e.g. antigravity, codex, claude, dsh). '
      + 'Write tasks automatically get an isolated Git worktree. Returns immediately without blocking; you are woken up '
      + 'when the worker completes or asks a question.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          pattern: '^[a-z][a-z0-9-]{0,31}$',
          description: 'Team-unique worker name; also used as the worktree lane slug for write tasks.',
        },
        harness: {
          type: 'string',
          description: 'Target harness id from collab_capabilities, e.g. "antigravity", "codex", "claude", or "dsh".',
        },
        model: {
          type: 'string',
          description: 'Optional model id; omit to use the harness default.',
        },
        task: {
          type: 'string',
          minLength: 1,
          description: 'Complete, self-contained task prompt for the worker.',
        },
        access: {
          type: 'string',
          enum: ['write', 'read-only'],
          default: 'write',
          description: 'Write tasks get an isolated Git worktree; read-only tasks share the reference checkout.',
        },
        baseRef: {
          type: 'string',
          description: 'Optional local Git revision the new worktree lane branches from.',
        },
        taskId: {
          type: 'string',
          description: 'Optional Team task DAG id to link with this worker.',
        },
        reviewTargetLaneId: {
          type: 'string',
          description: 'When access is "read-only", optional lane id whose worktree directory to inspect.',
        },
      },
      required: ['name', 'harness', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'collab_send_message',
    description: 'Send a point-to-point or group message to a teammate or the Lead. Targets may be names such as "lead" or '
      + '"backend-codex", a Session id, or a group "@all"/"@reviewers". An idle target wakes a new turn; a running target '
      + 'receives the message according to mode.',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          minLength: 1,
          description: 'Recipient name, Session id, "lead", or group "@all"/"@reviewers".',
        },
        body: {
          type: 'string',
          minLength: 1,
          description: 'Message content to deliver.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'steer', 'queue', 'interrupt'],
          default: 'auto',
          description: 'Delivery mode: auto, steer, queue, or interrupt.',
        },
      },
      required: ['to', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'collab_ask_decision',
    description: 'Ask the Lead or the human user for a blocking design decision. The worker ends its current turn and is '
      + 'woken again when a reply arrives.',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          minLength: 1,
          description: 'Decision question to present to the Lead or user.',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of suggested answer choices.',
        },
        blocking: {
          type: 'boolean',
          default: true,
          description: 'Whether the worker waits for the reply before continuing.',
        },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'collab_task_board',
    description: 'Read or mutate the shared Team task DAG: list tasks, create a task, claim or complete a task, mark a task '
      + 'blocked, or reassign it. Mutations carry expectedRevision compare-and-set protection.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'claim', 'complete', 'block', 'reassign'],
          description: 'Task-board operation to perform.',
        },
        taskId: {
          type: 'string',
          description: 'Task id for claim, complete, block, or reassign.',
        },
        expectedRevision: {
          type: 'integer',
          minimum: 0,
          description: 'Expected task revision for CAS protection; omitted reads the current revision.',
        },
        subject: {
          type: 'string',
          description: 'Task subject for create.',
        },
        description: {
          type: 'string',
          description: 'Task description for create.',
        },
        blockedBy: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional prerequisite task ids for create.',
        },
        writeScopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional write scopes for create.',
        },
        owner: {
          type: 'string',
          description: 'Owner name or Session id for reassign.',
        },
        reason: {
          type: 'string',
          description: 'Optional human-readable reason for the transition.',
        },
        assignedHarness: {
          type: 'string',
          description: 'Optional harness id associated with the task.',
        },
        worktreeLaneId: {
          type: 'string',
          description: 'Optional worktree lane id associated with the task.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'collab_inspect_lane',
    description: 'Inspect a teammate or worktree lane: status, diff statistics, full unified diff, recent messages, or '
      + 'check runs.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          minLength: 1,
          description: 'Lane id, branch name, worker name, Session id, or worktree path to inspect.',
        },
        view: {
          type: 'string',
          enum: ['status', 'diff-stat', 'full-diff', 'recent-messages', 'check-runs'],
          default: 'status',
          description: 'Which lane view to read.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum number of recent messages for the recent-messages view (default 20).',
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'collab_submit_review',
    description: 'Submit a structured code-review verdict with optional line comments for a worktree lane. '
      + 'A "request-changes" verdict dispatches the review feedback to the worker bound to the lane.',
    inputSchema: {
      type: 'object',
      properties: {
        laneId: {
          type: 'string',
          minLength: 1,
          description: 'Worktree lane under review.',
        },
        verdict: {
          type: 'string',
          enum: ['approve', 'request-changes', 'comment'],
          description: 'Review verdict.',
        },
        summary: {
          type: 'string',
          description: 'Summary of the review findings and decision.',
        },
        comments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              file: { type: 'string', description: 'Repository-relative file path.' },
              line: { type: 'integer', minimum: 1, description: 'Changed line number for single-line comments.' },
              startLine: { type: 'integer', minimum: 1, description: 'First line number for a range comment.' },
              endLine: { type: 'integer', minimum: 1, description: 'Last line number for a range comment.' },
              body: { type: 'string', description: 'Review comment text.' },
            },
            required: ['file', 'body'],
            additionalProperties: false,
          },
          description: 'Optional line-level review comments.',
        },
        autoDispatchFix: {
          type: 'boolean',
          description: 'When verdict is "request-changes", whether to dispatch the feedback automatically.',
        },
      },
      required: ['laneId', 'verdict', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'collab_merge_lane',
    description: 'Merge an approved worktree lane into its baseline branch. Runs a lossless conflict dry-run first, then '
      + 'records the merge and optionally removes the cleaned-up worktree.',
    inputSchema: {
      type: 'object',
      properties: {
        laneId: {
          type: 'string',
          minLength: 1,
          description: 'Worktree lane to merge.',
        },
        strategy: {
          type: 'string',
          enum: ['squash', 'merge-no-ff', 'ff-only', 'cherry-pick'],
          description: 'Merge strategy.',
        },
        commitMessage: {
          type: 'string',
          description: 'Commit message for the merge or squash commit.',
        },
        targetBranch: {
          type: 'string',
          description: 'Optional target branch; defaults to the lane baseline branch.',
        },
        cleanupWorktree: {
          type: 'boolean',
          description: 'Remove the lane worktree and temporary branch after a successful merge.',
        },
      },
      required: ['laneId', 'strategy'],
      additionalProperties: false,
    },
  },
]

/** Whether a raw tool name is one of the eight collaboration tools. */
export function isCollabToolName(value: string): value is CollabToolName {
  return (COLLAB_TOOL_NAMES as readonly string[]).includes(value)
}
