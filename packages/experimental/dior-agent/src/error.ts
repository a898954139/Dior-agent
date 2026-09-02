/** Typed failures raised by the Dior-agent orchestration boundary. */

import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Stable error classifications used by direct and Remote callers. */
export type DiorErrorCode =
  | 'DIOR_AGENT_NOT_LIVE'
  | 'DIOR_NOT_READY'
  | 'DIOR_INVALID_CONFIG'
  | 'DIOR_INVALID_OBJECTIVE'
  | 'DIOR_INVALID_GRAPH'
  | 'DIOR_INVALID_REPOSITORY'
  | 'DIOR_ALREADY_EXISTS'
  | 'DIOR_RESUME_REQUIRED'
  | 'DIOR_RUN_NOT_FOUND'
  | 'DIOR_STALE_REVISION'
  | 'DIOR_ABORTED'
  | 'DIOR_DURABILITY_UNAVAILABLE'
  | 'DIOR_PROVISIONING_FAILED'
  | 'DIOR_INVALID_EVENT'
  | 'DIOR_DISPOSED'

/** Business error from the Dior-agent service. */
export class DiorError extends HarnessError {
  /**
   * @param message - bounded human-readable rejection reason.
   * @param code - stable machine-routable classification.
   */
  constructor(message: string, code: DiorErrorCode) {
    super(message, code)
    this.name = 'DiorError'
  }
}
