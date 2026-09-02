/** Client-safe contracts for one Dior-agent node execution. */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { WorkflowMeta } from '@deepseek-ai/dsh-workflow'
import type { DiorContractProvider, DiorNodeId, DiorNodeKind } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorNodeDuty } from './contracts.ts'
import type { DiorProviderProfileSnapshot as CoreDiorProviderProfileSnapshot } from '@deepseek-ai/dsh-experimental-dior-agent/types'

/** One provider snapshot captured by the core coordinator for a node. */
export type DiorProviderProfileSnapshot = CoreDiorProviderProfileSnapshot

/** Identity of one accepted node attempt. */
export type DiorNodeAttemptId = Branded<'DiorNodeAttemptId'>

/** Identity of one node-run service operation. */
export type DiorNodeRunId = Branded<'DiorNodeRunId'>

/** One bounded input artifact identity; content is never copied into the run log. */
export interface DiorInputArtifactRef {
  readonly id: string
  readonly digest: string
  readonly size: number
}

/** Byte/item/agent limits for one node execution. */
export interface DiorNodeRunBounds {
  readonly maxLeaderOutputBytes?: number
  readonly maxWorkflowScriptBytes?: number
  readonly maxWorkflowArgsBytes?: number
  readonly maxWorkflowResultBytes?: number
  readonly maxWorkflowItems?: number
  readonly maxTotalAgents?: number
}

/** Fully resolved bounds retained in a node-run snapshot. */
export interface DiorResolvedNodeRunBounds {
  readonly maxLeaderOutputBytes: number
  readonly maxWorkflowScriptBytes: number
  readonly maxWorkflowArgsBytes: number
  readonly maxWorkflowResultBytes: number
  readonly maxWorkflowItems: number
  readonly maxTotalAgents: number
}

/**
 * Input for one explicit node attempt. The node is an arbitrary GraphSpec node
 * — its `nodeId` and `kind` come from the graph, not from a fixed phase list.
 */
export interface DiorNodeRunRequest {
  readonly nodeId: DiorNodeId
  readonly kind: DiorNodeKind
  readonly taskId: TeamTaskId
  readonly attemptId?: string
  readonly objective: string
  /** Node-specific duties appended to the leader contract; empty when the kind contract suffices. */
  readonly instructions?: string
  readonly profile: DiorProviderProfileSnapshot
  readonly artifactRefs?: readonly DiorInputArtifactRef[]
  readonly bounds?: DiorNodeRunBounds
  /**
   * Absolute working directory the leader and every workflow child of this
   * attempt run in. A caller that isolates a mutating node passes the attempt's
   * own worktree so the children edit only that checkout; omitting it leaves
   * the children in the root session's ambient workspace, which is the
   * read-only stance for a non-mutating node.
   */
  readonly worktreePath?: string
  readonly signal?: AbortSignal
}

/** Bounded immutable artifact metadata retained in a durable node event. */
export interface DiorNodeArtifactSnapshot extends DiorInputArtifactRef {}

/** Sanitized failure safe for durable and Remote surfaces. */
export interface DiorNodeRunFailure {
  readonly code: string
  readonly message: string
}

/** A hash/size pair for a value intentionally omitted from durable content. */
export interface DiorNodeValueDigest {
  readonly digest: string
  readonly size: number
}

/**
 * Plain JSON value, constrained (not bare `unknown`) so this durable, Remote-exposed
 * field satisfies the Typert Remote boundary's JSON-only requirement.
 */
export type DiorNodeLeaderOutputArgs =
  | null
  | boolean
  | number
  | string
  | readonly DiorNodeLeaderOutputArgs[]
  | { readonly [key: string]: DiorNodeLeaderOutputArgs }

/**
 * The leader's parsed workflow request, retained verbatim because it is what
 * the workflow engine ran, plus a digest of the same value for a stable
 * pinned reference.
 */
export interface DiorNodeLeaderOutputSnapshot {
  readonly meta: WorkflowMeta
  readonly script: string
  readonly args: DiorNodeLeaderOutputArgs
  readonly digest: string
  readonly size: number
}

/** One node-run lifecycle state folded from its log-only event pair. */
export interface DiorNodeRunSnapshot {
  readonly id: DiorNodeRunId
  readonly revision: number
  readonly rootSessionId: SessionId
  readonly nodeId: DiorNodeId
  readonly kind: DiorNodeKind
  readonly taskId: TeamTaskId
  readonly attemptId: string
  readonly profile: DiorProviderProfileSnapshot
  readonly bounds: DiorResolvedNodeRunBounds
  /**
   * Exact bounded model-visible objective/context used by the leader prompt.
   * This is intentionally durable for replay; callers must not place secrets
   * in objective/context because this field is retained in the Session log.
   */
  readonly objectiveText: string
  readonly objective: DiorNodeValueDigest
  readonly artifactRefs: readonly DiorNodeArtifactSnapshot[]
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled'
  readonly leaderRunId?: SessionId
  readonly workflowRunId?: string
  readonly stopReason?: string
  /**
   * The leader's parsed `{ meta, script, args }` workflow request: the exact
   * workflow that ran. Present once the leader's output has parsed as a
   * strict workflow; absent when the leader itself failed or returned no
   * output. Bounded by the run's `maxWorkflowScriptBytes`/`maxWorkflowArgsBytes`.
   * This is intentionally durable for replay: model-visible ⟺ logged.
   */
  readonly leaderOutput?: DiorNodeLeaderOutputSnapshot
  readonly result?: DiorNodeValueDigest
  readonly failure?: DiorNodeRunFailure
}

/** One complete post-change event payload. */
export interface DiorNodeRunChange {
  readonly version: 1
  readonly kind: 'start' | 'end' | 'failure'
  readonly run: DiorNodeRunSnapshot
}

/** Root-scoped state used by the optional Session projection. */
export interface DiorNodeRunProjection {
  readonly rootSessionId: SessionId
  readonly runs: readonly DiorNodeRunSnapshot[]
}

/** Host view of all node attempts currently present in one root Session. */
export type DiorNodeRunView = DiorNodeRunSnapshot

/** A bounded terminal value returned by a node handle. */
export interface DiorNodeRunResult {
  readonly run: DiorNodeRunSnapshot
  readonly value?: unknown
}

/** Holder-owned node execution handle. */
export interface DiorNodeRunHandle {
  readonly id: DiorNodeRunId
  readonly attemptId: string
  readonly result: Promise<DiorNodeRunResult>
  cancel(reason?: string): void
  dispose(): Promise<void>
}

/** Remote-safe rejection envelope. */
export type DiorNodeRunRemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
    readonly ok: false
    readonly error: {
      readonly code: 'dior-node-rejected'
      readonly message: string
    }
  }

/** Service deployment bounds. */
export interface Config {
  /** Maximum UTF-16 code units accepted in the complete node objective. */
  readonly maxObjectiveLength?: number
  /** Maximum UTF-16 code units accepted in one bounded text field. */
  readonly maxTextLength?: number
  /** Maximum number of predecessor artifact references per node. */
  readonly maxArtifactRefs?: number
  /** Maximum UTF-16 code units accepted in one artifact identity. */
  readonly maxArtifactIdLength?: number
  /** Maximum UTF-16 code units accepted in one artifact digest. */
  readonly maxArtifactDigestLength?: number
  /** Maximum UTF-16 code units retained in one sanitized failure message. */
  readonly maxFailureMessageLength?: number
  /** Maximum UTF-8 bytes accepted from the node leader. */
  readonly maxLeaderOutputBytes?: number
  /** Maximum UTF-8 bytes accepted in the generated Workflow script. */
  readonly maxWorkflowScriptBytes?: number
  /** Maximum UTF-8 bytes accepted in serialized Workflow arguments. */
  readonly maxWorkflowArgsBytes?: number
  /** Maximum UTF-8 bytes accepted in the terminal Workflow result. */
  readonly maxWorkflowResultBytes?: number
  /** Maximum array or object entries accepted in bounded Workflow values. */
  readonly maxWorkflowItems?: number
  /** Maximum subagents admitted by one node Workflow. */
  readonly maxTotalAgents?: number
  /** Maximum milliseconds allowed for service-owned disposal. */
  readonly disposalTimeoutMs?: number
  /**
   * Which registered subagent provider serves each (provider kind, node duty)
   * pair. The profile's provider is a contract vocabulary (`claude-code`,
   * `codex`, `deepseek`), not a registry name, and one kind needs two
   * registrations when its read-only and write duties must run under different
   * permissions — an audit under a read-only Codex, an implementation under a
   * writing one. A non-empty list fails closed on a pair it omits; an empty or
   * absent list makes the kind name the provider name.
   */
  readonly providerDispatch?: DiorProviderDispatchRule[]
}

/** One (provider kind, duty) pair and the registered provider serving it. */
export interface DiorProviderDispatchRule {
  /** Provider kind a node profile names. */
  readonly kind: DiorContractProvider
  /** Node-contract duty this rule serves. */
  readonly duty: DiorNodeDuty
  /** Registered subagent provider started for the pair. */
  readonly provider: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Records one bounded Dior node attempt at its start and again at its
     * terminal transition. The payload carries the node identity, kind, Team
     * task, attempt id, provider profile snapshot, resolved bounds, the exact
     * objective text used in the leader prompt, and digest/size metadata for
     * the objective and result; workflow scripts, arguments, and result values
     * are never copied into the log, except the terminal transition's
     * `leaderOutput`, which retains the exact parsed `{ meta, script, args }`
     * workflow request the leader produced — the workflow that actually ran —
     * bounded by the run's own script/args byte limits, when the leader's
     * output parsed successfully.
     */
    'dior/node-run': DiorNodeRunChange
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    diorNodeRuns: DiorNodeRunProjection
  }
  interface SessionProjectionMap {
    diorNodeRuns: DiorNodeRunProjection
  }
}
