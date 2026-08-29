/** Client-safe contracts for one Dior-agent phase execution. */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { DiorProviderProfileSnapshot as CoreDiorProviderProfileSnapshot } from '@deepseek-ai/dsh-experimental-dior-agent/types'

/** The fixed Dior phase vocabulary owned by the core coordinator. */
export type DiorPhaseId = 'plan' | 'plan_audit' | 'execute' | 'review' | 'host_verify'

/** One provider snapshot captured by the core coordinator for a phase. */
export type DiorProviderProfileSnapshot = CoreDiorProviderProfileSnapshot

/** Identity of one accepted phase attempt. */
export type DiorPhaseAttemptId = Branded<'DiorPhaseAttemptId'>

/** Identity of one phase-run service operation. */
export type DiorPhaseRunId = Branded<'DiorPhaseRunId'>

/** One bounded input artifact identity; content is never copied into the run log. */
export interface DiorInputArtifactRef {
  readonly id: string
  readonly digest: string
  readonly size: number
}

/** Byte/item/agent limits for one phase execution. */
export interface DiorPhaseRunBounds {
  readonly maxLeaderOutputBytes?: number
  readonly maxWorkflowScriptBytes?: number
  readonly maxWorkflowArgsBytes?: number
  readonly maxWorkflowResultBytes?: number
  readonly maxWorkflowItems?: number
  readonly maxTotalAgents?: number
}

/** Fully resolved bounds retained in a phase-run snapshot. */
export interface DiorResolvedPhaseRunBounds {
  readonly maxLeaderOutputBytes: number
  readonly maxWorkflowScriptBytes: number
  readonly maxWorkflowArgsBytes: number
  readonly maxWorkflowResultBytes: number
  readonly maxWorkflowItems: number
  readonly maxTotalAgents: number
}

/** Input for one explicit phase attempt. */
export interface DiorPhaseRunRequest {
  readonly phase: DiorPhaseId
  readonly taskId: TeamTaskId
  readonly attemptId?: string
  readonly objective: string
  readonly profile: DiorProviderProfileSnapshot
  readonly artifactRefs?: readonly DiorInputArtifactRef[]
  readonly bounds?: DiorPhaseRunBounds
  readonly signal?: AbortSignal
}

/** Bounded immutable artifact metadata retained in a durable phase event. */
export interface DiorPhaseArtifactSnapshot extends DiorInputArtifactRef {}

/** Sanitized failure safe for durable and Remote surfaces. */
export interface DiorPhaseRunFailure {
  readonly code: string
  readonly message: string
}

/** A hash/size pair for a value intentionally omitted from durable content. */
export interface DiorPhaseValueDigest {
  readonly digest: string
  readonly size: number
}

/** One phase-run lifecycle state folded from its log-only event pair. */
export interface DiorPhaseRunSnapshot {
  readonly id: DiorPhaseRunId
  readonly revision: number
  readonly rootSessionId: SessionId
  readonly phase: DiorPhaseId
  readonly taskId: TeamTaskId
  readonly attemptId: string
  readonly profile: DiorProviderProfileSnapshot
  readonly bounds: DiorResolvedPhaseRunBounds
  /**
   * Exact bounded model-visible objective/context used by the leader prompt.
   * This is intentionally durable for replay; callers must not place secrets
   * in objective/context because this field is retained in the Session log.
   */
  readonly objectiveText: string
  readonly objective: DiorPhaseValueDigest
  readonly artifactRefs: readonly DiorPhaseArtifactSnapshot[]
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled'
  readonly leaderRunId?: SessionId
  readonly workflowRunId?: string
  readonly stopReason?: string
  readonly result?: DiorPhaseValueDigest
  readonly failure?: DiorPhaseRunFailure
}

/** One complete post-change event payload. */
export interface DiorPhaseRunChange {
  readonly version: 1
  readonly kind: 'start' | 'end' | 'failure'
  readonly run: DiorPhaseRunSnapshot
}

/** Root-scoped state used by the optional Session projection. */
export interface DiorPhaseRunProjection {
  readonly rootSessionId: SessionId
  readonly runs: readonly DiorPhaseRunSnapshot[]
}

/** Host view of all phase attempts currently present in one root Session. */
export type DiorPhaseRunView = DiorPhaseRunSnapshot

/** A bounded terminal value returned by a phase handle. */
export interface DiorPhaseRunResult {
  readonly run: DiorPhaseRunSnapshot
  readonly value?: unknown
}

/** Holder-owned phase execution handle. */
export interface DiorPhaseRunHandle {
  readonly id: DiorPhaseRunId
  readonly attemptId: string
  readonly result: Promise<DiorPhaseRunResult>
  cancel(reason?: string): void
  dispose(): Promise<void>
}

/** Remote-safe rejection envelope. */
export type DiorPhaseRunRemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
    readonly ok: false
    readonly error: {
      readonly code: 'dior-phase-rejected'
      readonly message: string
    }
  }

/** Service deployment bounds. */
export interface Config {
  /** Maximum UTF-16 code units accepted in the complete phase objective. */
  readonly maxObjectiveLength?: number
  /** Maximum UTF-16 code units accepted in one bounded text field. */
  readonly maxTextLength?: number
  /** Maximum number of predecessor artifact references per phase. */
  readonly maxArtifactRefs?: number
  /** Maximum UTF-16 code units accepted in one artifact identity. */
  readonly maxArtifactIdLength?: number
  /** Maximum UTF-16 code units accepted in one artifact digest. */
  readonly maxArtifactDigestLength?: number
  /** Maximum UTF-16 code units retained in one sanitized failure message. */
  readonly maxFailureMessageLength?: number
  /** Maximum UTF-8 bytes accepted from the phase leader. */
  readonly maxLeaderOutputBytes?: number
  /** Maximum UTF-8 bytes accepted in the generated Workflow script. */
  readonly maxWorkflowScriptBytes?: number
  /** Maximum UTF-8 bytes accepted in serialized Workflow arguments. */
  readonly maxWorkflowArgsBytes?: number
  /** Maximum UTF-8 bytes accepted in the terminal Workflow result. */
  readonly maxWorkflowResultBytes?: number
  /** Maximum array or object entries accepted in bounded Workflow values. */
  readonly maxWorkflowItems?: number
  /** Maximum subagents admitted by one phase Workflow. */
  readonly maxTotalAgents?: number
  /** Maximum milliseconds allowed for service-owned disposal. */
  readonly disposalTimeoutMs?: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Log-only phase execution lifecycle snapshot. */
    'dior/phase-run': DiorPhaseRunChange
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    diorPhaseRuns: DiorPhaseRunProjection
  }
  interface SessionProjectionMap {
    diorPhaseRuns: DiorPhaseRunProjection
  }
}
