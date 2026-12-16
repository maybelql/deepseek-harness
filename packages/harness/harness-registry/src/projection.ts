/**
 * Pure `harnessState` projection fold over the harness Session events. The
 * registry registers it so client carriers can read active harness, permission
 * mode, and native session bindings from the Session log.
 * @module
 */

import { brandNumber, brandString } from '@deepseek-ai/dsh-brand'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { HarnessId, HarnessStateProjection } from './types.ts'

const sessionSeqSchema = z.number().int().nonnegative().transform(value => brandNumber<SessionSeq>(value))
const harnessIdSchema = z.string().min(1).transform(value => brandString<HarnessId>(value))
const bindingSchema = z.object({
  nativeSessionId: z.string(),
  syncedThroughSeq: sessionSeqSchema,
  cwd: z.string(),
}).strict()

const harnessStateSchema: z.ZodType<HarnessStateProjection> = z.object({
  activeHarnessId: harnessIdSchema,
  permissionMode: z.string(),
  bindings: z.record(z.string(), bindingSchema),
}).strict()

const DEFAULT_HARNESS_ID = brandString<HarnessId>('dsh')

/** Host state and client view folded from the harness session events. */
export const harnessStateProjectionDefinition = {
  key: 'harnessState',
  stateVersion: 1,
  stateSchema: harnessStateSchema,
  init: () => ({ activeHarnessId: DEFAULT_HARNESS_ID, permissionMode: 'supervised', bindings: {} }),
  apply: (state, event) => {
    switch (event.type) {
      case 'harness/session-bound': {
        const { harnessId, nativeSessionId, cwd, permissionMode, syncedThroughSeq } = event.data
        return {
          activeHarnessId: harnessId,
          permissionMode,
          bindings: {
            ...state.bindings,
            [harnessId]: { nativeSessionId, syncedThroughSeq, cwd },
          },
        }
      }
      case 'harness/context-handoff':
        return event.data.toHarnessId === state.activeHarnessId
          ? state
          : { ...state, activeHarnessId: event.data.toHarnessId }
      case 'harness/permission-mode':
        return event.data.mode === state.permissionMode
          ? state
          : { ...state, permissionMode: event.data.mode }
      default:
        return state
    }
  },
  wire: {
    viewSchema: harnessStateSchema,
    view: state => state,
  },
} satisfies ProjectionDefinition<'harnessState', HarnessStateProjection>
