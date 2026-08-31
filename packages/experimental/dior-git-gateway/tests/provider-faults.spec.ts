/**
 * Fail-closed behavior against a subprocess provider that misbehaves.
 *
 * The real-command suite proves the operations; this suite drives the paths a
 * healthy local runtime never reaches — a spawn that throws, a completion that
 * rejects, a missing or nonconforming output collector, and a process tree
 * that never quiesces. None of these may ever produce a passing receipt.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execPath } from 'node:process'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type {
  SubprocessHandle,
  SubprocessOutputRead,
  SubprocessSpawnSpec,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { LocalGitGateway } from '../src/index.ts'
import type { Config, DiorGitGateway, GitGatewayErrorCode, VerifyTestsRequest } from '../src/index.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function makeWorktree(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dior-gateway-fault-'))
  roots.push(root)
  return root
}

function request(worktreePath: string, overrides: Partial<VerifyTestsRequest> = {}): VerifyTestsRequest {
  return {
    worktreePath,
    repoIdentity: '/repo/.git',
    branch: null,
    head: '0'.repeat(40),
    command: [execPath, '-e', 'process.exit(0)'],
    attemptId: 'attempt-1',
    claim: { passed: true },
    ...overrides,
  }
}

/** Mount the gateway over a caller-supplied subprocess provider. */
async function makeGateway(
  provider: typeof LocalSubprocessRuntime,
  config: Config = {},
): Promise<DiorGitGateway> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(provider)
  await ctx.plugin(LocalGitGateway, config)
  return ctx.diorGitGateway
}

/**
 * Build a collector read. `nextOffset` defaults to the text's byte length so a
 * fault under test is the only thing the gateway's bounds check can see.
 */
function reader(read: Partial<SubprocessOutputRead>): { readFrom: () => SubprocessOutputRead } {
  const text = read.text ?? ''
  const nextOffset = typeof text === 'string' ? Buffer.byteLength(text) : 0
  return { readFrom: () => ({ text, nextOffset, lossy: false, ...read }) }
}

/** A provider whose handles are fully caller-controlled. */
class FakeSubprocess extends LocalSubprocessRuntime {
  /** Build the handle each spawn returns; overridden per fault. */
  protected handle(_spec: SubprocessSpawnSpec): SubprocessHandle {
    return {
      pid: 1,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      collected: { stdout: reader({}), stderr: reader({}) },
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: () => {},
      waitForExit: async () => true,
    }
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    return this.handle(spec)
  }

  override async spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return {
      pid: 1,
      output: new PassThrough(),
      done: Promise.resolve({ exitCode: 0, signal: null }),
      write: async () => {},
      inspectForeground: async () => undefined,
      signalForeground: async () => 1,
      terminate: async () => {},
    }
  }
}

/** Assert a fully failed verification carrying no receipt. */
async function expectFailure(gateway: DiorGitGateway, worktree: string, code: GitGatewayErrorCode): Promise<void> {
  const result = await gateway.verifyTests(request(worktree))
  expect(result.ok).toBe(false)
  expect(result.receipt).toBeNull()
  expect(result.failures.map(failure => failure.code)).toContain(code)
}

describe('subprocess provider faults never yield a receipt', () => {
  it('fails closed when the provider refuses to spawn', async () => {
    class Refusing extends FakeSubprocess {
      override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
        throw new Error('spawn refused')
      }
    }

    await expectFailure(await makeGateway(Refusing), await makeWorktree(), 'spawn-failed')
  })

  it('fails closed when the provider rejects the completion promise', async () => {
    class Rejecting extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return { ...super.handle(spec), done: Promise.reject(new Error('child vanished')) }
      }
    }

    await expectFailure(await makeGateway(Rejecting), await makeWorktree(), 'spawn-failed')
  })

  it('classifies a provider AbortError as cancellation', async () => {
    class Aborting extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        const error = new Error('aborted')
        error.name = 'AbortError'
        return { ...super.handle(spec), done: Promise.reject(error) }
      }
    }

    await expectFailure(await makeGateway(Aborting), await makeWorktree(), 'cancelled')
  })

  it('fails closed on a non-Error rejection', async () => {
    class Throwing extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- non-Error rejection is the case under test
        return { ...super.handle(spec), done: Promise.reject('bare string') }
      }
    }

    await expectFailure(await makeGateway(Throwing), await makeWorktree(), 'spawn-failed')
  })

  it('rejects a missing output collector', async () => {
    class NoCollector extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          ...super.handle(spec),
          collected: { stdout: undefined, stderr: undefined },
        } as unknown as SubprocessHandle
      }
    }

    await expectFailure(await makeGateway(NoCollector), await makeWorktree(), 'output-overflow')
  })

  it('rejects a spilled, non-string, or over-cap collector read', async () => {
    const faults: Partial<SubprocessOutputRead>[] = [
      { spillPath: '/tmp/spill' },
      { text: 7 as unknown as string },
      { text: 'x'.repeat(200), nextOffset: 200 },
      { text: 'abc', nextOffset: -1 },
      { text: 'abc', nextOffset: 1.5 },
      { text: 'abc', nextOffset: 1 },
    ]
    for (const fault of faults) {
      class Faulty extends FakeSubprocess {
        protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
          return { ...super.handle(spec), collected: { stdout: reader(fault), stderr: reader({}) } }
        }
      }

      await expectFailure(await makeGateway(Faulty, { maxOutputBytes: 128 }), await makeWorktree(), 'output-overflow')
    }
  })

  it('reports a lossy read as truncation without failing a passing run', async () => {
    class Lossy extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          ...super.handle(spec),
          collected: { stdout: reader({ text: 'tail', lossy: true }), stderr: reader({}) },
        }
      }
    }

    const gateway = await makeGateway(Lossy)
    const result = await gateway.verifyTests(request(await makeWorktree()))

    // Truncation describes the captured output, not the verdict. A receipt
    // that passes may carry no failure codes, so recording truncation there
    // would make `parseVerificationReceipt` reject an otherwise valid pass.
    expect(result.observation?.truncated).toBe(true)
    expect(result.ok).toBe(true)
    expect(result.receipt?.outcome).toEqual({ passed: true, failureCodes: [] })
  })

  it('fails closed when the process tree never quiesces', async () => {
    class NeverQuiesces extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          ...super.handle(spec),
          terminate: () => { throw new Error('terminate refused') },
          waitForExit: () => new Promise<boolean>(() => {}),
        }
      }
    }

    await expectFailure(await makeGateway(NeverQuiesces, { graceMs: 50 }), await makeWorktree(), 'quiescence-timeout')
  })
})
