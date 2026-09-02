/**
 * Fail-closed validation for {@link VerificationReceipt} (AC-015). A receipt
 * records what an independent verifier observed against a named worktree and
 * head, never what the verified node reported about itself.
 */

import { DiorContractError } from './error.ts'
import { DiorAttemptId } from './ids.ts'
import { MAX_ID_LENGTH } from './graph-spec.ts'
import { boundedArray, boundedText, isRecord, strictKeys } from './parse-helpers.ts'
import type { VerificationKind, VerificationOutcome, VerificationReceipt, VerificationTarget } from './types.ts'

/** Closed union of verification kinds a receipt may record. */
export const VERIFICATION_KINDS: readonly VerificationKind[] = ['host_verify', 'security_review', 'test', 'build', 'lint', 'typecheck']

/** Maximum accepted failure-code count on one outcome. */
export const MAX_FAILURE_CODES = 64
/** Maximum accepted length for one failure code. */
export const MAX_FAILURE_CODE_LENGTH = 128
/** Maximum accepted length for a target path, repo identity, branch, head, or timestamp. */
export const MAX_VERIFICATION_TEXT_LENGTH = 1_024

function parseKind(value: unknown): VerificationKind {
  if (typeof value === 'string' && (VERIFICATION_KINDS as readonly string[]).includes(value)) return value as VerificationKind
  throw new DiorContractError(`VerificationReceipt kind must be one of ${VERIFICATION_KINDS.join(', ')}`, 'DIOR_CONTRACT_INVALID_INPUT')
}

/**
 * Validate the worktree/repo/branch/head identity a verification ran against.
 * @param value - unknown target input.
 * @returns normalized {@link VerificationTarget}; `branch` stays `null` on a detached head.
 */
function parseTarget(value: unknown): VerificationTarget {
  if (!isRecord(value)) throw new DiorContractError('VerificationReceipt target must be a record', 'DIOR_CONTRACT_INVALID_INPUT')
  strictKeys(value, ['worktreePath', 'repoIdentity', 'branch', 'head'], 'VerificationReceipt target')
  const branch = value['branch']
  if (branch !== null && typeof branch !== 'string') {
    throw new DiorContractError('VerificationReceipt target branch must be text or null', 'DIOR_CONTRACT_INVALID_INPUT')
  }
  return {
    worktreePath: boundedText(value['worktreePath'], 'VerificationReceipt target worktreePath', MAX_VERIFICATION_TEXT_LENGTH),
    repoIdentity: boundedText(value['repoIdentity'], 'VerificationReceipt target repoIdentity', MAX_VERIFICATION_TEXT_LENGTH),
    branch: branch === null ? null : boundedText(branch, 'VerificationReceipt target branch', MAX_VERIFICATION_TEXT_LENGTH),
    head: boundedText(value['head'], 'VerificationReceipt target head', MAX_VERIFICATION_TEXT_LENGTH),
  }
}

/**
 * Validate a pass/fail outcome and its bounded failure codes.
 * @param value - unknown outcome input.
 * @returns normalized {@link VerificationOutcome}.
 * @throws DiorContractError when a passing outcome also carries failure codes.
 */
function parseOutcome(value: unknown): VerificationOutcome {
  if (!isRecord(value)) throw new DiorContractError('VerificationReceipt outcome must be a record', 'DIOR_CONTRACT_INVALID_INPUT')
  strictKeys(value, ['passed', 'failureCodes'], 'VerificationReceipt outcome')
  const passed = value['passed']
  if (typeof passed !== 'boolean') throw new DiorContractError('VerificationReceipt outcome passed must be a boolean', 'DIOR_CONTRACT_INVALID_INPUT')
  const rawCodes = boundedArray(value['failureCodes'], 'VerificationReceipt outcome failureCodes', MAX_FAILURE_CODES, 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
  const failureCodes = rawCodes.map((code, index) =>
    boundedText(code, `VerificationReceipt outcome failureCodes[${index}]`, MAX_FAILURE_CODE_LENGTH))
  if (passed && failureCodes.length > 0) {
    throw new DiorContractError('VerificationReceipt outcome cannot pass while carrying failure codes', 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  }
  return { passed, failureCodes }
}

/**
 * Validate one verification receipt at a JSON boundary. Fails closed on
 * unknown fields, an unsupported kind, an incomplete target, an over-limit
 * failure-code list, and a passing outcome that contradicts its own codes.
 * @param value - unknown receipt input.
 * @returns normalized, detached {@link VerificationReceipt}.
 * @throws DiorContractError on any rejected field.
 */
export function parseVerificationReceipt(value: unknown): VerificationReceipt {
  if (!isRecord(value)) throw new DiorContractError('VerificationReceipt must be a record', 'DIOR_CONTRACT_INVALID_INPUT')
  strictKeys(value, ['kind', 'target', 'outcome', 'producingAttemptId', 'timestamp'], 'VerificationReceipt')
  return {
    kind: parseKind(value['kind']),
    target: parseTarget(value['target']),
    outcome: parseOutcome(value['outcome']),
    producingAttemptId: DiorAttemptId(boundedText(value['producingAttemptId'], 'VerificationReceipt producingAttemptId', MAX_ID_LENGTH)),
    timestamp: boundedText(value['timestamp'], 'VerificationReceipt timestamp', MAX_VERIFICATION_TEXT_LENGTH),
  }
}
