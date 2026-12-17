/**
 * The `arena` projection: folds `collab/arena-state` events into the contest
 * state a client renders.
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { HarnessId } from '@deepseek-ai/dsh-harness-registry'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { ArenaProjection } from './types.ts'

/** State carried by the `arena` projection unit. */
export type ArenaProjectionState = ArenaProjection | null

const sessionIdSchema = z.string().min(1).transform(value => brandString<SessionId>(value))
const harnessIdSchema = z.string().min(1).transform(value => brandString<HarnessId>(value))

const arenaVerifyStatusSchema = z.enum(['pending', 'pass', 'fail'])
const arenaStatusSchema = z.enum(['running', 'reviewing', 'completed'])

const contestantSchema = z.object({
  sessionId: sessionIdSchema,
  harnessId: harnessIdSchema,
  model: z.string(),
  laneId: z.string().min(1),
  verifyStatus: arenaVerifyStatusSchema.exactOptional(),
}).strict()

const arenaSchema = z.object({
  arenaId: z.string().min(1),
  status: arenaStatusSchema,
  contestants: z.array(contestantSchema),
  winnerSessionId: sessionIdSchema.exactOptional(),
}).strict()

const stateSchema: z.ZodType<ArenaProjectionState> = arenaSchema.nullable()

const arenaEventSchema = z.object({
  arenaId: z.string().min(1),
  prompt: z.string(),
  baseCommit: z.string(),
  verifyCommand: z.string().exactOptional(),
  contestants: z.array(contestantSchema),
  winnerSessionId: sessionIdSchema.exactOptional(),
  status: arenaStatusSchema.exactOptional(),
}).strict()

function sameArena(left: ArenaProjection | null, right: ArenaProjection): boolean {
  if (left === null) return false
  if (left.arenaId !== right.arenaId || left.status !== right.status) return false
  if (left.winnerSessionId !== right.winnerSessionId) return false
  if (left.contestants.length !== right.contestants.length) return false
  return left.contestants.every((contestant, index) => {
    const other = right.contestants[index]
    return other !== undefined
      && contestant.sessionId === other.sessionId
      && contestant.harnessId === other.harnessId
      && contestant.model === other.model
      && contestant.laneId === other.laneId
      && contestant.verifyStatus === other.verifyStatus
  })
}

/**
 * Pure projection over a Session's `collab/arena-state` events.
 *
 * Each event carries the complete post-change Arena state. When the event
 * omits `status`, a recorded winner means `completed`; otherwise the previous
 * status for the same Arena is preserved and a new Arena starts `running`.
 */
export const arenaProjectionDefinition = {
  key: 'arena',
  stateVersion: 1,
  stateSchema,
  init: () => null,
  apply: (state, event) => {
    if (event.type !== 'collab/arena-state') return state
    const parsed = arenaEventSchema.safeParse(event.data)
    if (!parsed.success) return state
    const data = parsed.data
    const derivedStatus = data.winnerSessionId !== undefined ? 'completed' : 'running'
    const status = data.status
      ?? (state !== null && state.arenaId === data.arenaId ? state.status : derivedStatus)
    const next: ArenaProjection = {
      arenaId: data.arenaId,
      status,
      contestants: data.contestants.map(contestant => ({
        sessionId: contestant.sessionId,
        harnessId: contestant.harnessId,
        model: contestant.model,
        laneId: contestant.laneId,
        ...(contestant.verifyStatus === undefined ? {} : { verifyStatus: contestant.verifyStatus }),
      })),
      ...(data.winnerSessionId === undefined ? {} : { winnerSessionId: data.winnerSessionId }),
    }
    return sameArena(state, next) ? state : next
  },
  wire: {
    viewSchema: stateSchema,
    view: state => state,
  },
} satisfies ProjectionDefinition<'arena', ArenaProjectionState>
