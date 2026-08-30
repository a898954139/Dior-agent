/**
 * Canonical Dior Agent Web V1 contract vocabulary. Every type here is
 * browser-safe (no Node import) and JSON-serializable; UI, Controller,
 * Materializer, and Runner consume these types and their `parse*` /
 * `validate*` functions instead of maintaining independent copies.
 */

import type { DiorAttemptId, DiorNodeId } from './ids.ts'

/** Closed union of node kinds materialized into an outer DAG. */
export type DiorNodeKind =
  | 'plan'
  | 'audit'
  | 'execute'
  | 'review'
  | 'security_review'
  | 'host_verify'
  | 'research'
  | 'synthesis'

/** Closed union of node kinds that independently review a preceding mutation (AC-013). */
export const REVIEW_NODE_KINDS: readonly DiorNodeKind[] = ['review', 'security_review', 'host_verify']

/** Provider identity accepted for one node's model profile. */
export type DiorContractProvider = 'claude-code' | 'codex' | 'deepseek'

/**
 * Provider profile bound to one GraphSpec node. Field names and shape stay
 * compatible with `DiorProviderProfileInput` in
 * `@deepseek-ai/dsh-experimental-dior-agent/types`; this type additionally
 * closes `provider` to the three supported CLI/model backends.
 */
export interface PhaseProfile {
  readonly provider: DiorContractProvider
  readonly model: string
  readonly reasoningEffort: string
}

/** Stable identity of one PhaseProfile entry inside a GraphSpec's profile catalog. */
export type DiorProfileId = string

/** One node inside a GraphSpec DAG. `profileId` looks up `GraphSpec.profiles`. */
export interface GraphSpecNode {
  readonly id: DiorNodeId
  readonly kind: DiorNodeKind
  readonly dependsOn: readonly DiorNodeId[]
  readonly profileId: DiorProfileId
  readonly mutating: boolean
  /**
   * True when the node runs only if its trigger fires. A conditional node
   * never satisfies a mutating node's mandatory-review obligation, because a
   * review that may not run is not a review (AC-013).
   */
  readonly conditional: boolean
  readonly title: string
  readonly instructions: string
}

/** Versioned, bounded DAG describing one Outer Workflow run. */
export interface GraphSpec {
  readonly version: 1
  readonly workflowDefinitionId: string
  readonly selectionReason: string
  /** Named profile catalog; every node's `profileId` must resolve here. */
  readonly profiles: { readonly [profileId: DiorProfileId]: PhaseProfile }
  readonly nodes: readonly GraphSpecNode[]
}

/** Producer/attempt/lineage/path/size/digest provenance for one produced file (AC-012). */
export interface ArtifactReceipt {
  readonly producerNodeId: DiorNodeId
  readonly producerAttemptId: DiorAttemptId
  readonly inputLineage: readonly string[]
  readonly relativePath: string
  readonly size: number
  readonly sha256: string
}

/** Kind of independent verification recorded against one attempt. */
export type VerificationKind = 'host_verify' | 'security_review' | 'test' | 'build' | 'lint' | 'typecheck'

/** Worktree/branch/head identity a verification ran against. */
export interface VerificationTarget {
  readonly worktreePath: string
  readonly repoIdentity: string
  readonly branch: string | null
  readonly head: string
}

/** Pass/fail outcome plus bounded failure codes for one verification run. */
export interface VerificationOutcome {
  readonly passed: boolean
  readonly failureCodes: readonly string[]
}

/** Independent verification evidence tied to one producing attempt. */
export interface VerificationReceipt {
  readonly kind: VerificationKind
  readonly target: VerificationTarget
  readonly outcome: VerificationOutcome
  readonly producingAttemptId: DiorAttemptId
  readonly timestamp: string
}

/** Append-only attempt lifecycle status. */
export type AttemptStatus = 'running' | 'completed' | 'rejected' | 'failed' | 'cancelled' | 'interrupted'

/**
 * One append-only attempt at a node. A rejected attempt is never overwritten;
 * a retry supersedes it through `supersedes`, forming a chain (AC-010).
 */
export interface Attempt {
  readonly id: DiorAttemptId
  readonly nodeId: DiorNodeId
  readonly ordinal: number
  readonly supersedes: DiorAttemptId | null
  readonly status: AttemptStatus
  readonly rejectionFeedback: string | null
}

/** Durable intent kind recorded immediately before an owner-service mutation. */
export type RecoveryIntentKind =
  | 'provisioning'
  | 'node_start'
  | 'artifact_publish'
  | 'git_commit'
  | 'git_push'
  | 'pr_create'

/**
 * One durable intent record. `idempotencyKey` lets a crash-recovery replay
 * detect and skip a mutation that already committed (AC-018).
 */
export interface RecoveryIntent {
  readonly kind: RecoveryIntentKind
  readonly idempotencyKey: string
  readonly nodeId: DiorNodeId | null
  readonly attemptId: DiorAttemptId | null
}
