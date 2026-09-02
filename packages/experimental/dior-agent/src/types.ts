/** Client-safe Dior-agent graph provisioning, replay, and projection vocabulary. */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { GoalId } from '@deepseek-ai/dsh-goal/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { DiorNodeId, GraphSpec, PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts'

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

/**
 * Provider profile stored in a durable run event. The GraphSpec profile
 * catalog is the only source; every node's `profileId` resolves here.
 */
export type DiorProviderProfileSnapshot = PhaseProfile

/** Profile catalog carried by one run's GraphSpec, keyed by profile id. */
export type DiorProviderProfileMap = GraphSpec['profiles']

/** One materialized node's immutable Team task reference. */
export interface DiorNodeSnapshot {
  /** GraphSpec node identity this task was created for. */
  readonly nodeId: DiorNodeId
  /** Team task created for this node, absent until materialization reaches it. */
  readonly taskId?: TeamTaskId
}

/** Worktree identity recorded once the run's isolated checkout exists. */
export interface DiorWorktreeRef {
  /** Absolute worktree path owned by this run. */
  readonly path: string
  /** Branch checked out in the worktree. */
  readonly branch: string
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
  /** Validated outer DAG this run materializes; immutable after the intent. */
  readonly graphSpec: GraphSpec
  /** One task reference per GraphSpec node, in the materialization order. */
  readonly nodes: readonly DiorNodeSnapshot[]
  /** Repository the run operates on, normalized at the start boundary. */
  readonly repository: string
  /** Branch the run's work is ultimately aimed at. */
  readonly targetBranch: string
  /** Isolated worktree for the run, absent until a worktree manager creates one. */
  readonly worktree?: DiorWorktreeRef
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
  /** Whether every blocking predecessor has completed, so the node may be claimed. */
  readonly ready: boolean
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
  /** Unvalidated GraphSpec; `parseGraphSpec` runs before any side effect. */
  readonly graphSpec: unknown
  readonly repository: string
  readonly targetBranch: string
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

/**
 * Client-serializable start input; cancellation remains a Host-only capability.
 * `graphSpec` is declared as {@link GraphSpec} so the Remote boundary carries a
 * constrained wire type; the Host still runs `parseGraphSpec` before any side
 * effect, because a Remote caller's value is untrusted regardless of its type.
 */
export interface DiorRemoteStartRequest {
  readonly objective: string
  readonly graphSpec: GraphSpec
  readonly repository: string
  readonly targetBranch: string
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
  /** Maximum normalized repository and target-branch length. */
  readonly maxRepositoryTextLength?: number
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
    /** Whole current Dior graph provisioning snapshot, recorded on its root Session. */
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
