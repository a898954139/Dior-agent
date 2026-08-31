import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execPath } from 'node:process'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { LocalGitGateway, TEST_CLAIM_CONTRADICTION, TEST_COMMAND_FAILED, TEST_OUTPUT_TRUNCATED } from '../src/index.ts'
import type { Config, DiorGitGateway, VerifyTestsRequest } from '../src/index.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** A real temp directory standing in for one attempt worktree. */
async function makeWorktree(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dior-gateway-'))
  roots.push(root)
  return root
}

/** Mount the local gateway over the real local subprocess runtime. */
async function makeGateway(config: Config = {}): Promise<DiorGitGateway> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalGitGateway, config)
  return ctx.diorGitGateway
}

/** Build a verify request against a real worktree, defaulting every identity field. */
function request(worktreePath: string, overrides: Partial<VerifyTestsRequest> = {}): VerifyTestsRequest {
  return {
    worktreePath,
    repoIdentity: '/repo/.git',
    branch: 'dior/task/run-1/attempt-1',
    head: '0'.repeat(40),
    command: [execPath, '-e', 'process.exit(0)'],
    attemptId: 'attempt-1',
    claim: { passed: true },
    ...overrides,
  }
}

describe('verifyTests derives the result independently', () => {
  it('passes when the command exits zero and the claim agrees', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway()

    const result = await gateway.verifyTests(request(worktree))

    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    expect(result.receipt?.kind).toBe('test')
    expect(result.receipt?.outcome).toEqual({ passed: true, failureCodes: [] })
    expect(result.receipt?.producingAttemptId).toBe('attempt-1')
    expect(result.receipt?.target).toEqual({
      worktreePath: worktree,
      repoIdentity: '/repo/.git',
      branch: 'dior/task/run-1/attempt-1',
      head: '0'.repeat(40),
    })
    expect(result.observation?.exitCode).toBe(0)
    expect(result.observation?.signal).toBeNull()
  })

  it('records a detached head as a null branch', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway()

    const result = await gateway.verifyTests(request(worktree, { branch: null }))

    expect(result.ok).toBe(true)
    expect(result.receipt?.target.branch).toBeNull()
  })

  it('fails when the command exits non-zero and the node agreed it failed', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway()

    const result = await gateway.verifyTests(request(worktree, {
      command: [execPath, '-e', 'process.exit(3)'],
      claim: { passed: false },
    }))

    expect(result.ok).toBe(false)
    expect(result.receipt?.outcome.passed).toBe(false)
    expect(result.receipt?.outcome.failureCodes).toEqual([TEST_COMMAND_FAILED])
    expect(result.observation?.exitCode).toBe(3)
  })

  it('captures command output from the worktree it ran in, redacted', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway()

    const result = await gateway.verifyTests(request(worktree, {
      command: [execPath, '-e', 'process.stdout.write(process.cwd()); console.error("diag")'],
    }))

    // The observed cwd is an absolute path, so redaction replaces it before
    // the observation leaves this gateway; only the non-path diagnostic survives.
    expect(result.observation?.stdout).toBe('[path]')
    expect(result.observation?.stderr).toContain('diag')
    expect(result.observation?.truncated).toBe(false)
  })

  it('redacts a credential-shaped string from captured test output', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway()

    const result = await gateway.verifyTests(request(worktree, {
      command: [execPath, '-e', 'process.stdout.write("API_TOKEN=abc123SECRET"); process.exit(1)'],
      claim: { passed: false },
    }))

    expect(result.observation?.stdout).toBe('[redacted-credential]')
    expect(result.observation?.stdout).not.toContain('abc123SECRET')
  })

  it('spawns the declared command with a scrubbed environment, not the raw inherited one', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway()
    process.env.GIT_CONFIG_PARAMETERS = "'core.hooksPath=/tmp/evil'"
    process.env.GIT_SSH_COMMAND = 'ssh -i /stolen/key'
    process.env.DIOR_CODEX_HOME = '/secret/codex-home'
    try {
      const result = await gateway.verifyTests(request(worktree, {
        command: [execPath, '-e', 'process.stdout.write(JSON.stringify(process.env))'],
      }))

      const spawnedEnv = JSON.parse(result.observation?.stdout ?? '{}') as Record<string, string | undefined>
      expect(spawnedEnv.GIT_CONFIG_PARAMETERS).toBeUndefined()
      expect(spawnedEnv.GIT_SSH_COMMAND).toBeUndefined()
      expect(spawnedEnv.DIOR_CODEX_HOME).toBeUndefined()
      expect(spawnedEnv.PATH).toBeTruthy()
    } finally {
      delete process.env.GIT_CONFIG_PARAMETERS
      delete process.env.GIT_SSH_COMMAND
      delete process.env.DIOR_CODEX_HOME
    }
  })
})

describe('a claim contradicting the derived result always fails closed', () => {
  it('rejects a claimed pass that the independent re-run failed', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway()

    const result = await gateway.verifyTests(request(worktree, {
      command: [execPath, '-e', 'process.exit(1)'],
      claim: { passed: true },
    }))

    expect(result.ok).toBe(false)
    expect(result.receipt?.outcome.passed).toBe(false)
    expect(result.receipt?.outcome.failureCodes).toEqual([TEST_COMMAND_FAILED, TEST_CLAIM_CONTRADICTION])
    expect(result.failures.map(failure => failure.code)).toEqual(['verification-failed', 'verification-failed'])
  })

  it('rejects a claimed failure that the independent re-run passed', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway()

    const result = await gateway.verifyTests(request(worktree, {
      command: [execPath, '-e', 'process.exit(0)'],
      claim: { passed: false },
    }))

    expect(result.ok).toBe(false)
    // The command itself passed, so the only recorded reason is the disagreement.
    expect(result.receipt?.outcome.passed).toBe(false)
    expect(result.receipt?.outcome.failureCodes).toEqual([TEST_CLAIM_CONTRADICTION])
    expect(result.observation?.exitCode).toBe(0)
  })
})

describe('bounded execution', () => {
  it('kills a command that exceeds the request timeout and never passes it', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway({ graceMs: 1_000 })

    const result = await gateway.verifyTests(request(worktree, {
      command: [execPath, '-e', 'setTimeout(() => process.exit(0), 60_000)'],
      timeoutMs: 250,
    }))

    expect(result.ok).toBe(false)
    expect(result.receipt).toBeNull()
    expect(result.failures.map(failure => failure.code)).toEqual(['timeout'])
  })

  it('records truncation when output exceeds the configured byte cap', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway({ maxOutputBytes: 128 })

    const result = await gateway.verifyTests(request(worktree, {
      command: [execPath, '-e', 'process.stdout.write("x".repeat(64 * 1024)); process.exit(1)'],
      claim: { passed: false },
    }))

    expect(result.observation?.truncated).toBe(true)
    expect(Buffer.byteLength(result.observation?.stdout ?? '', 'utf8')).toBeLessThanOrEqual(128)
    expect(result.receipt?.outcome.failureCodes).toContain(TEST_OUTPUT_TRUNCATED)
  })

  it('never passes a command that died from a signal', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway()

    const result = await gateway.verifyTests(request(worktree, {
      command: [execPath, '-e', 'process.kill(process.pid, "SIGKILL")'],
      claim: { passed: false },
    }))

    expect(result.receipt?.outcome.passed).toBe(false)
    expect(result.observation?.signal).toBe('SIGKILL')
    expect(result.observation?.exitCode).toBeNull()
  })

  it('honours caller cancellation', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway({ graceMs: 1_000 })
    const controller = new AbortController()
    setTimeout(() => { controller.abort() }, 100)

    const result = await gateway.verifyTests(request(worktree, {
      command: [execPath, '-e', 'setTimeout(() => process.exit(0), 60_000)'],
      signal: controller.signal,
    }))

    expect(result.ok).toBe(false)
    expect(result.receipt).toBeNull()
    expect(result.failures.map(failure => failure.code)).toEqual(['cancelled'])
  })

  it('refuses a request whose signal is already aborted', async () => {
    const worktree = await makeWorktree()
    const gateway = await makeGateway()

    const result = await gateway.verifyTests(request(worktree, { signal: AbortSignal.abort() }))

    expect(result.ok).toBe(false)
    expect(result.receipt).toBeNull()
    expect(result.failures.map(failure => failure.code)).toEqual(['cancelled'])
  })

  it('refuses every request once disposed', async () => {
    const worktree = await makeWorktree()
    const ctx = new Context()
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalGitGateway)
    const gateway = ctx.diorGitGateway
    await ctx.fiber.dispose()

    const result = await gateway.verifyTests(request(worktree))

    expect(result.ok).toBe(false)
    expect(result.receipt).toBeNull()
    expect(result.failures.map(failure => failure.code)).toEqual(['cancelled'])
  })
})
