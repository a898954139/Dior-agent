import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execPath } from 'node:process'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  GitGatewayInputError,
  LocalGitGateway,
  MAX_IDENTITY_LENGTH,
  MAX_TIMER_DELAY_MS,
  exactAbsolutePath,
  resolveConfig,
  validateCommand,
  validateExecutable,
  validateVerifyTestsRequest,
} from '../src/index.ts'
import type { DiorGitGateway, GitGatewayErrorCode, VerifyTestsRequest } from '../src/index.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dior-gateway-val-'))
  roots.push(root)
  return root
}

async function makeGateway(): Promise<DiorGitGateway> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalGitGateway)
  return ctx.diorGitGateway
}

function baseRequest(worktreePath: string): VerifyTestsRequest {
  return {
    worktreePath,
    repoIdentity: '/repo/.git',
    branch: null,
    head: '0'.repeat(40),
    command: [execPath, '-e', 'process.exit(0)'],
    attemptId: 'attempt-1',
    claim: { passed: true },
  }
}

/** Run one rejected request through the service and return its single failure code. */
async function rejectionCode(overrides: Record<string, unknown>): Promise<GitGatewayErrorCode> {
  const worktree = await makeRoot()
  const gateway = await makeGateway()
  const result = await gateway.verifyTests({ ...baseRequest(worktree), ...overrides })
  expect(result.ok).toBe(false)
  expect(result.receipt).toBeNull()
  expect(result.observation).toBeNull()
  expect(result.failures).toHaveLength(1)
  return result.failures[0]!.code
}

describe('the service rejects invalid input before any subprocess work', () => {
  it('rejects a relative worktree path', async () => {
    expect(await rejectionCode({ worktreePath: 'relative/path' })).toBe('path-not-absolute')
  })

  it('rejects a worktree path containing ".."', async () => {
    expect(await rejectionCode({ worktreePath: '/repo/../etc' })).toBe('path-traversal')
  })

  it('rejects an empty command', async () => {
    expect(await rejectionCode({ command: [] })).toBe('invalid-input')
  })

  it('rejects a command whose executable does not exist', async () => {
    expect(await rejectionCode({ command: ['/nonexistent/dsh-dior-missing-binary'] })).toBe('command-not-executable')
  })

  it('rejects a command naming a directory', async () => {
    const directory = await makeRoot()
    expect(await rejectionCode({ command: [directory] })).toBe('command-not-executable')
  })

  it('rejects a non-executable regular file', async () => {
    const root = await makeRoot()
    const script = join(root, 'not-executable.sh')
    await writeFile(script, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
    expect(await rejectionCode({ command: [script] })).toBe('command-not-executable')
  })

  it('rejects a shell string passed where argv is required', async () => {
    expect(await rejectionCode({ command: `${execPath} -e "process.exit(0)"` })).toBe('invalid-input')
  })

  it('rejects an unrecognized request field', async () => {
    expect(await rejectionCode({ shell: true })).toBe('invalid-input')
  })

  it('rejects a non-boolean claim', async () => {
    expect(await rejectionCode({ claim: { passed: 'yes' } })).toBe('invalid-input')
  })

  it('rejects a non-object request', async () => {
    const gateway = await makeGateway()
    const result = await gateway.verifyTests(null as unknown as VerifyTestsRequest)
    expect(result.failures[0]?.code).toBe('invalid-input')
  })
})

describe('validateCommand bounds argv', () => {
  const config = resolveConfig({})

  it('rejects more arguments than the configured cap', () => {
    const argv = [execPath, ...Array.from({ length: config.maxCommandArgs }, () => '-e')]
    expect(() => validateCommand(argv, config)).toThrow(GitGatewayInputError)
  })

  it('rejects argv exceeding the configured byte cap', () => {
    expect(() => validateCommand([execPath, 'x'.repeat(config.maxCommandBytes + 1)], config))
      .toThrow(/byte limit/)
  })

  it('rejects a non-string argument', () => {
    expect(() => validateCommand([execPath, 7], config)).toThrow(/must be a string, got number/)
  })

  it('rejects a NUL byte in an argument', () => {
    expect(() => validateCommand([execPath, 'a\0b'], config)).toThrow(/NUL byte/)
  })

  it('accepts a real absolute executable with plain arguments', () => {
    expect(validateCommand([execPath, '--version'], config)).toEqual([execPath, '--version'])
  })
})

describe('exactAbsolutePath and validateExecutable fail closed', () => {
  it('rejects a non-string path', () => {
    expect(() => exactAbsolutePath(7, 'field')).toThrow(/non-empty exact absolute path/)
  })

  it('rejects an untrimmed path', () => {
    expect(() => exactAbsolutePath(' /repo ', 'field')).toThrow(/non-empty exact absolute path/)
  })

  it('rejects a NUL byte', () => {
    expect(() => exactAbsolutePath('/repo\0/x', 'field')).toThrow(/NUL byte/)
  })

  it('rejects an unnormalized path', () => {
    expect(() => exactAbsolutePath('/repo/./x', 'field')).toThrow(/must be normalized/)
  })

  it('accepts a canonical absolute path', () => {
    expect(exactAbsolutePath('/repo/x', 'field')).toBe('/repo/x')
  })

  it('accepts the real Node executable', () => {
    expect(() => { validateExecutable(execPath) }).not.toThrow()
  })
})

describe('resolveConfig applies only explicit defaults', () => {
  it('defaults every limit', () => {
    const config = resolveConfig(undefined)
    expect(config.maxOutputBytes).toBe(DEFAULT_MAX_OUTPUT_BYTES)
    expect(config.timeoutMs).toBe(DEFAULT_TIMEOUT_MS)
  })

  it('rejects an unrecognized config field', () => {
    expect(() => resolveConfig({ shell: true } as never)).toThrow(/not a recognized field/)
  })

  it('rejects a non-object config', () => {
    expect(() => resolveConfig(['x'] as never)).toThrow(/must be an object, got array/)
  })

  it('rejects a non-positive limit', () => {
    expect(() => resolveConfig({ maxOutputBytes: 0 })).toThrow(/positive safe integer/)
  })

  it('rejects a timeout beyond the maximum timer delay', () => {
    expect(() => resolveConfig({ timeoutMs: MAX_TIMER_DELAY_MS + 1 })).toThrow(/timeoutMs must be no greater/)
  })

  it('rejects a grace beyond the maximum timer delay', () => {
    expect(() => resolveConfig({ graceMs: MAX_TIMER_DELAY_MS + 1 })).toThrow(/graceMs must be no greater/)
  })
})

describe('validateVerifyTestsRequest normalizes identities', () => {
  const config = resolveConfig({})

  it('rejects an over-long identity', async () => {
    const worktree = await makeRoot()
    expect(() => validateVerifyTestsRequest(
      { ...baseRequest(worktree), attemptId: 'a'.repeat(MAX_IDENTITY_LENGTH + 1) },
      config,
    )).toThrow(/no longer than/)
  })

  it('rejects an empty identity', async () => {
    const worktree = await makeRoot()
    expect(() => validateVerifyTestsRequest({ ...baseRequest(worktree), attemptId: '' }, config))
      .toThrow(/non-empty trimmed string/)
  })

  it('rejects a non-string branch', async () => {
    const worktree = await makeRoot()
    expect(() => validateVerifyTestsRequest({ ...baseRequest(worktree), branch: 7 }, config))
      .toThrow(/must be a string or null/)
  })

  it('rejects a NUL byte in an identity', async () => {
    const worktree = await makeRoot()
    expect(() => validateVerifyTestsRequest({ ...baseRequest(worktree), head: 'a\0b' }, config))
      .toThrow(/NUL byte/)
  })

  it('rejects a non-AbortSignal signal', async () => {
    const worktree = await makeRoot()
    expect(() => validateVerifyTestsRequest({ ...baseRequest(worktree), signal: {} }, config))
      .toThrow(/must be an AbortSignal/)
  })

  it('rejects a request timeout beyond the maximum timer delay', async () => {
    const worktree = await makeRoot()
    expect(() => validateVerifyTestsRequest(
      { ...baseRequest(worktree), timeoutMs: MAX_TIMER_DELAY_MS + 1 },
      config,
    )).toThrow(/timeoutMs must be no greater/)
  })

  it('defaults the request timeout to the configured value', async () => {
    const worktree = await makeRoot()
    const validated = validateVerifyTestsRequest(baseRequest(worktree), config)
    expect(validated.timeoutMs).toBe(config.timeoutMs)
  })

  it('retains a caller signal on the detached request', async () => {
    const worktree = await makeRoot()
    const controller = new AbortController()
    const validated = validateVerifyTestsRequest({ ...baseRequest(worktree), signal: controller.signal }, config)
    expect(validated.signal).toBe(controller.signal)
  })
})
