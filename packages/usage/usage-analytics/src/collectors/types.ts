/**
 * Internal normalized collection vocabulary shared by the DSH and external CLI
 * collectors and consumed by the pure aggregator.
 * @module
 */

import type { TokenBuckets, UsageSourceKind } from '../types.ts'

/** One deduplicated token-usage sample belonging to a collected session. */
export interface CollectedUsageEvent {
  /** Unix epoch milliseconds of the settlement event. */
  readonly timestampMs: number
  /** Model id as reported by the source. */
  readonly model: string
  /** Provider route or vendor name. */
  readonly provider: string
  /** Disjoint token buckets for this sample. */
  readonly tokens: TokenBuckets
  /** Turn index when the source records turn boundaries. */
  readonly turn?: number
  /** Step index within the turn when the source records step boundaries. */
  readonly step?: number
  /** Decode duration from step start to assistant settlement, when measurable. */
  readonly durationMs?: number
}

/** One normalized session with all usage samples the collector accepted. */
export interface CollectedSession {
  /** Source-specific session identity. */
  readonly sessionId: string
  /** Source family that produced the session. */
  readonly source: UsageSourceKind
  /** Display title derived from the source metadata or first user message. */
  readonly title: string
  /** Workspace path when recorded by the source. */
  readonly workspace?: string
  /** Session creation timestamp in Unix epoch milliseconds. */
  readonly createdAt: number
  /** Last activity timestamp in Unix epoch milliseconds. */
  readonly updatedAt: number
  /** Whether the session can be opened in the DSH UI as a DSH session. */
  readonly canOpenInDsh: boolean
  /** Accepted usage events in source order. */
  readonly events: readonly CollectedUsageEvent[]
}
