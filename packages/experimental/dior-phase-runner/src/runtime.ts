/** Runtime identity factories for the phase-runner host boundary. */

import { Branded } from '@deepseek-ai/dsh-brand'

/** Stable id of one accepted phase attempt. */
export type DiorPhaseAttemptId = Branded<'DiorPhaseAttemptId'>

/** Stable id of one phase-run operation. */
export type DiorPhaseRunId = Branded<'DiorPhaseRunId'>

/** Brand a phase-attempt identifier without retaining caller ownership. */
export function DiorPhaseAttemptId(id: string): DiorPhaseAttemptId {
  return id as DiorPhaseAttemptId
}

/** Brand a phase-run identifier without changing its runtime string. */
export function DiorPhaseRunId(id: string): DiorPhaseRunId {
  return id as DiorPhaseRunId
}
