/** Client-safe durable control-plane vocabulary for Dior-agent. */

import type { GoalId } from '@deepseek-ai/dsh-goal/types'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { DiorPhaseId, DiorProviderProfileSnapshot } from '@deepseek-ai/dsh-experimental-dior-agent/types'
import type {
  MemoryCandidateControlRequest,
  MemoryCandidateInput,
  MemoryCandidateOrigin,
  MemoryCandidateSnapshot,
} from '@deepseek-ai/dsh-experimental-dior-memory/types'

export type { DiorPhaseId, DiorProviderProfileSnapshot } from '@deepseek-ai/dsh-experimental-dior-agent/types'

/** Bounded output identity passed from one completed phase to its successor. */
export interface DiorControllerArtifactRef {
  readonly id: string
  readonly digest: string
  readonly size: number
}

/** Reviewable handoff retained on the consumer phase before execution starts. */
export interface DiorControllerHandoff {
  readonly sourcePhase: DiorPhaseId
  readonly summary: string
  readonly artifacts: readonly DiorControllerArtifactRef[]
  readonly phaseRunId?: string
  readonly leaderRunId?: string
  readonly workflowRunId?: string
}

/** Client-safe projection of one reviewed learning candidate. */
export type DiorControllerMemoryCandidate = Pick<MemoryCandidateSnapshot, 'id' | 'revision' | 'file' | 'content' | 'contentSha256' | 'origin' | 'status'>

/** Candidate creation input accepted only from review or HostVerify. */
export type DiorControllerMemoryCandidateInput = Pick<MemoryCandidateInput, 'content' | 'file' | 'target'> & { readonly origin: MemoryCandidateOrigin }

/** Candidate CAS input with the controller's stable field names. */
export type DiorControllerMemoryCandidateControl = Pick<MemoryCandidateControlRequest, 'expectedRevision'> & { readonly candidateId: string }

/** Stable identity of one controller phase attempt. */
export type DiorControllerAttemptId = Branded<'DiorControllerAttemptId'>

/** Phase statuses owned by the controller; Team remains authoritative for task status. */
export type DiorControllerPhaseStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'changes_requested'
  | 'blocked'
  | 'failed'
  | 'cancelled'

/** Strict decision returned by a phase workflow. */
export type DiorPhaseDecision = 'pass' | 'changes_requested' | 'blocked'

/** Explicit verification specification; this package never creates or changes paths. */
export interface DiorVerificationSpec {
  readonly workspacePath: string
  readonly worktreePath: string
  readonly expected: {
    readonly repoIdentity: string
    readonly head: string
    readonly branch: string | null
  }
  readonly artifacts: readonly {
    readonly relativePath: string
    readonly size: number
    readonly sha256: string
  }[]
}

/** Bounded independent Host evidence retained by the control stream. */
export interface DiorHostEvidence {
  readonly worktreePassed: boolean
  readonly artifactPassed: boolean
  readonly hostPassed: boolean
  readonly failureCodes: readonly string[]
}

/** Durable intent written immediately before an owner-service mutation. */
export interface DiorControllerIntent {
  readonly operation: 'claim' | 'release' | 'complete' | 'reopen' | 'goal-block' | 'goal-pause' | 'goal-resume' | 'goal-complete'
  readonly phase?: DiorPhaseId
  readonly taskId?: TeamTaskId
  readonly expectedRevision?: number
  readonly goalRevision?: number
}

/** One phase's immutable task/profile refs plus controller-owned execution facts. */
export interface DiorControllerPhaseSnapshot {
  readonly id: DiorPhaseId
  readonly taskId: TeamTaskId
  readonly profile: DiorProviderProfileSnapshot
  readonly status: DiorControllerPhaseStatus
  readonly attempts: number
  readonly currentAttemptId?: DiorControllerAttemptId
  readonly phaseRunId?: string
  readonly leaderRunId?: string
  readonly workflowRunId?: string
  readonly memoryEventSeq?: number
  readonly decision?: DiorPhaseDecision
  readonly summary?: string
  readonly outputArtifacts?: readonly DiorControllerArtifactRef[]
  readonly handoff?: DiorControllerHandoff
}

/** Durable whole-value controller state. */
export interface DiorControllerSnapshot {
  readonly id: string
  readonly revision: number
  readonly rootSessionId: SessionId
  readonly goalRef: { readonly id: GoalId; readonly initialRevision: number }
  readonly profiles: { readonly [Phase in DiorPhaseId]: DiorProviderProfileSnapshot }
  readonly phases: readonly DiorControllerPhaseSnapshot[]
  readonly verification?: DiorVerificationSpec
  readonly hostEvidence?: DiorHostEvidence
  readonly pendingIntent?: DiorControllerIntent
  readonly goalCompleted: boolean
}

/** Whole-value root-scoped control event. */
export interface DiorControllerChange {
  readonly version: 1
  readonly run: DiorControllerSnapshot
}

/** Root identity plus controller snapshot for projection-cache isolation. */
export interface DiorControllerProjection {
  readonly rootSessionId: SessionId
  readonly run: DiorControllerSnapshot | null
}

/** Current owner facts joined by `view()`. */
export interface DiorControllerTaskCurrent {
  readonly id: TeamTaskId
  readonly revision: number
  readonly status: 'pending' | 'in_progress' | 'completed' | 'deleted'
  readonly ready: boolean
}

/** Host view joining current Core/Goal/Team facts without duplicating ownership. */
export interface DiorControllerView extends DiorControllerSnapshot {
  readonly coreStatus: 'provisioning' | 'ready' | 'failed' | 'interrupted'
  readonly objective: string
  readonly goalCurrent?: { readonly id: GoalId; readonly revision: number; readonly phase: string }
  readonly taskCurrent: readonly DiorControllerTaskCurrent[]
}

/** CAS ref accepted by every controller mutation. */
export interface DiorControllerRef {
  readonly expectedRevision: number
}

/** Candidate controls are separately CASed by the memory owner. */
export interface DiorControllerMemoryCandidateRef {
  readonly candidateId: string
  readonly expectedRevision: number
}

/** Profile update request. */
export interface DiorUpdatePhaseProfileRequest extends DiorControllerRef {
  readonly phase: DiorPhaseId
  readonly profile: DiorProviderProfileSnapshot
}

/** Explicit verification configuration request. */
export interface DiorConfigureVerificationRequest extends DiorControllerRef {
  readonly verification: DiorVerificationSpec
}

/** One phase control request. */
export interface DiorPhaseControlRequest extends DiorControllerRef {
  readonly phase: DiorPhaseId
  readonly signal?: AbortSignal
  readonly goalAction?: 'block' | 'pause' | 'resume'
}

/** Remote-safe phase control request; cancellation is a Host-only capability. */
export type DiorPhaseControlRemoteRequest = Omit<DiorPhaseControlRequest, 'signal'>

/** Block/cancel request with optional exact Goal control. */
export interface DiorBlockPhaseRequest extends DiorPhaseControlRequest {
  readonly reason: { readonly code: string; readonly message: string }
  readonly goalAction?: 'block' | 'pause' | 'resume'
}

/** Remote-safe block request; cancellation is a Host-only capability. */
export type DiorBlockPhaseRemoteRequest = Omit<DiorBlockPhaseRequest, 'signal'>

/** Remote-safe result envelope. */
export type DiorControllerRemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: 'dior-controller-rejected'; readonly message: string } }

/** Controller deployment bounds. */
export interface Config {
  /** Maximum characters retained in phase summaries and candidate text. */
  readonly maxSummaryLength?: number
  /** Maximum characters retained in user-provided stop reason messages. */
  readonly maxReasonMessageLength?: number
  /** Maximum attempts allowed for one fixed phase before explicit recovery. */
  readonly maxAttemptsPerPhase?: number
  /** Maximum characters of recalled untrusted memory copied into an objective. */
  readonly maxMemoryContextLength?: number
  /** Maximum output artifact references retained per completed attempt. */
  readonly maxArtifactManifest?: number
  /** Maximum milliseconds allowed for holder-owned shutdown. */
  readonly disposalTimeoutMs?: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Whole current Dior control-plane state, stored on the root Session. */
    'dior/control': DiorControllerChange
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    diorController: DiorControllerProjection
  }
  interface SessionProjectionMap {
    diorController: DiorControllerProjection
  }
}
