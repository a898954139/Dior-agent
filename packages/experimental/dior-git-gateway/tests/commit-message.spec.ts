/**
 * The Lore commit-message protocol, exercised as pure rendering.
 *
 * The load-bearing rule under test is that the `Checks run:` list is built
 * from receipts alone. There is deliberately no path that accepts gate text,
 * so the tests assert what appears for a given set of receipts rather than
 * trying to smuggle a line past the renderer.
 */

import { describe, expect, it } from 'vitest'
import type { VerificationReceipt } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import {
  CHECKS_RUN_HEADING,
  RUN_TRAILER_KEY,
  conventionalSubject,
  renderChecksRun,
  renderCommitMessage,
  renderEvidenceSummary,
  renderPullRequestBody,
  runTrailer,
  wrapProse,
} from '../src/commit-message.ts'
import { singleLineComponent } from '../src/commit-message.ts'
import { GitGatewayInputError } from '../src/validation.ts'
import type { GateEvidence } from '../src/types.ts'

/** Build one receipt with a chosen verdict. */
function receipt(passed: boolean, failureCodes: readonly string[] = []): VerificationReceipt {
  return {
    kind: 'test',
    target: { worktreePath: '/w', repoIdentity: '/repo/.git', branch: 'b', head: 'a'.repeat(40) },
    outcome: { passed, failureCodes },
    producingAttemptId: 'attempt-1' as VerificationReceipt['producingAttemptId'],
    timestamp: '2026-01-01T00:00:00.000Z',
  }
}

/** Build one gate paired with its receipt. */
function gate(name: string, passed: boolean, failureCodes: readonly string[] = []): GateEvidence {
  return { name, receipt: receipt(passed, failureCodes) }
}

describe('Conventional-Commit subject', () => {
  it('renders a scoped subject', () => {
    expect(conventionalSubject('feat', 'gateway', 'add push')).toBe('feat(gateway): add push')
  })

  it('renders an unscoped subject when no scope is given', () => {
    expect(conventionalSubject('fix', null, 'correct the probe')).toBe('fix: correct the probe')
  })
})

describe('the Checks run list comes only from receipts', () => {
  it('prints one line per receipt with the verdict that receipt observed', () => {
    expect(renderChecksRun([gate('test', true), gate('typecheck', false)])).toEqual([
      '- test: passed',
      '- typecheck: failed',
    ])
  })

  it('prints "none" rather than an empty list when no receipt was supplied', () => {
    const message = renderCommitMessage({
      subject: 'feat: x',
      bodyParagraphs: [],
      gates: [],
      trailer: runTrailer('run-1', 'attempt-1'),
    }, 72)

    expect(message).toContain(`${CHECKS_RUN_HEADING}\n- none`)
  })

  it('never prints a gate the request did not back with a receipt', () => {
    const message = renderCommitMessage({
      subject: 'feat: x',
      // The prose body is the only free text a caller controls, and it is
      // rendered above the heading rather than inside the gate list.
      bodyParagraphs: ['All checks passed including lint and security review.'],
      gates: [gate('test', true)],
      trailer: runTrailer('run-1', 'attempt-1'),
    }, 72)

    const checks = message.slice(message.indexOf(CHECKS_RUN_HEADING))
    expect(checks).toContain('- test: passed')
    expect(checks).not.toContain('lint')
    expect(checks).not.toContain('security review')
  })
})

describe('the run trailer is the deterministic idempotency key', () => {
  it('joins the run and attempt under a stable key', () => {
    expect(runTrailer('run-1', 'attempt-2')).toBe(`${RUN_TRAILER_KEY}: run-1/attempt-2`)
  })

  it('closes the message so a probe can find it', () => {
    const message = renderCommitMessage({
      subject: 'feat(gateway): add commit',
      bodyParagraphs: ['Body prose.'],
      gates: [gate('test', true)],
      trailer: runTrailer('run-7', 'attempt-3'),
    }, 72)

    expect(message.trimEnd().endsWith(`${RUN_TRAILER_KEY}: run-7/attempt-3`)).toBe(true)
    expect(message.endsWith('\n')).toBe(true)
  })
})

describe('prose wrapping', () => {
  it('wraps at the configured column without splitting a word', () => {
    expect(wrapProse('aaaa bbbb cccc dddd', 9)).toBe('aaaa bbbb\ncccc dddd')
  })

  it('gives an over-long word its own line rather than breaking it', () => {
    expect(wrapProse('ok supercalifragilistic', 5)).toBe('ok\nsupercalifragilistic')
  })

  it('collapses runs of whitespace into single separators', () => {
    expect(wrapProse('a   \n  b', 80)).toBe('a b')
  })

  it('returns an empty string for whitespace-only prose', () => {
    expect(wrapProse('   ', 20)).toBe('')
  })

  it('wraps every body paragraph and separates them with a blank line', () => {
    const message = renderCommitMessage({
      subject: 'feat: x',
      bodyParagraphs: ['aaaa bbbb cccc', 'dddd'],
      gates: [],
      trailer: 'T: 1',
    }, 9)

    expect(message).toContain('aaaa bbbb\ncccc\n\ndddd')
  })
})

describe('pull request body evidence summary', () => {
  it('summarizes each receipt with its kind, verdict, and head', () => {
    expect(renderEvidenceSummary([gate('test', true)]))
      .toBe(`${CHECKS_RUN_HEADING}\n- test (test): passed at ${'a'.repeat(40)}`)
  })

  it('lists the failure codes a failing receipt recorded', () => {
    expect(renderEvidenceSummary([gate('test', false, ['test-command-failed'])]))
      .toContain('[test-command-failed]')
  })

  it('reports "none" when no receipt was supplied', () => {
    expect(renderEvidenceSummary([])).toBe(`${CHECKS_RUN_HEADING}\n- none`)
  })

  it('ends the body with the evidence summary', () => {
    const body = renderPullRequestBody(['Prose.'], [gate('test', true)], 72)

    expect(body.startsWith('Prose.')).toBe(true)
    expect(body.trimEnd().split('\n').at(-1)).toContain('- test (test): passed')
  })
})

describe('single-line components', () => {
  it('accepts a component with no line break', () => {
    expect(singleLineComponent('subject', 'request.subject')).toBe('subject')
  })

  it('rejects a component carrying a newline', () => {
    expect(() => singleLineComponent('a\nb', 'request.subject')).toThrow(GitGatewayInputError)
  })

  it('rejects a component carrying a carriage return', () => {
    expect(() => singleLineComponent('a\rb', 'request.subject')).toThrow(GitGatewayInputError)
  })
})
