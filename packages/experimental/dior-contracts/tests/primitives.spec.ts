import { describe, expect, it } from 'vitest'
import { DiorContractError } from '../src/error.ts'
import { DiorAttemptId, DiorNodeId } from '../src/ids.ts'
import { MAX_PROFILE_TEXT_LENGTH, parsePhaseProfile } from '../src/phase-profile.ts'
import {
  boundedArray,
  boundedText,
  hex64Digest,
  isRecord,
  nonNegativeInt,
  positiveInt,
  relativePathNoEscape,
  strictKeys,
} from '../src/parse-helpers.ts'
import { REVIEW_NODE_KINDS } from '../src/types.ts'
import * as contracts from '../src/index.ts'
import type { DiorContractErrorCode } from '../src/error.ts'

function codeOf(run: () => unknown): DiorContractErrorCode {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(DiorContractError)
    return (error as DiorContractError).code
  }
  throw new Error('a helper accepted an input it must reject')
}

describe('DiorContractError', () => {
  it('carries its code, name, and message', () => {
    const error = new DiorContractError('bad node', 'DIOR_CONTRACT_INVALID_INPUT')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('DiorContractError')
    expect(error.message).toBe('bad node')
    expect(error.code).toBe('DIOR_CONTRACT_INVALID_INPUT')
  })
})

describe('branded identities', () => {
  it('returns the same string for a node id and an attempt id', () => {
    expect(DiorNodeId('execute')).toBe('execute')
    expect(DiorAttemptId('attempt-1')).toBe('attempt-1')
  })
})

describe('isRecord', () => {
  it.each([
    ['a plain object', {}, true],
    ['an object with fields', { a: 1 }, true],
    ['an array', [], false],
    ['null', null, false],
    ['a string', 'x', false],
    ['a number', 1, false],
    ['undefined', undefined, false],
  ])('classifies %s', (_label, value, expected) => {
    expect(isRecord(value)).toBe(expected)
  })
})

describe('strictKeys', () => {
  it('accepts a record whose fields are all allowed', () => {
    expect(() =>{  strictKeys({ a: 1 }, ['a', 'b'], 'row') }).not.toThrow()
  })

  it('rejects an unknown field with the default code', () => {
    expect(codeOf(() =>{  strictKeys({ a: 1, z: 2 }, ['a'], 'row') })).toBe('DIOR_CONTRACT_INVALID_INPUT')
  })

  it('rejects an unknown field with a caller-supplied code', () => {
    expect(codeOf(() =>{  strictKeys({ z: 2 }, ['a'], 'row', 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION') }))
      .toBe('DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  })
})

describe('boundedText', () => {
  it('trims accepted text', () => {
    expect(boundedText('  ok  ', 'field', 8)).toBe('ok')
  })

  it.each([
    ['a non-string', 5],
    ['an empty string', ''],
    ['whitespace only', '   '],
  ])('rejects %s', (_label, value) => {
    expect(codeOf(() => boundedText(value, 'field', 8))).toBe('DIOR_CONTRACT_INVALID_INPUT')
  })

  it('rejects text past the bound with a caller-supplied code', () => {
    expect(codeOf(() => boundedText('abcdef', 'field', 3, 'DIOR_CONTRACT_PATH_ESCAPE'))).toBe('DIOR_CONTRACT_PATH_ESCAPE')
  })
})

describe('positiveInt and nonNegativeInt', () => {
  it('accepts values inside the bound', () => {
    expect(positiveInt(1, 'field', 10)).toBe(1)
    expect(positiveInt(10, 'field', 10)).toBe(10)
    expect(nonNegativeInt(0, 'field', 10)).toBe(0)
    expect(nonNegativeInt(10, 'field', 10)).toBe(10)
  })

  it.each([
    ['zero', 0],
    ['a negative', -1],
    ['a fraction', 1.5],
    ['a non-number', '1'],
    ['an over-limit value', 11],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('positiveInt rejects %s', (_label, value) => {
    expect(codeOf(() => positiveInt(value, 'field', 10))).toBe('DIOR_CONTRACT_INVALID_INPUT')
  })

  it.each([
    ['a negative', -1],
    ['a fraction', 0.5],
    ['a non-number', null],
    ['an over-limit value', 11],
  ])('nonNegativeInt rejects %s', (_label, value) => {
    expect(codeOf(() => nonNegativeInt(value, 'field', 10))).toBe('DIOR_CONTRACT_INVALID_INPUT')
  })
})

describe('boundedArray', () => {
  it('returns an accepted array untouched', () => {
    const input = [1, 2]
    expect(boundedArray(input, 'field', 4)).toBe(input)
  })

  it('rejects a non-array', () => {
    expect(codeOf(() => boundedArray({}, 'field', 4))).toBe('DIOR_CONTRACT_INVALID_INPUT')
  })

  it('rejects an over-limit array with a caller-supplied code', () => {
    expect(codeOf(() => boundedArray([1, 2, 3], 'field', 2, 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')))
      .toBe('DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
  })
})

describe('hex64Digest', () => {
  it('accepts a lower-case 64-character hex digest', () => {
    const digest = '0123456789abcdef'.repeat(4)
    expect(hex64Digest(digest, 'field')).toBe(digest)
  })

  it.each([
    ['uppercase hex', 'A'.repeat(64)],
    ['a short digest', 'a'.repeat(63)],
    ['a non-string', 1],
    ['a digest with a newline', `${'a'.repeat(63)}\n`],
  ])('rejects %s', (_label, value) => {
    expect(codeOf(() => hex64Digest(value, 'field'))).toBe('DIOR_CONTRACT_DIGEST_INVALID')
  })
})

describe('relativePathNoEscape', () => {
  it.each([
    ['a nested relative path', 'a/b/c.ts', 'a/b/c.ts'],
    ['a bare filename', 'file.ts', 'file.ts'],
    ['a backslash path', 'a\\b.ts', 'a/b.ts'],
    ['a dot-prefixed segment', '.config/file', '.config/file'],
    ['a single-dot segment', 'a/./b', 'a/./b'],
  ])('accepts %s', (_label, value, expected) => {
    expect(relativePathNoEscape(value, 'field', 64)).toBe(expected)
  })

  it.each([
    ['an absolute POSIX path', '/a/b'],
    ['a lowercase drive path', 'c:/a'],
    ['an uppercase drive path', 'C:\\a'],
    ['a leading escape', '../a'],
    ['a trailing escape', 'a/..'],
    ['an empty segment', 'a//b'],
  ])('rejects %s', (_label, value) => {
    expect(codeOf(() => relativePathNoEscape(value, 'field', 64))).toBe('DIOR_CONTRACT_PATH_ESCAPE')
  })
})

describe('parsePhaseProfile', () => {
  it.each(['claude-code', 'codex', 'deepseek'])('accepts the %s provider', (provider) => {
    const profile = parsePhaseProfile({ provider, model: '  m  ', reasoningEffort: '  high  ' })
    expect(profile).toEqual({ provider, model: 'm', reasoningEffort: 'high' })
  })

  it.each([
    ['a non-record profile', 'x'],
    ['an unknown field', { provider: 'codex', model: 'm', reasoningEffort: 'low', extra: 1 }],
    ['an unsupported provider', { provider: 'gemini', model: 'm', reasoningEffort: 'low' }],
    ['a missing model', { provider: 'codex', model: '', reasoningEffort: 'low' }],
    ['an over-limit model', { provider: 'codex', model: 'x'.repeat(MAX_PROFILE_TEXT_LENGTH + 1), reasoningEffort: 'low' }],
    ['a missing reasoningEffort', { provider: 'codex', model: 'm', reasoningEffort: '' }],
  ])('rejects %s', (_label, value) => {
    expect(codeOf(() => parsePhaseProfile(value))).toBe('DIOR_CONTRACT_INVALID_INPUT')
  })
})

describe('package surface', () => {
  it('names the three review kinds', () => {
    expect(REVIEW_NODE_KINDS).toEqual(['review', 'security_review', 'host_verify'])
  })

  it('re-exports every validator, brand, and bound consumers rely on', () => {
    expect(Object.keys(contracts).sort()).toEqual([
      'ATTEMPT_STATUSES',
      'DECISION_LINE',
      'DiorAttemptId',
      'DiorContractError',
      'DiorNodeId',
      'MAX_ARTIFACT_SIZE',
      'MAX_EDGES',
      'MAX_FAILURE_CODES',
      'MAX_FAILURE_CODE_LENGTH',
      'MAX_IDEMPOTENCY_KEY_LENGTH',
      'MAX_ID_LENGTH',
      'MAX_INPUT_LINEAGE',
      'MAX_INSTRUCTIONS_LENGTH',
      'MAX_LINEAGE_ENTRY_LENGTH',
      'MAX_NODES',
      'MAX_PATH_LENGTH',
      'MAX_PROFILES',
      'MAX_PROFILE_TEXT_LENGTH',
      'MAX_REJECTION_FEEDBACK_LENGTH',
      'MAX_TITLE_LENGTH',
      'MAX_VERIFICATION_TEXT_LENGTH',
      'RECOVERY_INTENT_KINDS',
      'REVIEW_NODE_KINDS',
      'VERIFICATION_KINDS',
      'hex64Digest',
      'isRecord',
      'lastLineDecision',
      'parseArtifactReceipt',
      'parseAttempt',
      'parseGraphSpec',
      'parsePhaseProfile',
      'parseRecoveryIntent',
      'parseVerificationReceipt',
      'relativePathNoEscape',
    ])
  })
})
