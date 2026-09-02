/**
 * Catalog vocabulary: the six reusable workflow definitions, the deterministic
 * selection result recorded on every run, and the bounded composition request
 * that produces a `custom` definition (AC-002, AC-003).
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { GraphSpec, GraphSpecNode, PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts/types'

/**
 * Identity of one catalog workflow: the six built-in ids, or any workflow
 * file's stem loaded from `$DSH_HOME/dior/workflows` or the package's own
 * shipped `workflows/` directory. Widened from a closed six-member union
 * because a home-authored workflow file can name anything a file stem allows.
 */
export type DiorWorkflowId = Branded<'DiorWorkflowId'>

/**
 * Brand a workflow identity already known to be a loaded definition's id.
 * @param id - a catalog workflow identity, either built-in or file-loaded.
 * @returns the same string with the workflow-id brand.
 */
export function DiorWorkflowId(id: string): DiorWorkflowId {
  return id as DiorWorkflowId
}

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
