import { describe, expect, it } from 'vitest'
import {
  MAX_ARTIFACT_SIZE,
  MAX_INPUT_LINEAGE,
  MAX_LINEAGE_ENTRY_LENGTH,
  MAX_PATH_LENGTH,
  parseArtifactReceipt,
} from '../src/artifact-receipt.ts'
import {
  MAX_FAILURE_CODES,
  MAX_FAILURE_CODE_LENGTH,
  MAX_VERIFICATION_TEXT_LENGTH,
  VERIFICATION_KINDS,
  parseVerificationReceipt,
} from '../src/verification-receipt.ts'
import { DiorContractError } from '../src/error.ts'
import { MAX_ID_LENGTH } from '../src/graph-spec.ts'
import { VALID_DIGEST, artifactReceiptInput, verificationReceiptInput } from './fixtures.ts'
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

describe('parseArtifactReceipt acceptance', () => {
  it('normalizes a complete receipt', () => {
    const receipt = parseArtifactReceipt(artifactReceiptInput())
    expect(receipt.producerNodeId).toBe('execute')
    expect(receipt.producerAttemptId).toBe('attempt-1')
    expect(receipt.inputLineage).toEqual(['plan'])
    expect(receipt.relativePath).toBe('src/index.ts')
    expect(receipt.size).toBe(1_024)
    expect(receipt.sha256).toBe(VALID_DIGEST)
  })

  it('accepts a zero-byte artifact and an empty lineage', () => {
    const receipt = parseArtifactReceipt(artifactReceiptInput({ size: 0, inputLineage: [] }))
    expect(receipt.size).toBe(0)
    expect(receipt.inputLineage).toEqual([])
  })

  it('normalizes backslash separators to forward slashes', () => {
    expect(parseArtifactReceipt(artifactReceiptInput({ relativePath: 'src\\deep\\file.ts' })).relativePath).toBe('src/deep/file.ts')
  })

  it('accepts a path segment merely starting with two dots', () => {
    expect(parseArtifactReceipt(artifactReceiptInput({ relativePath: '..hidden/file.ts' })).relativePath).toBe('..hidden/file.ts')
  })

  it('accepts exactly the maximum artifact size and lineage count', () => {
    const receipt = parseArtifactReceipt(artifactReceiptInput({
      size: MAX_ARTIFACT_SIZE,
      inputLineage: Array.from({ length: MAX_INPUT_LINEAGE }, (_unused, index) => `n${index}`),
    }))
    expect(receipt.size).toBe(MAX_ARTIFACT_SIZE)
    expect(receipt.inputLineage).toHaveLength(MAX_INPUT_LINEAGE)
  })
})

describe('parseArtifactReceipt rejection', () => {
  const cases: readonly (readonly [string, unknown, DiorContractErrorCode])[] = [
    ['a non-record receipt', 'nope', 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unknown field', { ...artifactReceiptInput(), extra: 1 }, 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a missing producerNodeId', artifactReceiptInput({ producerNodeId: '' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an over-limit producerNodeId', artifactReceiptInput({ producerNodeId: 'x'.repeat(MAX_ID_LENGTH + 1) }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-text producerAttemptId', artifactReceiptInput({ producerAttemptId: 5 }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-array inputLineage', artifactReceiptInput({ inputLineage: 'plan' }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['an over-limit lineage list', artifactReceiptInput({ inputLineage: Array.from({ length: MAX_INPUT_LINEAGE + 1 }, () => 'n') }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['an over-limit lineage entry', artifactReceiptInput({ inputLineage: ['x'.repeat(MAX_LINEAGE_ENTRY_LENGTH + 1)] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an absolute POSIX path', artifactReceiptInput({ relativePath: '/etc/passwd' }), 'DIOR_CONTRACT_PATH_ESCAPE'],
    ['an absolute Windows path', artifactReceiptInput({ relativePath: 'C:\\Windows\\system32' }), 'DIOR_CONTRACT_PATH_ESCAPE'],
    ['a leading .. escape', artifactReceiptInput({ relativePath: '../secret' }), 'DIOR_CONTRACT_PATH_ESCAPE'],
    ['an interior .. escape', artifactReceiptInput({ relativePath: 'src/../../secret' }), 'DIOR_CONTRACT_PATH_ESCAPE'],
    ['a backslash .. escape', artifactReceiptInput({ relativePath: '..\\secret' }), 'DIOR_CONTRACT_PATH_ESCAPE'],
    ['an empty path segment', artifactReceiptInput({ relativePath: 'src//file.ts' }), 'DIOR_CONTRACT_PATH_ESCAPE'],
    ['a trailing separator', artifactReceiptInput({ relativePath: 'src/' }), 'DIOR_CONTRACT_PATH_ESCAPE'],
    ['a blank path', artifactReceiptInput({ relativePath: '   ' }), 'DIOR_CONTRACT_PATH_ESCAPE'],
    ['an over-limit path', artifactReceiptInput({ relativePath: 'x'.repeat(MAX_PATH_LENGTH + 1) }), 'DIOR_CONTRACT_PATH_ESCAPE'],
    ['a negative size', artifactReceiptInput({ size: -1 }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['a fractional size', artifactReceiptInput({ size: 1.5 }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['an over-limit size', artifactReceiptInput({ size: MAX_ARTIFACT_SIZE + 1 }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['an uppercase digest', artifactReceiptInput({ sha256: 'A'.repeat(64) }), 'DIOR_CONTRACT_DIGEST_INVALID'],
    ['a short digest', artifactReceiptInput({ sha256: 'a'.repeat(63) }), 'DIOR_CONTRACT_DIGEST_INVALID'],
    ['a long digest', artifactReceiptInput({ sha256: 'a'.repeat(65) }), 'DIOR_CONTRACT_DIGEST_INVALID'],
    ['a non-hex digest', artifactReceiptInput({ sha256: `${'a'.repeat(63)}z` }), 'DIOR_CONTRACT_DIGEST_INVALID'],
    ['a non-text digest', artifactReceiptInput({ sha256: 1 }), 'DIOR_CONTRACT_DIGEST_INVALID'],
  ]

  it.each(cases)('rejects %s', (_label, value, code) => {
    expectRejection(parseArtifactReceipt, value, code)
  })
})

describe('parseVerificationReceipt acceptance', () => {
  it('normalizes a passing receipt', () => {
    const receipt = parseVerificationReceipt(verificationReceiptInput())
    expect(receipt.kind).toBe('test')
    expect(receipt.outcome).toEqual({ passed: true, failureCodes: [] })
    expect(receipt.target.branch).toBe('task/fix')
    expect(receipt.producingAttemptId).toBe('attempt-1')
  })

  it('accepts a detached head with a null branch', () => {
    const receipt = parseVerificationReceipt(verificationReceiptInput({
      target: { worktreePath: '/tmp/w', repoIdentity: 'repo', branch: null, head: 'abc' },
    }))
    expect(receipt.target.branch).toBeNull()
  })

  it('accepts a failing receipt carrying failure codes', () => {
    const receipt = parseVerificationReceipt(verificationReceiptInput({
      outcome: { passed: false, failureCodes: ['TEST_EXIT_NONZERO', 'CLAIM_CONTRADICTED'] },
    }))
    expect(receipt.outcome.failureCodes).toEqual(['TEST_EXIT_NONZERO', 'CLAIM_CONTRADICTED'])
  })

  it('accepts every verification kind', () => {
    for (const kind of VERIFICATION_KINDS) {
      expect(parseVerificationReceipt(verificationReceiptInput({ kind })).kind).toBe(kind)
    }
  })

  it('accepts exactly the maximum failure-code count', () => {
    const receipt = parseVerificationReceipt(verificationReceiptInput({
      outcome: { passed: false, failureCodes: Array.from({ length: MAX_FAILURE_CODES }, (_unused, index) => `C${index}`) },
    }))
    expect(receipt.outcome.failureCodes).toHaveLength(MAX_FAILURE_CODES)
  })
})

describe('parseVerificationReceipt rejection', () => {
  const cases: readonly (readonly [string, unknown, DiorContractErrorCode])[] = [
    ['a non-record receipt', 42, 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unknown field', { ...verificationReceiptInput(), extra: 1 }, 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unsupported kind', verificationReceiptInput({ kind: 'deploy' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-text kind', verificationReceiptInput({ kind: 1 }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-record target', verificationReceiptInput({ target: 'x' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unknown target field', verificationReceiptInput({ target: { worktreePath: '/w', repoIdentity: 'r', branch: null, head: 'h', extra: 1 } }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-text non-null branch', verificationReceiptInput({ target: { worktreePath: '/w', repoIdentity: 'r', branch: 7, head: 'h' } }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a blank branch', verificationReceiptInput({ target: { worktreePath: '/w', repoIdentity: 'r', branch: '  ', head: 'h' } }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a missing head', verificationReceiptInput({ target: { worktreePath: '/w', repoIdentity: 'r', branch: null, head: '' } }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an over-limit worktreePath', verificationReceiptInput({ target: { worktreePath: 'x'.repeat(MAX_VERIFICATION_TEXT_LENGTH + 1), repoIdentity: 'r', branch: null, head: 'h' } }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-record outcome', verificationReceiptInput({ outcome: [] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unknown outcome field', verificationReceiptInput({ outcome: { passed: true, failureCodes: [], extra: 1 } }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-boolean passed', verificationReceiptInput({ outcome: { passed: 'yes', failureCodes: [] } }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-array failureCodes', verificationReceiptInput({ outcome: { passed: false, failureCodes: 'X' } }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['an over-limit failure-code list', verificationReceiptInput({ outcome: { passed: false, failureCodes: Array.from({ length: MAX_FAILURE_CODES + 1 }, () => 'C') } }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['an over-limit failure code', verificationReceiptInput({ outcome: { passed: false, failureCodes: ['x'.repeat(MAX_FAILURE_CODE_LENGTH + 1)] } }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a passing outcome carrying failure codes', verificationReceiptInput({ outcome: { passed: true, failureCodes: ['C'] } }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION'],
    ['a missing producingAttemptId', verificationReceiptInput({ producingAttemptId: '' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an over-limit producingAttemptId', verificationReceiptInput({ producingAttemptId: 'x'.repeat(MAX_ID_LENGTH + 1) }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a missing timestamp', verificationReceiptInput({ timestamp: '' }), 'DIOR_CONTRACT_INVALID_INPUT'],
  ]

  it.each(cases)('rejects %s', (_label, value, code) => {
    expectRejection(parseVerificationReceipt, value, code)
  })
})
