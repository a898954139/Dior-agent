/** Branded cross-boundary identities owned by the Dior contract vocabulary. */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** Stable identity of one GraphSpec node. */
export type DiorNodeId = Branded<'DiorNodeId'>

/**
 * Brand a node identity supplied by a GraphSpec or a validated record.
 * @param id - validated node identifier.
 * @returns the same string with the node-id brand.
 */
export function DiorNodeId(id: string): DiorNodeId {
  return id as DiorNodeId
}

/** Stable identity of one node attempt. */
export type DiorAttemptId = Branded<'DiorAttemptId'>

/**
 * Brand an attempt identity supplied by the Runner or a validated record.
 * @param id - validated attempt identifier.
 * @returns the same string with the attempt-id brand.
 */
export function DiorAttemptId(id: string): DiorAttemptId {
  return id as DiorAttemptId
}
