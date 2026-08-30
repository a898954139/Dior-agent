/** Bounded Git subprocess invocation for the Dior-agent worktree manager. */

import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessOutputRead,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { ManagerAbort, ManagerFailure, boundedText } from './errors.ts'
import { awaitWithAbort, joinHandle, throwIfAborted } from './lifecycle.ts'
import type { ResolvedConfig } from './validation.ts'

/** Result of one bounded Git subprocess. */
export interface GitResult {
  /** Bounded standard output text. */
  readonly stdout: string
  /** Bounded standard error text. */
  readonly stderr: string
  /** Exit facts reported by the subprocess seam. */
  readonly outcome: SubprocessOutcome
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

/** A non-existent per-process config root; no directory is created by this manager. */
const SAFE_CONFIG_HOME = `${tmpdir()}/dsh-dior-manager-no-config-${process.pid}-${randomUUID()}`

/** Git command-line controls that disable hooks, fsmonitor, and pager execution. */
const GIT_ARGV_GUARDS = [
  '--no-optional-locks',
  '--no-pager',
  '-c', 'core.fsmonitor=false',
  '-c', `core.hooksPath=${NULL_DEVICE}`,
  '-c', 'diff.external=',
  '-c', 'core.untrackedCache=false',
] as const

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
    if (error instanceof ManagerFailure) throw error
    throw new ManagerFailure('git-executable-invalid', `configured Git executable is unavailable: ${messageOf(error)}`)
  }
}

/**
 * Run one Git operation through the subprocess seam with explicit argv.
 *
 * Git is never reached through a shell: `argv[0]` is the exact configured
 * executable, revalidated on every call, and every argument is a separate
 * array element, so no caller-supplied text is ever word-split or expanded.
 *
 * @param ctx - context carrying the subprocess capability.
 * @param cwd - working directory for the child.
 * @param args - Git arguments after the fixed guards.
 * @param signal - operation cancellation signal.
 * @param config - manager limits.
 * @param allowNonZero - accept a non-zero exit instead of failing closed.
 * @returns bounded stdout, stderr, and exit facts.
 */
export async function runGit(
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
    throw new ManagerFailure('git-executable-invalid', 'configured Git executable changed after load')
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
    throw new ManagerFailure('git-spawn-failed', boundedText(messageOf(error), config.maxOutputBytes))
  }

  try {
    const outcome = await awaitWithAbort(handle.done, signal)
    const stdout = readCollected(handle, 'stdout', config)
    const stderr = readCollected(handle, 'stderr', config)
    if (!allowNonZero && (outcome.exitCode !== 0 || outcome.signal !== null)) {
      const detail = stderr.text.length > 0 ? `: ${stderr.text}` : ''
      const quiesced = await joinHandle(handle, config.graceMs)
      if (!quiesced) throw new ManagerAbort('quiescence-timeout', 'Git subprocess did not reach quiescence')
      throw new ManagerFailure('git-failed', `git ${args.join(' ')} exited unsuccessfully${detail}`)
    }
    const quiesced = await joinHandle(handle, config.graceMs)
    if (!quiesced) throw new ManagerAbort('quiescence-timeout', 'Git subprocess did not reach quiescence')
    return { stdout: stdout.text, stderr: stderr.text, outcome }
  } catch (error: unknown) {
    if (error instanceof ManagerAbort) {
      await joinHandle(handle, config.graceMs)
      throw error
    }
    if (error instanceof Error && error.name === 'AbortError') {
      await joinHandle(handle, config.graceMs)
      throw new ManagerAbort('cancelled', 'Git subprocess was cancelled')
    }
    await joinHandle(handle, config.graceMs)
    if (error instanceof ManagerFailure) throw error
    throw new ManagerFailure('git-spawn-failed', boundedText(messageOf(error), config.maxOutputBytes))
  }
}

/**
 * Build an explicit safe environment layered after the subprocess scrub.
 *
 * Every variable that could redirect Git, run a helper program, or inject
 * configuration is tombstoned (set to `undefined`), which removes it from the
 * child rather than merely overriding it. `GIT_CONFIG*` is swept by prefix
 * because the family is open-ended — `GIT_CONFIG_PARAMETERS` alone can inject
 * arbitrary config, including `core.hooksPath`.
 *
 * @param gitPath - validated absolute Git executable path.
 * @param ambient - environment to scrub; defaults to this process's own.
 * @returns explicit child environment with tombstones for every unsafe entry.
 */
export function safeGitEnv(gitPath: string, ambient: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of DANGEROUS_GIT_ENV) env[key] = undefined
  for (const key of Object.keys(ambient)) {
    if (key.toUpperCase().startsWith('GIT_CONFIG')) env[key] = undefined
  }
  env.PATH = dirname(gitPath)
  env.HOME = SAFE_CONFIG_HOME
  env.XDG_CONFIG_HOME = SAFE_CONFIG_HOME
  env.GIT_CONFIG_GLOBAL = NULL_DEVICE
  env.GIT_CONFIG_SYSTEM = NULL_DEVICE
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_ATTR_NOSYSTEM = '1'
  env.GIT_CONFIG_COUNT = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_PAGER = 'cat'
  env.PAGER = 'cat'
  env.LC_ALL = 'C'
  env.LANG = 'C'
  return env
}

/** Read a collect-mode stream, preserving the complete-output bound for fake and real providers. */
function readCollected(handle: SubprocessHandle, stream: 'stdout' | 'stderr', config: ResolvedConfig): SubprocessOutputRead {
  const reader = handle.collected[stream]
  if (reader === undefined) throw new ManagerFailure('git-output-invalid', `Git ${stream} collector was unavailable`)
  const result = reader.readFrom(0)
  // A reader that reports loss, spill, an invalid cursor, or an over-cap text
  // value is not a trustworthy bounded collector. Reject before any byte
  // conversion so a nonconforming provider cannot force an allocation.
  const lossy: unknown = result.lossy
  if (typeof result.text !== 'string' || lossy !== false || result.spillPath !== undefined) {
    throw new ManagerFailure('output-overflow', `Git ${stream} collector was lossy or spilled`)
  }
  if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset < 0 || result.text.length > config.maxOutputBytes) {
    throw new ManagerFailure('output-overflow', `Git ${stream} collector exceeded the configured bound`)
  }
  const textBytes = Buffer.byteLength(result.text, 'utf8')
  if (textBytes > config.maxOutputBytes || result.nextOffset < textBytes) {
    throw new ManagerFailure('output-overflow', `Git ${stream} collector exceeded the configured byte bound`)
  }
  return { text: result.text, nextOffset: result.nextOffset, lossy: false }
}

/**
 * Validate one single-line Git response.
 * @param result - completed Git invocation.
 * @param field - field name used in the diagnostic.
 * @param config - manager limits.
 * @param allowEmpty - accept empty output, as a detached HEAD reports.
 * @returns the trimmed bounded single-line value.
 */
export function singleLine(result: GitResult, field: string, config: ResolvedConfig, allowEmpty = false): string {
  const value = result.stdout.trim()
  if (!allowEmpty && value.length === 0) {
    throw new ManagerFailure('git-output-invalid', `Git ${field} output was empty`)
  }
  if (value.includes('\n') || value.includes('\r') || value.includes('\0')) {
    throw new ManagerFailure('git-output-invalid', `Git ${field} output was not a single line`)
  }
  return boundedText(value, config.maxOutputBytes)
}

/**
 * Canonicalize one path and fail closed when it cannot be resolved.
 * @param path - absolute path to canonicalize.
 * @param code - failure code recorded when canonicalization fails.
 * @returns the canonical path.
 */
export async function canonicalPath(path: string, code: 'not-repository' | 'repo-identity-mismatch'): Promise<string> {
  try {
    return await realpath(path)
  } catch (error: unknown) {
    throw new ManagerFailure(code, `path could not be canonicalized: ${messageOf(error)}`)
  }
}

/**
 * Canonicalize one Git path response relative to the invoking worktree.
 * @param cwd - directory the Git command ran in.
 * @param value - path text reported by Git.
 * @param code - failure code recorded when canonicalization fails.
 * @returns the canonical path.
 */
export function canonicalGitPath(
  cwd: string,
  value: string,
  code: 'not-repository' | 'repo-identity-mismatch',
): Promise<string> {
  return canonicalPath(resolve(cwd, value), code)
}

/**
 * Parse NUL-delimited porcelain-v1 status paths without accepting malformed output.
 * @param text - raw `git status -z` standard output.
 * @param config - manager limits carrying the changed-path cap.
 * @returns changed and untracked paths relative to the worktree.
 */
export function parseStatusPaths(text: string, config: ResolvedConfig): string[] {
  if (text.length === 0) return []
  const records = text.split('\0')
  if (records[records.length - 1] !== '') {
    throw new ManagerFailure('git-output-invalid', 'Git status output was not NUL terminated')
  }
  const paths: string[] = []
  for (let index = 0; index < records.length - 1; index += 1) {
    const record = records[index]
    if (record === undefined || record.length < 4 || record[2] !== ' ') {
      throw new ManagerFailure('git-output-invalid', 'Git status output contained an invalid record')
    }
    const status = record.slice(0, 2)
    paths.push(safeStatusPath(record.slice(3)))
    if (status.includes('R') || status.includes('C')) {
      const renamed = records[++index]
      if (renamed === undefined || renamed.length === 0) {
        throw new ManagerFailure('git-output-invalid', 'Git status rename record was incomplete')
      }
      paths.push(safeStatusPath(renamed))
    }
    if (paths.length > config.maxStatusPaths) {
      throw new ManagerFailure('output-overflow', 'Git status changed-path count exceeded the configured limit')
    }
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
    throw new ManagerFailure('git-output-invalid', 'Git status output contained an unsafe path')
  }
  return path
}

/** Keep errors bounded before they reach the public result. */
function messageOf(error: unknown): string {
  /* v8 ignore next -- awaitWithAbort normalizes primitive rejections to Error instances. */
  return error instanceof Error ? error.message : String(error)
}
