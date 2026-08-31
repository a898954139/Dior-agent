/** Typed failures raised by the Dior-agent node execution boundary. */

import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Stable business classifications exposed to direct and Remote callers. */
export type DiorNodeRunErrorCode =
  | 'DIOR_PHASE_AGENT_NOT_LIVE'
  | 'DIOR_PHASE_NOT_READY'
  | 'DIOR_PHASE_INVALID_CONFIG'
  | 'DIOR_PHASE_INVALID_INPUT'
  | 'DIOR_PHASE_INVALID_PROFILE'
  | 'DIOR_PHASE_INVALID_BOUNDS'
  | 'DIOR_PHASE_DURABILITY_UNAVAILABLE'
  | 'DIOR_PHASE_LEADER_FAILED'
  | 'DIOR_PHASE_WORKFLOW_FAILED'
  | 'DIOR_PHASE_OUTPUT_INVALID'
  | 'DIOR_PHASE_DUPLICATE_ATTEMPT'
  | 'DIOR_PHASE_ABORTED'
  | 'DIOR_PHASE_DISPOSED'
  | 'DIOR_PHASE_INVALID_EVENT'
  | 'DIOR_PHASE_ROUTE_OVERRIDE'
  | 'DIOR_PHASE_PROVIDER_UNMAPPED'

/** Node-run business error with a bounded stable code. */
export class DiorNodeRunError extends HarnessError {
  constructor(message: string, code: DiorNodeRunErrorCode) {
    super(message, code)
    this.name = 'DiorNodeRunError'
  }
}
