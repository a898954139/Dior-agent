import { describe, expect, it } from 'vitest'
import {
  boundedText,
  isRecord,
  resolveArtifactRefs,
  resolveBlockRequest,
  resolveConfig,
  resolveControl,
  resolveDecision,
  resolveMemoryCandidateControl,
  resolveMemoryCandidateInput,
  resolveProfile,
  resolveProfileRequest,
  resolveRef,
  resolveVerification,
  resolveVerificationRequest,
  sanitizeError,
} from '../src/validation.ts'

const config = resolveConfig()
const profile = { providerName: 'provider', model: 'model', reasoningEffort: 'high' }
const verification = {
  workspacePath: '/workspace', worktreePath: '/workspace/tree',
  expected: { repoIdentity: '/workspace/.git', head: 'head', branch: null }, artifacts: [],
}

function invalid(operation: () => unknown): void { expect(operation).toThrow() }

describe('Dior controller validation', () => {
  it('covers record/text/config/profile boundaries', () => {
    expect(isRecord({})).toBe(true)
    expect(isRecord(null)).toBe(false)
    expect(isRecord([])).toBe(false)
    expect(boundedText('  text  ', 'text', 10)).toBe('text')
    invalid(() => boundedText('', 'text', 10))
    invalid(() => boundedText('12345678901', 'text', 10))
    expect(resolveConfig({ maxSummaryLength: 10 }).maxSummaryLength).toBe(10)
    invalid(() => resolveConfig(null as never))
    invalid(() => resolveConfig({ extra: 1 } as never))
    invalid(() => resolveConfig({ maxSummaryLength: 0 }))
    invalid(() => resolveConfig({ maxSummaryLength: 9_999 }))
    expect(resolveProfile({ ...profile, approvalPolicy: 'manual', bounds: { maxTurns: 1, maxTokens: 2, timeoutMs: 3 } }, config).bounds?.timeoutMs).toBe(3)
    expect(resolveProfile({ ...profile, bounds: { maxTurns: 1 } }, config).bounds?.maxTurns).toBe(1)
    expect(resolveProfile({ ...profile, bounds: { maxTokens: 1 } }, config).bounds?.maxTokens).toBe(1)
    expect(resolveProfile({ ...profile, bounds: { timeoutMs: 1 } }, config).bounds?.timeoutMs).toBe(1)
    for (const policy of ['automatic', 'required', 'not-required'] as const) expect(resolveProfile({ ...profile, approvalPolicy: policy }, config).approvalPolicy).toBe(policy)
    invalid(() => resolveProfile(null, config))
    invalid(() => resolveProfile({ ...profile, unknown: true }, config))
    invalid(() => resolveProfile({ ...profile, approvalPolicy: 'bad' }, config))
    invalid(() => resolveProfile({ ...profile, bounds: null }, config))
    invalid(() => resolveProfile({ ...profile, bounds: {} }, config))
    invalid(() => resolveProfile({ ...profile, bounds: { extra: 1 } }, config))
    invalid(() => resolveProfile({ ...profile, bounds: { maxTurns: 0 } }, config))
    invalid(() => resolveProfile({ ...profile, providerName: '' }, config))
    invalid(() => resolveProfile({ ...profile, model: 'x'.repeat(257) }, config))
    invalid(() => resolveProfile({ ...profile, reasoningEffort: 'x'.repeat(257) }, config))
  })

  it('covers verification, references, controls, and request wrappers', () => {
    expect(resolveVerification({ ...verification, expected: { ...verification.expected, branch: 'main' } }, config).expected.branch).toBe('main')
    invalid(() => resolveVerification(null, config))
    invalid(() => resolveVerification({ ...verification, unknown: true }, config))
    invalid(() => resolveVerification({ ...verification, expected: null }, config))
    invalid(() => resolveVerification({ ...verification, expected: { ...verification.expected, unknown: true } }, config))
    invalid(() => resolveVerification({ ...verification, artifacts: null }, config))
    invalid(() => resolveVerification({ ...verification, artifacts: [null] }, config))
    invalid(() => resolveVerification({ ...verification, artifacts: [{ nope: true }] }, config))
    invalid(() => resolveVerification({ ...verification, artifacts: [{ relativePath: 'x', size: 0, sha256: 'x' }] }, config))
    invalid(() => resolveVerification({ ...verification, artifacts: [{ relativePath: 'x', size: 1, sha256: 'x', extra: true }] }, config))
    invalid(() => resolveRef(null))
    invalid(() => resolveRef({ expectedRevision: -1 }))
    invalid(() => resolveRef({ expectedRevision: 0, extra: true }))
    expect(resolveRef({ expectedRevision: 0 }).expectedRevision).toBe(0)
    invalid(() => resolveControl(null))
    invalid(() => resolveControl({ phase: 'bad', expectedRevision: 0 }))
    invalid(() => resolveControl({ phase: 'plan', expectedRevision: 0, signal: {} }))
    invalid(() => resolveControl({ phase: 'plan', expectedRevision: 0, goalAction: 'bad' }))
    const signal = new AbortController().signal
    for (const goalAction of ['block', 'pause', 'resume'] as const) expect(resolveControl({ phase: 'plan', expectedRevision: 0, signal, goalAction }).goalAction).toBe(goalAction)
    invalid(() => resolveProfileRequest(null, config))
    invalid(() => resolveProfileRequest({ expectedRevision: 0, phase: 'plan', profile, unknown: true }, config))
    expect(resolveProfileRequest({ expectedRevision: 0, phase: 'plan', profile }, config).phase).toBe('plan')
    invalid(() => resolveVerificationRequest(null, config))
    invalid(() => resolveVerificationRequest({ expectedRevision: 0, verification, unknown: true }, config))
    expect(resolveVerificationRequest({ expectedRevision: 0, verification }, config).expectedRevision).toBe(0)
    invalid(() => resolveBlockRequest(null, config))
    invalid(() => resolveBlockRequest({ phase: 'plan', expectedRevision: 0, reason: null }, config))
    invalid(() => resolveBlockRequest({ phase: 'plan', expectedRevision: 0, reason: { code: 'c', message: 'm', extra: true } }, config))
    invalid(() => resolveBlockRequest({ phase: 'plan', expectedRevision: 0, reason: { code: '', message: 'm' } }, config))
    expect(resolveBlockRequest({ phase: 'plan', expectedRevision: 0, reason: { code: 'c', message: 'm' } }, config).reason.message).toBe('m')
    invalid(() => resolveBlockRequest({ phase: 'plan', expectedRevision: 0, reason: { code: 'c', message: 'mm' } }, { ...config, maxReasonMessageLength: 1 }))
    expect(resolveBlockRequest({ phase: 'plan', expectedRevision: 0, reason: { code: 'c', message: 'm' }, signal: new AbortController().signal }, config).reason.code).toBe('c')
    for (const goalAction of ['block', 'pause', 'resume'] as const) expect(resolveBlockRequest({ phase: 'plan', expectedRevision: 0, reason: { code: 'c', message: 'm' }, goalAction }, config).goalAction).toBe(goalAction)
  })

  it('covers result, candidate, artifact, and diagnostic sanitization', () => {
    expect(resolveDecision({ decision: 'pass', summary: 'done' }, 10).decision).toBe('pass')
    expect(resolveDecision({ decision: 'pass', summary: 'x'.repeat(20) }, 10).summary).toBe('x'.repeat(10))
    for (const decision of ['changes_requested', 'blocked'] as const) expect(resolveDecision({ decision, summary: 'done' }, 10).decision).toBe(decision)
    invalid(() => resolveDecision(null, 10))
    invalid(() => resolveDecision({ decision: 'bad', summary: 'done' }, 10))
    invalid(() => resolveDecision({ decision: 'pass', summary: 'done', extra: true }, 10))
    invalid(() => resolveDecision({ decision: 'pass', summary: '' }, 10))
    expect(sanitizeError(new Error(' /tmp/secret token=abc Bearer abcdef '), 'fallback', 100)).toContain('[redacted]')
    expect(sanitizeError('not-an-error', 'fallback', 100)).toBe('fallback')
    expect(sanitizeError(new Error('   '), 'fallback', 100)).toBe('fallback')
    expect(resolveArtifactRefs(undefined, 2)).toEqual([])
    expect(resolveArtifactRefs([{ id: 'a', digest: 'd', size: 1 }], 2)).toHaveLength(1)
    invalid(() => resolveArtifactRefs(null, 2))
    invalid(() => resolveArtifactRefs([{ id: 'a', digest: 'd', size: 0 }], 2))
    invalid(() => resolveArtifactRefs([null], 2))
    invalid(() => resolveArtifactRefs([{ id: 'a', digest: 'd', size: 1, extra: true }], 2))
    invalid(() => resolveArtifactRefs([{ id: '', digest: 'd', size: 1 }], 2))
    invalid(() => resolveArtifactRefs([{ id: 'a', digest: '', size: 1 }], 2))
    invalid(() => resolveArtifactRefs([{ id: 'a', digest: 'd', size: 1 }, { id: 'b', digest: 'd', size: 1 }], 1))
    expect(resolveMemoryCandidateInput({ content: 'lesson', origin: 'review' }, 10).origin).toBe('review')
    expect(resolveMemoryCandidateInput({ content: 'lesson', origin: 'host_verify', file: 'USER.md', target: 'USER.md' }, 10).file).toBe('USER.md')
    invalid(() => resolveMemoryCandidateInput(null, 10))
    invalid(() => resolveMemoryCandidateInput({ content: '', origin: 'review' }, 10))
    invalid(() => resolveMemoryCandidateInput({ content: 'x', origin: 'other' }, 10))
    invalid(() => resolveMemoryCandidateInput({ content: 'x', origin: 'review', file: 'bad' }, 10))
    invalid(() => resolveMemoryCandidateInput({ content: 'x', origin: 'review', target: 'bad' }, 10))
    invalid(() => resolveMemoryCandidateInput({ content: 'x', origin: 'review', file: 'MEMORY.md', target: 'USER.md' }, 10))
    invalid(() => resolveMemoryCandidateInput({ content: 'x', origin: 'review', extra: true }, 10))
    expect(resolveMemoryCandidateInput({ content: 'x', origin: 'review' }, 10).content).toBe('x')
    expect(resolveMemoryCandidateControl({ candidateId: 'candidate-1', expectedRevision: 1 }).candidateId).toBe('candidate-1')
    invalid(() => resolveMemoryCandidateControl(null))
    invalid(() => resolveMemoryCandidateControl({ candidateId: '', expectedRevision: 1 }))
    invalid(() => resolveMemoryCandidateControl({ candidateId: 'x', expectedRevision: 0 }))
    invalid(() => resolveMemoryCandidateControl({ candidateId: 'x', expectedRevision: 1, extra: true }))
  })
})
