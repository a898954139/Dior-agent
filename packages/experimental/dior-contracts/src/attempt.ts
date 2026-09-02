/**
 * Fail-closed validation for {@link Attempt} (AC-010). Attempts are
 * append-only: a retry carries a new id and points at the attempt it
 * supersedes, so a rejected attempt's run ids and artifacts survive.
 */

import { DiorContractError } from './error.ts'
import { DiorAttemptId, DiorNodeId } from './ids.ts'
import { MAX_ID_LENGTH, MAX_NODES } from './graph-spec.ts'
import { boundedText, isRecord, positiveInt, strictKeys } from './parse-helpers.ts'
import type { Attempt, AttemptStatus } from './types.ts'

/** Closed union of attempt lifecycle statuses. */
export const ATTEMPT_STATUSES: readonly AttemptStatus[] = ['running', 'completed', 'rejected', 'failed', 'cancelled', 'interrupted']

/** Maximum accepted length for a rejecting reviewer's feedback text. */
export const MAX_REJECTION_FEEDBACK_LENGTH = 16_384

/** Maximum accepted 1-based attempt ordinal on one node. */
const MAX_ORDINAL = MAX_NODES

function parseStatus(value: unknown): AttemptStatus {
  if (typeof value === 'string' && (ATTEMPT_STATUSES as readonly string[]).includes(value)) return value as AttemptStatus
  throw new DiorContractError(`Attempt status must be one of ${ATTEMPT_STATUSES.join(', ')}`, 'DIOR_CONTRACT_INVALID_INPUT')
}

/**
 * Validate one attempt record at a JSON boundary. Fails closed on unknown
 * fields, a non-positive or over-limit ordinal, an unsupported status, an
 * attempt that supersedes itself, a first attempt claiming a predecessor, and
 * a later attempt claiming none.
 * @param value - unknown attempt input.
 * @returns normalized, detached {@link Attempt}.
 * @throws DiorContractError on any rejected field or broken chain.
 */
export function parseAttempt(value: unknown): Attempt {
  if (!isRecord(value)) throw new DiorContractError('Attempt must be a record', 'DIOR_CONTRACT_INVALID_INPUT')
  strictKeys(value, ['id', 'nodeId', 'ordinal', 'supersedes', 'status', 'rejectionFeedback'], 'Attempt')
  const id = DiorAttemptId(boundedText(value['id'], 'Attempt id', MAX_ID_LENGTH))
  const ordinal = positiveInt(value['ordinal'], 'Attempt ordinal', MAX_ORDINAL, 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')

  const rawSupersedes = value['supersedes']
  if (rawSupersedes !== null && typeof rawSupersedes !== 'string') {
    throw new DiorContractError('Attempt supersedes must be an attempt id or null', 'DIOR_CONTRACT_INVALID_INPUT')
  }
  const supersedes = rawSupersedes === null
    ? null
    : DiorAttemptId(boundedText(rawSupersedes, 'Attempt supersedes', MAX_ID_LENGTH))
  if (supersedes === id) {
    throw new DiorContractError('Attempt cannot supersede itself', 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  }
  if ((ordinal === 1) !== (supersedes === null)) {
    throw new DiorContractError('Attempt ordinal 1 must supersede nothing and every later ordinal must supersede its predecessor', 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  }

  const rawFeedback = value['rejectionFeedback']
  if (rawFeedback !== null && typeof rawFeedback !== 'string') {
    throw new DiorContractError('Attempt rejectionFeedback must be text or null', 'DIOR_CONTRACT_INVALID_INPUT')
  }

  return {
    id,
    nodeId: DiorNodeId(boundedText(value['nodeId'], 'Attempt nodeId', MAX_ID_LENGTH)),
    ordinal,
    supersedes,
    status: parseStatus(value['status']),
    rejectionFeedback: rawFeedback === null
      ? null
      : boundedText(rawFeedback, 'Attempt rejectionFeedback', MAX_REJECTION_FEEDBACK_LENGTH),
  }
}
