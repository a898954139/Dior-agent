/** Runtime identity factories for the node-runner host boundary. */

import { Branded } from '@deepseek-ai/dsh-brand'

/** Stable id of one accepted node attempt. */
export type DiorNodeAttemptId = Branded<'DiorNodeAttemptId'>

/** Stable id of one node-run operation. */
export type DiorNodeRunId = Branded<'DiorNodeRunId'>

/**
 * Brand a node-attempt identifier without retaining caller ownership.
 * @param id - raw node-attempt id.
 * @returns branded node-attempt id.
 */
export function DiorNodeAttemptId(id: string): DiorNodeAttemptId {
  return id as DiorNodeAttemptId
}

/**
 * Brand a node-run identifier without changing its runtime string.
 * @param id - raw node-run id.
 * @returns branded node-run id.
 */
export function DiorNodeRunId(id: string): DiorNodeRunId {
  return id as DiorNodeRunId
}
