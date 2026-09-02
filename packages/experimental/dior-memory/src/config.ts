/** Deployment limits and schema for the private Dior-agent memory service. */

import { isAbsolute, resolve } from 'node:path'
import { DiorMemoryError } from './error.ts'

/** Fixed protocol source names; callers cannot supply arbitrary paths. */
export const MEMORY_FILE_NAMES = ['MEMORY.md', 'USER.md'] as const

/** Default maximum UTF-8 bytes in one complete model-visible recall. */
export const DEFAULT_MAX_RECALL_BYTES = 32 * 1024
/** Default maximum UTF-8 bytes retained in one learning candidate. */
export const DEFAULT_MAX_CANDIDATE_BYTES = 8 * 1024
/** Default maximum complete memory file read for an accepted append. */
export const DEFAULT_MAX_WRITE_BYTES = 1024 * 1024
/** Default maximum candidates retained in one root Session. */
export const DEFAULT_MAX_CANDIDATES = 256

/** Hard upper bound for a recall result, independent of deployment config. */
export const MAX_RECALL_BYTES = 1024 * 1024
/** Hard upper bound for one candidate value. */
export const MAX_CANDIDATE_BYTES = 256 * 1024
/** Hard upper bound for an accepted append's complete source file. */
export const MAX_WRITE_BYTES = 16 * 1024 * 1024
/** Hard upper bound for retained candidate snapshots per root. */
export const MAX_CANDIDATES = 4096

/** Service configuration. `root` is the only trusted filesystem boundary. */
export interface Config {
  /** Absolute directory containing the fixed `MEMORY.md` and `USER.md` files. */
  readonly root: string
  /** Maximum bytes of the complete rendered recall message. */
  readonly maxRecallBytes?: number
  /** Maximum bytes in a candidate's normalized content. */
  readonly maxCandidateBytes?: number
  /** Maximum bytes read from a complete file before an accepted append. */
  readonly maxWriteBytes?: number
  /** Maximum candidate snapshots retained in one root Session. */
  readonly maxCandidates?: number
}

/** Direct-constructor configuration after fixed defaults and validation. */
export interface ResolvedConfig {
  readonly root: string
  readonly maxRecallBytes: number
  readonly maxCandidateBytes: number
  readonly maxWriteBytes: number
  readonly maxCandidates: number
}

/**
 * Resolve deployment values before the service registers.
 * @param config - raw direct-constructor or Loader configuration.
 * @returns detached validated deployment values.
 */
export function resolveConfig(config: Config): ResolvedConfig {
  if (typeof config.root !== 'string' || !isAbsolute(config.root)) {
    throw new DiorMemoryError('Dior memory root must be an absolute path', 'DIOR_MEMORY_INVALID_CONFIG')
  }
  const maxRecallBytes = positiveBound('maxRecallBytes', config.maxRecallBytes ?? DEFAULT_MAX_RECALL_BYTES, MAX_RECALL_BYTES)
  const maxCandidateBytes = positiveBound('maxCandidateBytes', config.maxCandidateBytes ?? DEFAULT_MAX_CANDIDATE_BYTES, MAX_CANDIDATE_BYTES)
  const maxWriteBytes = positiveBound('maxWriteBytes', config.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES, MAX_WRITE_BYTES)
  const maxCandidates = positiveBound('maxCandidates', config.maxCandidates ?? DEFAULT_MAX_CANDIDATES, MAX_CANDIDATES)
  return {
    root: resolve(config.root),
    maxRecallBytes,
    maxCandidateBytes,
    maxWriteBytes,
    maxCandidates,
  }
}

function positiveBound(name: string, value: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new DiorMemoryError(
      `Dior memory ${name} must be a positive safe integer no greater than ${maximum}`,
      'DIOR_MEMORY_INVALID_CONFIG',
    )
  }
  return value
}
