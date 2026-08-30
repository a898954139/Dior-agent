/**
 * Fail-closed behavior against a Git or subprocess provider that misbehaves.
 *
 * The real-repository suite proves the operations; this suite drives the paths
 * a healthy local Git never reaches — a spawn that throws, a collector that
 * reports loss or an over-cap read, output that is malformed or names an
 * unexpected identity, and a process tree that never quiesces.
 */

import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { execFile as execFileCallback, execFileSync } from 'node:child_process'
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
import { LocalWorktreeManager } from '../src/index.ts'
import type { DiorWorktreeManager } from '../src/index.ts'
import { DiorWorktreeRunId } from '../src/types.ts'
import type { WorktreeCreateRequest, WorktreeManagerErrorCode } from '../src/types.ts'

const execFile = promisify(execFileCallback)
const GIT_PATH = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFile('git', args, { cwd, encoding: 'utf8' })
  return result.stdout.trim()
}

interface Fixture {
  readonly repositoryPath: string
  readonly repoIdentity: string
  readonly worktreeRoot: string
}

async function makeFixture(): Promise<Fixture> {
  const enclosing = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dior-fault-')))
  roots.push(enclosing)
  const repositoryPath = join(enclosing, 'repo')
  await mkdir(repositoryPath)
  await git(repositoryPath, 'init', '--quiet', '--initial-branch', 'main')
  await git(repositoryPath, 'config', 'user.email', 'dior@example.invalid')
  await git(repositoryPath, 'config', 'user.name', 'Dior test')
  await writeFile(join(repositoryPath, 'tracked.txt'), 'tracked\n')
  await git(repositoryPath, 'add', '--', 'tracked.txt')
  await git(repositoryPath, 'commit', '--quiet', '-m', 'fixture')
  const repoIdentity = await realpath(resolve(repositoryPath, await git(repositoryPath, 'rev-parse', '--git-common-dir')))
  return { repositoryPath, repoIdentity, worktreeRoot: join(enclosing, 'worktrees') }
}

function createRequest(fixture: Fixture, attemptOrdinal = 1): WorktreeCreateRequest {
  return {
    repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
    baseRef: 'main',
    runId: DiorWorktreeRunId('run-alpha'),
    attemptOrdinal,
  }
}

/** Mount the manager over a caller-supplied subprocess provider. */
async function makeManager(
  fixture: Fixture,
  provider: typeof LocalSubprocessRuntime,
  overrides: Record<string, unknown> = {},
): Promise<DiorWorktreeManager> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(provider)
  await ctx.plugin(LocalWorktreeManager, {
    gitPath: GIT_PATH,
    worktreeRoot: fixture.worktreeRoot,
    ...overrides,
  })
  return ctx.diorWorktreeManager
}

function expectFailure(
  result: { ok: boolean; failures: readonly { code: WorktreeManagerErrorCode }[] },
  code: WorktreeManagerErrorCode,
): void {
  expect(result.ok).toBe(false)
  expect(result.failures.map(failure => failure.code)).toContain(code)
}

/**
 * Build a collector read. `nextOffset` defaults to the text's byte length so a
 * fault under test is the only thing the manager's bounds check can see.
 */
function reader(read: Partial<SubprocessOutputRead>): { readFrom: () => SubprocessOutputRead } {
  const text = read.text ?? ''
  const nextOffset = typeof text === 'string' ? Buffer.byteLength(text) : 0
  return { readFrom: () => ({ text, nextOffset, lossy: false, ...read } as SubprocessOutputRead) }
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
    } as SubprocessHandle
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
    } as SubprocessTerminalHandle
  }
}

describe('subprocess provider faults', () => {
  it('fails closed when the provider refuses to spawn', async () => {
    const fixture = await makeFixture()
    class Refusing extends FakeSubprocess {
      override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
        throw new Error('spawn refused')
      }
    }

    expectFailure(await (await makeManager(fixture, Refusing)).create(createRequest(fixture)), 'git-spawn-failed')
  })

  it('fails closed when the provider rejects the completion promise', async () => {
    const fixture = await makeFixture()
    class Rejecting extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return { ...super.handle(spec), done: Promise.reject(new Error('child vanished')) } as SubprocessHandle
      }
    }

    expectFailure(await (await makeManager(fixture, Rejecting)).create(createRequest(fixture)), 'git-spawn-failed')
  })

  it('classifies a provider AbortError as cancellation', async () => {
    const fixture = await makeFixture()
    class Aborting extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        const error = new Error('aborted')
        error.name = 'AbortError'
        return { ...super.handle(spec), done: Promise.reject(error) } as SubprocessHandle
      }
    }

    expectFailure(await (await makeManager(fixture, Aborting)).create(createRequest(fixture)), 'cancelled')
  })

  it('rejects a missing output collector', async () => {
    const fixture = await makeFixture()
    class NoCollector extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          ...super.handle(spec),
          collected: { stdout: undefined, stderr: undefined },
        } as unknown as SubprocessHandle
      }
    }

    expectFailure(await (await makeManager(fixture, NoCollector)).create(createRequest(fixture)), 'git-output-invalid')
  })

  it('rejects a lossy, spilled, or non-string collector read', async () => {
    const fixture = await makeFixture()
    const faults: Partial<SubprocessOutputRead>[] = [
      { lossy: true },
      { spillPath: '/tmp/spill' } as Partial<SubprocessOutputRead>,
      { text: 42 as unknown as string },
    ]

    for (const fault of faults) {
      class Faulty extends FakeSubprocess {
        protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
          return { ...super.handle(spec), collected: { stdout: reader(fault), stderr: reader({}) } } as SubprocessHandle
        }
      }
      expectFailure(await (await makeManager(fixture, Faulty)).create(createRequest(fixture)), 'output-overflow')
    }
  })

  it('rejects an invalid cursor and an over-cap read', async () => {
    const fixture = await makeFixture()
    const faults: Partial<SubprocessOutputRead>[] = [
      { nextOffset: -1 },
      { nextOffset: 1.5 },
      { text: 'x'.repeat(40) },
      // A cursor behind the byte count means the collector lost track of its own stream.
      { text: '☃☃☃', nextOffset: 1 },
    ]

    for (const fault of faults) {
      class Faulty extends FakeSubprocess {
        protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
          return { ...super.handle(spec), collected: { stdout: reader(fault), stderr: reader({}) } } as SubprocessHandle
        }
      }
      const manager = await makeManager(fixture, Faulty, { maxOutputBytes: 16 })
      expectFailure(await manager.create(createRequest(fixture)), 'output-overflow')
    }
  })

  it('fails closed when the process tree never reaches quiescence', async () => {
    const fixture = await makeFixture()
    class NeverQuiet extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return { ...super.handle(spec), waitForExit: async () => false } as SubprocessHandle
      }
    }

    const manager = await makeManager(fixture, NeverQuiet, { graceMs: 5 })
    expectFailure(await manager.create(createRequest(fixture)), 'quiescence-timeout')
  })

  it('fails closed when a non-zero exit leaves the tree unquiesced', async () => {
    const fixture = await makeFixture()
    class FailingAndStuck extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          ...super.handle(spec),
          collected: { stdout: reader({}), stderr: reader({ text: 'fatal: broken' }) },
          done: Promise.resolve({ exitCode: 128, signal: null }),
          waitForExit: async () => false,
        } as SubprocessHandle
      }
    }

    const manager = await makeManager(fixture, FailingAndStuck, { graceMs: 5 })
    expectFailure(await manager.create(createRequest(fixture)), 'quiescence-timeout')
  })

  it('reports a non-zero Git exit with its bounded stderr detail', async () => {
    const fixture = await makeFixture()
    class Failing extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          ...super.handle(spec),
          collected: { stdout: reader({}), stderr: reader({ text: 'fatal: not a repository' }) },
          done: Promise.resolve({ exitCode: 128, signal: null }),
        } as SubprocessHandle
      }
    }

    const result = await (await makeManager(fixture, Failing)).create(createRequest(fixture))

    expectFailure(result, 'git-failed')
    expect(result.failures[0]?.message).toContain('not a repository')
  })

  it('treats a signal-terminated Git as a failure even with exit code zero', async () => {
    const fixture = await makeFixture()
    class Signalled extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return { ...super.handle(spec), done: Promise.resolve({ exitCode: 0, signal: 'SIGKILL' }) } as SubprocessHandle
      }
    }

    expectFailure(await (await makeManager(fixture, Signalled)).create(createRequest(fixture)), 'git-failed')
  })
})

describe('disposal', () => {
  it('cancels and joins an operation still in flight', async () => {
    const fixture = await makeFixture()
    let release = (): void => {}
    class Hanging extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return {
          ...super.handle(spec),
          done: new Promise((resolve) => { release = () => { resolve({ exitCode: 0, signal: null }) } }),
        } as SubprocessHandle
      }
    }

    const ctx = new Context()
    await ctx.plugin(Hanging)
    await ctx.plugin(LocalWorktreeManager, { gitPath: GIT_PATH, worktreeRoot: fixture.worktreeRoot })
    const pending = ctx.diorWorktreeManager.create(createRequest(fixture))
    await ctx.fiber.dispose()
    release()

    expectFailure(await pending, 'cancelled')
  })

  it('cancels an operation whose caller aborts after it starts', async () => {
    const fixture = await makeFixture()
    class Hanging extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        return { ...super.handle(spec), done: new Promise(() => {}) } as SubprocessHandle
      }
    }

    const manager = await makeManager(fixture, Hanging)
    const controller = new AbortController()
    const pending = manager.create({ ...createRequest(fixture), signal: controller.signal })
    controller.abort()

    expectFailure(await pending, 'cancelled')
  })
})

describe('malformed Git responses', () => {
  /** Answer each Git invocation from a scripted reply keyed by its subcommand. */
  function scripted(replies: Record<string, string>): typeof LocalSubprocessRuntime {
    class Scripted extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        const key = Object.keys(replies).find(candidate => spec.argv.join(' ').includes(candidate))
        const text = key === undefined ? 'true' : replies[key] ?? ''
        return {
          ...super.handle(spec),
          collected: { stdout: reader({ text, nextOffset: Buffer.byteLength(text) }), stderr: reader({}) },
        } as SubprocessHandle
      }
    }
    return Scripted
  }

  it('rejects a checkout Git does not call an inside-work-tree', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture, scripted({ '--is-inside-work-tree': 'false' }))

    expectFailure(await manager.create(createRequest(fixture)), 'not-repository')
  })

  it('rejects an empty single-line response', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture, scripted({ '--is-inside-work-tree': '' }))

    expectFailure(await manager.create(createRequest(fixture)), 'git-output-invalid')
  })

  it('rejects a git-common-dir naming a path that cannot be canonicalized', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture, scripted({
      '--is-inside-work-tree': 'true',
      '--git-common-dir': '/nonexistent-dsh-dior-common-dir',
    }))

    expectFailure(await manager.create(createRequest(fixture)), 'repo-identity-mismatch')
  })

  it('rejects an expected repository identity that cannot be canonicalized', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture, LocalSubprocessRuntime)

    const result = await manager.create({
      ...createRequest(fixture),
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: '/nonexistent-dsh-dior-identity' },
    })

    expectFailure(result, 'repo-identity-mismatch')
  })

  it('rejects a base ref that resolves to something other than a commit id', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture, scripted({
      '--is-inside-work-tree': 'true',
      '--git-common-dir': fixture.repoIdentity,
      '^{commit}': 'not-a-commit-id',
    }))

    expectFailure(await manager.create(createRequest(fixture)), 'base-ref-unavailable')
  })

  it('rejects an existence probe whose exit code is neither found nor absent', async () => {
    const fixture = await makeFixture()
    class Unhelpful extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        const argv = spec.argv.join(' ')
        const text = argv.includes('--is-inside-work-tree')
          ? 'true'
          : argv.includes('--git-common-dir')
            ? fixture.repoIdentity
            : '0'.repeat(40)
        // The branch probe alone answers with an unexpected exit code.
        const exitCode = argv.includes('refs/heads/') ? 2 : 0
        return {
          ...super.handle(spec),
          collected: { stdout: reader({ text, nextOffset: Buffer.byteLength(text) }), stderr: reader({}) },
          done: Promise.resolve({ exitCode, signal: null }),
        } as SubprocessHandle
      }
    }

    expectFailure(await (await makeManager(fixture, Unhelpful)).create(createRequest(fixture)), 'git-failed')
  })

  it('rejects a worktree list that reports no checkout', async () => {
    const fixture = await makeFixture()
    const created = await (await makeManager(fixture, LocalSubprocessRuntime)).create(createRequest(fixture))
    const worktreePath = created.identity?.worktreePath ?? ''
    const manager = await makeManager(fixture, scripted({
      '--is-inside-work-tree': 'true',
      '--git-common-dir': fixture.repoIdentity,
      'worktree list': '',
    }))

    const result = await manager.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath,
      expectedPaths: [],
    })

    expectFailure(result, 'git-output-invalid')
  })

  it('refuses a derived worktree path that would contain the primary checkout', async () => {
    const enclosing = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dior-nested-')))
    roots.push(enclosing)
    // The checkout lives at <root>/run-alpha-attempt-1/repo, so the path the
    // manager derives for attempt 1 is an ancestor of the checkout itself.
    const worktreeRoot = join(enclosing, 'root')
    const repositoryPath = join(worktreeRoot, 'run-alpha-attempt-1', 'repo')
    await mkdir(repositoryPath, { recursive: true })
    await git(repositoryPath, 'init', '--quiet', '--initial-branch', 'main')
    await git(repositoryPath, 'config', 'user.email', 'dior@example.invalid')
    await git(repositoryPath, 'config', 'user.name', 'Dior test')
    await writeFile(join(repositoryPath, 'tracked.txt'), 'tracked\n')
    await git(repositoryPath, 'add', '--', 'tracked.txt')
    await git(repositoryPath, 'commit', '--quiet', '-m', 'fixture')
    const repoIdentity = await realpath(resolve(repositoryPath, await git(repositoryPath, 'rev-parse', '--git-common-dir')))
    const nested: Fixture = { repositoryPath, repoIdentity, worktreeRoot }

    const manager = await makeManager(nested, LocalSubprocessRuntime)
    const result = await manager.create(createRequest(nested))

    expectFailure(result, 'worktree-path-occupied')
    expect(existsSync(join(repositoryPath, 'tracked.txt'))).toBe(true)
  })

  it('rejects a managed worktree left on a detached HEAD', async () => {
    const fixture = await makeFixture()
    const created = await (await makeManager(fixture, LocalSubprocessRuntime)).create(createRequest(fixture))
    const worktreePath = created.identity?.worktreePath ?? ''
    // A node that detaches the worktree's HEAD leaves no branch to attribute work to.
    await git(worktreePath, 'checkout', '--quiet', '--detach', 'HEAD')

    const manager = await makeManager(fixture, LocalSubprocessRuntime)
    const result = await manager.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath,
      expectedPaths: [],
    })

    expectFailure(result, 'worktree-unmanaged')
  })

  it('rejects a worktree whose Git top-level is not the requested path', async () => {
    const fixture = await makeFixture()
    const created = await (await makeManager(fixture, LocalSubprocessRuntime)).create(createRequest(fixture))
    const worktreePath = created.identity?.worktreePath ?? ''
    const manager = await makeManager(fixture, scripted({
      '--is-inside-work-tree': 'true',
      '--git-common-dir': fixture.repoIdentity,
      'worktree list': `worktree ${fixture.repositoryPath}\0worktree ${worktreePath}\0`,
      '--show-toplevel': fixture.repositoryPath,
    }))

    const result = await manager.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath,
      expectedPaths: [],
    })

    expectFailure(result, 'worktree-unmanaged')
  })

  it('rejects a created worktree whose readback disagrees with the request', async () => {
    const fixture = await makeFixture()
    const head = await git(fixture.repositoryPath, 'rev-parse', 'main')
    // The real `git worktree add` runs, so the directory and its top-level are
    // genuine; only the branch readback is falsified, which is the one fact
    // the create-time comparison is there to catch.
    class Disagreeing extends LocalSubprocessRuntime {
      override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
        if (!spec.argv.join(' ').includes('branch --show-current')) return super.spawn(spec)
        const text = 'unexpected-branch'
        return {
          pid: 1,
          stdin: undefined,
          stdout: undefined,
          stderr: undefined,
          collected: { stdout: reader({ text }), stderr: reader({}) },
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => {},
          waitForExit: async () => true,
        } as SubprocessHandle
      }
    }

    const result = await (await makeManager(fixture, Disagreeing)).create(createRequest(fixture))

    expectFailure(result, 'git-output-invalid')
    expect(result.identity).toBeNull()
    expect(head).toMatch(/^[0-9a-f]{40}$/)
  })

  it('rejects a created worktree that reports an unexpected branch or head', async () => {
    const fixture = await makeFixture()
    const head = await git(fixture.repositoryPath, 'rev-parse', 'main')
    class WrongBranch extends FakeSubprocess {
      protected override handle(spec: SubprocessSpawnSpec): SubprocessHandle {
        const argv = spec.argv.join(' ')
        const text = argv.includes('--is-inside-work-tree')
          ? 'true'
          : argv.includes('--git-common-dir')
            ? fixture.repoIdentity
            : argv.includes('--show-toplevel')
              ? spec.cwd
              : argv.includes('branch --show-current')
                ? 'some-other-branch'
                : head
        // The branch existence probe must still report "absent".
        const exitCode = argv.includes('refs/heads/') ? 1 : 0
        return {
          ...super.handle(spec),
          collected: { stdout: reader({ text, nextOffset: Buffer.byteLength(text) }), stderr: reader({}) },
          done: Promise.resolve({ exitCode, signal: null }),
        } as SubprocessHandle
      }
    }

    // The scripted worktree add creates nothing, so the identity read runs against
    // a directory the manager expects Git to have made.
    const result = await (await makeManager(fixture, WrongBranch)).create(createRequest(fixture))

    expect(result.ok).toBe(false)
    expect(result.identity).toBeNull()
  })
})
