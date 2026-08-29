/** Client-safe Dior-agent provisioning, replay, and projection vocabulary. */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { GoalId } from '@deepseek-ai/dsh-goal/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'

/** The fixed order of the Dior-agent lifecycle. */
export const DIOR_PHASE_IDS = ['plan', 'plan_audit', 'execute', 'review', 'host_verify'] as const

/** One phase in the fixed Dior-agent lifecycle. */
export type DiorPhaseId = (typeof DIOR_PHASE_IDS)[number]

/** Stable identity of one Dior-agent provisioning run. */
export type DiorRunId = Branded<'DiorRunId'>

/**
 * Brand a run identity supplied by the orchestration service or a replay.
 * @param id - raw run identifier.
 * @returns the same identifier with its compile-time brand.
 */
export function DiorRunId(id: string): DiorRunId {
  return id as DiorRunId
}

/** Explicit immutable reference to the Goal created for one run. */
export interface DiorGoalRef {
  /** Stable Goal identity. */
  readonly id: GoalId
  /** Goal revision observed when the run provisioned it. */
  readonly initialRevision: number
}

/** Bounded provider settings retained in one run snapshot. */
export interface DiorProviderBounds {
  /** Maximum model turns admitted to the phase. */
  readonly maxTurns?: number
  /** Maximum output tokens admitted to one model request. */
  readonly maxTokens?: number
  /** Maximum milliseconds admitted to the phase. */
  readonly timeoutMs?: number
}

/** Explicit approval policy captured with one phase profile. */
export type DiorApprovalPolicy = 'manual' | 'automatic' | 'required' | 'not-required'

/** Provider profile accepted at the start boundary. */
export interface DiorProviderProfileInput {
  readonly providerName: string
  readonly model: string
  readonly reasoningEffort: string
  readonly bounds?: DiorProviderBounds
  readonly approvalPolicy?: DiorApprovalPolicy
}

/** Detached provider profile stored in a durable run event. */
export type DiorProviderProfileSnapshot = DiorProviderProfileInput

/** Provider profile selected for every fixed phase. */
export type DiorProviderProfileMap = {
  readonly [Phase in DiorPhaseId]: DiorProviderProfileSnapshot
}

/** One fixed phase's immutable Team task reference. */
export interface DiorPhaseSnapshot {
  /** Fixed phase identifier. */
  readonly id: DiorPhaseId
  /** Team task created for this phase, absent until recovery/provisioning reaches it. */
  readonly taskId?: TeamTaskId
}

/** Recoverable state of one run's cross-service provisioning. */
export type DiorRunStatus = 'provisioning' | 'ready' | 'failed' | 'interrupted'

/** Sanitized durable provisioning failure. */
export interface DiorFailure {
  /** Stable lower-kebab-case failure code. */
  readonly code: string
  /** Bounded diagnostic safe for durable and Remote surfaces. */
  readonly message: string
}

/** Compare-and-set reference for an explicit retry/resume operation. */
export interface DiorRunRef {
  readonly id: DiorRunId
  readonly revision: number
}

/** Full Dior run snapshot; mutable Goal/Team facts remain in their owners. */
export interface DiorRunSnapshot extends DiorRunRef {
  /** Session revision of the whole-value event. */
  readonly revision: number
  /** Root Session that owns the run. */
  readonly rootSessionId: SessionId
  /** Caller objective, normalized once at the start boundary. */
  readonly objective: string
  /** Stable idempotency key for crash recovery and explicit resume. */
  readonly idempotencyKey: string
  /** Cross-service provisioning state. */
  readonly status: DiorRunStatus
  /** Goal reference, once Goal creation has committed. */
  readonly goal?: DiorGoalRef
  /** Exactly five fixed phase-to-task references. */
  readonly phases: readonly DiorPhaseSnapshot[]
  /** Per-run immutable provider profile snapshots. */
  readonly profiles: DiorProviderProfileMap
  /** Sanitized failure for failed or interrupted provisioning. */
  readonly failure?: DiorFailure
}

/** Whole-value Dior run event payload. */
export interface DiorRunChange {
  readonly version: 1
  readonly run: DiorRunSnapshot
}

/** Current Goal fact joined by the Host view. */
export interface DiorGoalCurrent {
  readonly id: GoalId
  readonly revision: number
  readonly phase: 'active' | 'paused' | 'blocked' | 'complete'
}

/** Current Team task fact joined by the Host view. */
export interface DiorTaskCurrent {
  readonly id: TeamTaskId
  readonly revision: number
  readonly status: 'pending' | 'in_progress' | 'completed' | 'deleted'
}

/** Durable run plus current Goal/Team owner views. */
export interface DiorRunView extends DiorRunSnapshot {
  /** Current Goal state, or absent before Goal provisioning. */
  readonly goalCurrent?: DiorGoalCurrent
  /** Current Team task states for task references present in the run. */
  readonly taskCurrent: readonly DiorTaskCurrent[]
}

/** Input for one human-startable Dior-agent run. */
export interface DiorStartRequest {
  readonly objective: string
  readonly profiles: DiorProviderProfileMap
  /** Optional caller-supplied idempotency key; generated when omitted. */
  readonly idempotencyKey?: string
  /** Caller cancellation for the complete provisioning operation. */
  readonly signal?: AbortSignal
}

/** Explicit CAS retry/resume request for failed or interrupted provisioning. */
export interface DiorResumeRequest {
  readonly ref: DiorRunRef
  readonly signal?: AbortSignal
}

/** Client-serializable start input; cancellation remains a Host-only capability. */
export interface DiorRemoteStartRequest {
  readonly objective: string
  readonly profiles: DiorProviderProfileMap
  readonly idempotencyKey?: string
}

/** Client-serializable resume input; cancellation remains a Host-only capability. */
export interface DiorRemoteResumeRequest {
  readonly ref: DiorRunRef
}

/** Browser/Remote business result preserving sanitized Dior failures. */
export type DiorRemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
    readonly ok: false
    readonly error: {
      readonly code: 'dior-rejected'
      readonly message: string
    }
  }

/** Deployment bounds for Dior validation and teardown diagnostics. */
export interface Config {
  /** Maximum normalized objective length. */
  readonly maxObjectiveLength?: number
  /** Maximum normalized provider/model/reasoning text length. */
  readonly maxProfileTextLength?: number
  /** Maximum idempotency-key length. */
  readonly maxIdempotencyKeyLength?: number
  /** Maximum durable/Remote failure message length. */
  readonly maxFailureMessageLength?: number
  /** Maximum time allowed for service-owned provisioning disposal. */
  readonly disposalTimeoutMs?: number
}

/** Root-scoped projection state; the root identity prevents foreign inheritance. */
export interface DiorProjection {
  readonly rootSessionId: SessionId
  readonly run: DiorRunSnapshot | null
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Whole current Dior provisioning snapshot, recorded on its root Session. */
    'dior/run': { readonly version: 1; readonly run: DiorRunSnapshot }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    dior: DiorProjection
  }
  interface SessionProjectionMap {
    /** Current Dior run snapshot plus root identity, or null before provisioning. */
    dior: DiorProjection
  }
}
