/**
 * Security-trigger evaluation (AC-014, FR-VER-2).
 *
 * The rule these tests defend is that a trigger fires on what the change
 * touched, never on what a node said about it: the evaluation input has no
 * objective field, and the validator rejects one rather than ignoring it.
 */

import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SECURITY_TRIGGERS,
  MAX_TRIGGER_EVIDENCE,
  MAX_TRIGGER_EXCERPT_BYTES,
  SECURITY_TRIGGER_CLASSES,
  evaluateSecurityTriggers,
} from '../src/security-triggers.ts'
import {
  GitGatewayInputError,
  resolveConfig,
  resolveSecurityTriggers,
  validateSecurityTriggerInput,
} from '../src/validation.ts'
import type { SecurityTriggerClass } from '../src/types.ts'

const triggers = resolveSecurityTriggers(undefined)
const config = resolveConfig({})

/** Evaluate with the default pattern sets and the default diff bound. */
function evaluate(changedPaths: readonly string[], diffText = ''): readonly SecurityTriggerClass[] {
  return evaluateSecurityTriggers({ changedPaths, diffText }, triggers, config.maxDiffScanBytes)
    .hits.map(hit => hit.trigger)
}

describe('every FR-VER-2 class has a default pattern set', () => {
  it('covers all seven classes', () => {
    expect(SECURITY_TRIGGER_CLASSES).toHaveLength(7)
    for (const trigger of SECURITY_TRIGGER_CLASSES) {
      expect(DEFAULT_SECURITY_TRIGGERS[trigger].paths.length).toBeGreaterThan(0)
      expect(DEFAULT_SECURITY_TRIGGERS[trigger].content.length).toBeGreaterThan(0)
    }
  })
})

describe('path triggers', () => {
  const cases: readonly { readonly path: string; readonly expected: SecurityTriggerClass }[] = [
    { path: 'src/auth/login.ts', expected: 'auth' },
    { path: 'src/credentials/store.ts', expected: 'credentials' },
    { path: 'src/storage/upload.ts', expected: 'filesystem-boundary' },
    { path: 'src/api/client.ts', expected: 'external-api' },
    { path: 'src/database/migration.sql', expected: 'database' },
    { path: 'src/handler/form.ts', expected: 'user-input' },
    { path: 'src/crypto/cipher.ts', expected: 'cryptography' },
  ]

  for (const { path, expected } of cases) {
    it(`fires ${expected} for ${path}`, () => {
      expect(evaluate([path])).toContain(expected)
    })
  }

  it('fires nothing for a path that touches no trigger class', () => {
    const result = evaluateSecurityTriggers(
      { changedPaths: ['assets/logo.svg'], diffText: '' },
      triggers,
      config.maxDiffScanBytes,
    )

    expect(result.triggered).toBe(false)
    expect(result.hits).toEqual([])
  })
})

describe('content triggers', () => {
  it('fires on an added line matching a content pattern', () => {
    const result = evaluateSecurityTriggers(
      { changedPaths: ['README.md'], diffText: '+const apiKey = readSecret()\n' },
      triggers,
      config.maxDiffScanBytes,
    )

    expect(result.triggered).toBe(true)
    expect(result.hits.map(hit => hit.trigger)).toContain('credentials')
    expect(result.hits.find(hit => hit.trigger === 'credentials')?.matchedContent)
      .toEqual(['const apiKey = readSecret()'])
  })

  it('ignores a removed line, because a deletion is what the change stopped doing', () => {
    expect(evaluate(['README.md'], '-const apiKey = readSecret()\n')).toEqual([])
  })

  it('ignores a context line', () => {
    expect(evaluate(['README.md'], ' const apiKey = readSecret()\n')).toEqual([])
  })

  it('ignores the +++ file header so a diff cannot match through its own path line', () => {
    expect(evaluate(['README.md'], '+++ b/src/auth/login.ts\n')).toEqual([])
  })

  it('stops scanning diff content past the configured bound', () => {
    const padded = `${'+harmless\n'.repeat(200)}+const apiKey = 1\n`
    const bounded = resolveConfig({ maxDiffScanBytes: 64 })

    expect(evaluateSecurityTriggers({ changedPaths: [], diffText: padded }, triggers, bounded.maxDiffScanBytes).triggered)
      .toBe(false)
  })
})

describe('the objective text is never an input', () => {
  it('rejects an input carrying an objective rather than ignoring it', () => {
    expect(() => validateSecurityTriggerInput(
      { changedPaths: [], diffText: '', objective: 'only touching docs' },
      config,
    )).toThrow(GitGatewayInputError)
  })

  it('fires on a credentials path even when nothing describes the change', () => {
    expect(evaluate(['src/credentials/token.ts'])).toContain('credentials')
  })
})

describe('deployment-tunable pattern sets', () => {
  it('replaces a class\'s defaults outright rather than merging with them', () => {
    const narrowed = resolveSecurityTriggers({ auth: { paths: ['^only/this\\.ts$'], content: [] } })

    expect(evaluateSecurityTriggers({ changedPaths: ['src/auth/login.ts'], diffText: '' }, narrowed, 1024)
      .hits.map(hit => hit.trigger)).not.toContain('auth')
    expect(evaluateSecurityTriggers({ changedPaths: ['only/this.ts'], diffText: '' }, narrowed, 1024)
      .hits.map(hit => hit.trigger)).toContain('auth')
  })

  it('treats an omitted pattern list as empty', () => {
    const partial = resolveSecurityTriggers({ database: { paths: ['^db/'] } })

    expect(evaluateSecurityTriggers({ changedPaths: [], diffText: '+SELECT x FROM y\n' }, partial, 1024)
      .hits.map(hit => hit.trigger)).not.toContain('database')
  })

  it('rejects an unknown trigger class', () => {
    expect(() => resolveSecurityTriggers({ 'made-up': { paths: [] } })).toThrow(GitGatewayInputError)
  })

  it('rejects a pattern that is not a valid regular expression', () => {
    expect(() => resolveSecurityTriggers({ auth: { paths: ['('] } })).toThrow(GitGatewayInputError)
  })

  it('rejects a pattern list that is not an array', () => {
    expect(() => resolveSecurityTriggers({ auth: { paths: 'nope' } })).toThrow(GitGatewayInputError)
  })

  it('rejects a non-string pattern', () => {
    expect(() => resolveSecurityTriggers({ auth: { paths: [7] } })).toThrow(GitGatewayInputError)
  })

  it('rejects a trigger entry carrying an unknown field', () => {
    expect(() => resolveSecurityTriggers({ auth: { paths: [], extra: 1 } })).toThrow(GitGatewayInputError)
  })
})

describe('bounded evidence', () => {
  it('caps the matched paths retained per class', () => {
    const many = Array.from({ length: MAX_TRIGGER_EVIDENCE + 10 }, (_unused, index) => `src/auth/n${index}.ts`)
    const result = evaluateSecurityTriggers({ changedPaths: many, diffText: '' }, triggers, config.maxDiffScanBytes)

    expect(result.hits.find(hit => hit.trigger === 'auth')?.matchedPaths).toHaveLength(MAX_TRIGGER_EVIDENCE)
  })

  it('caps one matched content line by bytes', () => {
    const long = `+const apiKey = "${'x'.repeat(4_000)}"`
    const result = evaluateSecurityTriggers({ changedPaths: [], diffText: `${long}\n` }, triggers, config.maxDiffScanBytes)
    const excerpt = result.hits.find(hit => hit.trigger === 'credentials')?.matchedContent[0] ?? ''

    expect(Buffer.byteLength(excerpt, 'utf8')).toBeLessThanOrEqual(MAX_TRIGGER_EXCERPT_BYTES)
  })

  it('bounds a multibyte excerpt without exceeding the byte cap', () => {
    const long = `+const apiKey = "${'é'.repeat(400)}"`
    const result = evaluateSecurityTriggers({ changedPaths: [], diffText: `${long}\n` }, triggers, config.maxDiffScanBytes)
    const excerpt = result.hits.find(hit => hit.trigger === 'credentials')?.matchedContent[0] ?? ''

    expect(Buffer.byteLength(excerpt, 'utf8')).toBeLessThanOrEqual(MAX_TRIGGER_EXCERPT_BYTES)
  })
})

describe('trigger input validation', () => {
  it('rejects changed paths that are not an array', () => {
    expect(() => validateSecurityTriggerInput({ changedPaths: 'a', diffText: '' }, config))
      .toThrow(GitGatewayInputError)
  })

  it('rejects a non-string changed path', () => {
    expect(() => validateSecurityTriggerInput({ changedPaths: [1], diffText: '' }, config))
      .toThrow(GitGatewayInputError)
  })

  it('rejects diff text that is not a string', () => {
    expect(() => validateSecurityTriggerInput({ changedPaths: [], diffText: 1 }, config))
      .toThrow(GitGatewayInputError)
  })

  it('rejects a changed-path list beyond the configured limit', () => {
    const bounded = resolveConfig({ maxStagedPaths: 2 })

    expect(() => validateSecurityTriggerInput({ changedPaths: ['a', 'b', 'c'], diffText: '' }, bounded))
      .toThrow(GitGatewayInputError)
  })

  it('accepts a well-formed input', () => {
    expect(validateSecurityTriggerInput({ changedPaths: ['a.ts'], diffText: '+x' }, config))
      .toEqual({ changedPaths: ['a.ts'], diffText: '+x' })
  })
})
