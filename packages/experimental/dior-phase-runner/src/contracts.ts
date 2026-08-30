/** Per-kind duties the node leader and every child it starts are held to. */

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
    leaderContract: 'Audit the predecessor artifacts against the repository evidence. Do not edit files; report every unsupported claim.',
  },
  execute: {
    duty: 'write',
    leaderContract: 'Implement only the approved objective and requested corrections, then verify the change.',
  },
  review: {
    duty: 'read-only',
    leaderContract: 'Inspect the implementation against the objective. Do not edit files; request changes for any mismatch.',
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
