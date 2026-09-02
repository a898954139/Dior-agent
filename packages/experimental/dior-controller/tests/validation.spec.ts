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
  resolveNodeId,
  resolveProfile,
  resolveProfileRequest,
  resolveRef,
  resolveVerification,
  resolveVerificationRequest,
  sanitizeError,
} from '../src/validation.ts'

const config = resolveConfig()
const profile = { provider: 'claude-code', model: 'model', reasoningEffort: 'high' }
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
    // Budgets are validated Config fields with their own hard ceilings.
    expect(resolveConfig({ maxAttemptsPerNode: 5 }).maxAttemptsPerNode).toBe(5)
    expect(resolveConfig({ maxWallClockMs: 1_000 }).maxWallClockMs).toBe(1_000)
    expect(resolveConfig({ maxTotalTokens: 10 }).maxTotalTokens).toBe(10)
    invalid(() => resolveConfig({ maxAttemptsPerNode: 0 }))
    invalid(() => resolveConfig({ maxAttemptsPerNode: 33 }))
    invalid(() => resolveConfig({ maxWallClockMs: 86_400_001 }))
    invalid(() => resolveConfig({ maxTotalTokens: 1_000_000_001 }))
    // The delivery identity defaults here so automatic delivery reads one resolved value.
    expect(resolveConfig().deliveryRemote).toBe('origin')
    expect(resolveConfig().commitAuthorName).toBe('Dior Agent')
    expect(resolveConfig().commitAuthorEmail).toBe('dior-agent@invalid.invalid')
    expect(resolveConfig({ deliveryRemote: 'upstream' }).deliveryRemote).toBe('upstream')
    expect(resolveConfig({ commitAuthorName: 'Release Bot' }).commitAuthorName).toBe('Release Bot')
    expect(resolveConfig({ commitAuthorEmail: 'bot@example.invalid' }).commitAuthorEmail).toBe('bot@example.invalid')
    invalid(() => resolveConfig({ deliveryRemote: '' }))
    invalid(() => resolveConfig({ commitAuthorName: 'x'.repeat(257) }))
    for (const provider of ['claude-code', 'codex', 'deepseek'] as const) {
      expect(resolveProfile({ ...profile, provider }).provider).toBe(provider)
    }
    invalid(() => resolveProfile(null))
    invalid(() => resolveProfile({ ...profile, unknown: true }))
    invalid(() => resolveProfile({ ...profile, provider: 'bad' }))
    // Bounds and approvalPolicy are no longer part of a node profile.
    invalid(() => resolveProfile({ ...profile, approvalPolicy: 'manual' }))
    invalid(() => resolveProfile({ ...profile, bounds: { maxTurns: 1 } }))
    invalid(() => resolveProfile({ ...profile, provider: '' }))
    invalid(() => resolveProfile({ ...profile, model: 'x'.repeat(257) }))
    invalid(() => resolveProfile({ ...profile, reasoningEffort: 'x'.repeat(257) }))
    expect(resolveNodeId('plan')).toBe('plan')
    invalid(() => resolveNodeId(''))
    invalid(() => resolveNodeId('x'.repeat(129)))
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
    invalid(() => resolveVerification({ ...verification, artifacts: [{ relativePath: 'x', size: 1, sha256: 'x' }] }, { ...config, maxArtifactManifest: 0 }))
    // A declared test command is argv with an absolute executable, bounded in both directions.
    const tests = { command: ['/usr/bin/true', '--ci'], timeoutMs: 1_000 }
    expect(resolveVerification({ ...verification, tests }, config).tests).toEqual(tests)
    expect(resolveVerification({ ...verification, tests: { command: ['/usr/bin/true'] } }, config).tests?.timeoutMs).toBeUndefined()
    invalid(() => resolveVerification({ ...verification, tests: null }, config))
    invalid(() => resolveVerification({ ...verification, tests: { ...tests, extra: true } }, config))
    invalid(() => resolveVerification({ ...verification, tests: { command: 'not-argv' } }, config))
    invalid(() => resolveVerification({ ...verification, tests: { command: [] } }, config))
    invalid(() => resolveVerification({ ...verification, tests: { command: Array.from({ length: 65 }, () => '/x') } }, config))
    // Element 0 must be an exact absolute path: a relative one would resolve against
    // whatever working directory the gateway happened to have.
    invalid(() => resolveVerification({ ...verification, tests: { command: ['true'] } }, config))
    invalid(() => resolveVerification({ ...verification, tests: { command: ['/usr/bin/true', 'x'.repeat(4_097)] } }, config))
    invalid(() => resolveVerification({ ...verification, tests: { ...tests, timeoutMs: 0 } }, config))
    invalid(() => resolveVerification({ ...verification, tests: { ...tests, timeoutMs: 3_600_001 } }, config))
    invalid(() => resolveRef(null))
    invalid(() => resolveRef({ expectedRevision: -1 }))
    invalid(() => resolveRef({ expectedRevision: 0, extra: true }))
    expect(resolveRef({ expectedRevision: 0 }).expectedRevision).toBe(0)
    invalid(() => resolveControl(null))
    invalid(() => resolveControl({ nodeId: '', expectedRevision: 0 }))
    invalid(() => resolveControl({ nodeId: 'plan', expectedRevision: 0, signal: {} }))
    invalid(() => resolveControl({ nodeId: 'plan', expectedRevision: 0, goalAction: 'bad' }))
    const signal = new AbortController().signal
    expect(resolveControl({ nodeId: 'plan', expectedRevision: 0, signal }).signal).toBe(signal)
    for (const goalAction of ['block', 'pause', 'resume'] as const) expect(resolveControl({ nodeId: 'plan', expectedRevision: 0, signal, goalAction }).goalAction).toBe(goalAction)
    invalid(() => resolveProfileRequest(null))
    invalid(() => resolveProfileRequest({ expectedRevision: 0, nodeId: 'plan', profile, unknown: true }))
    expect(resolveProfileRequest({ expectedRevision: 0, nodeId: 'plan', profile }).nodeId).toBe('plan')
    invalid(() => resolveVerificationRequest(null, config))
    invalid(() => resolveVerificationRequest({ expectedRevision: 0, verification, unknown: true }, config))
    expect(resolveVerificationRequest({ expectedRevision: 0, verification }, config).expectedRevision).toBe(0)
    invalid(() => resolveBlockRequest(null, config))
    invalid(() => resolveBlockRequest({ nodeId: 'plan', expectedRevision: 0, reason: null }, config))
    invalid(() => resolveBlockRequest({ nodeId: 'plan', expectedRevision: 0, reason: { code: 'c', message: 'm', extra: true } }, config))
    invalid(() => resolveBlockRequest({ nodeId: 'plan', expectedRevision: 0, reason: { code: '', message: 'm' } }, config))
    expect(resolveBlockRequest({ nodeId: 'plan', expectedRevision: 0, reason: { code: 'c', message: 'm' } }, config).reason.message).toBe('m')
    invalid(() => resolveBlockRequest({ nodeId: 'plan', expectedRevision: 0, reason: { code: 'c', message: 'mm' } }, { ...config, maxReasonMessageLength: 1 }))
    expect(resolveBlockRequest({ nodeId: 'plan', expectedRevision: 0, reason: { code: 'c', message: 'm' }, signal: new AbortController().signal }, config).reason.code).toBe('c')
    for (const goalAction of ['block', 'pause', 'resume'] as const) expect(resolveBlockRequest({ nodeId: 'plan', expectedRevision: 0, reason: { code: 'c', message: 'm' }, goalAction }, config).goalAction).toBe(goalAction)
  })

  it('covers result, candidate, artifact, and diagnostic sanitization', () => {
    // The leader is an ordinary agent answering directly: its decision and summary are its
    // own stated facts, so resolveDecision validates their strict shape and nothing else.
    expect(resolveDecision({ decision: 'pass', summary: 'done' }, 10).decision).toBe('pass')
    expect(resolveDecision({ decision: 'pass', summary: 'x'.repeat(20) }, 10).summary).toBe('x'.repeat(10))
    for (const decision of ['changes_requested', 'blocked'] as const) expect(resolveDecision({ decision, summary: 'done' }, 10).decision).toBe(decision)
    invalid(() => resolveDecision(null, 10))
    invalid(() => resolveDecision({ decision: 'bad', summary: 'done' }, 10))
    invalid(() => resolveDecision({ decision: 'pass', summary: 'done', extra: true }, 10))
    invalid(() => resolveDecision({ decision: 'pass', summary: '' }, 10))
    expect(resolveDecision({ decision: 'pass', summary: 'Everything checks out.\n\ndecision: pass' }, 500))
      .toEqual({ decision: 'pass', summary: 'Everything checks out.\n\ndecision: pass' })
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
