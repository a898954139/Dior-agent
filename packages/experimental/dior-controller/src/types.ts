/** Client-safe durable control-plane vocabulary for Dior-agent. */

import type { GoalId } from '@deepseek-ai/dsh-goal/types'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { Attempt, DiorAttemptId, DiorNodeId, DiorNodeKind, GraphSpec, PhaseProfile, VerificationKind } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type {
  MemoryCandidateControlRequest,
  MemoryCandidateInput,
  MemoryCandidateOrigin,
  MemoryCandidateSnapshot,
} from '@deepseek-ai/dsh-experimental-dior-memory/types'

/** Provider profile bound to one node; the GraphSpec catalog is its only source. */
export type DiorProviderProfileSnapshot = PhaseProfile

export type { Attempt, DiorNodeId, DiorNodeKind, GraphSpec } from '@deepseek-ai/dsh-experimental-dior-contracts'

/** Bounded output identity passed from one completed node to its dependents. */
export interface DiorControllerArtifactRef {
  readonly id: string
  readonly digest: string
  readonly size: number
}

/** Reviewable handoff retained on a dependent node before its execution starts. */
export interface DiorControllerHandoff {
  /** Graph node that produced the handed-off summary and artifacts. */
  readonly sourceNodeId: DiorNodeId
  readonly summary: string
  readonly artifacts: readonly DiorControllerArtifactRef[]
  readonly nodeRunId?: string
  readonly leaderRunId?: string
  readonly workflowRunId?: string
}

/** Client-safe projection of one reviewed learning candidate. */
export type DiorControllerMemoryCandidate = Pick<MemoryCandidateSnapshot, 'id' | 'revision' | 'file' | 'content' | 'contentSha256' | 'origin' | 'category' | 'status'>

/** Candidate creation input accepted only from a review-kind node. */
export type DiorControllerMemoryCandidateInput = Pick<MemoryCandidateInput, 'content' | 'file' | 'target'> & { readonly origin: MemoryCandidateOrigin }

/** Candidate CAS input with the controller's stable field names. */
export type DiorControllerMemoryCandidateControl = Pick<MemoryCandidateControlRequest, 'expectedRevision'> & { readonly candidateId: string }

/** Stable identity of one controller node attempt. */
export type DiorControllerAttemptId = Branded<'DiorControllerAttemptId'>

/** Node statuses owned by the controller; Team remains authoritative for task status. */
export type DiorControllerNodeStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'changes_requested'
  | 'blocked'
  | 'failed'
  | 'cancelled'

/** Strict decision returned by a node workflow. */
export type DiorNodeDecision = 'pass' | 'changes_requested' | 'blocked'

/** Whole-run execution state; `blocked` is terminal until a user control acts. */
export type DiorRunState = 'running' | 'blocked' | 'complete'

/** Discriminated cause carried by every transition into `blocked` (tech-spec §2i). */
export type DiorBlockedReason =
  | 'blocker'
  | 'budget-exhausted'
  | 'question'
  | 'git-failure'
  | 'verification-failure'
  /**
   * A node's own settlement (which may have been a `blocked`/`changes_requested`
   * decision, not a fault at all) could not be durably appended. The in-memory
   * node reads `failed`, but nothing about the work itself is known to have
   * failed — automatic continuation never retries this; `reconcile()` is the
   * recovery path.
   */
  | 'durability-failure'

/**
 * Declared test command a HostVerify node re-derives independently.
 *
 * `command` is argv, never a shell string: element 0 is an exact absolute
 * executable path and no element is interpreted by a shell. The node's own
 * claim is not carried here — it is read from the producing node's durable
 * `decision` at verification time, so a claim can never be asserted separately
 * from the work that made it (FR-VER-1).
 */
export interface DiorVerificationTestCommand {
  readonly command: readonly string[]
  /** Whole-operation timeout in milliseconds; the gateway's default applies when absent. */
  readonly timeoutMs?: number
}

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
  /**
   * Declared test command. When present, every HostVerify node additionally
   * re-derives the producing node's test result through `ctx.diorGitGateway`
   * and fails closed on a failing or contradicted receipt; when absent, no test
   * re-derivation runs and HostVerify rests on worktree/artifact/host evidence
   * alone (AC-015).
   */
  readonly tests?: DiorVerificationTestCommand
}

/** Bounded independent Host evidence retained by the control stream. */
export interface DiorHostEvidence {
  /** Graph node whose HostVerify attempt produced this evidence. */
  readonly nodeId: DiorNodeId
  readonly worktreePassed: boolean
  readonly artifactPassed: boolean
  readonly hostPassed: boolean
  readonly failureCodes: readonly string[]
}

/**
 * One independent verification receipt reduced to what a reader may see: the
 * gate it covers, whether it passed, the attempt that produced it, and bounded
 * failure codes. Command output, diff content, and paths are never projected
 * (AC-016).
 */
export interface DiorControllerReceipt {
  readonly kind: VerificationKind
  readonly passed: boolean
  /** The durable {@link Attempt} this receipt judged, by its contract-branded id. */
  readonly producingAttemptId: DiorAttemptId
  readonly failureCodes: readonly string[]
}

/**
 * Worktree identity observed for the run, projected from the git gateway's own
 * `dior/worktree` events. Absent until the gateway has observed a worktree.
 */
export interface DiorControllerGitWorktree {
  readonly path: string
  readonly branch: string | null
}

/**
 * Commit fact observed by the git gateway; `alreadyPresent` marks a probe that
 * found the commit already applied and re-sent nothing. The commit subject is
 * deliberately absent: `dior/git` never copies commit message prose into the
 * log, so no subject is reconstructable from durable events.
 */
export interface DiorControllerGitCommit {
  readonly sha: string
  readonly alreadyPresent: boolean
}

/**
 * Push fact observed by the git gateway. `remoteHead` is the head the push
 * published, taken from the worktree observation the gateway recorded for the
 * same attempt; it is `null` when no such observation exists.
 */
export interface DiorControllerGitPush {
  readonly ref: string
  readonly remoteHead: string | null
}

/** Pull request fact observed by the git gateway; this package never merges. */
export interface DiorControllerGitPullRequest {
  readonly url: string
}

/**
 * Git facts the run has actually produced, joined at read time from the git
 * gateway's `dior/git` and `dior/worktree` events on this same root Session.
 * The gateway remains their sole owner and the controller copies nothing into
 * its own durable state; each field stays `null` until its fact exists (AC-020).
 */
export interface DiorControllerGitEvidence {
  readonly worktree: DiorControllerGitWorktree | null
  readonly commit: DiorControllerGitCommit | null
  readonly push: DiorControllerGitPush | null
  readonly pullRequest: DiorControllerGitPullRequest | null
}

/** Durable intent written immediately before an owner-service mutation. */
export interface DiorControllerIntent {
  readonly operation: 'claim' | 'release' | 'complete' | 'reopen' | 'goal-block' | 'goal-pause' | 'goal-resume' | 'goal-complete'
  readonly nodeId?: DiorNodeId
  readonly taskId?: TeamTaskId
  readonly expectedRevision?: number
  readonly goalRevision?: number
}

/**
 * One node's immutable task/profile refs plus controller-owned execution facts.
 * `attempts` is append-only: a rejection adds an entry whose `supersedes` names
 * its predecessor, and no prior entry's run ids or artifacts are ever discarded
 * (AC-010).
 */
export interface DiorControllerNodeSnapshot {
  readonly id: DiorNodeId
  readonly kind: DiorNodeKind
  readonly taskId: TeamTaskId
  readonly profile: DiorProviderProfileSnapshot
  readonly status: DiorControllerNodeStatus
  /** Append-only attempt chain in ascending ordinal order. */
  readonly attempts: readonly DiorControllerAttempt[]
  readonly currentAttemptId?: DiorControllerAttemptId
  readonly memoryEventSeq?: number
  /**
   * The node's last recorded verdict. A `pending` node carrying
   * `changes_requested` is not a contradiction: it is the reopened-with-feedback
   * state a rejection leaves its producer in, and the node's next attempt reads
   * {@link summary} back as the requested changes to fold into its objective.
   */
  readonly decision?: DiorNodeDecision
  /** Bounded feedback for the reopened-with-feedback state described on {@link decision}. */
  readonly summary?: string
  readonly outputArtifacts?: readonly DiorControllerArtifactRef[]
  readonly handoff?: DiorControllerHandoff
}

/**
 * The isolated worktree and unique task branch created for one mutating attempt
 * (AC-011). It is recorded per attempt rather than per run because attempt N+1
 * always gets a fresh worktree, so a run has no single worktree to name.
 */
export interface DiorControllerAttemptWorktree {
  /** Absolute managed worktree path this attempt's work happens in. */
  readonly path: string
  /** Unique task branch created for this attempt. */
  readonly branch: string
}

/**
 * One durable attempt record: the contracts' {@link Attempt} plus the run ids
 * and artifacts this attempt produced. A superseded attempt keeps every field
 * it was completed with; a retry never rewrites it.
 */
export interface DiorControllerAttempt extends Attempt {
  readonly nodeRunId?: string
  readonly leaderRunId?: string
  readonly workflowRunId?: string
  readonly decision?: DiorNodeDecision
  /**
   * Which value {@link decision} came from: `result` when the workflow's
   * returned decision and the judging child's own `decision:` summary line
   * agreed (or the summary carried no such line); `summary` when they
   * disagreed and the child's stated verdict overrode the workflow's.
   */
  readonly decisionSource?: 'result' | 'summary'
  readonly summary?: string
  /**
   * Present only when {@link Attempt.status} is `failed`. `provider` is a
   * fault in the work itself (a leader that never produced a valid workflow,
   * a workflow engine error, a null child, an interrupted execution) — a
   * candidate for automatic retry. `durability` means the attempt's own
   * outcome (which may have been a `blocked`/`changes_requested` decision,
   * not a fault at all) could not be durably appended; the in-memory node
   * status still reads `failed` because that append never landed, but the
   * fact this classification exists to preserve is that nothing about the
   * work itself is known to have failed — `reconcile()` is the recovery
   * path, never an automatic retry.
   */
  readonly failureKind?: 'provider' | 'durability'
  readonly outputArtifacts?: readonly DiorControllerArtifactRef[]
  /**
   * The isolated worktree this attempt runs in, present only on a mutating
   * node's attempt because non-mutating nodes are read-only and get none.
   */
  readonly worktree?: DiorControllerAttemptWorktree
}

/** Durable whole-value controller state. */
export interface DiorControllerSnapshot {
  readonly id: string
  readonly revision: number
  readonly rootSessionId: SessionId
  readonly goalRef: { readonly id: GoalId; readonly initialRevision: number }
  /** Immutable outer DAG this controller drives; the profile catalog lives here. */
  readonly graphSpec: GraphSpec
  /** One entry per GraphSpec node, in the graph's own node order. */
  readonly nodes: readonly DiorControllerNodeSnapshot[]
  /** Whole-run execution state (tech-spec §2i). */
  readonly runState: DiorRunState
  /** Exactly one reason whenever `runState` is `blocked`, absent otherwise. */
  readonly blockedReason?: DiorBlockedReason
  readonly verification?: DiorVerificationSpec
  readonly hostEvidence?: DiorHostEvidence
  /**
   * Bounded per-kind verification receipts recorded as the controller observes
   * them, at most one per {@link VerificationKind} (the latest supersedes an
   * earlier one for the same gate). Receipts have no event of their own — the
   * git gateway returns them to its caller rather than logging them — so the
   * controller records them here to keep them reconstructable (AC-016).
   */
  readonly receipts?: readonly DiorControllerReceipt[]
  readonly pendingIntent?: DiorControllerIntent
  readonly goalCompleted: boolean
}

/** Whole-value root-scoped control event. */
export interface DiorControllerChange {
  readonly version: 1
  readonly run: DiorControllerSnapshot
}

/**
 * Root identity plus controller snapshot for projection-cache isolation, plus
 * the durable facts a cross-session card needs that live outside the
 * controller's own `dior/control` stream: `objective` folds the root's
 * `dior/run` events (dior-agent, read structurally — not a dependency of this
 * package, mirrors the git-fact read below); `pullRequestUrl`/`commit` fold
 * the git gateway's `dior/git` outcome events the same way `view()`'s
 * `gitEvidence()` already reads them. Each stays `null` until its producing
 * event has appended to the root session.
 */
export interface DiorControllerProjection {
  readonly rootSessionId: SessionId
  readonly run: DiorControllerSnapshot | null
  readonly objective: string | null
  readonly pullRequestUrl: string | null
  readonly commit: string | null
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
  /**
   * Git facts joined from the git gateway's own events on this root Session.
   * Always present; each member is `null` until the gateway observed that fact.
   */
  readonly gitEvidence: DiorControllerGitEvidence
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

/** Profile update request; accepted only while the named node is `pending`. */
export interface DiorUpdateNodeProfileRequest extends DiorControllerRef {
  readonly nodeId: DiorNodeId
  readonly profile: DiorProviderProfileSnapshot
}

/** Explicit verification configuration request. */
export interface DiorConfigureVerificationRequest extends DiorControllerRef {
  readonly verification: DiorVerificationSpec
}

/** One node control request. */
export interface DiorNodeControlRequest extends DiorControllerRef {
  readonly nodeId: DiorNodeId
  readonly signal?: AbortSignal
  readonly goalAction?: 'block' | 'pause' | 'resume'
}

/** Remote-safe node control request; cancellation is a Host-only capability. */
export type DiorNodeControlRemoteRequest = Omit<DiorNodeControlRequest, 'signal'>

/** Block/cancel request with optional exact Goal control. */
export interface DiorBlockNodeRequest extends DiorNodeControlRequest {
  readonly reason: { readonly code: string; readonly message: string }
  readonly goalAction?: 'block' | 'pause' | 'resume'
}

/** Remote-safe block request; cancellation is a Host-only capability. */
export type DiorBlockNodeRemoteRequest = Omit<DiorBlockNodeRequest, 'signal'>

/** Remote-safe result envelope. */
export type DiorControllerRemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: 'dior-controller-rejected'; readonly message: string } }

/** Controller deployment bounds and run budgets. */
export interface Config {
  /** Maximum characters retained in node summaries and candidate text. */
  readonly maxSummaryLength?: number
  /** Maximum characters retained in user-provided stop reason messages. */
  readonly maxReasonMessageLength?: number
  /** Maximum attempts allowed on one node before the run blocks as budget-exhausted. */
  readonly maxAttemptsPerNode?: number
  /** Maximum wall-clock milliseconds one run may consume before blocking. */
  readonly maxWallClockMs?: number
  /** Maximum total model tokens one run may consume before blocking. */
  readonly maxTotalTokens?: number
  /** Maximum characters of recalled untrusted memory copied into an objective. */
  readonly maxMemoryContextLength?: number
  /** Maximum output artifact references retained per completed attempt. */
  readonly maxArtifactManifest?: number
  /** Maximum milliseconds allowed for holder-owned shutdown. */
  readonly disposalTimeoutMs?: number
  /**
   * Start ready nodes automatically after every settlement, so a created run
   * executes to delivery without a human starting each node. Default false:
   * step-driving surfaces and tests dispatch nodes themselves.
   */
  readonly autoContinue?: boolean
  /** Git remote automatic delivery pushes the task branch to. */
  readonly deliveryRemote?: string
  /** Author name automatic delivery commits carry. */
  readonly commitAuthorName?: string
  /** Author email automatic delivery commits carry. */
  readonly commitAuthorEmail?: string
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
