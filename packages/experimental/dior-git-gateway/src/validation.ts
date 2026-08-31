/** Strict runtime validation for Dior-agent git gateway input and config. */

import { accessSync, constants, lstatSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { DEFAULT_SECURITY_TRIGGERS, SECURITY_TRIGGER_CLASSES } from './security-triggers.ts'
import type { ResolvedSecurityTriggers } from './security-triggers.ts'
import type {
  Config,
  GateEvidence,
  GitCommitRequest,
  GitGatewayErrorCode,
  GitPushRequest,
  PullRequestCreateRequest,
  SecurityTriggerClass,
  SecurityTriggerInput,
  TestClaim,
  VerifyTestsRequest,
} from './types.ts'

/** Default per-stream output cap. */
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
/** Default whole-operation timeout. */
export const DEFAULT_TIMEOUT_MS = 300_000
/** Default process termination grace. */
export const DEFAULT_GRACE_MS = 3_000
/** Default maximum argv element count for a declared command. */
export const DEFAULT_MAX_COMMAND_ARGS = 64
/** Default maximum total argv byte length for a declared command. */
export const DEFAULT_MAX_COMMAND_BYTES = 8 * 1024
/** Maximum delay representable by a Node timer. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647
/** Maximum accepted length of an attempt identity, repo identity, branch, or head. */
export const MAX_IDENTITY_LENGTH = 1_024
/** Default column the commit body prose is wrapped to. */
export const DEFAULT_COMMIT_BODY_COLUMNS = 72
/** Default maximum repository-relative paths one commit may stage. */
export const DEFAULT_MAX_STAGED_PATHS = 1_024
/** Default maximum bytes of diff text scanned for security-trigger content. */
export const DEFAULT_MAX_DIFF_SCAN_BYTES = 1_048_576
/** Maximum accepted length of one commit subject or prose paragraph. */
export const MAX_COMMIT_TEXT_LENGTH = 8_192
/** Maximum accepted gate-evidence entries on one commit or pull request. */
export const MAX_GATE_EVIDENCE = 64

/**
 * One request after validation, whose optional timeout is always resolved.
 *
 * The public request types leave `timeoutMs` optional because a caller may
 * omit it; validation resolves it against the configured default, so nothing
 * downstream re-derives a fallback.
 */
export type Validated<T> = Omit<T, 'timeoutMs'> & { readonly timeoutMs: number }

/** Fully resolved deployment limits used by the provider. */
export interface ResolvedConfig {
  /** Maximum bytes retained from each stdout/stderr stream. */
  readonly maxOutputBytes: number
  /** Default whole-operation timeout in milliseconds. */
  readonly timeoutMs: number
  /** Process termination and quiescence grace in milliseconds. */
  readonly graceMs: number
  /** Maximum accepted argv element count. */
  readonly maxCommandArgs: number
  /** Maximum accepted total argv byte length. */
  readonly maxCommandBytes: number
  /** Exact absolute Git executable path, or `null` when no Git operation is configured. */
  readonly gitPath: string | null
  /** Exact absolute pull-request client path, or `null` when none is configured. */
  readonly pullRequestClientPath: string | null
  /** Column the commit body prose is wrapped to. */
  readonly commitBodyColumns: number
  /** Maximum repository-relative paths one commit may stage. */
  readonly maxStagedPaths: number
  /** Compiled security-trigger pattern sets. */
  readonly securityTriggers: ResolvedSecurityTriggers
  /** Maximum bytes of diff text scanned for security-trigger content matches. */
  readonly maxDiffScanBytes: number
}

/** Input validation error; it is converted into a failed result before any spawn. */
export class GitGatewayInputError extends Error {
  /**
   * @param message - bounded caller-facing validation reason.
   * @param code - specific fail-closed input category.
   */
  constructor(message: string, readonly code: GitGatewayErrorCode = 'invalid-input') {
    super(message)
    this.name = 'GitGatewayInputError'
  }
}

const CONFIG_KEYS = new Set([
  'maxOutputBytes',
  'timeoutMs',
  'graceMs',
  'maxCommandArgs',
  'maxCommandBytes',
  'gitPath',
  'pullRequestClientPath',
  'commitBodyColumns',
  'maxStagedPaths',
  'securityTriggers',
  'maxDiffScanBytes',
])
const TRIGGER_KEYS = new Set(['paths', 'content'])
const COMMIT_KEYS = new Set([
  'worktreePath',
  'runId',
  'nodeId',
  'attemptId',
  'commitType',
  'commitScope',
  'subject',
  'bodyParagraphs',
  'gates',
  'expectedPaths',
  'authorName',
  'authorEmail',
  'timeoutMs',
  'signal',
])
const PUSH_KEYS = new Set(['worktreePath', 'nodeId', 'remote', 'branch', 'head', 'timeoutMs', 'signal'])
const PR_KEYS = new Set([
  'worktreePath',
  'nodeId',
  'branch',
  'targetBranch',
  'title',
  'bodyParagraphs',
  'evidence',
  'timeoutMs',
  'signal',
])
const GATE_KEYS = new Set(['name', 'receipt'])
const TRIGGER_INPUT_KEYS = new Set(['changedPaths', 'diffText'])
const VERIFY_KEYS = new Set([
  'worktreePath',
  'repoIdentity',
  'branch',
  'head',
  'command',
  'attemptId',
  'claim',
  'timeoutMs',
  'signal',
])
const CLAIM_KEYS = new Set(['passed'])

/** Return a short string for an unknown input value. */
function typeName(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** Assert a plain object with an exact set of keys. */
function plainObject(value: unknown, name: string, keys: ReadonlySet<string>): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GitGatewayInputError(`${name} must be an object, got ${typeName(value)}`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!keys.has(key)) throw new GitGatewayInputError(`${name}.${key} is not a recognized field`)
  }
  return record
}

/**
 * Check one non-empty, exact absolute, normalized filesystem path.
 * @param value - untrusted candidate path.
 * @param name - field name used in the rejection diagnostic.
 * @returns the same path once every check passes.
 */
export function exactAbsolutePath(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new GitGatewayInputError(`${name} must be a non-empty exact absolute path`)
  }
  if (value.includes('\0')) throw new GitGatewayInputError(`${name} contains a NUL byte`)
  if (!isAbsolute(value)) throw new GitGatewayInputError(`${name} must be absolute`, 'path-not-absolute')
  const segments = value.split(/[\\/]/)
  if (segments.some(segment => segment === '..')) {
    throw new GitGatewayInputError(`${name} must not contain ".."`, 'path-traversal')
  }
  if (resolve(value) !== value) {
    throw new GitGatewayInputError(`${name} must be normalized without "." or trailing separators`)
  }
  return value
}

/** Validate one bounded non-empty identity string. */
function boundedIdentity(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new GitGatewayInputError(`${name} must be a non-empty trimmed string`)
  }
  if (value.includes('\0')) throw new GitGatewayInputError(`${name} contains a NUL byte`)
  if (value.length > MAX_IDENTITY_LENGTH) {
    throw new GitGatewayInputError(`${name} must be no longer than ${MAX_IDENTITY_LENGTH} characters`)
  }
  return value
}

/** Validate one positive safe-integer limit. */
function positiveLimit(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new GitGatewayInputError(`${name} must be a positive safe integer`)
  }
  return value as number
}

/** Validate an optional caller cancellation signal. */
function optionalSignal(value: unknown, name: string): AbortSignal | undefined {
  if (value !== undefined && !(value instanceof AbortSignal)) {
    throw new GitGatewayInputError(`${name} must be an AbortSignal`)
  }
  return value
}

/**
 * Validate strict provider config and apply only explicit defaults.
 * @param input - raw provider configuration.
 * @returns resolved positive limits.
 */
export function resolveConfig(input: Config | undefined): ResolvedConfig {
  const raw = input ?? {}
  const record = plainObject(raw, 'config', CONFIG_KEYS)
  const resolved: ResolvedConfig = {
    maxOutputBytes: positiveLimit(record.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, 'config.maxOutputBytes'),
    timeoutMs: positiveLimit(record.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'config.timeoutMs'),
    graceMs: positiveLimit(record.graceMs ?? DEFAULT_GRACE_MS, 'config.graceMs'),
    maxCommandArgs: positiveLimit(record.maxCommandArgs ?? DEFAULT_MAX_COMMAND_ARGS, 'config.maxCommandArgs'),
    maxCommandBytes: positiveLimit(record.maxCommandBytes ?? DEFAULT_MAX_COMMAND_BYTES, 'config.maxCommandBytes'),
    // Which Git a deployment runs is not something this package may guess, so
    // there is no default. It stays nullable because `verifyTests` needs no
    // Git at all; the three Git operations reject an unconfigured path at
    // their own entry, which is the earliest point the requirement is real.
    gitPath: record.gitPath === undefined ? null : exactAbsolutePath(record.gitPath, 'config.gitPath'),
    pullRequestClientPath: record.pullRequestClientPath === undefined
      ? null
      : exactAbsolutePath(record.pullRequestClientPath, 'config.pullRequestClientPath'),
    commitBodyColumns: positiveLimit(record.commitBodyColumns ?? DEFAULT_COMMIT_BODY_COLUMNS, 'config.commitBodyColumns'),
    maxStagedPaths: positiveLimit(record.maxStagedPaths ?? DEFAULT_MAX_STAGED_PATHS, 'config.maxStagedPaths'),
    securityTriggers: resolveSecurityTriggers(record.securityTriggers),
    maxDiffScanBytes: positiveLimit(record.maxDiffScanBytes ?? DEFAULT_MAX_DIFF_SCAN_BYTES, 'config.maxDiffScanBytes'),
  }
  if (resolved.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new GitGatewayInputError(`config.timeoutMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (resolved.graceMs > MAX_TIMER_DELAY_MS) {
    throw new GitGatewayInputError(`config.graceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  return resolved
}

/**
 * Compile one pattern-source list into case-insensitive matchers.
 * @param sources - regular-expression sources from config or the defaults.
 * @param label - field name used in the rejection diagnostic.
 * @returns compiled patterns in declaration order.
 */
export function compilePatterns(sources: readonly string[], label: string): readonly RegExp[] {
  return sources.map((source, index) => {
    if (typeof source !== 'string') {
      throw new GitGatewayInputError(`${label}[${index}] must be a string, got ${typeName(source)}`)
    }
    try {
      return new RegExp(source, 'i')
    } catch (error: unknown) {
      /* v8 ignore next -- the RegExp constructor rejects only with SyntaxError instances. */
      const reason = error instanceof Error ? error.message : String(error)
      throw new GitGatewayInputError(`${label}[${index}] is not a valid regular expression: ${reason}`)
    }
  })
}

/**
 * Resolve and compile the security-trigger pattern sets.
 *
 * A class named in config replaces that class's defaults outright rather than
 * merging with them: a deployment narrowing a trigger must be able to narrow
 * it, not only add to it.
 *
 * @param input - raw `config.securityTriggers` value.
 * @returns compiled pattern sets for every trigger class.
 */
export function resolveSecurityTriggers(input: unknown): ResolvedSecurityTriggers {
  const record = input === undefined
    ? {}
    : plainObject(input, 'config.securityTriggers', new Set(SECURITY_TRIGGER_CLASSES))
  const resolved: Partial<Record<SecurityTriggerClass, {
    readonly paths: readonly RegExp[]
    readonly content: readonly RegExp[]
  }>> = {}
  for (const trigger of SECURITY_TRIGGER_CLASSES) {
    const label = `config.securityTriggers.${trigger}`
    const declared = record[trigger]
    const fallback = DEFAULT_SECURITY_TRIGGERS[trigger]
    if (declared === undefined) {
      resolved[trigger] = {
        paths: compilePatterns(fallback.paths, `${label}.paths`),
        content: compilePatterns(fallback.content, `${label}.content`),
      }
      continue
    }
    const set = plainObject(declared, label, TRIGGER_KEYS)
    resolved[trigger] = {
      paths: compilePatterns(patternList(set.paths, `${label}.paths`), `${label}.paths`),
      content: compilePatterns(patternList(set.content, `${label}.content`), `${label}.content`),
    }
  }
  return resolved as ResolvedSecurityTriggers
}

/** Accept an absent pattern list as empty and reject any non-array value. */
function patternList(value: unknown, name: string): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new GitGatewayInputError(`${name} must be an array, got ${typeName(value)}`)
  return value as readonly string[]
}

/**
 * Validate one declared test command as argv.
 *
 * Element 0 is an exact absolute executable path checked for the executable
 * bit, so the command is never resolved through `PATH` and never handed to a
 * shell. Remaining elements are plain arguments: they are bounded and
 * NUL-checked, but never parsed, because nothing will interpret them.
 *
 * @param value - untrusted command input.
 * @param config - resolved provider limits carrying the argv caps.
 * @returns the detached validated argv array.
 */
export function validateCommand(value: unknown, config: ResolvedConfig): readonly string[] {
  if (!Array.isArray(value)) {
    throw new GitGatewayInputError(`request.command must be an array, got ${typeName(value)}`)
  }
  if (value.length === 0) throw new GitGatewayInputError('request.command must name an executable')
  if (value.length > config.maxCommandArgs) {
    throw new GitGatewayInputError(`request.command exceeds the ${config.maxCommandArgs}-argument limit`)
  }
  let bytes = 0
  const argv = value.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw new GitGatewayInputError(`request.command[${index}] must be a string, got ${typeName(entry)}`)
    }
    if (entry.includes('\0')) throw new GitGatewayInputError(`request.command[${index}] contains a NUL byte`)
    bytes += Buffer.byteLength(entry, 'utf8')
    if (bytes > config.maxCommandBytes) {
      throw new GitGatewayInputError(`request.command exceeds the ${config.maxCommandBytes}-byte limit`)
    }
    return entry
  })
  const executable = exactAbsolutePath(argv[0], 'request.command[0]')
  validateExecutable(executable)
  return argv
}

/**
 * Check that one exact absolute path is a regular executable file.
 * @param path - exact absolute executable path.
 */
export function validateExecutable(path: string): void {
  try {
    const info = lstatSync(path)
    // A symlinked interpreter is normal on a developer host, so follow it once
    // and require the target to be a regular file rather than rejecting links.
    const target = info.isSymbolicLink() ? statSync(path) : info
    if (!target.isFile()) throw new Error('declared test executable is not a regular file')
    accessSync(path, constants.X_OK)
  } catch (error: unknown) {
    /* v8 ignore next -- node:fs and the local throw above raise only Error instances. */
    const reason = error instanceof Error ? error.message : String(error)
    throw new GitGatewayInputError(
      `request.command[0] is not an executable file: ${reason}`,
      'command-not-executable',
    )
  }
}

/** Validate the node's self-reported claim. */
function testClaim(value: unknown, name: string): TestClaim {
  const record = plainObject(value, name, CLAIM_KEYS)
  if (typeof record.passed !== 'boolean') {
    throw new GitGatewayInputError(`${name}.passed must be a boolean`)
  }
  return { passed: record.passed }
}

/**
 * Validate and detach one verify-tests request before any subprocess work.
 * @param input - untrusted verify-tests request.
 * @param config - resolved provider limits.
 * @returns detached validated request.
 */
export function validateVerifyTestsRequest(input: unknown, config: ResolvedConfig): VerifyTestsRequest {
  const record = plainObject(input, 'request', VERIFY_KEYS)
  const worktreePath = exactAbsolutePath(record.worktreePath, 'request.worktreePath')
  const branch = record.branch
  if (branch !== null && typeof branch !== 'string') {
    throw new GitGatewayInputError('request.branch must be a string or null')
  }
  const timeoutMs = record.timeoutMs === undefined
    ? config.timeoutMs
    : positiveLimit(record.timeoutMs, 'request.timeoutMs')
  if (timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new GitGatewayInputError(`request.timeoutMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  const signal = optionalSignal(record.signal, 'request.signal')
  return {
    worktreePath,
    repoIdentity: boundedIdentity(record.repoIdentity, 'request.repoIdentity'),
    branch: branch === null ? null : boundedIdentity(branch, 'request.branch'),
    head: boundedIdentity(record.head, 'request.head'),
    command: validateCommand(record.command, config),
    attemptId: boundedIdentity(record.attemptId, 'request.attemptId'),
    claim: testClaim(record.claim, 'request.claim'),
    timeoutMs,
    ...signal !== undefined ? { signal } : {},
  }
}

/** Validate one bounded free-text field allowed to contain any characters but NUL. */
function boundedText(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new GitGatewayInputError(`${name} must be a non-empty string`)
  }
  if (value.includes('\0')) throw new GitGatewayInputError(`${name} contains a NUL byte`)
  if (value.length > max) throw new GitGatewayInputError(`${name} must be no longer than ${max} characters`)
  return value
}

/** Validate one bounded single-line field with no line breaks. */
function singleLineText(value: unknown, name: string, max: number): string {
  const text = boundedText(value, name, max)
  if (text.includes('\n') || text.includes('\r')) {
    throw new GitGatewayInputError(`${name} must be a single line`)
  }
  return text
}

/** A prose line that would read as this gateway's run trailer. */
const RUN_TRAILER_LINE = /^Dior-Run:/i

/**
 * Validate a bounded array of prose paragraphs.
 *
 * A paragraph may not carry a line reading as the `Dior-Run` trailer: the
 * trailer is the idempotency key a recovery probe matches, so prose that
 * spells one lets an attempt claim another attempt's identity.
 */
function paragraphs(value: unknown, name: string): readonly string[] {
  if (!Array.isArray(value)) throw new GitGatewayInputError(`${name} must be an array, got ${typeName(value)}`)
  return value.map((entry, index) => {
    const label = `${name}[${index}]`
    const text = boundedText(entry, label, MAX_COMMIT_TEXT_LENGTH)
    if (text.split(/\r?\n/).some(line => RUN_TRAILER_LINE.test(line.trim()))) {
      throw new GitGatewayInputError(`${label} must not contain a Dior-Run trailer line`)
    }
    return text
  })
}

/**
 * Validate the repository-relative paths one operation may stage.
 *
 * Every path is relative, normalized, and free of escaping segments: the
 * allowlist decides what enters a commit, so a member that could resolve
 * outside the worktree would defeat the allowlist itself.
 */
function relativePaths(value: unknown, name: string, max: number): readonly string[] {
  if (!Array.isArray(value)) throw new GitGatewayInputError(`${name} must be an array, got ${typeName(value)}`)
  if (value.length === 0) throw new GitGatewayInputError(`${name} must name at least one path`)
  if (value.length > max) throw new GitGatewayInputError(`${name} exceeds the ${max}-path limit`)
  const seen = new Set<string>()
  return value.map((entry, index) => {
    const label = `${name}[${index}]`
    if (typeof entry !== 'string' || entry.length === 0 || entry.trim() !== entry) {
      throw new GitGatewayInputError(`${label} must be a non-empty trimmed relative path`)
    }
    if (entry.includes('\0')) throw new GitGatewayInputError(`${label} contains a NUL byte`)
    const path = entry.replaceAll('\\', '/')
    if (path.startsWith('/') || /^[A-Za-z]:\//.test(path) || isAbsolute(entry)) {
      throw new GitGatewayInputError(`${label} must be repository-relative`, 'path-not-absolute')
    }
    if (path.split('/').some(segment => segment === '..' || segment === '.' || segment === '')) {
      throw new GitGatewayInputError(`${label} must not contain "." or ".." segments`, 'path-traversal')
    }
    if (seen.has(path)) throw new GitGatewayInputError(`${label} repeats an earlier path`)
    seen.add(path)
    return path
  })
}

/**
 * Validate gate evidence, requiring a real receipt for every named gate.
 *
 * This is what makes the commit message's `Checks run:` list trustworthy: the
 * only way to put a gate name in that list is to hand over the receipt that
 * observed it, so no caller can assert a check it did not run.
 */
function gateEvidence(value: unknown, name: string): readonly GateEvidence[] {
  if (!Array.isArray(value)) throw new GitGatewayInputError(`${name} must be an array, got ${typeName(value)}`)
  if (value.length > MAX_GATE_EVIDENCE) {
    throw new GitGatewayInputError(`${name} exceeds the ${MAX_GATE_EVIDENCE}-entry limit`)
  }
  return value.map((entry, index) => {
    const label = `${name}[${index}]`
    const record = plainObject(entry, label, GATE_KEYS)
    const receipt = record.receipt
    if (typeof receipt !== 'object' || receipt === null || Array.isArray(receipt)) {
      throw new GitGatewayInputError(`${label}.receipt must be a VerificationReceipt`)
    }
    const outcome = (receipt as Record<string, unknown>).outcome
    if (typeof outcome !== 'object' || outcome === null || typeof (outcome as Record<string, unknown>).passed !== 'boolean') {
      throw new GitGatewayInputError(`${label}.receipt.outcome must record a boolean verdict`)
    }
    return {
      name: singleLineText(record.name, `${label}.name`, MAX_IDENTITY_LENGTH),
      receipt: receipt as GateEvidence['receipt'],
    }
  })
}

/** Resolve one request timeout against the configured default. */
function requestTimeout(value: unknown, config: ResolvedConfig): number {
  const timeoutMs = value === undefined ? config.timeoutMs : positiveLimit(value, 'request.timeoutMs')
  if (timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new GitGatewayInputError(`request.timeoutMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  return timeoutMs
}

/**
 * Validate and detach one commit request before any Git work.
 * @param input - untrusted commit request.
 * @param config - resolved provider limits.
 * @returns detached validated request.
 */
export function validateCommitRequest(input: unknown, config: ResolvedConfig): Validated<GitCommitRequest> {
  const record = plainObject(input, 'request', COMMIT_KEYS)
  const signal = optionalSignal(record.signal, 'request.signal')
  const scope = record.commitScope
  if (scope !== null && typeof scope !== 'string') {
    throw new GitGatewayInputError('request.commitScope must be a string or null')
  }
  return {
    worktreePath: exactAbsolutePath(record.worktreePath, 'request.worktreePath'),
    runId: boundedIdentity(record.runId, 'request.runId'),
    nodeId: boundedIdentity(record.nodeId, 'request.nodeId') as GitCommitRequest['nodeId'],
    attemptId: boundedIdentity(record.attemptId, 'request.attemptId') as GitCommitRequest['attemptId'],
    commitType: conventionalToken(record.commitType, 'request.commitType'),
    commitScope: scope === null ? null : conventionalToken(scope, 'request.commitScope'),
    subject: singleLineText(record.subject, 'request.subject', MAX_COMMIT_TEXT_LENGTH),
    bodyParagraphs: paragraphs(record.bodyParagraphs, 'request.bodyParagraphs'),
    gates: gateEvidence(record.gates, 'request.gates'),
    expectedPaths: relativePaths(record.expectedPaths, 'request.expectedPaths', config.maxStagedPaths),
    authorName: singleLineText(record.authorName, 'request.authorName', MAX_IDENTITY_LENGTH),
    authorEmail: singleLineText(record.authorEmail, 'request.authorEmail', MAX_IDENTITY_LENGTH),
    timeoutMs: requestTimeout(record.timeoutMs, config),
    ...signal !== undefined ? { signal } : {},
  }
}

/**
 * Validate one Conventional-Commit type or scope token.
 *
 * The token lands inside the subject line's fixed punctuation, so a value
 * carrying its own parentheses, colon, or whitespace would produce a subject
 * that no longer parses as a Conventional Commit.
 */
function conventionalToken(value: unknown, name: string): string {
  const token = singleLineText(value, name, MAX_IDENTITY_LENGTH)
  if (!/^[a-z0-9][a-z0-9./-]*$/i.test(token)) {
    throw new GitGatewayInputError(`${name} must be an alphanumeric Conventional-Commit token`)
  }
  return token
}

/**
 * Validate and detach one push request before any Git work.
 * @param input - untrusted push request.
 * @param config - resolved provider limits.
 * @returns detached validated request.
 */
export function validatePushRequest(input: unknown, config: ResolvedConfig): Validated<GitPushRequest> {
  const record = plainObject(input, 'request', PUSH_KEYS)
  const signal = optionalSignal(record.signal, 'request.signal')
  return {
    worktreePath: exactAbsolutePath(record.worktreePath, 'request.worktreePath'),
    nodeId: boundedIdentity(record.nodeId, 'request.nodeId') as GitPushRequest['nodeId'],
    remote: refToken(record.remote, 'request.remote'),
    branch: refToken(record.branch, 'request.branch'),
    head: commitId(record.head, 'request.head'),
    timeoutMs: requestTimeout(record.timeoutMs, config),
    ...signal !== undefined ? { signal } : {},
  }
}

/**
 * Validate and detach one pull-request creation request.
 * @param input - untrusted pull-request creation request.
 * @param config - resolved provider limits.
 * @returns detached validated request.
 */
export function validatePullRequestRequest(input: unknown, config: ResolvedConfig): Validated<PullRequestCreateRequest> {
  const record = plainObject(input, 'request', PR_KEYS)
  const signal = optionalSignal(record.signal, 'request.signal')
  return {
    worktreePath: exactAbsolutePath(record.worktreePath, 'request.worktreePath'),
    nodeId: boundedIdentity(record.nodeId, 'request.nodeId') as PullRequestCreateRequest['nodeId'],
    branch: refToken(record.branch, 'request.branch'),
    targetBranch: refToken(record.targetBranch, 'request.targetBranch'),
    title: singleLineText(record.title, 'request.title', MAX_COMMIT_TEXT_LENGTH),
    bodyParagraphs: paragraphs(record.bodyParagraphs, 'request.bodyParagraphs'),
    evidence: gateEvidence(record.evidence, 'request.evidence'),
    timeoutMs: requestTimeout(record.timeoutMs, config),
    ...signal !== undefined ? { signal } : {},
  }
}

/**
 * Validate the inputs to security-trigger evaluation.
 *
 * The accepted key set is exactly changed paths and diff text. A caller
 * passing objective text is rejected by the strict-key check rather than
 * having it silently ignored, because FR-VER-2 makes that omission the point.
 *
 * @param input - untrusted trigger evaluation input.
 * @param config - resolved provider limits.
 * @returns detached validated input.
 */
export function validateSecurityTriggerInput(input: unknown, config: ResolvedConfig): SecurityTriggerInput {
  const record = plainObject(input, 'input', TRIGGER_INPUT_KEYS)
  const changed = record.changedPaths
  if (!Array.isArray(changed)) {
    throw new GitGatewayInputError(`input.changedPaths must be an array, got ${typeName(changed)}`)
  }
  if (changed.length > config.maxStagedPaths) {
    throw new GitGatewayInputError(`input.changedPaths exceeds the ${config.maxStagedPaths}-path limit`)
  }
  const diffText = record.diffText
  if (typeof diffText !== 'string') {
    throw new GitGatewayInputError(`input.diffText must be a string, got ${typeName(diffText)}`)
  }
  return {
    changedPaths: changed.map((entry, index) => {
      if (typeof entry !== 'string') {
        throw new GitGatewayInputError(`input.changedPaths[${index}] must be a string, got ${typeName(entry)}`)
      }
      return entry
    }),
    diffText,
  }
}

/**
 * Validate one Git ref component: a remote or branch name.
 *
 * The value becomes an argv element, so nothing can word-split it, but a name
 * starting with a dash would still be read by Git as an option. Ref-illegal
 * characters are rejected too, so a rejection happens here with a clear reason
 * rather than as an opaque Git error.
 */
function refToken(value: unknown, name: string): string {
  const token = boundedIdentity(value, name)
  if (token.startsWith('-')) throw new GitGatewayInputError(`${name} must not begin with "-"`)
  if (/[\s~^:?*[\\]/.test(token) || token.includes('..') || token.endsWith('.lock') || token.endsWith('/')) {
    throw new GitGatewayInputError(`${name} is not a valid Git ref component`)
  }
  return token
}

/** Validate one full hexadecimal commit id. */
function commitId(value: unknown, name: string): string {
  const token = boundedIdentity(value, name)
  if (!/^[0-9a-f]{40,64}$/.test(token)) {
    throw new GitGatewayInputError(`${name} must be a full hexadecimal commit id`)
  }
  return token
}
