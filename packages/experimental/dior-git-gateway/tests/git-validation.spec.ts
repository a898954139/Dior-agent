/**
 * Fail-closed validation for the commit, push, and pull-request requests.
 *
 * Validation runs before any intent is written and before any Git work, so a
 * malformed request never leaves an intent recording a mutation that was never
 * attempted, and never reaches a subprocess.
 */

import { describe, expect, it } from 'vitest'
import type { VerificationReceipt } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import {
  GitGatewayInputError,
  MAX_COMMIT_TEXT_LENGTH,
  MAX_GATE_EVIDENCE,
  resolveConfig,
  validateCommitRequest,
  validatePullRequestRequest,
  validatePushRequest,
} from '../src/validation.ts'

const config = resolveConfig({ gitPath: '/usr/bin/env' })

/** One receipt standing in for real gate evidence. */
const receipt: VerificationReceipt = {
  kind: 'test',
  target: { worktreePath: '/w', repoIdentity: '/r/.git', branch: null, head: 'a'.repeat(40) },
  outcome: { passed: true, failureCodes: [] },
  producingAttemptId: 'attempt-1' as VerificationReceipt['producingAttemptId'],
  timestamp: '2026-01-01T00:00:00.000Z',
}

/** A well-formed commit request the tests then break one field at a time. */
function commit(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    worktreePath: '/tmp/worktree',
    runId: 'run-1',
    nodeId: 'implement',
    attemptId: 'attempt-1',
    commitType: 'feat',
    commitScope: 'gateway',
    subject: 'add the change',
    bodyParagraphs: ['Prose.'],
    gates: [{ name: 'test', receipt }],
    expectedPaths: ['src/a.ts'],
    authorName: 'Dior Agent',
    authorEmail: 'dior@example.invalid',
    ...overrides,
  }
}

/** A well-formed push request. */
function push(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    worktreePath: '/tmp/worktree',
    nodeId: 'implement',
    remote: 'origin',
    branch: 'dior/task/run-1',
    head: 'a'.repeat(40),
    ...overrides,
  }
}

/** A well-formed pull-request creation request. */
function pull(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    worktreePath: '/tmp/worktree',
    nodeId: 'implement',
    branch: 'dior/task/run-1',
    targetBranch: 'main',
    title: 'feat: change',
    bodyParagraphs: ['Prose.'],
    evidence: [{ name: 'test', receipt }],
    ...overrides,
  }
}

describe('commit request validation', () => {
  it('accepts a well-formed request and resolves the default timeout', () => {
    const request = validateCommitRequest(commit(), config)

    expect(request.subject).toBe('add the change')
    expect(request.timeoutMs).toBe(config.timeoutMs)
    expect(request.expectedPaths).toEqual(['src/a.ts'])
  })

  it('accepts an unscoped commit', () => {
    expect(validateCommitRequest(commit({ commitScope: null }), config).commitScope).toBeNull()
  })

  it('accepts an explicit request timeout', () => {
    expect(validateCommitRequest(commit({ timeoutMs: 5_000 }), config).timeoutMs).toBe(5_000)
  })

  it('accepts a caller signal', () => {
    const controller = new AbortController()

    expect(validateCommitRequest(commit({ signal: controller.signal }), config).signal)
      .toBe(controller.signal)
  })

  const rejected: readonly { readonly why: string; readonly overrides: Record<string, unknown> }[] = [
    { why: 'an unrecognized field', overrides: { extra: 1 } },
    { why: 'a relative worktree path', overrides: { worktreePath: 'relative' } },
    { why: 'a worktree path escaping upward', overrides: { worktreePath: '/tmp/../etc' } },
    { why: 'an empty run id', overrides: { runId: '' } },
    { why: 'a missing node id', overrides: { nodeId: undefined } },
    { why: 'a commit type carrying punctuation', overrides: { commitType: 'feat(x)' } },
    { why: 'a commit scope carrying whitespace', overrides: { commitScope: 'my scope' } },
    { why: 'a commit scope that is neither string nor null', overrides: { commitScope: 7 } },
    { why: 'a multi-line subject', overrides: { subject: 'a\nb' } },
    { why: 'an over-long subject', overrides: { subject: 'x'.repeat(MAX_COMMIT_TEXT_LENGTH + 1) } },
    { why: 'body paragraphs that are not an array', overrides: { bodyParagraphs: 'prose' } },
    { why: 'a non-string body paragraph', overrides: { bodyParagraphs: [7] } },
    { why: 'a body paragraph carrying a run-trailer line', overrides: { bodyParagraphs: ['prose\nDior-Run: run-1/attempt-2\nmore'] } },
    { why: 'a body paragraph whose trailer line differs only in case', overrides: { bodyParagraphs: ['dior-run: run-1/attempt-2'] } },
    { why: 'a body paragraph whose trailer line is indented', overrides: { bodyParagraphs: ['  Dior-Run: run-1/attempt-2'] } },
    { why: 'gates that are not an array', overrides: { gates: 'test' } },
    { why: 'a gate with no receipt', overrides: { gates: [{ name: 'test' }] } },
    { why: 'a gate whose receipt is not an object', overrides: { gates: [{ name: 'test', receipt: 'passed' }] } },
    { why: 'a gate whose receipt records no verdict', overrides: { gates: [{ name: 'test', receipt: { outcome: {} } }] } },
    { why: 'a gate carrying an unknown field', overrides: { gates: [{ name: 'test', receipt, extra: 1 }] } },
    { why: 'more gates than the limit', overrides: { gates: Array.from({ length: MAX_GATE_EVIDENCE + 1 }, () => ({ name: 'test', receipt })) } },
    { why: 'an empty staging allowlist', overrides: { expectedPaths: [] } },
    { why: 'an allowlist that is not an array', overrides: { expectedPaths: 'src/a.ts' } },
    { why: 'an absolute allowlist path', overrides: { expectedPaths: ['/etc/passwd'] } },
    { why: 'an allowlist path escaping the worktree', overrides: { expectedPaths: ['../outside.ts'] } },
    { why: 'an allowlist path with a "." segment', overrides: { expectedPaths: ['./a.ts'] } },
    { why: 'an untrimmed allowlist path', overrides: { expectedPaths: [' a.ts'] } },
    { why: 'a non-string allowlist path', overrides: { expectedPaths: [7] } },
    { why: 'a repeated allowlist path', overrides: { expectedPaths: ['a.ts', 'a.ts'] } },
    { why: 'an allowlist path carrying a NUL byte', overrides: { expectedPaths: ['a\0.ts'] } },
    { why: 'a multi-line author name', overrides: { authorName: 'a\nb' } },
    { why: 'a zero timeout', overrides: { timeoutMs: 0 } },
    { why: 'a timeout beyond the timer limit', overrides: { timeoutMs: 2_147_483_648 } },
    { why: 'a signal that is not an AbortSignal', overrides: { signal: 'abort' } },
  ]

  for (const { why, overrides } of rejected) {
    it(`rejects ${why}`, () => {
      expect(() => validateCommitRequest(commit(overrides), config)).toThrow(GitGatewayInputError)
    })
  }

  it('rejects a request that is not an object', () => {
    expect(() => validateCommitRequest([], config)).toThrow(GitGatewayInputError)
  })

  it('rejects an allowlist longer than the configured limit', () => {
    const bounded = resolveConfig({ maxStagedPaths: 2 })

    expect(() => validateCommitRequest(commit({ expectedPaths: ['a', 'b', 'c'] }), bounded))
      .toThrow(GitGatewayInputError)
  })

  it('normalizes a backslash-separated allowlist path to slashes', () => {
    expect(validateCommitRequest(commit({ expectedPaths: ['src\\a.ts'] }), config).expectedPaths)
      .toEqual(['src/a.ts'])
  })

  it('rejects a Windows-drive allowlist path', () => {
    expect(() => validateCommitRequest(commit({ expectedPaths: ['C:\\windows\\x'] }), config))
      .toThrow(GitGatewayInputError)
  })
})

describe('push request validation', () => {
  it('accepts a well-formed request', () => {
    expect(validatePushRequest(push(), config).remote).toBe('origin')
  })

  const rejected: readonly { readonly why: string; readonly overrides: Record<string, unknown> }[] = [
    { why: 'an unrecognized field', overrides: { extra: 1 } },
    { why: 'a remote beginning with a dash', overrides: { remote: '--upload-pack=x' } },
    { why: 'a branch beginning with a dash', overrides: { branch: '-b' } },
    { why: 'a branch carrying whitespace', overrides: { branch: 'my branch' } },
    { why: 'a branch carrying a double dot', overrides: { branch: 'a..b' } },
    { why: 'a branch ending in .lock', overrides: { branch: 'a.lock' } },
    { why: 'a branch ending in a slash', overrides: { branch: 'a/' } },
    { why: 'a branch carrying a glob', overrides: { branch: 'a*' } },
    { why: 'a head that is not a full commit id', overrides: { head: 'abc' } },
    { why: 'a head that is not hexadecimal', overrides: { head: 'z'.repeat(40) } },
    { why: 'a relative worktree path', overrides: { worktreePath: 'relative' } },
  ]

  for (const { why, overrides } of rejected) {
    it(`rejects ${why}`, () => {
      expect(() => validatePushRequest(push(overrides), config)).toThrow(GitGatewayInputError)
    })
  }
})

describe('pull request validation', () => {
  it('accepts a well-formed request', () => {
    expect(validatePullRequestRequest(pull(), config).targetBranch).toBe('main')
  })

  const rejected: readonly { readonly why: string; readonly overrides: Record<string, unknown> }[] = [
    { why: 'an unrecognized field', overrides: { extra: 1 } },
    { why: 'a target branch beginning with a dash', overrides: { targetBranch: '-x' } },
    { why: 'a multi-line title', overrides: { title: 'a\nb' } },
    { why: 'an empty title', overrides: { title: '' } },
    { why: 'evidence that is not an array', overrides: { evidence: 'test' } },
    { why: 'evidence carrying no receipt', overrides: { evidence: [{ name: 'test' }] } },
  ]

  for (const { why, overrides } of rejected) {
    it(`rejects ${why}`, () => {
      expect(() => validatePullRequestRequest(pull(overrides), config)).toThrow(GitGatewayInputError)
    })
  }

  it('accepts an empty evidence list, which renders as "none"', () => {
    expect(validatePullRequestRequest(pull({ evidence: [] }), config).evidence).toEqual([])
  })
})

describe('config validation', () => {
  it('rejects an unrecognized config field', () => {
    expect(() => resolveConfig({ nope: 1 } as never)).toThrow(GitGatewayInputError)
  })

  it('rejects a relative Git path', () => {
    expect(() => resolveConfig({ gitPath: 'git' })).toThrow(GitGatewayInputError)
  })

  it('rejects a relative pull-request client path', () => {
    expect(() => resolveConfig({ pullRequestClientPath: 'gh' })).toThrow(GitGatewayInputError)
  })

  it('leaves both executables unset when neither is configured', () => {
    const resolved = resolveConfig({})

    expect(resolved.gitPath).toBeNull()
    expect(resolved.pullRequestClientPath).toBeNull()
  })

  it('accepts explicit absolute executables', () => {
    const resolved = resolveConfig({ gitPath: '/usr/bin/git', pullRequestClientPath: '/usr/bin/gh' })

    expect(resolved.gitPath).toBe('/usr/bin/git')
    expect(resolved.pullRequestClientPath).toBe('/usr/bin/gh')
  })

  it('rejects a non-positive commit wrap column', () => {
    expect(() => resolveConfig({ commitBodyColumns: 0 })).toThrow(GitGatewayInputError)
  })

  it('rejects a non-positive diff scan bound', () => {
    expect(() => resolveConfig({ maxDiffScanBytes: 0 })).toThrow(GitGatewayInputError)
  })
})
