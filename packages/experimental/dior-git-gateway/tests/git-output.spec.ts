/**
 * Rejection of malformed Git output, and the service-level trigger operation.
 *
 * A healthy local Git never produces these responses, so they are driven
 * directly against the parsers rather than through a subprocess. A gateway
 * that accepted them would build a receipt or a commit on output it could not
 * actually interpret, which is exactly the failure these fences prevent.
 */

import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { LocalGitGateway } from '../src/index.ts'
import { parseStatusPaths, safeGitEnv, safeTestEnv, singleLine, transportEnv, validateConfiguredExecutable } from '../src/git.ts'
import { GatewayFailure } from '../src/errors.ts'
import { GitGatewayInputError, resolveConfig, validateCommitRequest, validatePushRequest } from '../src/validation.ts'
import type { CommandResult } from '../src/git.ts'

const config = resolveConfig({})

/** One completed invocation carrying chosen stdout. */
function result(stdout: string): CommandResult {
  return { stdout, stderr: '', outcome: { exitCode: 0, signal: null } }
}

describe('single-line Git responses', () => {
  it('returns the trimmed value', () => {
    expect(singleLine(result('  abc\n'), 'rev-parse', config)).toBe('abc')
  })

  it('rejects empty output when a value is required', () => {
    expect(() => singleLine(result('  \n'), 'rev-parse', config)).toThrow(GatewayFailure)
  })

  it('accepts empty output when a detached head is legitimate', () => {
    expect(singleLine(result('\n'), 'branch --show-current', config, true)).toBe('')
  })

  it('rejects multi-line output', () => {
    expect(() => singleLine(result('a\nb\n'), 'rev-parse', config)).toThrow(GatewayFailure)
  })

  it('rejects output carrying a NUL byte', () => {
    expect(() => singleLine(result('a\0b'), 'rev-parse', config)).toThrow(GatewayFailure)
  })
})

describe('porcelain status parsing', () => {
  it('returns no paths for empty output', () => {
    expect(parseStatusPaths('', 16)).toEqual([])
  })

  it('parses one changed path', () => {
    expect(parseStatusPaths(' M src/a.ts\0', 16)).toEqual(['src/a.ts'])
  })

  it('parses a rename as both its paths', () => {
    expect(parseStatusPaths('R  new.ts\0old.ts\0', 16)).toEqual(['new.ts', 'old.ts'])
  })

  it('parses a copy as both its paths', () => {
    expect(parseStatusPaths('C  copy.ts\0source.ts\0', 16)).toEqual(['copy.ts', 'source.ts'])
  })

  it('rejects output that is not NUL terminated', () => {
    expect(() => parseStatusPaths(' M src/a.ts', 16)).toThrow(GatewayFailure)
  })

  it('rejects a record too short to carry a status and a path', () => {
    expect(() => parseStatusPaths('M\0', 16)).toThrow(GatewayFailure)
  })

  it('rejects a record whose status is not followed by a space', () => {
    expect(() => parseStatusPaths(' MXsrc/a.ts\0', 16)).toThrow(GatewayFailure)
  })

  it('rejects a rename whose second path is missing', () => {
    expect(() => parseStatusPaths('R  new.ts\0', 16)).toThrow(GatewayFailure)
  })

  it('rejects a rename whose second path is empty', () => {
    expect(() => parseStatusPaths('R  new.ts\0\0\0', 16)).toThrow(GatewayFailure)
  })

  it('rejects more paths than the configured limit', () => {
    const text = ' M a.ts\0 M b.ts\0 M c.ts\0'

    expect(() => parseStatusPaths(text, 2)).toThrow(GatewayFailure)
  })

  it('rejects an absolute path in status output', () => {
    expect(() => parseStatusPaths(' M /etc/passwd\0', 16)).toThrow(GatewayFailure)
  })

  it('rejects a Windows-drive path in status output', () => {
    expect(() => parseStatusPaths(' M C:\\windows\\x\0', 16)).toThrow(GatewayFailure)
  })

  it('rejects a path escaping the worktree', () => {
    expect(() => parseStatusPaths(' M ../outside.ts\0', 16)).toThrow(GatewayFailure)
  })

  it('rejects a path with an empty segment', () => {
    expect(() => parseStatusPaths(' M a//b.ts\0', 16)).toThrow(GatewayFailure)
  })
})

describe('the transport environment keeps forge credentials but removes Git redirection', () => {
  it('tombstones the Git redirection family while keeping the ambient entries', () => {
    const env = transportEnv('/usr/bin/gh', {
      GITHUB_TOKEN: 'kept',
      GIT_DIR: 'redirected',
      GIT_CONFIG_PARAMETERS: 'injected',
      PATH: '/usr/bin',
    })

    expect(env.GITHUB_TOKEN).toBe('kept')
    expect(env.GIT_DIR).toBeUndefined()
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined()
    expect(env.GIT_TERMINAL_PROMPT).toBe('0')
    expect(env.PATH?.startsWith('/usr/bin')).toBe(true)
  })

  it('builds a PATH even when the ambient environment has none', () => {
    expect(transportEnv('/usr/bin/gh', {}).PATH).toBe('/usr/bin:')
  })

  it('leaves an unrelated ambient variable untouched', () => {
    expect(transportEnv('/usr/bin/gh', { UNRELATED: 'kept' }).UNRELATED).toBe('kept')
  })
})

describe('the security-trigger operation on the service', () => {
  it('evaluates through the mounted provider', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalGitGateway, {
      gitPath: execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(),
    })

    const result = ctx.diorGitGateway.securityTriggers({
      changedPaths: ['src/auth/login.ts'],
      diffText: '',
    })

    expect(result.triggered).toBe(true)
    expect(result.hits.map(hit => hit.trigger)).toEqual(['auth'])
    await ctx.fiber.dispose()
  })

  it('reports nothing triggered for a change touching no class', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalGitGateway)

    expect(ctx.diorGitGateway.securityTriggers({ changedPaths: ['README.md'], diffText: '' }))
      .toEqual({ hits: [], triggered: false })
    await ctx.fiber.dispose()
  })
})

describe('configured executables', () => {
  it('returns the canonical path of a real executable', () => {
    expect(validateConfiguredExecutable('/bin/sh', 'shell')).toBe('/bin/sh')
  })

  it('rejects a directory named as an executable', () => {
    expect(() => validateConfiguredExecutable('/usr/bin', 'Git')).toThrow(GatewayFailure)
  })

  it('rejects an executable that does not exist', () => {
    expect(() => validateConfiguredExecutable('/usr/bin/definitely-not-here', 'Git'))
      .toThrow(GatewayFailure)
  })
})

describe('bounded text fields reject embedded NUL bytes', () => {
  it('rejects a commit subject carrying a NUL byte', () => {
    expect(() => validateCommitRequest({
      worktreePath: '/tmp/w',
      runId: 'run-1',
      nodeId: 'implement',
      attemptId: 'attempt-1',
      commitType: 'feat',
      commitScope: null,
      subject: 'a\0b',
      bodyParagraphs: [],
      gates: [],
      expectedPaths: ['a.ts'],
      authorName: 'Dior',
      authorEmail: 'dior@example.invalid',
    }, config)).toThrow(GitGatewayInputError)
  })

  it('carries a push request signal through when one is supplied', () => {
    const controller = new AbortController()
    const request = validatePushRequest({
      worktreePath: '/tmp/w',
      nodeId: 'implement',
      remote: 'origin',
      branch: 'task',
      head: 'a'.repeat(40),
      signal: controller.signal,
    }, config)

    expect(request.signal).toBe(controller.signal)
  })
})

describe('the Git child environment', () => {
  it('tombstones the whole GIT_CONFIG family by prefix', () => {
    const env = safeGitEnv('/usr/bin/git', { GIT_CONFIG_PARAMETERS: 'injected', UNRELATED: 'kept' })

    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined()
    // Only the explicit allowlist reaches the child, so an unrelated ambient
    // variable is absent rather than forwarded.
    expect(env.UNRELATED).toBeUndefined()
    expect(env.GIT_TERMINAL_PROMPT).toBe('0')
  })

  it('tombstones the redirection family even with an empty ambient environment', () => {
    expect(safeGitEnv('/usr/bin/git', {}).GIT_DIR).toBeUndefined()
  })
})

describe('the declared test-command child environment', () => {
  it('drops Git redirection, config injection, and DIOR_ credential-shaped names while keeping PATH', () => {
    const env = safeTestEnv({
      GIT_CONFIG_PARAMETERS: 'injected',
      GIT_SSH_COMMAND: 'ssh -i /stolen/key',
      DIOR_CODEX_HOME: '/secret/codex-home',
      PATH: '/usr/bin:/bin',
      UNRELATED: 'kept',
    })

    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined()
    expect(env.GIT_SSH_COMMAND).toBeUndefined()
    expect(env.DIOR_CODEX_HOME).toBeUndefined()
    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.UNRELATED).toBe('kept')
  })

  it('drops credential-shaped names via the shared scrub pattern', () => {
    const env = safeTestEnv({ AWS_ACCESS_KEY_ID: 'AKIA...', DSH_SESSION_ID: 'abc', PATH: '/usr/bin' })

    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined()
    expect(env.DSH_SESSION_ID).toBeUndefined()
    expect(env.PATH).toBe('/usr/bin')
  })
})
