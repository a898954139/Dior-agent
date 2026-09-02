/** Fail-closed validation for {@link PhaseProfile}. */

import { DiorContractError } from './error.ts'
import { boundedText, isRecord, strictKeys } from './parse-helpers.ts'
import type { PhaseProfile } from './types.ts'

/** Maximum accepted length for `model` and `reasoningEffort` text. */
export const MAX_PROFILE_TEXT_LENGTH = 256

/**
 * Validate one provider profile at a JSON boundary.
 * @param value - unknown profile input.
 * @returns normalized, detached {@link PhaseProfile}.
 * @throws DiorContractError when `value` is not a record, has an unknown
 * field, an unsupported `provider`, or an out-of-bound `model` /
 * `reasoningEffort`.
 */
export function parsePhaseProfile(value: unknown): PhaseProfile {
  if (!isRecord(value)) throw new DiorContractError('phase profile must be a record', 'DIOR_CONTRACT_INVALID_INPUT')
  strictKeys(value, ['provider', 'model', 'reasoningEffort'], 'phase profile')
  const provider = value['provider']
  if (provider !== 'claude-code' && provider !== 'codex' && provider !== 'deepseek') {
    throw new DiorContractError('phase profile provider must be one of claude-code, codex, deepseek', 'DIOR_CONTRACT_INVALID_INPUT')
  }
  return {
    provider,
    model: boundedText(value['model'], 'phase profile model', MAX_PROFILE_TEXT_LENGTH),
    reasoningEffort: boundedText(value['reasoningEffort'], 'phase profile reasoningEffort', MAX_PROFILE_TEXT_LENGTH),
  }
}
