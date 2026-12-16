/**
 * The `worktreeLane` projection: folds `worktree/lane-bound` and
 * `worktree/checkpoint` events into the lane state a client renders.
 */

import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { WorktreeLaneProjection } from './types.ts'

/** State carried by the `worktreeLane` projection unit. */
export type WorktreeLaneProjectionState = WorktreeLaneProjection | null

const accessSchema = z.enum(['write', 'read-only'])

const reviewStatusSchema = z.enum(['coding', 'ready', 'changes-requested', 'approved', 'merged'])

const latestReviewSchema = z.object({
  verdict: z.string(),
  summary: z.string(),
  reviewerKind: z.enum(['human', 'agent']),
}).strict()

const laneSchema: z.ZodType<WorktreeLaneProjection> = z.object({
  laneId: z.string(),
  branch: z.string(),
  baseBranch: z.string(),
  worktreePath: z.string(),
  access: accessSchema,
  latestCheckpointSha: z.string().exactOptional(),
  reviewStatus: reviewStatusSchema,
  latestReview: latestReviewSchema.exactOptional(),
}).strict()

const stateSchema: z.ZodType<WorktreeLaneProjectionState> = laneSchema.nullable()

const laneBoundSchema = z.object({
  laneId: z.string(),
  repositoryRoot: z.string(),
  worktreePath: z.string(),
  branch: z.string(),
  baseBranch: z.string(),
  baseCommit: z.string(),
  sharedDeps: z.array(z.string()),
  access: accessSchema,
}).strict()

const checkpointSchema = z.object({
  laneId: z.string(),
  turn: z.number().int().nonnegative(),
  refName: z.string(),
  commitSha: z.string(),
  filesChanged: z.number().int().nonnegative(),
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
}).strict()

/**
 * Pure projection over a Session's worktree lane events.
 *
 * `worktree/lane-bound` replaces the bound lane state; `worktree/checkpoint`
 * for the same lane advances `latestCheckpointSha`. Review status stays
 * `coding` until M3 adds `collab/review-submitted` / `collab/lane-merged`
 * transitions.
 */
export const worktreeLaneProjectionDefinition = {
  key: 'worktreeLane',
  stateVersion: 1,
  stateSchema,
  init: () => null,
  apply: (state, event) => {
    if (event.type === 'worktree/lane-bound') {
      const parsed = laneBoundSchema.safeParse(event.data)
      if (!parsed.success) return state
      const bound = parsed.data
      return {
        laneId: bound.laneId,
        branch: bound.branch,
        baseBranch: bound.baseBranch,
        worktreePath: bound.worktreePath,
        access: bound.access,
        reviewStatus: 'coding',
      }
    }
    if (event.type === 'worktree/checkpoint') {
      const parsed = checkpointSchema.safeParse(event.data)
      if (!parsed.success || state === null || state.laneId !== parsed.data.laneId) return state
      return { ...state, latestCheckpointSha: parsed.data.commitSha }
    }
    return state
  },
  wire: {
    viewSchema: stateSchema,
    view: state => state,
  },
} satisfies ProjectionDefinition<'worktreeLane', WorktreeLaneProjectionState>

/** Alias matching the `worktree` projection naming in the existing worktree package. */
export const worktreeLaneProjection = worktreeLaneProjectionDefinition
