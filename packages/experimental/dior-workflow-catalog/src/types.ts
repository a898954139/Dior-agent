/**
 * Catalog vocabulary: the six reusable workflow definitions, the deterministic
 * selection result recorded on every run, and the bounded composition request
 * that produces a `custom` definition (AC-002, AC-003).
 */

import type { GraphSpec, GraphSpecNode, PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts/types'

/** Closed union of the six catalog-owned workflow identities. */
export type DiorWorkflowId =
  | 'bug-fix'
  | 'new-feature'
  | 'behavior-change'
  | 'refactor'
  | 'research'
  | 'mvp'

/**
 * One versioned catalog entry. `nodes` and `profiles` are the pure data a
 * GraphSpec is built from; the catalog holds no run, attempt, or worktree
 * state, so the same definition materializes any number of runs.
 */
export interface DiorWorkflowDefinition {
  readonly id: DiorWorkflowId
  /** Monotonic revision of this definition's graph; a shape change bumps it. */
  readonly revision: number
  /** One-line statement of the objectives this definition is written for. */
  readonly summary: string
  readonly profiles: { readonly [profileId: string]: PhaseProfile }
  readonly nodes: readonly GraphSpecNode[]
}

/**
 * Outcome of classifying one objective. `reason` is the bounded text recorded
 * as `GraphSpec.selectionReason`, so the run always states why it took the
 * shape it did.
 */
export interface DiorWorkflowSelection {
  readonly id: DiorWorkflowId
  readonly reason: string
  /**
   * True when no classifier rule matched the objective and the selector
   * returned its declared fallback rather than a rule-derived answer.
   */
  readonly ambiguous: boolean
}

/**
 * One node a caller contributes to a `custom` composition. The caller supplies
 * work nodes only: the composer owns every mandatory review, security, and
 * Host-verification node, so a composition cannot omit one by construction.
 */
export interface DiorCompositionNode {
  readonly id: string
  readonly kind: 'plan' | 'audit' | 'execute' | 'research' | 'synthesis'
  readonly dependsOn: readonly string[]
  readonly profileId: string
  readonly mutating: boolean
  readonly title: string
  readonly instructions: string
}

/** A caller-supplied bounded composition request. */
export interface DiorCompositionRequest {
  readonly profiles: { readonly [profileId: string]: PhaseProfile }
  readonly nodes: readonly DiorCompositionNode[]
  /** Bounded text recorded as the composed spec's `selectionReason`. */
  readonly reason: string
}

/** A GraphSpec together with the definition revision it was built from. */
export interface DiorMaterializedWorkflow {
  readonly spec: GraphSpec
  readonly revision: number
}
