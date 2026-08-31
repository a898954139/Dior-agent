/** Stable controller errors; raw provider/Host causes never cross the Remote boundary. */

import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Business classifications for direct and Remote controller calls. */
export type DiorControllerErrorCode =
  | 'DIOR_CONTROLLER_AGENT_NOT_LIVE'
  | 'DIOR_CONTROLLER_NOT_READY'
  | 'DIOR_CONTROLLER_INVALID_INPUT'
  | 'DIOR_CONTROLLER_STALE_REVISION'
  | 'DIOR_CONTROLLER_NODE_NOT_READY'
  | 'DIOR_CONTROLLER_BUDGET_EXHAUSTED'
  | 'DIOR_CONTROLLER_APPROVAL_REQUIRED'
  | 'DIOR_CONTROLLER_CONFLICT'
  | 'DIOR_CONTROLLER_EXECUTION_FAILED'
  | 'DIOR_CONTROLLER_VERIFICATION_REQUIRED'
  | 'DIOR_CONTROLLER_WORKTREE_FAILED'
  | 'DIOR_CONTROLLER_DURABILITY_FAILED'
  | 'DIOR_CONTROLLER_ABORTED'
  | 'DIOR_CONTROLLER_DISPOSED'
  | 'DIOR_CONTROLLER_INVALID_EVENT'

/** Controller business error with stable code and optional host-only cause. */
export class DiorControllerError extends HarnessError {
  constructor(message: string, code: DiorControllerErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'DiorControllerError'
  }
}
