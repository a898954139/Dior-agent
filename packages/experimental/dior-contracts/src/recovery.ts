/**
 * Fail-closed validation for {@link RecoveryIntent} (AC-018). An intent is
 * flushed before the mutation it names; on replay its `idempotencyKey` is what
 * a probe compares against so a committed mutation is skipped, never repeated.
 */

import { DiorContractError } from './error.ts'
import { DiorAttemptId, DiorNodeId } from './ids.ts'
import { MAX_ID_LENGTH } from './graph-spec.ts'
import { boundedText, isRecord, strictKeys } from './parse-helpers.ts'
import type { RecoveryIntent, RecoveryIntentKind } from './types.ts'

/** Closed union of durable intent kinds recorded before an owner-service mutation. */
export const RECOVERY_INTENT_KINDS: readonly RecoveryIntentKind[] = ['provisioning', 'node_start', 'artifact_publish', 'git_commit', 'git_push', 'pr_create']

/** Maximum accepted length for an idempotency key. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 256

function parseKind(value: unknown): RecoveryIntentKind {
  if (typeof value === 'string' && (RECOVERY_INTENT_KINDS as readonly string[]).includes(value)) return value as RecoveryIntentKind
  throw new DiorContractError(`RecoveryIntent kind must be one of ${RECOVERY_INTENT_KINDS.join(', ')}`, 'DIOR_CONTRACT_INVALID_INPUT')
}

function parseOptionalId(value: unknown, label: string): string | null {
  if (value === null) return null
  if (typeof value !== 'string') throw new DiorContractError(`${label} must be an id or null`, 'DIOR_CONTRACT_INVALID_INPUT')
  return boundedText(value, label, MAX_ID_LENGTH)
}

/**
 * Validate one recovery intent at a JSON boundary. Fails closed on unknown
 * fields, an unsupported kind, an over-limit idempotency key, and a
 * node-scoped kind whose `nodeId` is absent.
 * @param value - unknown intent input.
 * @returns normalized, detached {@link RecoveryIntent}.
 * @throws DiorContractError on any rejected field.
 */
export function parseRecoveryIntent(value: unknown): RecoveryIntent {
  if (!isRecord(value)) throw new DiorContractError('RecoveryIntent must be a record', 'DIOR_CONTRACT_INVALID_INPUT')
  strictKeys(value, ['kind', 'idempotencyKey', 'nodeId', 'attemptId'], 'RecoveryIntent')
  const kind = parseKind(value['kind'])
  const nodeId = parseOptionalId(value['nodeId'], 'RecoveryIntent nodeId')
  if (kind !== 'provisioning' && nodeId === null) {
    throw new DiorContractError(`RecoveryIntent kind "${kind}" requires a nodeId`, 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  }
  const attemptId = parseOptionalId(value['attemptId'], 'RecoveryIntent attemptId')
  return {
    kind,
    idempotencyKey: boundedText(value['idempotencyKey'], 'RecoveryIntent idempotencyKey', MAX_IDEMPOTENCY_KEY_LENGTH),
    nodeId: nodeId === null ? null : DiorNodeId(nodeId),
    attemptId: attemptId === null ? null : DiorAttemptId(attemptId),
  }
}
