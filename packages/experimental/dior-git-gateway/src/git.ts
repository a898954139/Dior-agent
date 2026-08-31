/**
 * Bounded Git subprocess invocation for the Dior-agent git gateway.
 *
 * Git is reached only through the injected subprocess seam with explicit argv:
 * `argv[0]` is the exact configured executable, revalidated on every call, and
 * every argument is its own array element, so no caller text is word-split,
 * expanded, or interpreted by a shell.
 */

import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  DSH_ENV_PREFIX,
  SENSITIVE_ENV_PATTERN,
  type SubprocessHandle,
  type SubprocessOutcome,
  type SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { GatewayAbort, GatewayFailure, boundedText } from './errors.ts'
import { awaitWithAbort, joinHandle, throwIfAborted } from './lifecycle.ts'
import type { ResolvedConfig } from './validation.ts'

/** Result of one bounded subprocess invocation. */
export interface CommandResult {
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

/** A non-existent per-process config root; no directory is created by this gateway. */
const SAFE_CONFIG_HOME = `${tmpdir()}/dsh-dior-gateway-no-config-${process.pid}-${randomUUID()}`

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
 * Validate one exact configured executable and return its canonical path.
 * @param path - configured absolute executable path.
 * @param label - executable name used in the rejection diagnostic.
 * @returns the canonical executable path.
 */
export function validateConfiguredExecutable(path: string, label: string): string {
  try {
    const info = lstatSync(path)
    if (!info.isFile()) throw new Error(`configured ${label} executable is not a regular file`)
    accessSync(path, constants.X_OK)
    const canonical = realpathSync(path)
    /* v8 ignore next -- lstat rejects symlink paths before this canonicality backstop. */
    if (canonical !== path) throw new Error(`configured ${label} executable is not canonical`)
    return canonical
  } catch (error: unknown) {
    /* v8 ignore next -- this function receives only Node filesystem errors after its own failure class. */
    if (error instanceof GatewayFailure) throw error
    throw new GatewayFailure('git-executable-invalid', `configured ${label} executable is unavailable: ${messageOf(error)}`)
  }
}

/**
 * Resolve and revalidate the configured Git executable before each invocation.
 *
 * The path is revalidated on every call rather than only at load: the file
 * could have been replaced since, and a check that stale would be decoration.
 *
 * @param config - gateway limits carrying the configured Git path.
 * @returns the canonical Git executable path.
 * @throws GatewayFailure when no Git is configured or the configured one is unusable.
 */
export function resolveGitPath(config: ResolvedConfig): string {
  if (config.gitPath === null) {
    throw new GatewayFailure(
      'git-executable-invalid',
      'no Git executable is configured; set config.gitPath before using a Git operation',
    )
  }
  return validateConfiguredExecutable(config.gitPath, 'Git')
}

/**
 * Run one Git operation through the subprocess seam with explicit argv.
 * @param ctx - context carrying the subprocess capability.
 * @param cwd - working directory for the child.
 * @param args - Git arguments after the fixed guards.
 * @param signal - operation cancellation signal.
 * @param config - gateway limits carrying the configured Git path.
 * @param allowNonZero - accept a non-zero exit instead of failing closed.
 * @returns bounded stdout, stderr, and exit facts.
 */
export function runGit(
  ctx: Context,
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  config: ResolvedConfig,
  allowNonZero = false,
): Promise<CommandResult> {
  const executable = resolveGitPath(config)
  return runCommand(ctx, {
    argv: [executable, ...GIT_ARGV_GUARDS, ...args],
    cwd,
    env: safeGitEnv(executable),
    label: `git ${args.join(' ')}`,
  }, signal, config, allowNonZero)
}

/** One fully-resolved child invocation. */
export interface CommandSpec {
  /** Complete argv; element 0 is a validated exact absolute executable. */
  readonly argv: readonly string[]
  /** Working directory for the child. */
  readonly cwd: string
  /** Explicit child environment. */
  readonly env: NodeJS.ProcessEnv
  /** Diagnostic label naming the invocation, never the child's own output. */
  readonly label: string
}

/**
 * Run one bounded child through the subprocess seam.
 * @param ctx - context carrying the subprocess capability.
 * @param spec - resolved argv, working directory, environment, and label.
 * @param signal - operation cancellation signal.
 * @param config - gateway output and grace limits.
 * @param allowNonZero - accept a non-zero exit instead of failing closed.
 * @returns bounded stdout, stderr, and exit facts.
 */
export async function runCommand(
  ctx: Context,
  spec: CommandSpec,
  signal: AbortSignal,
  config: ResolvedConfig,
  allowNonZero = false,
): Promise<CommandResult> {
  throwIfAborted(signal)
  const spawnSpec: SubprocessSpawnSpec = {
    argv: [...spec.argv],
    cwd: spec.cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: config.maxOutputBytes },
      stderr: { maxBytes: config.maxOutputBytes },
    },
    graceMs: config.graceMs,
    signal,
    env: spec.env,
  }
  let handle: SubprocessHandle
  try {
    handle = ctx.subprocess.spawn(spawnSpec)
  } catch (error: unknown) {
    throw new GatewayFailure('spawn-failed', boundedText(messageOf(error), config.maxOutputBytes))
  }

  try {
    const outcome = await awaitWithAbort(handle.done, signal)
    const stdout = readCollected(handle, 'stdout', config)
    const stderr = readCollected(handle, 'stderr', config)
    const quiesced = await joinHandle(handle, config.graceMs)
    if (!quiesced) throw new GatewayAbort('quiescence-timeout', `${spec.label} did not reach quiescence`)
    if (!allowNonZero && (outcome.exitCode !== 0 || outcome.signal !== null)) {
      const detail = stderr.length > 0 ? `: ${stderr}` : ''
      throw new GatewayFailure('git-failed', `${spec.label} exited unsuccessfully${detail}`)
    }
    return { stdout, stderr, outcome }
  } catch (error: unknown) {
    await joinHandle(handle, config.graceMs)
    if (error instanceof GatewayAbort || error instanceof GatewayFailure) throw error
    /* v8 ignore next -- awaitWithAbort raises GatewayAbort for the AbortError path. */
    if (error instanceof Error && error.name === 'AbortError') {
      throw new GatewayAbort('cancelled', `${spec.label} was cancelled`)
    }
    throw new GatewayFailure('spawn-failed', boundedText(messageOf(error), config.maxOutputBytes))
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

/**
 * Build the environment for the pull-request client.
 *
 * The client authenticates against a forge, so its credential variables are
 * kept rather than scrubbed; the Git redirection family is still removed so a
 * client that shells out to Git cannot be steered by ambient config.
 *
 * @param clientPath - validated absolute client executable path.
 * @param ambient - environment to scrub; defaults to this process's own.
 * @returns explicit child environment for the transport.
 */
export function transportEnv(clientPath: string, ambient: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...ambient }
  for (const key of DANGEROUS_GIT_ENV) env[key] = undefined
  for (const key of Object.keys(ambient)) {
    if (key.toUpperCase().startsWith('GIT_CONFIG')) env[key] = undefined
  }
  env.PATH = `${dirname(clientPath)}:${ambient.PATH ?? ''}`
  env.GIT_TERMINAL_PROMPT = '0'
  env.LC_ALL = 'C'
  env.LANG = 'C'
  return env
}

/**
 * Build the environment for a model-declared test command.
 *
 * Unlike `runGit`, this child's argv is not fixed by the gateway — it is
 * whatever command the node declared — so its base is the same
 * `scrubbedParentEnv()` scrub every other harness-managed child spawn starts
 * from (reimplemented here over the given `ambient` so the function stays
 * testable without mutating `process.env`): every credential-shaped name
 * (`KEY`/`PASSWORD`/`SECRET`/`TOKEN`) and every `DSH_*` harness-identity name
 * is dropped project-wide, which is strictly broader than `safeGitEnv`'s
 * name-heuristic scrub and matches this child's much wider range of possible
 * behavior. `DIOR_*` is swept in addition, since this package's own future
 * harness-identity variables would use that prefix and the shared scrub
 * cannot know it. The declared command can still invoke Git itself (a
 * `git`-based test runner, a pre-test hook), so the same Git redirection
 * family `safeGitEnv` tombstones — `GIT_SSH_COMMAND`, `GIT_CONFIG_PARAMETERS`,
 * and the rest — is tombstoned here too, without the rest of `safeGitEnv`'s
 * stricter isolation (fixed `HOME`, disabled pager), which a general test
 * command should not have imposed on it. `PATH` is kept so the declared
 * command resolves the same interpreters and tools a normal shell would.
 *
 * @param ambient - environment to scrub; defaults to this process's own.
 * @returns explicit child environment for a declared test command.
 */
export function safeTestEnv(ambient: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(ambient)) {
    if (value !== undefined && !SENSITIVE_ENV_PATTERN.test(key) && !key.toUpperCase().startsWith(DSH_ENV_PREFIX)) env[key] = value
  }
  for (const key of DANGEROUS_GIT_ENV) env[key] = undefined
  for (const key of Object.keys(ambient)) {
    if (key.toUpperCase().startsWith('GIT_CONFIG') || key.toUpperCase().startsWith('DIOR_')) env[key] = undefined
  }
  return env
}

/**
 * Read a collect-mode stream, preserving the complete-output bound for fake and
 * real providers. A reader reporting loss, spill, an invalid cursor, or an
 * over-cap value is not a trustworthy bounded collector, so it is rejected
 * before any byte conversion.
 */
function readCollected(handle: SubprocessHandle, stream: 'stdout' | 'stderr', config: ResolvedConfig): string {
  const reader = handle.collected[stream]
  if (reader === undefined) throw new GatewayFailure('output-overflow', `${stream} collector was unavailable`)
  const result = reader.readFrom(0)
  const lossy: unknown = result.lossy
  if (typeof result.text !== 'string' || lossy !== false || result.spillPath !== undefined) {
    throw new GatewayFailure('output-overflow', `${stream} collector was lossy or spilled`)
  }
  if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset < 0 || result.text.length > config.maxOutputBytes) {
    throw new GatewayFailure('output-overflow', `${stream} collector exceeded the configured bound`)
  }
  const textBytes = Buffer.byteLength(result.text, 'utf8')
  if (textBytes > config.maxOutputBytes || result.nextOffset < textBytes) {
    throw new GatewayFailure('output-overflow', `${stream} collector exceeded the configured byte bound`)
  }
  return result.text
}

/**
 * Validate one single-line Git response.
 * @param result - completed invocation.
 * @param field - field name used in the diagnostic.
 * @param config - gateway limits.
 * @param allowEmpty - accept empty output, as a detached HEAD reports.
 * @returns the trimmed bounded single-line value.
 */
export function singleLine(result: CommandResult, field: string, config: ResolvedConfig, allowEmpty = false): string {
  const value = result.stdout.trim()
  if (!allowEmpty && value.length === 0) {
    throw new GatewayFailure('git-output-invalid', `git ${field} output was empty`)
  }
  if (value.includes('\n') || value.includes('\r') || value.includes('\0')) {
    throw new GatewayFailure('git-output-invalid', `git ${field} output was not a single line`)
  }
  return boundedText(value, config.maxOutputBytes)
}

/**
 * Parse NUL-delimited porcelain-v1 status paths without accepting malformed output.
 * @param text - raw `git status -z` standard output.
 * @param maxPaths - inclusive cap on parsed paths.
 * @returns changed and untracked paths relative to the worktree.
 */
export function parseStatusPaths(text: string, maxPaths: number): string[] {
  if (text.length === 0) return []
  const records = text.split('\0')
  if (records[records.length - 1] !== '') {
    throw new GatewayFailure('git-output-invalid', 'git status output was not NUL terminated')
  }
  const paths: string[] = []
  for (let index = 0; index < records.length - 1; index += 1) {
    const record = records[index]
    if (record === undefined || record.length < 4 || record[2] !== ' ') {
      throw new GatewayFailure('git-output-invalid', 'git status output contained an invalid record')
    }
    const status = record.slice(0, 2)
    paths.push(safeStatusPath(record.slice(3)))
    if (status.includes('R') || status.includes('C')) {
      const renamed = records[++index]
      if (renamed === undefined || renamed.length === 0) {
        throw new GatewayFailure('git-output-invalid', 'git status rename record was incomplete')
      }
      paths.push(safeStatusPath(renamed))
    }
    if (paths.length > maxPaths) {
      throw new GatewayFailure('output-overflow', 'git status changed-path count exceeded the configured limit')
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
    throw new GatewayFailure('git-output-invalid', 'git status output contained an unsafe path')
  }
  return path
}

/** Keep errors bounded before they reach the public result. */
function messageOf(error: unknown): string {
  /* v8 ignore next -- awaitWithAbort normalizes primitive rejections to Error instances. */
  return error instanceof Error ? error.message : String(error)
}
