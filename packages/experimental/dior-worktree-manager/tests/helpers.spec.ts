import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { boundedText, failureFor, messageOf, ManagerAbort, ManagerFailure, toFailure } from '../src/errors.ts'
import { awaitWithAbort, joinHandle, throwAbort, throwIfAborted } from '../src/lifecycle.ts'
import { parseStatusPaths, safeGitEnv, singleLine, validateGitExecutable } from '../src/git.ts'
import type { GitResult } from '../src/git.ts'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import {
  isPathInside,
  resolveConfig,
  taskBranchName,
  taskWorktreePath,
  validateCleanupRequest,
  validateCreateRequest,
  validateStatusRequest,
  WorktreeManagerInputError,
  MAX_TIMER_DELAY_MS,
} from '../src/validation.ts'
import type { ResolvedConfig } from '../src/validation.ts'
import type { WorktreeManagerErrorCode } from '../src/types.ts'

const GIT_PATH = '/usr/bin/git'
const ROOT = '/tmp/dsh-dior-managed'
const REPO = '/tmp/dsh-dior-repo'

const config: ResolvedConfig = resolveConfig({ gitPath: GIT_PATH, worktreeRoot: ROOT })

/** Assert one validator rejects an input with the expected closed code. */
function expectReject(run: () => unknown, code: WorktreeManagerErrorCode, pattern: RegExp): void {
  try {
    run()
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(WorktreeManagerInputError)
    expect((error as WorktreeManagerInputError).code).toBe(code)
    expect((error as Error).message).toMatch(pattern)
    return
  }
  throw new Error('expected the validator to reject')
}

function createInput(overrides: Record<string, unknown> = {}): unknown {
  return {
    repo: { repositoryPath: REPO, repoIdentity: `${REPO}/.git` },
    baseRef: 'main',
    runId: 'run-alpha',
    attemptOrdinal: 1,
    ...overrides,
  }
}

function statusInput(overrides: Record<string, unknown> = {}): unknown {
  return {
    repo: { repositoryPath: REPO, repoIdentity: `${REPO}/.git` },
    worktreePath: `${ROOT}/run-alpha-attempt-1`,
    expectedPaths: [],
    ...overrides,
  }
}

function cleanupInput(overrides: Record<string, unknown> = {}): unknown {
  return {
    repo: { repositoryPath: REPO, repoIdentity: `${REPO}/.git` },
    worktreePath: `${ROOT}/run-alpha-attempt-1`,
    deleteBranch: false,
    ...overrides,
  }
}

describe('config validation', () => {
  it('applies documented defaults and derives deterministic names', () => {
    expect(config.branchPrefix).toBe('dior/task')
    expect(config.maxOutputBytes).toBe(64 * 1024)
    expect(config.maxStatusPaths).toBe(256)
    expect(config.timeoutMs).toBe(60_000)
    expect(config.graceMs).toBe(3_000)
    expect(taskBranchName(config, 'run-alpha', 2)).toBe('dior/task/run-alpha/attempt-2')
    expect(taskWorktreePath(config, 'run/alpha', 2)).toBe(`${ROOT}/run-alpha-attempt-2`)
  })

  it('accepts explicit overrides for every limit', () => {
    const explicit = resolveConfig({
      gitPath: GIT_PATH,
      worktreeRoot: ROOT,
      branchPrefix: 'lane',
      maxOutputBytes: 16,
      maxStatusPaths: 8,
      timeoutMs: 5,
      graceMs: 4,
    })

    expect(explicit).toEqual({
      gitPath: GIT_PATH,
      worktreeRoot: ROOT,
      branchPrefix: 'lane',
      maxOutputBytes: 16,
      maxStatusPaths: 8,
      timeoutMs: 5,
      graceMs: 4,
    })
  })

  it('rejects an omitted config, which cannot supply the required paths', () => {
    expectReject(() => resolveConfig(undefined), 'invalid-input', /config\.gitPath/)
  })

  it('rejects malformed config values', () => {
    expectReject(() => resolveConfig('text' as never), 'invalid-input', /must be an object, got string/)
    expectReject(() => resolveConfig([] as never), 'invalid-input', /got array/)
    expectReject(() => resolveConfig({ nope: 1 } as never), 'invalid-input', /not a recognized field/)
    expectReject(() => resolveConfig({ gitPath: 5 } as never), 'invalid-input', /non-empty exact absolute path/)
    expectReject(() => resolveConfig({ gitPath: ' /git ' } as never), 'invalid-input', /non-empty exact absolute path/)
    expectReject(() => resolveConfig({ gitPath: '/git\0x' } as never), 'invalid-input', /NUL byte/)
    expectReject(() => resolveConfig({ gitPath: '/a/../b' } as never), 'path-traversal', /must not contain/)
    expectReject(() => resolveConfig({ gitPath: '/a/./b' } as never), 'invalid-input', /normalized/)
    expectReject(
      () => resolveConfig({ gitPath: GIT_PATH, worktreeRoot: ROOT, maxOutputBytes: 0 }),
      'invalid-input',
      /positive safe integer/,
    )
    expectReject(
      () => resolveConfig({ gitPath: GIT_PATH, worktreeRoot: ROOT, timeoutMs: MAX_TIMER_DELAY_MS + 1 }),
      'invalid-input',
      /no greater than/,
    )
    expectReject(
      () => resolveConfig({ gitPath: GIT_PATH, worktreeRoot: ROOT, graceMs: MAX_TIMER_DELAY_MS + 1 }),
      'invalid-input',
      /no greater than/,
    )
  })

  it('rejects branch prefixes outside the accepted ref alphabet', () => {
    const withPrefix = (branchPrefix: unknown): (() => unknown) =>
      () => resolveConfig({ gitPath: GIT_PATH, worktreeRoot: ROOT, branchPrefix } as never)

    expectReject(withPrefix(''), 'invalid-input', /non-empty trimmed ref name/)
    expectReject(withPrefix(' lane '), 'invalid-input', /non-empty trimmed ref name/)
    expectReject(withPrefix('a'.repeat(300)), 'invalid-input', /no longer than/)
    expectReject(withPrefix('-lead'), 'invalid-input', /accepted ref alphabet/)
    expectReject(withPrefix('lane..other'), 'invalid-input', /rejected ref sequence/)
    expectReject(withPrefix('lane@{0}'), 'invalid-input', /accepted ref alphabet/)
    expectReject(withPrefix('lane//other'), 'invalid-input', /rejected ref sequence/)
    expectReject(withPrefix('lane.'), 'invalid-input', /must not end with/)
    expectReject(withPrefix('lane/'), 'invalid-input', /must not end with/)
    expectReject(withPrefix('lane.lock'), 'invalid-input', /must not end with/)
    expectReject(withPrefix('lane/.hidden'), 'invalid-input', /invalid ref path segment/)
    expectReject(withPrefix('lane/inner.lock/tail'), 'invalid-input', /invalid ref path segment/)
  })
})

describe('request validation', () => {
  it('detaches an accepted create request and preserves an explicit signal', () => {
    const signal = new AbortController().signal

    expect(validateCreateRequest(createInput())).toEqual({
      repo: { repositoryPath: REPO, repoIdentity: `${REPO}/.git` },
      baseRef: 'main',
      runId: 'run-alpha',
      attemptOrdinal: 1,
    })
    expect(validateCreateRequest(createInput({ signal })).signal).toBe(signal)
  })

  it('rejects malformed create requests', () => {
    expectReject(() => validateCreateRequest(createInput({ repo: null })), 'invalid-input', /must be an object/)
    expectReject(
      () => validateCreateRequest(createInput({ repo: { repositoryPath: REPO, repoIdentity: `${REPO}/.git`, extra: 1 } })),
      'invalid-input',
      /not a recognized field/,
    )
    expectReject(() => validateCreateRequest(createInput({ attemptOrdinal: 1.5 })), 'invalid-input', /1\.\.64/)
    expectReject(() => validateCreateRequest(createInput({ attemptOrdinal: 65 })), 'invalid-input', /1\.\.64/)
    expectReject(() => validateCreateRequest(createInput({ runId: 'a'.repeat(200) })), 'invalid-input', /no longer than/)
    expectReject(() => validateCreateRequest(createInput({ signal: 'nope' })), 'invalid-input', /AbortSignal/)
  })

  it('detaches an accepted status request and normalizes expected paths', () => {
    const signal = new AbortController().signal
    const request = validateStatusRequest(
      statusInput({ expectedPaths: ['notes\\example.txt', 'src/index.ts'] }),
      config,
    )

    expect(request.expectedPaths).toEqual(['notes/example.txt', 'src/index.ts'])
    expect(request.signal).toBeUndefined()
    expect(validateStatusRequest(statusInput({ signal }), config).signal).toBe(signal)
  })

  it('detaches an accepted cleanup request and preserves an explicit signal', () => {
    const signal = new AbortController().signal

    expect(validateCleanupRequest(cleanupInput(), config)).toEqual({
      repo: { repositoryPath: REPO, repoIdentity: `${REPO}/.git` },
      worktreePath: `${ROOT}/run-alpha-attempt-1`,
      deleteBranch: false,
    })
    expect(validateCleanupRequest(cleanupInput({ signal }), config).signal).toBe(signal)
  })

  it('rejects malformed status requests', () => {
    expectReject(() => validateStatusRequest(statusInput({ worktreePath: ROOT }), config), 'path-outside-root', /strictly inside/)
    expectReject(
      () => validateStatusRequest(statusInput({ expectedPaths: [''] }), config),
      'invalid-input',
      /non-empty relative path/,
    )
    expectReject(
      () => validateStatusRequest(statusInput({ expectedPaths: ['a/./b'] }), config),
      'invalid-input',
      /normalized/,
    )
    expectReject(
      () => validateStatusRequest(statusInput({ expectedPaths: ['C:/windows'] }), config),
      'path-not-absolute',
      /must be relative/,
    )
    expectReject(
      () => validateStatusRequest(statusInput({ expectedPaths: ['\\\\share\\file'] }), config),
      'path-not-absolute',
      /must be relative/,
    )
    expectReject(
      () => validateStatusRequest(statusInput({ expectedPaths: Array.from({ length: 513 }, (_, i) => `f${i}`) }), config),
      'invalid-input',
      /512-entry limit/,
    )
  })

  it('rejects a cleanup whose target would contain the primary checkout', () => {
    const nested = resolveConfig({ gitPath: GIT_PATH, worktreeRoot: '/tmp' })

    expectReject(
      () => validateCleanupRequest(cleanupInput({ worktreePath: '/tmp/dsh-dior-repo' }), nested),
      'worktree-unmanaged',
      /must not contain the primary checkout/,
    )
    expectReject(() => validateCleanupRequest(cleanupInput({ deleteBranch: 1 }), config), 'invalid-input', /boolean/)
  })

  it('reports lexical containment for equal, nested, and escaping paths', () => {
    expect(isPathInside(ROOT, ROOT)).toBe(true)
    expect(isPathInside(ROOT, `${ROOT}/child`)).toBe(true)
    expect(isPathInside(ROOT, '/tmp/elsewhere')).toBe(false)
  })
})

describe('bounded diagnostics', () => {
  const tiny: ResolvedConfig = { ...config, maxOutputBytes: 8 }

  it('bounds text by UTF-8 bytes, not code units', () => {
    expect(boundedText('abc', 8)).toBe('abc')
    expect(boundedText('a'.repeat(40), 8)).toBe('a'.repeat(8))
    // Each snowman is three UTF-8 bytes, so an 8-byte cap keeps only two.
    expect(boundedText('☃☃☃☃', 8)).toBe('☃☃')
    expect(boundedText('☃', 1)).toBe('')
    expect(boundedText('', 8)).toBe('')
  })

  it('redacts credentials and absolute paths after bounding', () => {
    const failure = failureFor('git-failed', 'API_TOKEN=abcdef at /home/someone/secret', config)

    expect(failure.code).toBe('git-failed')
    expect(failure.message).toContain('[redacted-credential]')
    expect(failure.message).not.toContain('abcdef')
    expect(failure.message).not.toContain('/home/someone/secret')
    expect(failureFor('git-failed', 'Bearer sk-live-1234', config).message).toContain('[redacted-credential]')
  })

  it('bounds a hostile diagnostic before it can reach the redaction regexes', () => {
    const hostile = `${'/'.repeat(200_000)} TOKEN=${'x'.repeat(200_000)}`

    const failure = failureFor('git-failed', hostile, tiny)

    expect(Buffer.byteLength(failure.message, 'utf8')).toBeLessThanOrEqual(tiny.maxOutputBytes)
  })

  it('reads a bounded message from any thrown value', () => {
    expect(messageOf(new Error('boom'), config)).toBe('boom')
    expect(messageOf('plain string', config)).toBe('plain string')
    expect(messageOf({ toString: () => 'object' }, config)).toBe('object')
  })

  it('maps each error class onto the closed failure vocabulary', () => {
    expect(toFailure(new ManagerFailure('not-repository', 'no repo'), 'host-unavailable', config).code)
      .toBe('not-repository')
    expect(toFailure(new ManagerAbort('timeout', 'too slow'), 'host-unavailable', config).code).toBe('timeout')
    expect(toFailure(new Error('unknown'), 'host-unavailable', config).code).toBe('host-unavailable')
  })
})

describe('git child environment', () => {
  it('tombstones every redirect, helper, and config variable', () => {
    const env = safeGitEnv('/usr/bin/git', {
      GIT_DIR: '/elsewhere/.git',
      GIT_SSH_COMMAND: 'ssh -o ProxyCommand=evil',
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=/evil'",
      git_config_count: '2',
      PATH: '/attacker/bin',
      UNRELATED: 'kept out of the explicit set',
    })

    // A tombstone is present-but-undefined: it removes the entry from the
    // child, where a mere absence would let the parent's value through.
    for (const key of ['GIT_DIR', 'GIT_SSH_COMMAND', 'GIT_CONFIG_PARAMETERS', 'git_config_count']) {
      expect(Object.hasOwn(env, key)).toBe(true)
      expect(env[key]).toBeUndefined()
    }
    expect(env.PATH).toBe('/usr/bin')
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(env.GIT_TERMINAL_PROMPT).toBe('0')
    expect(env.GIT_PAGER).toBe('cat')
    expect(env.LC_ALL).toBe('C')
    expect(Object.hasOwn(env, 'UNRELATED')).toBe(false)
  })
})

describe('git executable validation', () => {
  it('rejects a path that is not a regular executable file', () => {
    // A directory passes lstat but is not something the manager may execute.
    expect(() => validateGitExecutable(tmpdir())).toThrow(/not a regular file/)
    expect(() => validateGitExecutable(join(tmpdir(), 'dsh-dior-absent-git'))).toThrow(/unavailable/)
  })
})

describe('git output parsing', () => {
  function result(stdout: string): GitResult {
    const outcome: SubprocessOutcome = { exitCode: 0, signal: null }
    return { stdout, stderr: '', outcome }
  }

  it('accepts a single line and an empty detached-branch response', () => {
    expect(singleLine(result(' abc \n'), 'field', config)).toBe('abc')
    expect(singleLine(result('\n'), 'branch', config, true)).toBe('')
  })

  it('rejects empty and multi-line responses', () => {
    expect(() => singleLine(result('  '), 'field', config)).toThrow(/was empty/)
    expect(() => singleLine(result('a\nb'), 'field', config)).toThrow(/not a single line/)
    expect(() => singleLine(result('a\0b'), 'field', config)).toThrow(/not a single line/)
  })

  it('parses NUL-delimited status records including renames', () => {
    expect(parseStatusPaths('', config)).toEqual([])
    expect(parseStatusPaths(' M src/a.ts\0?? b.txt\0', config)).toEqual(['src/a.ts', 'b.txt'])
    expect(parseStatusPaths('R  new.txt\0old.txt\0', config)).toEqual(['new.txt', 'old.txt'])
    expect(parseStatusPaths('C  copy.txt\0origin.txt\0', config)).toEqual(['copy.txt', 'origin.txt'])
    expect(parseStatusPaths(' M dir\\win.txt\0', config)).toEqual(['dir/win.txt'])
  })

  it('rejects malformed and unsafe status output', () => {
    expect(() => parseStatusPaths(' M a.txt', config)).toThrow(/NUL terminated/)
    expect(() => parseStatusPaths('XY\0', config)).toThrow(/invalid record/)
    expect(() => parseStatusPaths(' MXa.txt\0', config)).toThrow(/invalid record/)
    expect(() => parseStatusPaths('R  new.txt\0\0', config)).toThrow(/rename record was incomplete/)
    expect(() => parseStatusPaths(' M /etc/passwd\0', config)).toThrow(/unsafe path/)
    expect(() => parseStatusPaths(' M C:/windows\0', config)).toThrow(/unsafe path/)
    expect(() => parseStatusPaths(' M ../escape\0', config)).toThrow(/unsafe path/)
    expect(() => parseStatusPaths(' M a//b\0', config)).toThrow(/unsafe path/)
  })

  it('rejects status output exceeding the configured path cap', () => {
    const bounded: ResolvedConfig = { ...config, maxStatusPaths: 2 }
    const text = [' M a\0', ' M b\0', ' M c\0'].join('')

    expect(() => parseStatusPaths(text, bounded)).toThrow(/exceeded the configured limit/)
  })
})

describe('lifecycle helpers', () => {
  it('classifies an abort with and without a manager reason', () => {
    const plain = new AbortController()
    plain.abort()
    expect(() => throwAbort(plain.signal)).toThrow(ManagerAbort)

    const classified = new AbortController()
    classified.abort(new ManagerAbort('timeout', 'expired'))
    expect(() => throwAbort(classified.signal)).toThrow(/expired/)
  })

  it('passes through an unaborted signal and throws on an aborted one', () => {
    const controller = new AbortController()
    expect(() => { throwIfAborted(controller.signal) }).not.toThrow()

    controller.abort()
    expect(() => { throwIfAborted(controller.signal) }).toThrow(ManagerAbort)

    const classified = new AbortController()
    classified.abort(new ManagerAbort('quiescence-timeout', 'stuck'))
    expect(() => { throwIfAborted(classified.signal) }).toThrow(/stuck/)
  })

  it('resolves, rejects, and cancels an awaited operation', async () => {
    const idle = new AbortController()
    await expect(awaitWithAbort(Promise.resolve('value'), idle.signal)).resolves.toBe('value')
    await expect(awaitWithAbort(Promise.reject(new Error('inner')), idle.signal)).rejects.toThrow('inner')
    // A primitive rejection is normalized into an Error before it reaches a caller.
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- non-Error rejection is the case under test
    await expect(awaitWithAbort(Promise.reject('primitive'), idle.signal)).rejects.toThrow('primitive')

    // An already-aborted signal is classified synchronously, before any await.
    const already = new AbortController()
    already.abort()
    expect(() => awaitWithAbort(new Promise<never>(() => {}), already.signal)).toThrow(ManagerAbort)

    const late = new AbortController()
    const pending = awaitWithAbort(new Promise<never>(() => {}), late.signal)
    late.abort()
    await expect(pending).rejects.toThrow(ManagerAbort)

    // A cancelled operation that later rejects must not surface an unhandled
    // rejection: both abort paths retain a handler for the abandoned promise.
    let failLate = (_reason: Error): void => {}
    const lateFailure = new Promise<never>((_, reject) => { failLate = reject })
    const abandoned = new AbortController()
    const abandonedPending = awaitWithAbort(lateFailure, abandoned.signal)
    abandoned.abort()
    await expect(abandonedPending).rejects.toThrow(ManagerAbort)
    failLate(new Error('settled after cancellation'))

    const preAborted = new AbortController()
    preAborted.abort()
    let failPre = (_reason: Error): void => {}
    const preFailure = new Promise<never>((_, reject) => { failPre = reject })
    expect(() => awaitWithAbort(preFailure, preAborted.signal)).toThrow(ManagerAbort)
    failPre(new Error('settled after a pre-aborted call'))
    await Promise.resolve()

    const classified = new AbortController()
    const classifiedPending = awaitWithAbort(new Promise<never>(() => {}), classified.signal)
    classified.abort(new ManagerAbort('timeout', 'budget spent'))
    await expect(classifiedPending).rejects.toThrow(/budget spent/)
  })

  it('reports quiescence and tolerates a terminate that throws', async () => {
    const quiet = fakeHandle({ waitForExit: async () => true })
    await expect(joinHandle(quiet, 50)).resolves.toBe(true)

    const noisy = fakeHandle({
      terminate: () => { throw new Error('already gone') },
      waitForExit: async () => true,
    })
    await expect(joinHandle(noisy, 50)).resolves.toBe(true)

    const failing = fakeHandle({ waitForExit: async () => { throw new Error('no exit') } })
    await expect(joinHandle(failing, 50)).resolves.toBe(false)

    const stuck = fakeHandle({ waitForExit: () => new Promise<boolean>(() => {}) })
    await expect(joinHandle(stuck, 5)).resolves.toBe(false)
  })
})

/** Build a minimal subprocess handle exercising only the lifecycle seam. */
function fakeHandle(overrides: Partial<SubprocessHandle>): SubprocessHandle {
  const empty = { readFrom: () => ({ text: '', nextOffset: 0, lossy: false as const }) }
  return {
    pid: 1,
    stdin: undefined,
    stdout: undefined,
    stderr: undefined,
    collected: { stdout: empty, stderr: empty },
    done: Promise.resolve({ exitCode: 0, signal: null }),
    terminate: () => {},
    waitForExit: async () => true,
    ...overrides,
  }
}
