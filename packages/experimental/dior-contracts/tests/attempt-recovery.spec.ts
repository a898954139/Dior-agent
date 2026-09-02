import { describe, expect, it } from 'vitest'
import { ATTEMPT_STATUSES, MAX_REJECTION_FEEDBACK_LENGTH, parseAttempt } from '../src/attempt.ts'
import { MAX_IDEMPOTENCY_KEY_LENGTH, RECOVERY_INTENT_KINDS, parseRecoveryIntent } from '../src/recovery.ts'
import { DiorContractError } from '../src/error.ts'
import { MAX_ID_LENGTH, MAX_NODES } from '../src/graph-spec.ts'
import { attemptInput, recoveryIntentInput } from './fixtures.ts'
import type { DiorContractErrorCode } from '../src/error.ts'

function expectRejection(parse: (value: unknown) => unknown, value: unknown, code: DiorContractErrorCode): void {
  try {
    parse(value)
  } catch (error) {
    expect(error).toBeInstanceOf(DiorContractError)
    expect((error as DiorContractError).code).toBe(code)
    return
  }
  throw new Error('a validator accepted an input it must reject')
}

describe('parseAttempt acceptance', () => {
  it('normalizes a first attempt', () => {
    const attempt = parseAttempt(attemptInput())
    expect(attempt.id).toBe('attempt-1')
    expect(attempt.nodeId).toBe('execute')
    expect(attempt.ordinal).toBe(1)
    expect(attempt.supersedes).toBeNull()
    expect(attempt.status).toBe('running')
    expect(attempt.rejectionFeedback).toBeNull()
  })

  it('normalizes a retry that supersedes its predecessor', () => {
    const attempt = parseAttempt(attemptInput({ id: 'attempt-2', ordinal: 2, supersedes: 'attempt-1', status: 'running' }))
    expect(attempt.ordinal).toBe(2)
    expect(attempt.supersedes).toBe('attempt-1')
  })

  it('carries a rejecting reviewer’s feedback', () => {
    const attempt = parseAttempt(attemptInput({ status: 'rejected', rejectionFeedback: '  the diff drops a test  ' }))
    expect(attempt.status).toBe('rejected')
    expect(attempt.rejectionFeedback).toBe('the diff drops a test')
  })

  it('accepts every attempt status', () => {
    for (const status of ATTEMPT_STATUSES) {
      expect(parseAttempt(attemptInput({ status })).status).toBe(status)
    }
  })

  it('accepts the maximum ordinal', () => {
    expect(parseAttempt(attemptInput({ ordinal: MAX_NODES, supersedes: 'attempt-prev' })).ordinal).toBe(MAX_NODES)
  })
})

describe('parseAttempt rejection', () => {
  const cases: readonly (readonly [string, unknown, DiorContractErrorCode])[] = [
    ['a non-record attempt', null, 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unknown field', { ...attemptInput(), extra: 1 }, 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a missing id', attemptInput({ id: '' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an over-limit id', attemptInput({ id: 'x'.repeat(MAX_ID_LENGTH + 1) }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a missing nodeId', attemptInput({ nodeId: '' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a zero ordinal', attemptInput({ ordinal: 0 }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['a negative ordinal', attemptInput({ ordinal: -1 }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['a fractional ordinal', attemptInput({ ordinal: 1.5 }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['an over-limit ordinal', attemptInput({ ordinal: MAX_NODES + 1, supersedes: 'attempt-prev' }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['a non-text non-null supersedes', attemptInput({ supersedes: 3 }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a blank supersedes', attemptInput({ ordinal: 2, supersedes: '   ' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an attempt superseding itself', attemptInput({ id: 'attempt-1', ordinal: 2, supersedes: 'attempt-1' }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION'],
    ['a first attempt claiming a predecessor', attemptInput({ ordinal: 1, supersedes: 'attempt-0' }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION'],
    ['a retry claiming no predecessor', attemptInput({ ordinal: 2, supersedes: null }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION'],
    ['an unsupported status', attemptInput({ status: 'paused' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-text status', attemptInput({ status: 2 }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['non-text non-null feedback', attemptInput({ rejectionFeedback: 7 }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['over-limit feedback', attemptInput({ rejectionFeedback: 'x'.repeat(MAX_REJECTION_FEEDBACK_LENGTH + 1) }), 'DIOR_CONTRACT_INVALID_INPUT'],
  ]

  it.each(cases)('rejects %s', (_label, value, code) => {
    expectRejection(parseAttempt, value, code)
  })
})

describe('parseRecoveryIntent acceptance', () => {
  it('normalizes a node-scoped intent', () => {
    const intent = parseRecoveryIntent(recoveryIntentInput())
    expect(intent.kind).toBe('git_commit')
    expect(intent.idempotencyKey).toBe('execute:attempt-1:git_commit')
    expect(intent.nodeId).toBe('execute')
    expect(intent.attemptId).toBe('attempt-1')
  })

  it('accepts a provisioning intent scoped to no node or attempt', () => {
    const intent = parseRecoveryIntent(recoveryIntentInput({ kind: 'provisioning', nodeId: null, attemptId: null }))
    expect(intent.nodeId).toBeNull()
    expect(intent.attemptId).toBeNull()
  })

  it('accepts every node-scoped intent kind', () => {
    for (const kind of RECOVERY_INTENT_KINDS.filter(candidate => candidate !== 'provisioning')) {
      expect(parseRecoveryIntent(recoveryIntentInput({ kind })).kind).toBe(kind)
    }
  })

  it('accepts a node-scoped intent with no attempt yet', () => {
    expect(parseRecoveryIntent(recoveryIntentInput({ kind: 'node_start', attemptId: null })).attemptId).toBeNull()
  })

  it('accepts the maximum idempotency key length', () => {
    const key = 'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH)
    expect(parseRecoveryIntent(recoveryIntentInput({ idempotencyKey: key })).idempotencyKey).toBe(key)
  })
})

describe('parseRecoveryIntent rejection', () => {
  const cases: readonly (readonly [string, unknown, DiorContractErrorCode])[] = [
    ['a non-record intent', 'nope', 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unknown field', { ...recoveryIntentInput(), extra: 1 }, 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unsupported kind', recoveryIntentInput({ kind: 'gh_pr_merge' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-text kind', recoveryIntentInput({ kind: 4 }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a missing idempotency key', recoveryIntentInput({ idempotencyKey: '  ' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an over-limit idempotency key', recoveryIntentInput({ idempotencyKey: 'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1) }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a node-scoped kind with no nodeId', recoveryIntentInput({ nodeId: null }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION'],
    ['a non-text non-null nodeId', recoveryIntentInput({ nodeId: 9 }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an over-limit nodeId', recoveryIntentInput({ nodeId: 'x'.repeat(MAX_ID_LENGTH + 1) }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-text non-null attemptId', recoveryIntentInput({ attemptId: 9 }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a blank attemptId', recoveryIntentInput({ attemptId: '   ' }), 'DIOR_CONTRACT_INVALID_INPUT'],
  ]

  it.each(cases)('rejects %s', (_label, value, code) => {
    expectRejection(parseRecoveryIntent, value, code)
  })
})
