/** Runtime identity factories for the node-runner host boundary. */

import { Branded } from '@deepseek-ai/dsh-brand'

/** Stable id of one accepted node attempt. */
export type DiorPhaseAttemptId = Branded<'DiorPhaseAttemptId'>

/** Stable id of one node-run operation. */
export type DiorPhaseRunId = Branded<'DiorPhaseRunId'>

/**
 * Brand a node-attempt identifier without retaining caller ownership.
 * @param id - raw node-attempt id.
 * @returns branded node-attempt id.
 */
export function DiorPhaseAttemptId(id: string): DiorPhaseAttemptId {
  return id as DiorPhaseAttemptId
}

/**
 * Brand a node-run identifier without changing its runtime string.
 * @param id - raw node-run id.
 * @returns branded node-run id.
 */
export function DiorPhaseRunId(id: string): DiorPhaseRunId {
  return id as DiorPhaseRunId
}
