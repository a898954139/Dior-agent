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
    expect(resolveDecision({ decision: 'pass', summary: 'done' }, 10, false).decision).toBe('pass')
    expect(resolveDecision({ decision: 'pass', summary: 'x'.repeat(20) }, 10, false).summary).toBe('x'.repeat(10))
    for (const decision of ['changes_requested', 'blocked'] as const) expect(resolveDecision({ decision, summary: 'done' }, 10, false).decision).toBe(decision)
    invalid(() => resolveDecision(null, 10, false))
    invalid(() => resolveDecision({ decision: 'bad', summary: 'done' }, 10, false))
    invalid(() => resolveDecision({ decision: 'pass', summary: 'done', extra: true }, 10, false))
    invalid(() => resolveDecision({ decision: 'pass', summary: '' }, 10, false))
    // The child's own decision: line is authoritative over a leader-generated
    // script's mis-mapped result.decision; agreement stays sourced from result.
    // The leader prompt tells a judging child to END its reply with the verdict
    // line, so the LAST non-empty line is checked first; the FIRST line is a
    // fallback used only when the last line carries no verdict (a real Codex
    // audit reply opened with `decision: …` rather than ending with it).
    const agree = resolveDecision({ decision: 'pass', summary: 'Everything checks out.\n\ndecision: pass' }, 500, false)
    expect(agree).toEqual({ decision: 'pass', summary: 'Everything checks out.\n\ndecision: pass', decisionSource: 'result' })
    const mismatch = resolveDecision({ decision: 'blocked', summary: 'Minor fixable defect.\n\ndecision: changes_requested' }, 500, false)
    expect(mismatch).toEqual({ decision: 'changes_requested', summary: 'Minor fixable defect.\n\ndecision: changes_requested', decisionSource: 'summary' })
    // The override case also holds for a verdict-kind node: a stated changes_requested is a
    // real verdict, not an invented blocked, so the asymmetric verdictKind gate never fires.
    const mismatchVerdictKind = resolveDecision({ decision: 'blocked', summary: 'Minor fixable defect.\n\ndecision: changes_requested' }, 500, true)
    expect(mismatchVerdictKind).toEqual({ decision: 'changes_requested', summary: 'Minor fixable defect.\n\ndecision: changes_requested', decisionSource: 'summary' })
    const caseInsensitive = resolveDecision({ decision: 'blocked', summary: 'Looks good.\n\nDecision: PASS' }, 500, false)
    expect(caseInsensitive.decision).toBe('pass')
    expect(caseInsensitive.decisionSource).toBe('summary')
    // Last-line wins over a first line with a different verdict.
    const lastWinsOverFirst = resolveDecision({ decision: 'blocked', summary: 'decision: blocked\n\nbody\n\ndecision: pass' }, 500, false)
    expect(lastWinsOverFirst.decision).toBe('pass')
    expect(lastWinsOverFirst.decisionSource).toBe('summary')
    // First-line honored only when the last line carries no verdict at all.
    const firstHonoredNoLast = resolveDecision({ decision: 'blocked', summary: 'decision: changes_requested\n\nbody text with no verdict line at the end' }, 500, false)
    expect(firstHonoredNoLast.decision).toBe('changes_requested')
    expect(firstHonoredNoLast.decisionSource).toBe('summary')
    // Middle-of-text decision: lines are ignored — neither first nor last.
    const middleIgnored = resolveDecision({ decision: 'blocked', summary: 'intro\ndecision: pass\nmore text\nfinal line no verdict' }, 500, false)
    expect(middleIgnored).toEqual({ decision: 'blocked', summary: 'intro\ndecision: pass\nmore text\nfinal line no verdict', decisionSource: 'result' })
    // A stray first line cannot override when the last line states a different verdict.
    const strayFirstCannotOverride = resolveDecision({ decision: 'pass', summary: 'decision: pass\n\nbody\n\ndecision: blocked' }, 500, false)
    expect(strayFirstCannotOverride.decision).toBe('blocked')
    expect(strayFirstCannotOverride.decisionSource).toBe('summary')
    // A blank leading line before the decision line is still the "first non-empty line".
    const leadingBlank = resolveDecision({ decision: 'blocked', summary: '\n  \ndecision: pass\nrest with no verdict' }, 500, false)
    expect(leadingBlank.decision).toBe('pass')
    expect(leadingBlank.decisionSource).toBe('summary')
    // No decision: line, or a malformed one, on a non-verdict-kind node: result.decision
    // stands, sourced from result — unaffected by the verdictKind gate.
    const noLine = resolveDecision({ decision: 'blocked', summary: 'No verdict line here.' }, 500, false)
    expect(noLine).toEqual({ decision: 'blocked', summary: 'No verdict line here.', decisionSource: 'result' })
    const malformed = resolveDecision({ decision: 'blocked', summary: 'intro\ndecision: not-a-real-one' }, 500, false)
    expect(malformed.decision).toBe('blocked')
    expect(malformed.decisionSource).toBe('result')

    // verdictKind asymmetric gate: a verdict-kind node's own `blocked` decision is accepted
    // only when the summary itself states `decision: blocked` (plain or lightly emphasized
    // markdown, trailing punctuation tolerated).
    const verdictBlockedPlain = resolveDecision({ decision: 'blocked', summary: 'The plan has a real defect.\n\ndecision: blocked' }, 500, true)
    expect(verdictBlockedPlain).toEqual({ decision: 'blocked', summary: 'The plan has a real defect.\n\ndecision: blocked', decisionSource: 'result' })
    const verdictBlockedMarkdown = resolveDecision({ decision: 'blocked', summary: 'The plan has a real defect.\n\n**Decision: Blocked.**' }, 500, true)
    expect(verdictBlockedMarkdown.decision).toBe('blocked')
    expect(verdictBlockedMarkdown.decisionSource).toBe('result')
    // No verdict line at all: the script invented `blocked` on its own — the exact live
    // defect (session dior-run-951244ce, build-review node): the leader's generated script
    // required the LAST line to exactly match /^decision:\s*(pass|changes_requested|blocked)$/i
    // and, finding no match in the child's actual review text, discarded it and returned
    // `{ decision: 'blocked', summary: 'The review child did not provide a valid final
    // verdict line.' }`. This must never resolve as a decision.
    invalid(() => resolveDecision({
      decision: 'blocked',
      summary: 'The review child did not provide a valid final verdict line.',
    }, 500, true))
    // Same fixture, non-verdict-kind node (e.g. execute): unaffected, resolves as before.
    const nonVerdictKindUnaffected = resolveDecision({
      decision: 'blocked',
      summary: 'The review child did not provide a valid final verdict line.',
    }, 500, false)
    expect(nonVerdictKindUnaffected).toEqual({
      decision: 'blocked',
      summary: 'The review child did not provide a valid final verdict line.',
      decisionSource: 'result',
    })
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
