/** Git subprocess inspection for the Dior-agent explicit-worktree verifier. */

import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SubprocessHandle,
  SubprocessOutputRead,
  SubprocessOutcome,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { VerificationAbort, VerificationFailure, boundedText, failureFor } from './errors.ts'
import { awaitWithAbort, joinHandle, throwIfAborted } from './lifecycle.ts'
import type { ResolvedConfig } from './validation.ts'
import type {
  WorktreeDiffCheck,
  WorktreeIdentity,
  WorktreeVerificationFailure,
  WorktreeVerifyRequest,
} from './types.ts'

/** Result of one bounded Git subprocess. */
interface GitResult {
  readonly stdout: string
  readonly stderr: string
  readonly outcome: SubprocessOutcome
}

/** All repository facts plus mismatches found while comparing expected values. */
export interface GitFacts {
  readonly identity: WorktreeIdentity
  readonly clean: boolean
  readonly diff: WorktreeDiffCheck
  readonly failures: readonly WorktreeVerificationFailure[]
}

/** Ambient variables that could redirect Git, invoke helpers, or load config. */
const DANGEROUS_GIT_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_DIFF_OPTS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_PROXY_COMMAND',
  'GIT_ASKPASS',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_PAGER',
  'GIT_TRACE',
  'GIT_TRACE2',
  'GIT_TRACE_PACKET',
  'GIT_TRACE_PERFORMANCE',
  'GIT_TRACE_SETUP',
  'GIT_ATTR_NOSYSTEM',
] as const

/** Null device used to disable system/global Git configuration and hooks. */
/* v8 ignore next -- CI runs on POSIX; Windows uses its native null device. */
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

/** A non-existent per-process config root; no directory is created by verification. */
const SAFE_CONFIG_HOME = `${tmpdir()}/dsh-dior-no-config-${process.pid}-${randomUUID()}`

/** Git command-line controls that disable hooks, fsmonitor, and pager execution. */
const GIT_ARGV_GUARDS = [
  '--no-optional-locks',
  '--no-pager',
  '-c', 'core.fsmonitor=false',
  '-c', `core.hooksPath=${NULL_DEVICE}`,
  '-c', 'diff.external=',
  '-c', 'core.untrackedCache=false',
] as const

/** Local Git keys whose values can execute repository-controlled programs. */
const UNSAFE_LOCAL_CONFIG_REGEXP = '^(filter\\..+\\.(clean|smudge|process|required)|diff\\.external|diff\\..+\\.(command|textconv|cachetextconv))$'

/**
 * Validate one exact configured Git executable and return its canonical path.
 * @param path - configured absolute executable path.
 * @returns the canonical executable path.
 */
export function validateGitExecutable(path: string): string {
  let info
  try {
    info = lstatSync(path)
    if (!info.isFile()) throw new Error('configured Git executable is not a regular file')
    accessSync(path, constants.X_OK)
    const canonical = realpathSync(path)
    /* v8 ignore next -- lstat rejects symlink paths before this canonicality backstop. */
    if (canonical !== path) throw new Error('configured Git executable is not canonical')
    return canonical
  } catch (error: unknown) {
    /* v8 ignore next -- this function receives only Node filesystem errors after its own failure class. */
    if (error instanceof VerificationFailure) throw error
    throw new VerificationFailure('git-executable-invalid', `configured Git executable is unavailable: ${messageOf(error)}`)
  }
}

/**
 * Read all required Git identity and status facts independently.
 * @param ctx - context carrying the subprocess capability.
 * @param request - validated worktree request.
 * @param canonicalWorktree - canonical Host worktree path.
 * @param signal - operation cancellation signal.
 * @param config - verifier limits.
 * @returns independently observed Git facts and mismatches.
 */
export async function inspectGit(
  ctx: Context,
  request: WorktreeVerifyRequest,
  canonicalWorktree: string,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<GitFacts> {
  const inside = singleLine(await runGit(ctx, request.worktreePath, ['rev-parse', '--is-inside-work-tree'], signal, config), 'inside', config)
  if (inside !== 'true') throw new VerificationFailure('not-repository', 'Git did not identify an inside-work-tree checkout')
  const topLevelRaw = singleLine(await runGit(ctx, request.worktreePath, ['rev-parse', '--show-toplevel'], signal, config), 'top-level', config)
  const gitDirRaw = singleLine(await runGit(ctx, request.worktreePath, ['rev-parse', '--absolute-git-dir'], signal, config), 'git-dir', config)
  const commonDirRaw = singleLine(await runGit(ctx, request.worktreePath, ['rev-parse', '--git-common-dir'], signal, config), 'common-dir', config)
  const head = singleLine(await runGit(ctx, request.worktreePath, ['rev-parse', 'HEAD'], signal, config), 'HEAD', config)
  const branchRaw = singleLine(await runGit(ctx, request.worktreePath, ['branch', '--show-current'], signal, config), 'branch', config, true)
  const localConfig = await runGit(
    ctx,
    request.worktreePath,
    ['config', '--local', '--null', '--get-regexp', UNSAFE_LOCAL_CONFIG_REGEXP],
    signal,
    config,
    true,
  )
  if (localConfig.outcome.signal !== null || (localConfig.outcome.exitCode !== 0 && localConfig.outcome.exitCode !== 1)) {
    throw new VerificationFailure('git-failed', 'Git local configuration could not be inspected')
  }
  if (localConfig.stdout.length > 0) {
    throw new VerificationFailure('unsafe-git-config', 'repository Git config contains executable filters or diff helpers')
  }
  const status = await runGit(
    ctx,
    request.worktreePath,
    ['status', '--porcelain=v1', '--untracked-files=all', '-z'],
    signal,
    config,
  )
  const diffCheck = await runGit(
    ctx,
    request.worktreePath,
    ['diff', '--no-ext-diff', '--no-textconv', '--check', '--'],
    signal,
    config,
    true,
  )
  const paths = parseStatusPaths(status.stdout, config)
  const expectedPaths = new Set(request.artifacts.map(artifact => artifact.relativePath))
  const unexpectedPaths = paths.filter(path => !expectedPaths.has(path))
  const diff: WorktreeDiffCheck = {
    passed: unexpectedPaths.length === 0 && diffCheck.outcome.exitCode === 0 && diffCheck.outcome.signal === null,
    checkPassed: diffCheck.outcome.exitCode === 0 && diffCheck.outcome.signal === null,
    paths,
    unexpectedPaths,
  }
  const topLevel = await canonicalGitPath(request.worktreePath, topLevelRaw)
  const gitDir = await canonicalGitPath(request.worktreePath, gitDirRaw)
  const repoIdentity = await canonicalGitPath(request.worktreePath, commonDirRaw)
  const branch = branchRaw === '' ? null : branchRaw
  const identity: WorktreeIdentity = {
    topLevel,
    repoIdentity,
    gitDir,
    head,
    branch,
    detached: branch === null,
  }
  const failures: WorktreeVerificationFailure[] = []
  if (topLevel !== canonicalWorktree) {
    failures.push(failureFor('top-level-mismatch', `Git top-level ${topLevel} does not match worktreePath`, config))
  }
  const expectedRepo = await canonicalExpectedPath(request.expected.repoIdentity)
  if (repoIdentity !== expectedRepo) {
    failures.push(failureFor('repo-identity-mismatch', `Git repository identity ${repoIdentity} does not match expected`, config))
  }
  if (head !== request.expected.head) {
    failures.push(failureFor('head-mismatch', `Git HEAD ${head} does not match expected`, config))
  }
  if (branch !== request.expected.branch) {
    failures.push(failureFor('branch-mismatch', `Git branch ${String(branch)} does not match expected ${String(request.expected.branch)}`, config))
  }
  if (unexpectedPaths.length > 0) failures.push(failureFor('diff-mismatch', 'Git changed paths include entries outside the artifact manifest', config))
  if (!diff.checkPassed) failures.push(failureFor('diff-check-failed', 'git diff --check reported whitespace errors', config))
  return { identity, clean: paths.length === 0, diff, failures }
}

/** Run one Git operation through the subprocess seam with explicit argv and bounded collect output. */
async function runGit(
  ctx: Context,
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  config: ResolvedConfig,
  allowNonZero = false,
): Promise<GitResult> {
  throwIfAborted(signal)
  const executable = validateGitExecutable(config.gitPath)
  /* v8 ignore next -- config.gitPath is canonicalized at load and revalidated before every call. */
  if (executable !== config.gitPath) {
    throw new VerificationFailure('git-executable-invalid', 'configured Git executable changed after load')
  }
  const spec: SubprocessSpawnSpec = {
    argv: [config.gitPath, ...GIT_ARGV_GUARDS, ...args],
    cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: config.maxOutputBytes },
      stderr: { maxBytes: config.maxOutputBytes },
    },
    graceMs: config.graceMs,
    signal,
    env: safeGitEnv(config.gitPath),
  }
  let handle: SubprocessHandle
  try {
    handle = ctx.subprocess.spawn(spec)
  } catch (error: unknown) {
    throw new VerificationFailure('git-spawn-failed', boundedText(messageOf(error), config.maxOutputBytes))
  }

  try {
    const outcome = await awaitWithAbort(handle.done, signal)
    const stdout = readCollected(handle, 'stdout', config)
    const stderr = readCollected(handle, 'stderr', config)
    if (!allowNonZero && (outcome.exitCode !== 0 || outcome.signal !== null)) {
      const detail = stderr.text.length > 0 ? `: ${stderr.text}` : ''
      const quiesced = await joinHandle(handle, config.graceMs)
      if (!quiesced) throw new VerificationAbort('quiescence-timeout', 'Git subprocess did not reach quiescence')
      throw new VerificationFailure(
        'git-failed',
        `git ${args.join(' ')} exited unsuccessfully${detail}`,
      )
    }
    const quiesced = await joinHandle(handle, config.graceMs)
    if (!quiesced) throw new VerificationAbort('quiescence-timeout', 'Git subprocess did not reach quiescence')
    return { stdout: stdout.text, stderr: stderr.text, outcome }
  } catch (error: unknown) {
    if (error instanceof VerificationAbort) {
      await joinHandle(handle, config.graceMs)
      throw error
    }
    if (error instanceof Error && error.name === 'AbortError') {
      await joinHandle(handle, config.graceMs)
      throw new VerificationAbort('cancelled', 'Git subprocess was cancelled')
    }
    await joinHandle(handle, config.graceMs)
    if (error instanceof VerificationFailure) throw error
    throw new VerificationFailure('git-spawn-failed', boundedText(messageOf(error), config.maxOutputBytes))
  }
}

/** Build an explicit safe environment layered after the subprocess scrub. */
function safeGitEnv(gitPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: dirname(gitPath),
    HOME: SAFE_CONFIG_HOME,
    XDG_CONFIG_HOME: SAFE_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_CONFIG_SYSTEM: NULL_DEVICE,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    PAGER: 'cat',
    LC_ALL: 'C',
    LANG: 'C',
  }
  for (const key of DANGEROUS_GIT_ENV) env[key] = undefined
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase().startsWith('GIT_CONFIG')) env[key] = undefined
  }
  env.GIT_CONFIG_GLOBAL = NULL_DEVICE
  env.GIT_CONFIG_SYSTEM = NULL_DEVICE
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_COUNT = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_PAGER = 'cat'
  return env
}

/** Read a collect-mode stream, preserving the complete-output bound for fake and real providers. */
function readCollected(handle: SubprocessHandle, stream: 'stdout' | 'stderr', config: ResolvedConfig): SubprocessOutputRead {
  const reader = handle.collected[stream]
  if (reader === undefined) throw new VerificationFailure('git-output-invalid', `Git ${stream} collector was unavailable`)
  const result = reader.readFrom(0)
  // A reader that reports loss, spill, an invalid cursor, or an over-cap text
  // value is not a trustworthy bounded collector. Reject before any byte
  // conversion so a remote/nonconforming provider cannot force an allocation.
  const lossy: unknown = result.lossy
  if (typeof result.text !== 'string' || lossy !== false || result.spillPath !== undefined) {
    throw new VerificationFailure('output-overflow', `Git ${stream} collector was lossy or spilled`)
  }
  if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset < 0 || result.text.length > config.maxOutputBytes) {
    throw new VerificationFailure('output-overflow', `Git ${stream} collector exceeded the configured bound`)
  }
  const textBytes = Buffer.byteLength(result.text, 'utf8')
  if (textBytes > config.maxOutputBytes || result.nextOffset < textBytes) {
    throw new VerificationFailure('output-overflow', `Git ${stream} collector exceeded the configured byte bound`)
  }
  return {
    text: result.text,
    nextOffset: result.nextOffset,
    lossy: false,
  }
}

/** Canonicalize one Git path output relative to the worktree when necessary. */
async function canonicalGitPath(cwd: string, value: string): Promise<string> {
  const path = resolve(cwd, value)
  try {
    return await realpath(path)
  } catch (error: unknown) {
    throw new VerificationFailure('repo-identity-unavailable', `Git identity path could not be canonicalized: ${messageOf(error)}`)
  }
}

/** Canonicalize an expected absolute identity and fail closed when it is absent. */
async function canonicalExpectedPath(value: string): Promise<string> {
  try {
    return await realpath(value)
  } catch (error: unknown) {
    throw new VerificationFailure('repo-identity-unavailable', `expected repository identity could not be canonicalized: ${messageOf(error)}`)
  }
}

/** Parse NUL-delimited porcelain-v1 paths without accepting malformed output. */
function parseStatusPaths(text: string, config: ResolvedConfig): string[] {
  if (text.length === 0) return []
  const records = text.split('\0')
  if (records[records.length - 1] !== '') throw new VerificationFailure('git-output-invalid', 'Git status output was not NUL terminated')
  const paths: string[] = []
  for (let index = 0; index < records.length - 1; index += 1) {
    const record = records[index]
    if (record === undefined || record.length < 4 || record[2] !== ' ') {
      throw new VerificationFailure('git-output-invalid', 'Git status output contained an invalid record')
    }
    const status = record.slice(0, 2)
    const path = safeStatusPath(record.slice(3))
    paths.push(path)
    if (status.includes('R') || status.includes('C')) {
      const renamed = records[++index]
      if (renamed === undefined || renamed.length === 0) throw new VerificationFailure('git-output-invalid', 'Git status rename record was incomplete')
      paths.push(safeStatusPath(renamed))
    }
    if (paths.length > config.maxStatusPaths) throw new VerificationFailure('output-overflow', 'Git status changed-path count exceeded the configured limit')
  }
  return paths
}

/** Validate both primary and secondary porcelain paths with one exact fence. */
function safeStatusPath(value: string): string {
  const path = value.replaceAll('\\', '/')
  if (
    path.length === 0
    || path.startsWith('/')
    || /^[A-Za-z]:\//.test(path)
    || path.split('/').some(segment => segment === '..' || segment === '')
  ) {
    throw new VerificationFailure('git-output-invalid', 'Git status output contained an unsafe path')
  }
  return path
}

/** Validate one single-line Git response; detached branch output may be empty. */
function singleLine(result: GitResult, field: string, config: ResolvedConfig, allowEmpty = false): string {
  const value = result.stdout.trim()
  if (!allowEmpty && value.length === 0) throw new VerificationFailure('git-output-invalid', `Git ${field} output was empty`)
  if (value.includes('\n') || value.includes('\r') || value.includes('\0')) {
    throw new VerificationFailure('git-output-invalid', `Git ${field} output was not a single line`)
  }
  return boundedText(value, config.maxOutputBytes)
}

/** Keep errors bounded before they reach the public result. */
function messageOf(error: unknown): string {
  /* v8 ignore next -- awaitWithAbort normalizes primitive rejections to Error instances. */
  return error instanceof Error ? error.message : String(error)
}
