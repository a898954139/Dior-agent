/** Typed failures raised by the Dior-agent memory service. */

import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Stable machine-routable memory failure codes. */
export type DiorMemoryErrorCode =
  | 'DIOR_MEMORY_AGENT_NOT_LIVE'
  | 'DIOR_MEMORY_INVALID_CONFIG'
  | 'DIOR_MEMORY_INVALID_INPUT'
  | 'DIOR_MEMORY_NOT_READY'
  | 'DIOR_MEMORY_SOURCE_MISSING'
  | 'DIOR_MEMORY_SOURCE_REJECTED'
  | 'DIOR_MEMORY_RECALL_FAILED'
  | 'DIOR_MEMORY_SECRET_REJECTED'
  | 'DIOR_MEMORY_CANDIDATE_LIMIT'
  | 'DIOR_MEMORY_CANDIDATE_NOT_FOUND'
  | 'DIOR_MEMORY_CANDIDATE_TERMINAL'
  | 'DIOR_MEMORY_STALE_REVISION'
  | 'DIOR_MEMORY_WRITE_CONFLICT'
  | 'DIOR_MEMORY_WRITE_FAILED'
  | 'DIOR_MEMORY_WRITE_UNAVAILABLE'
  | 'DIOR_MEMORY_DURABILITY_FAILED'
  | 'DIOR_MEMORY_INVALID_EVENT'
  | 'DIOR_MEMORY_DISPOSED'

/** Business error from the bounded memory/learning boundary. */
export class DiorMemoryError extends HarnessError {
  override readonly code: DiorMemoryErrorCode

  /**
   * @param message - bounded diagnostic safe for a caller or browser.
   * @param code - stable branchable failure code.
   * @param options - optional underlying filesystem or persistence error.
   */
  constructor(message: string, code: DiorMemoryErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
    this.name = 'DiorMemoryError'
  }
}
