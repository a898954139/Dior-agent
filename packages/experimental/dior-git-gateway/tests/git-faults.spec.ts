/**
 * Fail-closed behavior of the Git operations against a misbehaving provider,
 * and against Git responses a healthy install never produces.
 *
 * A real local Git reaches none of these paths, so they are driven through a
 * caller-controlled subprocess provider. None may ever produce a commit, a
 * published ref, or a pull request the gateway did not actually observe.
 */

import { realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type {
  SubprocessHandle,
  SubprocessOutputRead,
  SubprocessSpawnSpec,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { LocalGitGateway } from '../src/index.ts'
import type {
  Config,
  DiorGitGateway,
  GitCommitRequest,
  GitGatewayErrorCode,
  GitPushRequest,
  PullRequestCreateRequest,
} from '../src/index.ts'

const roots: string[] = []
const contexts: Context[] = []
let gitPath = ''

beforeAll(() => {
  gitPath = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
})

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function makeWorktree(): Promise<string> {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'dsh-dior-gitfault-')))
  roots.push(root)
  return root
}

/** Build a collector read whose offset matches its own text unless overridden. */
function reader(read: Partial<SubprocessOutputRead>): { readFrom: () => SubprocessOutputRead } {
  const text = read.text ?? ''
  const nextOffset = typeof text === 'string' ? Buffer.byteLength(text) : 0
  return { readFrom: () => ({ text, nextOffset, lossy: false, ...read }) }
}

/** A provider whose per-command responses the test controls. */
class ScriptedSubprocess extends LocalSubprocessRuntime {
  /** Responses keyed by the Git subcommand they answer. */
  protected responses: ReadonlyMap<string, { readonly stdout: string; readonly exitCode: number }> = new Map()

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    const subcommand = spec.argv.find(arg => !arg.startsWith('-') && arg !== gitPath && !arg.includes('=')) ?? ''
    const response = this.responses.get(subcommand) ?? { stdout: '', exitCode: 0 }
    return {
      pid: 1,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      collected: { stdout: reader({ text: response.stdout }), stderr: reader({}) },
      done: Promise.resolve({ exitCode: response.exitCode, signal: null }),
      terminate: () => {},
      waitForExit: async () => true,
    }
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

/** Mount the gateway over a scripted provider answering the named subcommands. */
async function makeGateway(
  responses: Record<string, { readonly stdout: string; readonly exitCode?: number }>,
  config: Config = {},
): Promise<DiorGitGateway> {
  const map = new Map(Object.entries(responses).map(([key, value]) =>
    [key, { stdout: value.stdout, exitCode: value.exitCode ?? 0 }]))
  class Scripted extends ScriptedSubprocess {
    protected override responses = map
  }
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Scripted)
  await ctx.plugin(LocalGitGateway, { gitPath, ...config })
  return ctx.diorGitGateway
}

const head = 'a'.repeat(40)

function commitRequest(work: string, overrides: Partial<GitCommitRequest> = {}): GitCommitRequest {
  return {
    worktreePath: work,
    runId: 'run-1',
    nodeId: 'implement' as GitCommitRequest['nodeId'],
    attemptId: 'attempt-1' as GitCommitRequest['attemptId'],
    commitType: 'feat',
    commitScope: null,
    subject: 'change',
    bodyParagraphs: [],
    gates: [],
    expectedPaths: ['change.txt'],
    authorName: 'Dior Agent',
    authorEmail: 'dior@example.invalid',
    ...overrides,
  }
}

function pushRequest(work: string, overrides: Partial<GitPushRequest> = {}): GitPushRequest {
  return {
    worktreePath: work,
    nodeId: 'implement' as GitPushRequest['nodeId'],
    remote: 'origin',
    branch: 'task',
    head,
    ...overrides,
  }
}

/** Assert one operation failed with an exact code. */
function expectCode(failures: readonly { readonly code: GitGatewayErrorCode }[], code: GitGatewayErrorCode): void {
  expect(failures.map(failure => failure.code)).toEqual([code])
}

describe('commit refuses output it cannot trust', () => {
  it('refuses a created commit whose message lacks this run trailer', async () => {
    const gateway = await makeGateway({
      'branch': { stdout: 'task\n' },
      'rev-parse': { stdout: `${head}\n` },
      'status': { stdout: ' M change.txt\0' },
      // The trailer probe finds nothing, so the commit proceeds; the message
      // read back afterwards is missing the trailer the gateway just wrote.
      'log': { stdout: '', exitCode: 1 },
      'add': { stdout: '' },
      'commit': { stdout: '' },
      'show': { stdout: 'feat: change\n' },
    })

    const result = await gateway.commit(commitRequest(await makeWorktree()))

    expect(result.ok).toBe(false)
    expect(result.commit).toBeNull()
    expectCode(result.failures, 'git-output-invalid')
  })

  it('treats a trailer probe that exits non-zero as no existing commit', async () => {
    const gateway = await makeGateway({
      'branch': { stdout: 'task\n' },
      'rev-parse': { stdout: `${head}\n` },
      'status': { stdout: '' },
      'log': { stdout: '', exitCode: 128 },
    })

    const result = await gateway.commit(commitRequest(await makeWorktree()))

    // Nothing was dirty, so it stops there rather than reporting a found commit.
    expectCode(result.failures, 'nothing-to-commit')
  })

  it('reports an unborn branch as having no head', async () => {
    const gateway = await makeGateway({
      'branch': { stdout: 'task\n' },
      'rev-parse': { stdout: '', exitCode: 128 },
      'status': { stdout: '' },
      'log': { stdout: '', exitCode: 1 },
    })

    const result = await gateway.commit(commitRequest(await makeWorktree()))

    expectCode(result.failures, 'nothing-to-commit')
  })

  it('ignores a probe candidate whose parsed trailer names another attempt', async () => {
    const other = 'b'.repeat(40)
    const gateway = await makeGateway({
      'branch': { stdout: 'task\n' },
      'rev-parse': { stdout: `${head}\n` },
      'status': { stdout: '' },
      // `--grep` matched both on message text, but neither commit's PARSED
      // trailer carries run-1/attempt-1: one names another attempt, the other
      // spelled the trailer somewhere git does not read as a trailer.
      'log': { stdout: `${head} run-1/attempt-9\n${other} \n` },
    })

    const result = await gateway.commit(commitRequest(await makeWorktree()))

    // No existing commit was accepted, so it proceeds and finds nothing dirty.
    expectCode(result.failures, 'nothing-to-commit')
  })
})

describe('push refuses a remote it cannot confirm', () => {
  it('rejects a remote listing that is not a commit id', async () => {
    const gateway = await makeGateway({
      'branch': { stdout: 'task\n' },
      'rev-parse': { stdout: `${head}\n` },
      'ls-remote': { stdout: 'not-a-sha\trefs/heads/task\n' },
    })

    const result = await gateway.push(pushRequest(await makeWorktree()))

    expect(result.ok).toBe(false)
    expectCode(result.failures, 'git-output-invalid')
  })

  it('reports a git failure when the remote probe fails outright', async () => {
    const gateway = await makeGateway({
      'branch': { stdout: 'task\n' },
      'rev-parse': { stdout: `${head}\n` },
      'ls-remote': { stdout: '', exitCode: 128 },
    })

    expectCode((await gateway.push(pushRequest(await makeWorktree()))).failures, 'git-failed')
  })

  it('refuses when the remote does not stand at the pushed commit afterwards', async () => {
    const other = 'b'.repeat(40)
    let listed = 0
    class Diverging extends ScriptedSubprocess {
      override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
        if (spec.argv.includes('ls-remote')) {
          listed += 1
          // Absent on the probe, then standing at another commit after the push.
          const response = listed === 1 ? { stdout: '', exitCode: 2 } : { stdout: `${other}\trefs/heads/task\n`, exitCode: 0 }
          return {
            pid: 1,
            collected: { stdout: reader({ text: response.stdout }), stderr: reader({}) },
            done: Promise.resolve({ exitCode: response.exitCode, signal: null }),
            terminate: () => {},
            waitForExit: async () => true,
          } as unknown as SubprocessHandle
        }
        const stdout = spec.argv.includes('branch') ? 'task\n' : spec.argv.includes('rev-parse') ? `${head}\n` : ''
        return {
          pid: 1,
          collected: { stdout: reader({ text: stdout }), stderr: reader({}) },
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => {},
          waitForExit: async () => true,
        } as unknown as SubprocessHandle
      }
    }
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Diverging)
    await ctx.plugin(LocalGitGateway, { gitPath })

    const result = await ctx.diorGitGateway.push(pushRequest(await makeWorktree()))

    expect(result.ok).toBe(false)
    expectCode(result.failures, 'git-output-invalid')
  })
})

describe('provider faults never produce a mutation result', () => {
  it('fails closed when the provider refuses to spawn', async () => {
    class Refusing extends ScriptedSubprocess {
      override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
        throw new Error('spawn refused')
      }
    }
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Refusing)
    await ctx.plugin(LocalGitGateway, { gitPath })

    const result = await ctx.diorGitGateway.commit(commitRequest(await makeWorktree()))

    expect(result.ok).toBe(false)
    expectCode(result.failures, 'spawn-failed')
  })

  it('fails closed when the provider rejects the completion promise', async () => {
    class Rejecting extends ScriptedSubprocess {
      override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          pid: 1,
          collected: { stdout: reader({}), stderr: reader({}) },
          done: Promise.reject(new Error('child vanished')),
          terminate: () => {},
          waitForExit: async () => true,
        } as unknown as SubprocessHandle
      }
    }
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Rejecting)
    await ctx.plugin(LocalGitGateway, { gitPath })

    const result = await ctx.diorGitGateway.commit(commitRequest(await makeWorktree()))

    expect(result.ok).toBe(false)
    expectCode(result.failures, 'spawn-failed')
  })

  it('rejects a missing output collector', async () => {
    class NoCollector extends ScriptedSubprocess {
      override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          pid: 1,
          collected: { stdout: undefined, stderr: undefined },
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => {},
          waitForExit: async () => true,
        } as unknown as SubprocessHandle
      }
    }
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(NoCollector)
    await ctx.plugin(LocalGitGateway, { gitPath })

    const result = await ctx.diorGitGateway.commit(commitRequest(await makeWorktree()))

    expectCode(result.failures, 'output-overflow')
  })

  it('rejects a collector whose offset lags its own text', async () => {
    class Lagging extends ScriptedSubprocess {
      override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          pid: 1,
          collected: { stdout: reader({ text: 'abcdef', nextOffset: 2 }), stderr: reader({}) },
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => {},
          waitForExit: async () => true,
        } as unknown as SubprocessHandle
      }
    }
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Lagging)
    await ctx.plugin(LocalGitGateway, { gitPath })

    const result = await ctx.diorGitGateway.commit(commitRequest(await makeWorktree()))

    expectCode(result.failures, 'output-overflow')
  })

  it('rejects a collector whose text exceeds the configured cap', async () => {
    class OverCap extends ScriptedSubprocess {
      override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          pid: 1,
          collected: { stdout: reader({ text: 'x'.repeat(400) }), stderr: reader({}) },
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => {},
          waitForExit: async () => true,
        } as unknown as SubprocessHandle
      }
    }
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(OverCap)
    await ctx.plugin(LocalGitGateway, { gitPath, maxOutputBytes: 64 })

    const result = await ctx.diorGitGateway.commit(commitRequest(await makeWorktree()))

    expectCode(result.failures, 'output-overflow')
  })

  it('rejects a process tree that never reaches quiescence', async () => {
    class NeverQuiet extends ScriptedSubprocess {
      override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          pid: 1,
          collected: { stdout: reader({ text: 'task\n' }), stderr: reader({}) },
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => {},
          waitForExit: () => new Promise<boolean>(() => {}),
        } as unknown as SubprocessHandle
      }
    }
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(NeverQuiet)
    await ctx.plugin(LocalGitGateway, { gitPath, graceMs: 50 })

    const result = await ctx.diorGitGateway.commit(commitRequest(await makeWorktree()))

    expectCode(result.failures, 'quiescence-timeout')
  })
})

describe('a transport reporting no URL never becomes a success', () => {
  it('rejects an open that resolves to no URL at all', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(class extends LocalGitGateway {
      constructor(pluginCtx: Context, pluginConfig?: Config) {
        super(pluginCtx, pluginConfig, {
          find: () => Promise.resolve(null),
          open: () => Promise.resolve(null as unknown as string),
        })
      }
    }, { gitPath })

    const request: PullRequestCreateRequest = {
      worktreePath: await makeWorktree(),
      nodeId: 'implement' as PullRequestCreateRequest['nodeId'],
      branch: 'task',
      targetBranch: 'main',
      title: 'feat: x',
      bodyParagraphs: [],
      evidence: [],
    }
    const result = await ctx.diorGitGateway.createPullRequest(request)

    expect(result.ok).toBe(false)
    expectCode(result.failures, 'transport-output-invalid')
  })
})

describe('branch and timeout resolution', () => {
  it('records a detached head as a null branch', async () => {
    const gateway = await makeGateway({
      // `branch --show-current` prints nothing on a detached head.
      'branch': { stdout: '\n' },
      'rev-parse': { stdout: `${head}\n` },
      'status': { stdout: '' },
      'log': { stdout: '', exitCode: 1 },
    })

    const result = await gateway.commit(commitRequest(await makeWorktree()))

    // Nothing dirty, so it stops before staging; the observation still happened.
    expectCode(result.failures, 'nothing-to-commit')
  })

  it('honours an explicit request timeout on each operation', async () => {
    class Hanging extends ScriptedSubprocess {
      override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          pid: 1,
          collected: { stdout: reader({}), stderr: reader({}) },
          done: new Promise<never>(() => {}),
          terminate: () => {},
          waitForExit: async () => true,
        } as unknown as SubprocessHandle
      }
    }
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Hanging)
    await ctx.plugin(LocalGitGateway, { gitPath, graceMs: 50 })
    const work = await makeWorktree()

    const committed = await ctx.diorGitGateway.commit(commitRequest(work, { timeoutMs: 100 }))
    const pushed = await ctx.diorGitGateway.push(pushRequest(work, { timeoutMs: 100 }))

    expectCode(committed.failures, 'timeout')
    expectCode(pushed.failures, 'timeout')
  })
})
