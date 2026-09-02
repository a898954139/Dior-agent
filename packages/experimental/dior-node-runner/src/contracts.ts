/** Per-kind duties the node leader and every child it starts are held to. */

import { REVIEW_NODE_KINDS } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorNodeKind } from '@deepseek-ai/dsh-experimental-dior-contracts'

/** Whether a node kind may modify the worktree it runs against. */
export type DiorNodeDuty = 'read-only' | 'write'

/** The duties one node kind imposes on its leader and children. */
export interface DiorNodeContract {
  /** Whether the kind is permitted to edit files. */
  readonly duty: DiorNodeDuty
  /** Model-visible sentence stating what the kind must and must not do. */
  readonly leaderContract: string
}

/**
 * Duties per node kind. A graph may place any kind at any position and more
 * than once, so a contract states the kind's own obligations and never its
 * position in a sequence.
 */
export const NODE_CONTRACTS: Readonly<Record<DiorNodeKind, DiorNodeContract>> = {
  plan: {
    duty: 'read-only',
    leaderContract: 'Inspect the repository and produce an implementation plan. Do not edit files.',
  },
  audit: {
    duty: 'read-only',
    leaderContract: 'Audit the predecessor artifacts against the objective and the repository evidence. Do not edit files. Judge each artifact by what it is: verify claims about work already performed against the evidence, and judge proposed future work for soundness against the current repository state — never reject a proposal because its steps have not executed yet. Hold artifacts to the objective\'s own acceptance criteria; do not impose requirements the objective does not state. When the artifacts satisfy every acceptance criterion the objective states, return pass — wording preferences and optional hardening beyond the objective are not defects. Request changes only for defects the producer can fix.',
  },
  execute: {
    duty: 'write',
    leaderContract: 'Implement only the approved objective and requested corrections, then verify the change.',
  },
  review: {
    duty: 'read-only',
    leaderContract: 'Inspect the implementation against the objective. Do not edit files; request changes for any mismatch. Judge the work as it stands: when it satisfies every acceptance criterion the objective states, return pass — unverifiable history and hardening beyond the objective are not defects.',
  },
  security_review: {
    duty: 'read-only',
    leaderContract: 'Inspect the implementation for injection, secret exposure, unsafe defaults, and privilege escalation. Do not edit files; request changes for any finding.',
  },
  host_verify: {
    duty: 'read-only',
    leaderContract: 'Return a read-only verification workflow. Do not edit files.',
  },
  research: {
    duty: 'read-only',
    leaderContract: 'Gather and summarize the evidence the objective asks for. Do not edit files; state what the evidence does not cover.',
  },
  synthesis: {
    duty: 'read-only',
    leaderContract: 'Reconcile the predecessor artifacts into one consistent result. Do not edit files; report unresolved disagreements rather than choosing arbitrarily.',
  },
}

/**
 * Every node kind the runner accepts, in contract-map order.
 * @returns the closed node-kind vocabulary.
 */
export function nodeKinds(): readonly DiorNodeKind[] {
  return Object.keys(NODE_CONTRACTS) as DiorNodeKind[]
}

/**
 * Whether a node kind may edit files, decided by its contract.
 * @param kind - node kind whose duty is requested.
 * @returns true when the kind's contract permits worktree mutation.
 */
export function isMutatingKind(kind: DiorNodeKind): boolean {
  return NODE_CONTRACTS[kind].duty === 'write'
}

/**
 * Node kinds whose workflow returns a verdict on someone else's work rather
 * than performing new work. The wider `dior-controller` rewind set additionally
 * treats `audit` this way even though `audit` is outside the contracts'
 * {@link REVIEW_NODE_KINDS} (an audit rejecting a plan is still a rejection,
 * but it does not discharge the independent-review obligation `REVIEW_NODE_KINDS`
 * encodes). The leader prompt only needs "does this kind judge?", so it uses
 * the same wider set here rather than importing the controller package.
 */
export const VERDICT_NODE_KINDS: readonly DiorNodeKind[] = ['audit', ...REVIEW_NODE_KINDS]
