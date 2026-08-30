/** Typed failures raised by every Dior contract validator. */

/** Stable machine-routable codes returned by contract validators. */
export type DiorContractErrorCode =
  | 'DIOR_CONTRACT_INVALID_INPUT'
  | 'DIOR_CONTRACT_GRAPH_CYCLE'
  | 'DIOR_CONTRACT_GRAPH_MISSING_NODE'
  | 'DIOR_CONTRACT_GRAPH_DUPLICATE_NODE'
  | 'DIOR_CONTRACT_GRAPH_UNKNOWN_PROFILE'
  | 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'
  | 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION'
  | 'DIOR_CONTRACT_PATH_ESCAPE'
  | 'DIOR_CONTRACT_DIGEST_INVALID'

/** Contract validation failure with a stable code, never thrown across a wire boundary uncaught. */
export class DiorContractError extends Error {
  /**
   * @param message - diagnostic naming the rejected field or invariant.
   * @param code - stable machine-routable failure code.
   */
  constructor(message: string, readonly code: DiorContractErrorCode) {
    super(message)
    this.name = 'DiorContractError'
  }
}
