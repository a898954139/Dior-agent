import { lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { mkdirSync, renameSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { execFile as execFileCallback, execFileSync } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, afterEach } from 'vitest'
import { LocalWorktreeVerifier } from '../src/index.ts'
import type { WorktreeVerificationErrorCode, WorktreeVerifyRequest, WorktreeVerifyResult } from '../src/index.ts'
import { boundedText } from '../src/errors.ts'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type {
  SubprocessHandle,
  SubprocessOutputRead,
  SubprocessSpawnSpec,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { PassThrough } from 'node:stream'

const execFile = promisify(execFileCallback)
const GIT_PATH = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
const roots: string[] = []
const contexts: Context[] = []
let terminateHook = (): void => {}
let quiesceHook = (): void => {}
let quiesceResult = true
let finishOnTerminate = true
let settleOnSpawn = false

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  terminateHook = (): void => {}
  quiesceHook = (): void => {}
  quiesceResult = true
  finishOnTerminate = true
  settleOnSpawn = false
})

async function git(root: string, ...args: string[]): Promise<string> {
  const result = await execFile('git', args, { cwd: root, encoding: 'utf8' })
  return result.stdout.trim()
}

interface Fixture {
  root: string
  head: string
  repoIdentity: string
  artifact: string
}

async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dior-worktree-'))
  roots.push(root)
  await git(root, 'init', '--quiet')
  await git(root, 'config', 'user.email', 'dior@example.invalid')
  await git(root, 'config', 'user.name', 'Dior test')
  await writeFile(join(root, 'tracked.txt'), 'tracked\n')
  await git(root, 'add', '--', 'tracked.txt')
  await git(root, 'commit', '--quiet', '-m', 'fixture')
  await git(root, 'checkout', '--quiet', '--detach', 'HEAD')
  const head = await git(root, 'rev-parse', 'HEAD')
  const repoIdentity = await realpath(resolve(root, await git(root, 'rev-parse', '--git-common-dir')))
  const artifact = 'result.txt'
  await writeFile(join(root, artifact), 'artifact bytes\n')
  return { root, head, repoIdentity, artifact }
}

function requestFor(fixture: Fixture): WorktreeVerifyRequest {
  return {
    workspacePath: fixture.root,
    worktreePath: fixture.root,
    expected: {
      repoIdentity: fixture.repoIdentity,
      head: fixture.head,
      branch: null,
    },
    artifacts: [{
      relativePath: fixture.artifact,
      size: Buffer.byteLength('artifact bytes\n'),
      sha256: '59bd16dfc39e768f82bb8ec74467e571e80ed284683b586f077dbf1aa2483ecd',
    }],
  }
}

function reader(text: string, lossy = false): SubprocessOutputRead {
  return { text, nextOffset: Buffer.byteLength(text), lossy }
}

class SpySubprocess extends LocalSubprocessRuntime {
  readonly calls: SubprocessSpawnSpec[] = []

  override async resolveExecutable(command: string): Promise<string> {
    return command
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.calls.push(spec)
    const empty = { readFrom: () => reader('') }
    return {
      pid: 1,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      collected: { stdout: empty, stderr: empty },
      done: Promise.resolve({ exitCode: 0, signal: null }),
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

class RecordingLocalSubprocess extends LocalSubprocessRuntime {
  readonly calls: SubprocessSpawnSpec[] = []

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.calls.push(spec)
    return super.spawn(spec)
  }
}

class RootRacingSubprocess extends LocalSubprocessRuntime {
  private raced = false

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    if (!this.raced) {
      this.raced = true
      const moved = `${spec.cwd}.moved`
      renameSync(spec.cwd, moved)
      mkdirSync(spec.cwd)
      roots.push(moved)
    }
    return super.spawn(spec)
  }
}

class HangingSubprocess extends SpySubprocess {
  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.calls.push(spec)
    const empty = { readFrom: () => reader('') }
    let finish!: () => void
    const done = new Promise<{ exitCode: number; signal: null }>((resolve) => {
      finish = () => { resolve({ exitCode: 0, signal: null }) }
    })
    if (settleOnSpawn) finish()
    return {
      pid: 1,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      collected: { stdout: empty, stderr: empty },
      done,
      terminate: () => { terminateHook(); if (finishOnTerminate) finish() },
      waitForExit: async () => { quiesceHook(); return quiesceResult },
    }
  }
}

class RemoteSubprocess extends SubprocessRuntime {
  readonly calls: SubprocessSpawnSpec[] = []

  async resolveExecutable(command: string): Promise<string> {
    return command
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.calls.push(spec)
    throw new Error('remote provider must not be called')
  }

  async spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    throw new Error('remote provider must not be called')
  }
}

function digestOf(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function resultCodes(result: WorktreeVerifyResult): string[] {
  return [
    ...result.worktree.failures,
    ...result.artifact.failures,
    ...result.host.failures,
  ].map(failure => failure.code)
}

describe('Dior-agent read-only Host verification', () => {
  it('returns detached identity, dirty facts, diff result, and artifact digest independently', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    await context.plugin(LocalSubprocessRuntime)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH, maxOutputBytes: 4096 })

    const before = await readFile(join(fixture.root, fixture.artifact))
    const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))

    expect(result.ok).toBe(true)
    expect(result.worktree.identity).toMatchObject({
      topLevel: await realpath(fixture.root),
      head: fixture.head,
      branch: null,
      detached: true,
    })
    expect(result.worktree.clean).toBe(false)
    expect(result.worktree.diff).toMatchObject({ passed: true, paths: [fixture.artifact] })
    expect(result.artifact.entries).toEqual([{
      relativePath: fixture.artifact,
      size: before.byteLength,
      sha256: '59bd16dfc39e768f82bb8ec74467e571e80ed284683b586f077dbf1aa2483ecd',
      passed: true,
    }])
    expect(result.host).toMatchObject({ passed: true })
    expect(await readFile(join(fixture.root, fixture.artifact))).toEqual(before)
  })

  it('rejects malformed paths without launching Git', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    await context.plugin(SpySubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })
    const spy = context.subprocess as SpySubprocess

    const malformed = {
      ...requestFor(fixture),
      worktreePath: `${fixture.root}/../${fixture.root.split('/').pop()!}`,
    }
    const result = await context.diorWorktreeVerifier.verify(malformed)

    expect(result.ok).toBe(false)
    expect(resultCodes(result)).toContain<WorktreeVerificationErrorCode>('path-traversal')
    expect(spy.calls).toHaveLength(0)
  })

  it('fails closed for symlink artifacts and leaves the target bytes unchanged', async () => {
    const fixture = await makeFixture()
    const target = join(fixture.root, 'outside.txt')
    await writeFile(target, 'outside\n')
    await rm(join(fixture.root, fixture.artifact))
    await symlink(target, join(fixture.root, fixture.artifact))
    const before = await readFile(target)
    const context = new Context()
    contexts.push(context)
    await context.plugin(SpySubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })

    const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))

    expect(result.ok).toBe(false)
    expect(result.artifact.entries[0]).toMatchObject({ passed: false })
    expect(result.artifact.failures.map(failure => failure.code)).toContain('artifact-symlink')
    expect((await lstat(join(fixture.root, fixture.artifact))).isSymbolicLink()).toBe(true)
    expect(await readFile(target)).toEqual(before)
  })

  it('does not hide a nonzero Git result behind artifact success', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    class FailingSubprocess extends SpySubprocess {
      override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
        this.calls.push(spec)
        const empty = { readFrom: () => reader('') }
        return {
          pid: 1,
          stdin: undefined,
          stdout: undefined,
          stderr: undefined,
          collected: { stdout: empty, stderr: { readFrom: () => reader('git failed\n') } },
          done: Promise.resolve({ exitCode: 1, signal: null }),
          terminate: () => {},
          waitForExit: async () => true,
        }
      }
    }
    await context.plugin(FailingSubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })

    const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))

    expect(result.ok).toBe(false)
    expect(result.worktree.failures.map(failure => failure.code)).toContain('git-failed')
    expect(result.artifact.entries[0]).toMatchObject({ passed: true })
  })

  it('cancels and joins a live Git subprocess before returning', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    let terminated = false
    let quiesced = false
    terminateHook = () => { terminated = true }
    quiesceHook = () => { quiesced = true }
    await context.plugin(HangingSubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH, timeoutMs: 1_000, graceMs: 20 })
    const controller = new AbortController()
    const pending = context.diorWorktreeVerifier.verify({ ...requestFor(fixture), signal: controller.signal })
    await viWaitFor(() => { expect((context.subprocess as HangingSubprocess).calls.length).toBeGreaterThan(0) })
    controller.abort(new Error('caller cancelled'))

    const result = await pending
    expect(result.ok).toBe(false)
    expect(resultCodes(result)).toContain('cancelled')
    expect(terminated).toBe(true)
    expect(quiesced).toBe(true)
  })

  it('times out and joins a live Git subprocess before returning', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    let terminated = false
    let quiesced = false
    terminateHook = () => { terminated = true }
    quiesceHook = () => { quiesced = true }
    await context.plugin(HangingSubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH, timeoutMs: 100, graceMs: 20 })

    const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))

    expect(result.ok).toBe(false)
    expect(resultCodes(result)).toContain('timeout')
    expect(terminated).toBe(true)
    expect(quiesced).toBe(true)
  })

  it('bounds every Git collect request and retained diagnostic', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    class NoisySubprocess extends SpySubprocess {
      override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
        this.calls.push(spec)
        const noisy = 'x'.repeat(10_000)
        const empty = { readFrom: () => reader(noisy, true) }
        return {
          pid: 1,
          stdin: undefined,
          stdout: empty as unknown as SubprocessHandle['stdout'],
          stderr: undefined,
          collected: { stdout: empty, stderr: empty },
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => {},
          waitForExit: async () => true,
        }
      }
    }
    await context.plugin(NoisySubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH, maxOutputBytes: 64 })

    const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))
    const serialized = JSON.stringify(result)

    expect((context.subprocess as NoisySubprocess).calls[0]?.stdio.stdout).toEqual({ maxBytes: 64 })
    expect(serialized.length).toBeLessThan(8_000)
    expect(resultCodes(result)).toContain('output-overflow')
  })

  it('requires a configured absolute executable and rejects an invalid one before mounting', async () => {
    await expect(async () => {
      const context = new Context()
      await context.plugin(LocalSubprocessRuntime)
      await context.plugin(LocalWorktreeVerifier, { maxOutputBytes: 64 } as never)
    }).rejects.toThrow(/gitPath/)
  })

  it('admits only the local subprocess execution world before reading Host state', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    await context.plugin(RemoteSubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })

    const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))

    expect(result.ok).toBe(false)
    expect(resultCodes(result)).toContain('execution-world-mismatch')
    expect((context.subprocess as RemoteSubprocess).calls).toHaveLength(0)
  })

  it('uses the configured absolute Git binary and blocks ambient Git helpers, fsmonitor, and PATH redirects', async () => {
    const fixture = await makeFixture()
    const marker = join(fixture.root, 'helper-ran')
    const helper = join(fixture.root, 'helper.sh')
    await writeFile(helper, `#!/bin/sh\nprintf ran > ${marker}\n`, { mode: 0o700 })
    await git(fixture.root, 'config', 'core.fsmonitor', helper)
    await git(fixture.root, 'config', 'core.hooksPath', fixture.root)
    const prior = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_EXTERNAL_DIFF: process.env.GIT_EXTERNAL_DIFF,
      GIT_EXEC_PATH: process.env.GIT_EXEC_PATH,
      PATH: process.env.PATH,
    }
    process.env.GIT_DIR = join(fixture.root, 'redirected-git')
    process.env.GIT_CONFIG_GLOBAL = helper
    process.env.GIT_EXTERNAL_DIFF = helper
    process.env.GIT_EXEC_PATH = join(fixture.root, 'redirected-exec')
    process.env.PATH = join(fixture.root, 'redirected-path')
    try {
      const context = new Context()
      contexts.push(context)
      await context.plugin(RecordingLocalSubprocess)
      await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })

      const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))
      const calls = (context.subprocess as RecordingLocalSubprocess).calls

      expect(result.host.passed).toBe(true)
      expect(await readFile(marker).catch(() => null)).toBeNull()
      expect(calls.length).toBeGreaterThan(0)
      expect(calls.every(call => call.argv[0] === GIT_PATH)).toBe(true)
      expect(calls.every(call => call.argv.includes('--no-optional-locks'))).toBe(true)
      expect(calls.every(call => call.argv.includes('core.fsmonitor=false'))).toBe(true)
      expect(calls.every(call => call.argv.includes('--no-pager'))).toBe(true)
      expect(calls.every(call => call.env?.GIT_DIR === undefined)).toBe(true)
      expect(calls.every(call => call.env?.GIT_EXTERNAL_DIFF === undefined)).toBe(true)
      expect(calls.every(call => call.env?.PATH !== prior.PATH)).toBe(true)
    } finally {
      if (prior.GIT_DIR === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = prior.GIT_DIR
      if (prior.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = prior.GIT_CONFIG_GLOBAL
      if (prior.GIT_EXTERNAL_DIFF === undefined) delete process.env.GIT_EXTERNAL_DIFF
      else process.env.GIT_EXTERNAL_DIFF = prior.GIT_EXTERNAL_DIFF
      if (prior.GIT_EXEC_PATH === undefined) delete process.env.GIT_EXEC_PATH
      else process.env.GIT_EXEC_PATH = prior.GIT_EXEC_PATH
      if (prior.PATH === undefined) delete process.env.PATH
      else process.env.PATH = prior.PATH
    }
  })

  it('rejects repository-controlled filters and diff helpers before they can run', async () => {
    const cases = [
      { key: 'filter.evil.clean', attributes: 'tracked.txt filter=evil\n' },
      { key: 'filter.evil.process', attributes: 'tracked.txt filter=evil\n' },
      { key: 'diff.evil.textconv', attributes: 'tracked.txt diff=evil\n' },
      { key: 'diff.external', attributes: '' },
    ] as const

    for (const entry of cases) {
      const fixture = await makeFixture()
      const marker = join(fixture.root, 'helper-ran')
      const helper = join(fixture.root, 'helper.sh')
      await writeFile(helper, `#!/bin/sh\nprintf ran > ${marker}\nexit 1\n`, { mode: 0o700 })
      await writeFile(join(fixture.root, '.gitattributes'), entry.attributes)
      await git(fixture.root, 'config', entry.key, helper)

      const context = new Context()
      contexts.push(context)
      await context.plugin(RecordingLocalSubprocess)
      await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })

      const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))
      const calls = (context.subprocess as RecordingLocalSubprocess).calls

      expect(result.ok).toBe(false)
      expect(resultCodes(result)).toContain('unsafe-git-config')
      expect(await readFile(marker).catch(() => null)).toBeNull()
      expect(calls.some(call => call.argv.includes('config') && call.argv.includes('--local'))).toBe(true)
      expect(calls.some(call => call.argv.includes('status'))).toBe(false)
      expect(calls.some(call => call.argv.includes('diff'))).toBe(false)
    }
  }, 20_000)

  it('keeps Git diff-check separate from the changed-path manifest result', async () => {
    const fixture = await makeFixture()
    const changed = 'tracked with whitespace \n'
    await writeFile(join(fixture.root, 'tracked.txt'), changed)
    const baseRequest = requestFor(fixture)
    const request = {
      ...baseRequest,
      artifacts: [
        ...baseRequest.artifacts,
        { relativePath: 'tracked.txt', size: Buffer.byteLength(changed), sha256: digestOf(changed) },
      ],
    }
    const context = new Context()
    contexts.push(context)
    await context.plugin(LocalSubprocessRuntime)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })

    const result = await context.diorWorktreeVerifier.verify(request)

    expect(result.worktree.diff).toMatchObject({ passed: false, checkPassed: false })
    expect(result.worktree.failures.map(failure => failure.code)).toContain('diff-check-failed')
  })

  it('rejects a workspace/worktree identity replacement observed after Git checks', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    await context.plugin(RootRacingSubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })

    const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))

    expect(result.ok).toBe(false)
    expect(resultCodes(result)).toContain('host-state-changed')
  })

  it('reports a quiescence timeout when the subprocess provider cannot prove tree exit', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    quiesceResult = false
    finishOnTerminate = true
    settleOnSpawn = true
    await context.plugin(HangingSubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH, graceMs: 5 })

    const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))

    expect(result.ok).toBe(false)
    expect(resultCodes(result)).toContain('quiescence-timeout')
  })

  it('redacts absolute paths, credentials, and control characters from public diagnostics', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    class FailingSubprocess extends SpySubprocess {
      override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
        this.calls.push(spec)
        const empty = { readFrom: () => reader('') }
        return {
          pid: 1,
          stdin: undefined,
          stdout: undefined,
          stderr: undefined,
          collected: { stdout: empty, stderr: { readFrom: () => reader('/private/secret/TOKEN=hidden\0') } },
          done: Promise.resolve({ exitCode: 1, signal: null }),
          terminate: () => {},
          waitForExit: async () => true,
        }
      }
    }
    await context.plugin(FailingSubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })

    const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))
    const messages = resultCodes(result).length > 0
      ? [...result.worktree.failures, ...result.artifact.failures, ...result.host.failures].map(failure => failure.message)
      : []

    expect(messages.join('\n')).not.toContain('/private/secret')
    expect(messages.join('\n')).not.toContain('hidden')
    expect(messages.join('\n')).not.toContain('\0')
  })

  it('returns cancellation for an already-aborted request and a disposed service', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    await context.plugin(LocalSubprocessRuntime)
    const fiber = await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })
    const aborted = new AbortController()
    aborted.abort('caller')
    const cancelled = await context.diorWorktreeVerifier.verify({ ...requestFor(fixture), signal: aborted.signal })
    expect(resultCodes(cancelled)).toContain('cancelled')
    const verifier = context.diorWorktreeVerifier
    await fiber.dispose()
    const disposed = await verifier.verify(requestFor(fixture))
    expect(resultCodes(disposed)).toContain('cancelled')
  })

  it('reports unavailable Host paths without launching Git', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    await context.plugin(SpySubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })
    const result = await context.diorWorktreeVerifier.verify({
      ...requestFor(fixture),
      worktreePath: `${fixture.root}/missing`,
    })
    expect(resultCodes(result)).toContain('worktree-unavailable')
    expect((context.subprocess as SpySubprocess).calls).toHaveLength(0)
  })

  it('maps a subprocess spawn failure to both worktree and Host categories', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    class SpawnFailureSubprocess extends SpySubprocess {
      override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
        this.calls.push(spec)
        throw new Error('cannot spawn')
      }
    }
    await context.plugin(SpawnFailureSubprocess)
    await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH })
    const result = await context.diorWorktreeVerifier.verify(requestFor(fixture))
    expect(result.worktree.failures.map(failure => failure.code)).toContain('git-spawn-failed')
    expect(result.host.failures.map(failure => failure.code)).toContain('host-unavailable')
    expect(result.artifact.entries[0]).toMatchObject({ passed: true })
  })

  it('aborts and joins active work when the providing fiber is disposed', async () => {
    const fixture = await makeFixture()
    const context = new Context()
    contexts.push(context)
    terminateHook = () => {}
    quiesceHook = () => {}
    await context.plugin(HangingSubprocess)
    const fiber = await context.plugin(LocalWorktreeVerifier, { gitPath: GIT_PATH, timeoutMs: 1_000, graceMs: 20 })
    const pending = context.diorWorktreeVerifier.verify(requestFor(fixture))
    await viWaitFor(() => { expect((context.subprocess as HangingSubprocess).calls.length).toBeGreaterThan(0) })
    await fiber.dispose()
    const result = await pending
    expect(resultCodes(result)).toContain('cancelled')
  })

  it('keeps bounded diagnostic text within the exact UTF-8 byte budget', () => {
    for (const maxBytes of [1, 2, 3, 4, 7, 8]) {
      const text = boundedText('😀秘密', maxBytes)
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(maxBytes)
    }
  })
})

async function viWaitFor(assertion: () => void): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    try {
      assertion()
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 1))
    }
  }
  assertion()
}
