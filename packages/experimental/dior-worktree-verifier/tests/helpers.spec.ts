import { constants, mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { access, chmod, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { inspectArtifacts, uncheckedArtifacts } from '../src/artifacts.ts'
import {
  VerificationAbort,
  VerificationFailure,
  appendFailure,
  boundedText,
  failureFor,
  isLinkError,
  isMissing,
  messageOf,
  toFailure,
} from '../src/errors.ts'
import { inspectGit, validateGitExecutable } from '../src/git.ts'
import { assertHostUnchanged, inspectHostPaths } from '../src/host.ts'
import { awaitWithAbort, joinHandle, throwAbort, throwIfAborted } from '../src/lifecycle.ts'
import { resolveConfig, validateRequest } from '../src/validation.ts'
import type { ResolvedConfig } from '../src/validation.ts'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessHandle,
  SubprocessOutputRead,
  SubprocessSpawnSpec,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { PassThrough } from 'node:stream'

const GIT_PATH = '/usr/bin/git'
const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

function config(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return resolveConfig({ gitPath: GIT_PATH, ...overrides })
}

function request(root: string, artifacts: unknown[] = []): Record<string, unknown> {
  return {
    workspacePath: root,
    worktreePath: root,
    expected: { repoIdentity: root, head: 'a'.repeat(40), branch: null },
    artifacts,
  }
}

function artifact(relativePath: string, content = 'artifact'): Record<string, unknown> {
  return { relativePath, size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') }
}

function reader(text: string, lossy = false): SubprocessOutputRead {
  return { text, nextOffset: Buffer.byteLength(text), lossy }
}

function handle(
  output: { stdout?: SubprocessOutputRead; stderr?: SubprocessOutputRead } = {},
  outcome: { exitCode: number | null; signal: NodeJS.Signals | null } = { exitCode: 0, signal: null },
  wait: () => Promise<boolean> = async () => true,
  terminate: () => void = () => {},
): SubprocessHandle {
  const empty = { readFrom: () => reader('') }
  const stdout = output.stdout === undefined ? empty : { readFrom: () => output.stdout! }
  const stderr = output.stderr === undefined ? empty : { readFrom: () => output.stderr! }
  return {
    pid: 1,
    stdin: undefined,
    stdout: undefined,
    stderr: undefined,
    collected: { stdout, stderr },
    done: Promise.resolve(outcome),
    terminate,
    waitForExit: wait,
  }
}

class ScriptedSubprocess extends SubprocessRuntime {
  readonly calls: SubprocessSpawnSpec[] = []
  scripts: Array<() => SubprocessHandle> = []

  async resolveExecutable(command: string): Promise<string> {
    return command
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.calls.push(spec)
    const script = this.scripts.shift()
    if (script === undefined) throw new Error('script exhausted')
    return script()
  }

  async spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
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

describe('strict validation and bounded diagnostics', () => {
  it('rejects malformed config and request fields before I/O', () => {
    expect(() => resolveConfig(undefined)).toThrow(/gitPath/)
    expect(() => resolveConfig({ gitPath: 'git' })).toThrow(/absolute/)
    expect(() => resolveConfig({ gitPath: GIT_PATH, unknown: true } as never)).toThrow(/recognized/)
    expect(() => resolveConfig({ gitPath: GIT_PATH, maxArtifacts: 0 })).toThrow(/maxArtifacts/)
    expect(() => resolveConfig({ gitPath: GIT_PATH, timeoutMs: 2_147_483_648 })).toThrow(/timeoutMs/)
    expect(() => resolveConfig({ gitPath: GIT_PATH, graceMs: 2_147_483_648 })).toThrow(/graceMs/)
    const cfg = config({ maxArtifacts: 1, maxArtifactBytes: 2 })
    const invalid = [
      undefined,
      null,
      'string',
      [],
      { ...request('/tmp/root'), extra: true },
      { ...request('/tmp/root'), workspacePath: 'relative' },
      { ...request('/tmp/root'), worktreePath: '/tmp/root/../root' },
      { ...request('/tmp/root'), workspacePath: '/tmp/root/.' },
      { ...request('/tmp/root'), workspacePath: '/tmp/root\0bad' },
      { ...request('/tmp/root'), worktreePath: '/tmp/other' },
      { ...request('/tmp/root'), expected: undefined },
      { ...request('/tmp/root'), expected: { repoIdentity: '/tmp/root', head: 'bad', branch: null } },
      { ...request('/tmp/root'), expected: { repoIdentity: '/tmp/root', head: 'a'.repeat(40), branch: '' } },
      { ...request('/tmp/root'), artifacts: 'bad' },
      { ...request('/tmp/root'), artifacts: [artifact('a'), artifact('b')] },
      { ...request('/tmp/root'), artifacts: [{ relativePath: '../a', size: 1, sha256: 'a'.repeat(64) }] },
      { ...request('/tmp/root'), artifacts: [{ relativePath: '/a', size: 1, sha256: 'a'.repeat(64) }] },
      { ...request('/tmp/root'), artifacts: [{ relativePath: 'a/./b', size: 1, sha256: 'a'.repeat(64) }] },
      { ...request('/tmp/root'), artifacts: [{ relativePath: 'a', size: 3, sha256: 'a'.repeat(64) }] },
      { ...request('/tmp/root'), artifacts: [{ relativePath: 'a', size: -1, sha256: 'a'.repeat(64) }] },
      { ...request('/tmp/root'), artifacts: [{ relativePath: 'a', size: 1, sha256: 'bad' }] },
      { ...request('/tmp/root'), artifacts: [{ relativePath: '', size: 1, sha256: 'a'.repeat(64) }] },
      { ...request('/tmp/root'), artifacts: [{ relativePath: 'a\0b', size: 1, sha256: 'a'.repeat(64) }] },
      { ...request('/tmp/root'), artifacts: [{ relativePath: 'a', size: 1, sha256: 'a'.repeat(64) }, { relativePath: 'a', size: 1, sha256: 'a'.repeat(64) }] },
      { ...request('/tmp/root'), signal: {} },
    ]
    for (const value of invalid) expect(() => validateRequest(value, cfg)).toThrow()
    const duplicateConfig = config({ maxArtifacts: 2 })
    expect(() => validateRequest({ ...request('/tmp/root'), artifacts: [artifact('a'), artifact('a')] }, duplicateConfig)).toThrow(/duplicates/)
  })

  it('detaches valid request data and validates containment', () => {
    const cfg = config()
    const value = request('/tmp/root', [artifact('nested\\file')])
    const parsed = validateRequest(value, cfg)
    expect(parsed).not.toBe(value)
    expect(parsed.artifacts[0]?.relativePath).toBe('nested/file')
    expect(validateRequest({ ...request('/tmp/root'), signal: new AbortController().signal }, cfg).signal).toBeDefined()
    const branchRequest = validateRequest({ ...request('/tmp/root'), expected: { repoIdentity: '/tmp/root', head: 'a'.repeat(40), branch: 'main' } }, cfg)
    expect(branchRequest.expected.branch).toBe('main')
  })

  it('bounds diagnostics without replacement bytes exceeding the cap', () => {
    for (const max of [1, 2, 3, 4, 5, 7]) expect(Buffer.byteLength(boundedText('😀秘密', max), 'utf8')).toBeLessThanOrEqual(max)
    expect(messageOf(new Error('error'), config({ maxOutputBytes: 4 })).length).toBeLessThanOrEqual(4)
    expect(messageOf('value', config())).toBe('value')
    const redacted = failureFor('git-failed', '/private/TOKEN=secret\0', config({ maxOutputBytes: 100 }))
    expect(redacted.message).toBe('[path]')
    const one = failureFor('git-failed', 'one', config())
    const list = [one]
    appendFailure(list, one)
    appendFailure(list, failureFor('git-failed', 'two', config()))
    expect(list).toHaveLength(2)
    expect(toFailure(new VerificationFailure('git-failed', 'x'), 'host-unavailable', config()).code).toBe('git-failed')
    expect(toFailure(new VerificationAbort('timeout', 'x'), 'host-unavailable', config()).code).toBe('timeout')
    expect(toFailure('x', 'host-unavailable', config()).code).toBe('host-unavailable')
    expect(isMissing(Object.assign(new Error(), { code: 'ENOENT' }))).toBe(true)
    expect(isMissing(new Error('x'))).toBe(false)
    expect(isLinkError(Object.assign(new Error(), { code: 'ELOOP' }))).toBe(true)
    expect(isLinkError(Object.assign(new Error(), { code: 'EMLINK' }))).toBe(true)
    expect(isLinkError(new Error('x'))).toBe(false)
    expect(isLinkError(null)).toBe(false)
  })
})

describe('bounded lifecycle helpers', () => {
  it('classifies pre-aborted and live signals and joins every wait outcome', async () => {
    throwIfAborted(new AbortController().signal)
    const generic = new AbortController()
    generic.abort('stop')
    expect(() => { throwIfAborted(generic.signal) }).toThrow(VerificationAbort)
    const known = new AbortController()
    known.abort(new VerificationAbort('timeout', 'stop'))
    expect(() => { throwIfAborted(known.signal) }).toThrow('stop')
    expect(() => { throwAbort(generic.signal) }).toThrow(VerificationAbort)
    expect(() => { throwAbort(known.signal) }).toThrow('stop')
    await expect(awaitWithAbort(Promise.resolve('ok'), new AbortController().signal)).resolves.toBe('ok')
    await expect(awaitWithAbort(Promise.reject(new Error('bad')), new AbortController().signal)).rejects.toThrow('bad')
    const nonError = Promise.withResolvers<unknown>()
    nonError.reject('bad')
    await expect(awaitWithAbort(nonError.promise, new AbortController().signal)).rejects.toThrow('bad')
    const pre = new AbortController()
    pre.abort('pre')
    const preOperation = Promise.reject(new Error('late'))
    await expect(Promise.resolve().then(() => awaitWithAbort(preOperation, pre.signal))).rejects.toThrow(VerificationAbort)
    const pending = Promise.withResolvers<string>()
    const mid = new AbortController()
    const waiting = awaitWithAbort(pending.promise, mid.signal)
    mid.abort('mid')
    await expect(waiting).rejects.toThrow(VerificationAbort)
    pending.reject(new Error('late'))
    await expect(joinHandle(handle(), 10)).resolves.toBe(true)
    await expect(joinHandle(handle({}, { exitCode: 0, signal: null }, async () => false), 10)).resolves.toBe(false)
    await expect(joinHandle(handle({}, { exitCode: 0, signal: null }, async () => { throw new Error('wait') }), 10)).resolves.toBe(false)
    await expect(joinHandle(handle({}, { exitCode: 0, signal: null }, () => new Promise<boolean>(() => {})), 1)).resolves.toBe(false)
  })
})

describe('Host path and artifact checks', () => {
  it('checks root identities and no-follow artifact bytes without mutation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dior-helper-'))
    roots.push(root)
    const content = 'artifact'
    writeFileSync(join(root, 'result.txt'), content)
    const req = validateRequest(request(root, [artifact('result.txt', content)]), config())
    const before = await inspectHostPaths(req, new AbortController().signal)
    await expect(assertHostUnchanged(req, before, new AbortController().signal)).resolves.toBeUndefined()
    const checked = await inspectArtifacts(root, before.worktree.realpath, req.artifacts, new AbortController().signal, config())
    expect(checked.passed).toBe(true)
    expect(await readFile(join(root, 'result.txt'), 'utf8')).toBe(content)
    const unchecked = uncheckedArtifacts(req.artifacts, config())
    expect(unchecked.passed).toBe(false)
    const missing = await inspectArtifacts(root, before.worktree.realpath, [artifact('missing.txt') as never], new AbortController().signal, config())
    expect(missing.failures.map(failure => failure.code)).toContain('artifact-missing')
    const directory = await inspectArtifacts(root, before.worktree.realpath, [artifact('.') as never], new AbortController().signal, config())
    expect(directory.failures.map(failure => failure.code)).toContain('artifact-not-regular')
    const escape = await inspectArtifacts(root, before.worktree.realpath, [artifact('../escape') as never], new AbortController().signal, config())
    expect(escape.failures.map(failure => failure.code)).toContain('artifact-outside-root')
    const malformed = await inspectArtifacts(
      root,
      before.worktree.realpath,
      [artifact(7 as never) as never],
      new AbortController().signal,
      config(),
    )
    expect(malformed.failures.map(failure => failure.code)).toContain('artifact-read-failed')
    await symlink(join(root, 'result.txt'), join(root, 'link.txt'))
    const link = await inspectArtifacts(root, before.worktree.realpath, [artifact('link.txt') as never], new AbortController().signal, config())
    expect(link.failures.map(failure => failure.code)).toContain('artifact-symlink')
    writeFileSync(join(root, 'large.txt'), '12345')
    const large = await inspectArtifacts(root, before.worktree.realpath, [artifact('large.txt') as never], new AbortController().signal, config({ maxArtifactBytes: 2 }))
    expect(large.failures.map(failure => failure.code)).toContain('artifact-too-large')
  })

  it('reports root replacement after the pre-check', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dior-root-race-'))
    roots.push(root)
    const req = validateRequest(request(root), config())
    const before = await inspectHostPaths(req, new AbortController().signal)
    const moved = `${root}.moved`
    await rm(moved, { recursive: true, force: true })
    await import('node:fs/promises').then(async ({ rename, mkdir }) => { await rename(root, moved); await mkdir(root) })
    roots.push(moved)
    await expect(assertHostUnchanged(req, before, new AbortController().signal)).rejects.toMatchObject({ code: 'host-state-changed' })
  })

  it('rejects missing, non-directory, symlink, foreign-root, and aborted Host paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dior-host-errors-'))
    const other = await mkdtemp(join(tmpdir(), 'dior-host-other-'))
    roots.push(root, other)
    const missing = validateRequest(request(root), config())
    Object.assign(missing, { worktreePath: `${root}/missing` })
    await expect(inspectHostPaths(missing, new AbortController().signal)).rejects.toMatchObject({ code: 'worktree-unavailable' })
    const file = join(root, 'file')
    writeFileSync(file, 'file')
    const nonDirectory = validateRequest(request(root), config())
    Object.assign(nonDirectory, { worktreePath: file })
    await expect(inspectHostPaths(nonDirectory, new AbortController().signal)).rejects.toMatchObject({ code: 'worktree-unavailable' })
    const link = join(root, 'link')
    await symlink(other, link)
    const symlinkRequest = validateRequest(request(root), config())
    Object.assign(symlinkRequest, { worktreePath: link })
    await expect(inspectHostPaths(symlinkRequest, new AbortController().signal)).rejects.toMatchObject({ code: 'worktree-symlink' })
    const foreign = validateRequest(request(root), config())
    Object.assign(foreign, { worktreePath: other })
    await expect(inspectHostPaths(foreign, new AbortController().signal)).rejects.toMatchObject({ code: 'path-outside-root' })
    const workspaceLink = join(root, 'workspace-link')
    await symlink(other, workspaceLink)
    const linkedWorkspace = validateRequest(request(workspaceLink), config())
    await expect(inspectHostPaths(linkedWorkspace, new AbortController().signal)).rejects.toMatchObject({ code: 'workspace-unavailable' })
    const missingWorkspace = validateRequest(request(`${root}/missing-workspace`), config())
    await expect(inspectHostPaths(missingWorkspace, new AbortController().signal)).rejects.toMatchObject({ code: 'workspace-unavailable' })
    const workspaceFile = join(root, 'workspace-file')
    writeFileSync(workspaceFile, 'file')
    const nonDirectoryWorkspace = validateRequest(request(workspaceFile), config())
    await expect(inspectHostPaths(nonDirectoryWorkspace, new AbortController().signal)).rejects.toMatchObject({ code: 'workspace-unavailable' })
    await expect(inspectHostPaths({ ...request(root), workspacePath: `${root}\0bad` } as never, new AbortController().signal)).rejects.toMatchObject({ code: 'workspace-unavailable' })
    const aborted = new AbortController()
    aborted.abort('abort')
    await expect(inspectHostPaths(validateRequest(request(root), config()), aborted.signal)).rejects.toBeInstanceOf(VerificationAbort)
    const before = await inspectHostPaths(validateRequest(request(root), config()), new AbortController().signal)
    await expect(assertHostUnchanged({ ...request(root), workspacePath: `${root}\0bad` } as never, before, new AbortController().signal)).rejects.toMatchObject({ code: 'host-state-changed' })
    const nested = await mkdtemp(join(root, 'nested-'))
    const nestedRequest = validateRequest({ ...request(root), worktreePath: nested }, config())
    const nestedBefore = await inspectHostPaths(nestedRequest, new AbortController().signal)
    const nestedMoved = `${nested}.moved`
    await import('node:fs/promises').then(async ({ rename, mkdir }) => { await rename(nested, nestedMoved); await mkdir(nested) })
    roots.push(nestedMoved)
    await expect(assertHostUnchanged(nestedRequest, nestedBefore, new AbortController().signal)).rejects.toMatchObject({ code: 'host-state-changed' })
    await rm(root, { recursive: true, force: true })
    await expect(assertHostUnchanged(validateRequest(request(root), config()), before, new AbortController().signal)).rejects.toMatchObject({ code: 'host-state-changed' })
  })

  it('rejects artifact paths whose parent symlink resolves outside the worktree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dior-artifact-parent-'))
    const outside = await mkdtemp(join(tmpdir(), 'dior-artifact-outside-'))
    roots.push(root, outside)
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    await symlink(outside, join(root, 'parent'))
    const checked = await inspectArtifacts(
      root,
      root,
      [artifact('parent/secret.txt') as never],
      new AbortController().signal,
      config(),
    )
    expect(checked.failures.map(failure => failure.code)).toContain('artifact-outside-root')
  })
})

describe('Git inspection helpers', () => {
  it('uses read-only status and diff-check facts and reports mismatches', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dior-git-helper-'))
    roots.push(root)
    mkdirSync(join(root, '.git'))
    const head = 'a'.repeat(40)
    const scripts = (status: string, diffOutcome = { exitCode: 0, signal: null as NodeJS.Signals | null }) => [
      () => handle({ stdout: reader('true\n') }),
      () => handle({ stdout: reader(`${root}\n`) }),
      () => handle({ stdout: reader(`${root}/.git\n`) }),
      () => handle({ stdout: reader(`${root}/.git\n`) }),
      () => handle({ stdout: reader(`${head}\n`) }),
      () => handle({ stdout: reader('\n') }),
      () => handle(),
      () => handle({ stdout: reader(status) }),
      () => handle({}, diffOutcome),
    ]
    const context = new Context()
    contexts.push(context)
    await context.plugin(ScriptedSubprocess)
    const provider = context.subprocess as ScriptedSubprocess
    const valid = validateRequest(request(root, [artifact('result.txt')]), config())
    provider.scripts = scripts('?? result.txt\0')
    const facts = await inspectGit(context, valid, root, new AbortController().signal, config())
    expect(facts.diff).toMatchObject({ passed: true, checkPassed: true, paths: ['result.txt'] })
    expect(provider.calls.every(call => call.argv[0] === GIT_PATH)).toBe(true)
    expect(provider.calls.every(call => call.argv.includes('--no-optional-locks'))).toBe(true)
    expect(provider.calls[8]?.argv).toEqual(expect.arrayContaining(['--no-ext-diff', '--no-textconv']))
    provider.scripts = scripts('R  old\0new\0', { exitCode: 1, signal: null })
    const mismatch = await inspectGit(context, valid, root, new AbortController().signal, config())
    expect(mismatch.failures.map(failure => failure.code)).toEqual(expect.arrayContaining(['diff-mismatch', 'diff-check-failed']))
    const identityMismatch = {
      ...valid,
      expected: { repoIdentity: `${root}/.git`, head: 'b'.repeat(40), branch: 'main' },
    }
    provider.scripts = scripts('')
    const mismatchedIdentity = await inspectGit(context, identityMismatch, root, new AbortController().signal, config())
    expect(mismatchedIdentity.failures.map(failure => failure.code)).toEqual(expect.arrayContaining(['head-mismatch', 'branch-mismatch']))
    provider.scripts = scripts('')
    const mismatchedTop = await inspectGit(context, valid, `${root}/other`, new AbortController().signal, config())
    expect(mismatchedTop.failures.map(failure => failure.code)).toContain('top-level-mismatch')
    const branchScripts = scripts('')
    branchScripts[5] = () => handle({ stdout: reader('main\n') })
    provider.scripts = branchScripts
    const branchFacts = await inspectGit(context, valid, root, new AbortController().signal, config())
    expect(branchFacts.identity.branch).toBe('main')
  })

  it('fails closed for unsafe output, canonical identity misses, and executable faults', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dior-git-errors-'))
    roots.push(root)
    mkdirSync(join(root, '.git'))
    const valid = validateRequest(request(root), config())
    const context = new Context()
    contexts.push(context)
    await context.plugin(ScriptedSubprocess)
    const provider = context.subprocess as ScriptedSubprocess
    const base = [
      () => handle({ stdout: reader('true\n') }),
      () => handle({ stdout: reader(`${root}\n`) }),
      () => handle({ stdout: reader(`${root}/.git\n`) }),
      () => handle({ stdout: reader(`${root}/missing-git\n`) }),
      () => handle({ stdout: reader(`${'a'.repeat(40)}\n`) }),
      () => handle({ stdout: reader('\n') }),
      () => handle(),
      () => handle({ stdout: reader('') }),
      () => handle(),
    ]
    provider.scripts = base
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'repo-identity-unavailable' })
    provider.scripts = [() => handle({ stdout: reader('x'.repeat(100), true) })]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config({ maxOutputBytes: 4 }))).rejects.toMatchObject({ code: 'output-overflow' })
    provider.scripts = [() => { throw new Error('spawn') }]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'git-spawn-failed' })
    provider.scripts = [() => handle({}, { exitCode: 1, signal: null })]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'git-failed' })
    provider.scripts = [() => handle({ stderr: reader('failure') }, { exitCode: 1, signal: null })]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'git-failed' })
    provider.scripts = [() => handle({ stdout: reader('R  old\0../bad\0') })]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'git-output-invalid' })
    provider.scripts = [() => handle({ stdout: reader('false\n') })]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'not-repository' })
    provider.scripts = [() => handle({}, { exitCode: 1, signal: null }, async () => false)]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'quiescence-timeout' })
    const normalPrefix = (
      status: string,
      outcome: { exitCode: number | null; signal: NodeJS.Signals | null } = { exitCode: 0, signal: null },
    ) => [
      () => handle({ stdout: reader('true\n') }),
      () => handle({ stdout: reader(`${root}\n`) }),
      () => handle({ stdout: reader(`${root}/.git\n`) }),
      () => handle({ stdout: reader(`${root}/.git\n`) }),
      () => handle({ stdout: reader(`${'a'.repeat(40)}\n`) }),
      () => handle({ stdout: reader('\n') }),
      () => handle(),
      () => handle({ stdout: reader(status) }),
      () => handle({}, outcome),
    ]
    for (const status of ['?? unsafe', '?? /absolute\0', '?? C:/absolute\0', '?? \0', 'bad\0']) {
      provider.scripts = normalPrefix(status)
      await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'git-output-invalid' })
    }
    const configFailure = normalPrefix('')
    configFailure[6] = () => handle({}, { exitCode: 2, signal: null })
    provider.scripts = configFailure
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'git-failed' })
    provider.scripts = normalPrefix('R  old\0\0')
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'git-output-invalid' })
    provider.scripts = normalPrefix('?? a\0?? b\0')
    await expect(inspectGit(context, valid, root, new AbortController().signal, config({ maxStatusPaths: 1 }))).rejects.toMatchObject({ code: 'output-overflow' })
    const missingCollector = () => {
      const base = handle()
      return { ...base, collected: {} }
    }
    provider.scripts = [missingCollector]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'git-output-invalid' })
    const invalidCursor = () => {
      const base = handle()
      return { ...base, collected: { stdout: { readFrom: () => ({ text: 'true\n', nextOffset: Number.NaN, lossy: false }) }, stderr: base.collected.stderr! } }
    }
    provider.scripts = [invalidCursor]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'output-overflow' })
    provider.scripts = [() => handle({ stdout: reader('😀') })]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config({ maxOutputBytes: 2 }))).rejects.toMatchObject({ code: 'output-overflow' })
    provider.scripts = [() => ({ ...handle(), done: Promise.reject(new Error('spawn failure')) })]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'git-spawn-failed' })
    const nonErrorDone = Promise.withResolvers<unknown>()
    provider.scripts = [() => ({ ...handle(), done: nonErrorDone.promise as Promise<never> })]
    nonErrorDone.reject('spawn failure')
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'git-spawn-failed' })
    provider.scripts = [() => {
      const error = new Error('abort')
      error.name = 'AbortError'
      return { ...handle(), done: Promise.reject(error) }
    }]
    await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'cancelled' })
    const priorConfigKey = process.env.GIT_CONFIG_KEY_0
    process.env.GIT_CONFIG_KEY_0 = 'bad'
    try {
      provider.scripts = [() => handle()]
      await expect(inspectGit(context, valid, root, new AbortController().signal, config())).rejects.toBeInstanceOf(VerificationFailure)
      expect(provider.calls[provider.calls.length - 1]?.env?.GIT_CONFIG_KEY_0).toBeUndefined()
    } finally {
      if (priorConfigKey === undefined) delete process.env.GIT_CONFIG_KEY_0
      else process.env.GIT_CONFIG_KEY_0 = priorConfigKey
    }
    const expectedMissing = {
      ...valid,
      expected: { ...valid.expected, repoIdentity: `${root}/missing-expected` },
    }
    provider.scripts = normalPrefix('')
    await expect(inspectGit(context, expectedMissing, root, new AbortController().signal, config())).rejects.toMatchObject({ code: 'repo-identity-unavailable' })
    expect(() => validateGitExecutable('/definitely/missing/git')).toThrow()
    const nonExecutable = join(root, 'git-file')
    writeFileSync(nonExecutable, 'not git')
    await chmod(nonExecutable, 0o600)
    expect(() => validateGitExecutable(nonExecutable)).toThrow()
    const linkedExecutable = join(root, 'git-link')
    await symlink(GIT_PATH, linkedExecutable)
    expect(() => validateGitExecutable(linkedExecutable)).toThrow()
    await access(nonExecutable, constants.F_OK)
  })
})
