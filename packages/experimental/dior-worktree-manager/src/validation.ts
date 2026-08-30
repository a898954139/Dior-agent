/** Strict runtime validation for Dior-agent worktree manager input and config. */

import { isAbsolute, relative, resolve, sep } from 'node:path'
import type {
  Config,
  WorktreeCleanupRequest,
  WorktreeCreateRequest,
  WorktreeExpectedRepo,
  WorktreeManagerErrorCode,
  WorktreeStatusRequest,
} from './types.ts'
import { DiorWorktreeRunId } from './types.ts'

/** Default per-stream Git output cap. */
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
/** Default changed-path cap parsed from one Git status response. */
export const DEFAULT_MAX_STATUS_PATHS = 256
/** Default whole-operation timeout. */
export const DEFAULT_TIMEOUT_MS = 60_000
/** Default process termination grace. */
export const DEFAULT_GRACE_MS = 3_000
/** Default prefix for created task branches. */
export const DEFAULT_BRANCH_PREFIX = 'dior/task'
/** Maximum delay representable by a Node timer. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647
/** Maximum accepted length of a run identity. */
export const MAX_RUN_ID_LENGTH = 128
/** Maximum accepted attempt ordinal; a run that retries this often is a policy failure, not a retry. */
export const MAX_ATTEMPT_ORDINAL = 64
/** Maximum accepted length of a base ref name. */
export const MAX_REF_LENGTH = 256
/** Maximum accepted `expectedPaths` entries on one status request. */
export const MAX_EXPECTED_PATHS = 512

/** Fully resolved deployment limits used by the provider. */
export interface ResolvedConfig {
  /** Exact absolute Git executable path. */
  readonly gitPath: string
  /** Exact absolute directory managed worktrees are created under. */
  readonly worktreeRoot: string
  /** Validated branch prefix joined with run and attempt identity. */
  readonly branchPrefix: string
  /** Maximum bytes retained from each Git stdout/stderr stream. */
  readonly maxOutputBytes: number
  /** Maximum changed paths parsed from one Git status response. */
  readonly maxStatusPaths: number
  /** Whole-operation timeout in milliseconds. */
  readonly timeoutMs: number
  /** Process termination and quiescence grace in milliseconds. */
  readonly graceMs: number
}

/** Input validation error; it is converted into a failed result before any spawn. */
export class WorktreeManagerInputError extends Error {
  /**
   * @param message - bounded caller-facing validation reason.
   * @param code - specific fail-closed input category.
   */
  constructor(message: string, readonly code: WorktreeManagerErrorCode = 'invalid-input') {
    super(message)
    this.name = 'WorktreeManagerInputError'
  }
}

const CONFIG_KEYS = new Set([
  'gitPath',
  'worktreeRoot',
  'branchPrefix',
  'maxOutputBytes',
  'maxStatusPaths',
  'timeoutMs',
  'graceMs',
])
const REPO_KEYS = new Set(['repositoryPath', 'repoIdentity'])
const CREATE_KEYS = new Set(['repo', 'baseRef', 'runId', 'attemptOrdinal', 'signal'])
const STATUS_KEYS = new Set(['repo', 'worktreePath', 'expectedPaths', 'signal'])
const CLEANUP_KEYS = new Set(['repo', 'worktreePath', 'deleteBranch', 'signal'])

/** Return a short string for an unknown input value. */
function typeName(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** Assert a plain object with an exact set of keys. */
function plainObject(value: unknown, name: string, keys: ReadonlySet<string>): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorktreeManagerInputError(`${name} must be an object, got ${typeName(value)}`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!keys.has(key)) throw new WorktreeManagerInputError(`${name}.${key} is not a recognized field`)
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
    throw new WorktreeManagerInputError(`${name} must be a non-empty exact absolute path`)
  }
  if (value.includes('\0')) throw new WorktreeManagerInputError(`${name} contains a NUL byte`)
  if (!isAbsolute(value)) throw new WorktreeManagerInputError(`${name} must be absolute`, 'path-not-absolute')
  const segments = value.split(/[\\/]/)
  if (segments.some(segment => segment === '..')) {
    throw new WorktreeManagerInputError(`${name} must not contain ".."`, 'path-traversal')
  }
  if (resolve(value) !== value) {
    throw new WorktreeManagerInputError(`${name} must be normalized without "." or trailing separators`)
  }
  return value
}

/**
 * Report lexical containment without resolving or following filesystem links.
 * @param parent - containment root.
 * @param child - candidate descendant path.
 * @returns whether the child is lexically at or inside the parent.
 */
export function isPathInside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

/** Assert lexical containment strictly below a root. */
function containedBelow(parent: string, child: string, name: string): void {
  if (child === parent || !isPathInside(parent, child)) {
    throw new WorktreeManagerInputError(`${name} must be strictly inside the managed worktree root`, 'path-outside-root')
  }
}

/** Validate one positive safe-integer limit. */
function positiveLimit(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new WorktreeManagerInputError(`${name} must be a positive safe integer`)
  }
  return value as number
}

/**
 * Validate one Git ref-name component against the subset this manager creates
 * and accepts. The rules are the intersection of `git check-ref-format` and
 * this package's own needs: no leading dash (which Git would read as an
 * option), no path, glob, or range metacharacters, and no `..`/`@{` sequences.
 */
function refComponent(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new WorktreeManagerInputError(`${name} must be a non-empty trimmed ref name`)
  }
  if (value.length > maxLength) {
    throw new WorktreeManagerInputError(`${name} must be no longer than ${maxLength} characters`)
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) {
    throw new WorktreeManagerInputError(`${name} contains characters outside the accepted ref alphabet`)
  }
  if (value.includes('..') || value.includes('@{') || value.includes('//')) {
    throw new WorktreeManagerInputError(`${name} contains a rejected ref sequence`)
  }
  if (value.endsWith('.') || value.endsWith('/') || value.endsWith('.lock')) {
    throw new WorktreeManagerInputError(`${name} must not end with ".", "/", or ".lock"`)
  }
  if (value.split('/').some(segment => segment.length === 0 || segment.startsWith('.') || segment.endsWith('.lock'))) {
    throw new WorktreeManagerInputError(`${name} contains an invalid ref path segment`)
  }
  return value
}

/**
 * Validate strict provider config and apply only explicit defaults.
 * @param input - raw provider configuration.
 * @returns resolved absolute paths and positive limits.
 */
export function resolveConfig(input: Config | undefined): ResolvedConfig {
  const raw = input ?? {}
  const record = plainObject(raw, 'config', CONFIG_KEYS)
  const gitPath = exactAbsolutePath(record.gitPath, 'config.gitPath')
  const worktreeRoot = exactAbsolutePath(record.worktreeRoot, 'config.worktreeRoot')
  const branchPrefix = refComponent(
    record.branchPrefix ?? DEFAULT_BRANCH_PREFIX,
    'config.branchPrefix',
    MAX_REF_LENGTH,
  )
  const resolved: ResolvedConfig = {
    gitPath,
    worktreeRoot,
    branchPrefix,
    maxOutputBytes: positiveLimit(record.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, 'config.maxOutputBytes'),
    maxStatusPaths: positiveLimit(record.maxStatusPaths ?? DEFAULT_MAX_STATUS_PATHS, 'config.maxStatusPaths'),
    timeoutMs: positiveLimit(record.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'config.timeoutMs'),
    graceMs: positiveLimit(record.graceMs ?? DEFAULT_GRACE_MS, 'config.graceMs'),
  }
  if (resolved.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new WorktreeManagerInputError(`config.timeoutMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (resolved.graceMs > MAX_TIMER_DELAY_MS) {
    throw new WorktreeManagerInputError(`config.graceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  return resolved
}

/** Validate the expected-repository identity shared by all three operations. */
function expectedRepo(value: unknown, name: string): WorktreeExpectedRepo {
  const record = plainObject(value, name, REPO_KEYS)
  return {
    repositoryPath: exactAbsolutePath(record.repositoryPath, `${name}.repositoryPath`),
    repoIdentity: exactAbsolutePath(record.repoIdentity, `${name}.repoIdentity`),
  }
}

/** Validate an optional caller cancellation signal. */
function optionalSignal(value: unknown, name: string): AbortSignal | undefined {
  if (value !== undefined && !(value instanceof AbortSignal)) {
    throw new WorktreeManagerInputError(`${name} must be an AbortSignal`)
  }
  return value
}

/**
 * Validate and detach one create request before any filesystem or subprocess work.
 * @param input - untrusted create request.
 * @returns detached validated create request.
 */
export function validateCreateRequest(input: unknown): WorktreeCreateRequest {
  const record = plainObject(input, 'request', CREATE_KEYS)
  const repo = expectedRepo(record.repo, 'request.repo')
  const baseRef = refComponent(record.baseRef, 'request.baseRef', MAX_REF_LENGTH)
  const runId = refComponent(record.runId, 'request.runId', MAX_RUN_ID_LENGTH)
  const attemptOrdinal = record.attemptOrdinal
  if (!Number.isSafeInteger(attemptOrdinal) || (attemptOrdinal as number) < 1 || (attemptOrdinal as number) > MAX_ATTEMPT_ORDINAL) {
    throw new WorktreeManagerInputError(`request.attemptOrdinal must be an integer in 1..${MAX_ATTEMPT_ORDINAL}`)
  }
  const signal = optionalSignal(record.signal, 'request.signal')
  return {
    repo,
    baseRef,
    runId: DiorWorktreeRunId(runId),
    attemptOrdinal: attemptOrdinal as number,
    ...signal !== undefined ? { signal } : {},
  }
}

/** Normalize a slash-separated relative expected path and reject traversal. */
function relativeExpectedPath(value: unknown, index: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || value.includes('\0')) {
    throw new WorktreeManagerInputError(`request.expectedPaths[${index}] must be a non-empty relative path`)
  }
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\')) {
    throw new WorktreeManagerInputError(`request.expectedPaths[${index}] must be relative`, 'path-not-absolute')
  }
  const normalized = value.replaceAll('\\', '/')
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '..')) {
    throw new WorktreeManagerInputError(`request.expectedPaths[${index}] must not contain ".."`, 'path-traversal')
  }
  if (segments.some(segment => segment === '' || segment === '.')) {
    throw new WorktreeManagerInputError(`request.expectedPaths[${index}] must be normalized`)
  }
  return normalized
}

/**
 * Validate and detach one status request, including its expected-path allowlist.
 * @param input - untrusted status request.
 * @param config - resolved provider limits carrying the managed worktree root.
 * @returns detached validated status request.
 */
export function validateStatusRequest(input: unknown, config: ResolvedConfig): WorktreeStatusRequest {
  const record = plainObject(input, 'request', STATUS_KEYS)
  const repo = expectedRepo(record.repo, 'request.repo')
  const worktreePath = exactAbsolutePath(record.worktreePath, 'request.worktreePath')
  containedBelow(config.worktreeRoot, worktreePath, 'request.worktreePath')
  if (!Array.isArray(record.expectedPaths)) {
    throw new WorktreeManagerInputError('request.expectedPaths must be an array')
  }
  if (record.expectedPaths.length > MAX_EXPECTED_PATHS) {
    throw new WorktreeManagerInputError(`request.expectedPaths exceeds the ${MAX_EXPECTED_PATHS}-entry limit`)
  }
  const expectedPaths = record.expectedPaths.map((entry, index) => relativeExpectedPath(entry, index))
  const signal = optionalSignal(record.signal, 'request.signal')
  return {
    repo,
    worktreePath,
    expectedPaths,
    ...signal !== undefined ? { signal } : {},
  }
}

/**
 * Validate and detach one cleanup request.
 * @param input - untrusted cleanup request.
 * @param config - resolved provider limits carrying the managed worktree root.
 * @returns detached validated cleanup request.
 */
export function validateCleanupRequest(input: unknown, config: ResolvedConfig): WorktreeCleanupRequest {
  const record = plainObject(input, 'request', CLEANUP_KEYS)
  const repo = expectedRepo(record.repo, 'request.repo')
  const worktreePath = exactAbsolutePath(record.worktreePath, 'request.worktreePath')
  containedBelow(config.worktreeRoot, worktreePath, 'request.worktreePath')
  // The primary checkout is never a managed worktree; refusing it here keeps
  // the guarantee independent of whether the root was misconfigured to contain it.
  if (isPathInside(worktreePath, repo.repositoryPath)) {
    throw new WorktreeManagerInputError(
      'request.worktreePath must not contain the primary checkout',
      'worktree-unmanaged',
    )
  }
  if (typeof record.deleteBranch !== 'boolean') {
    throw new WorktreeManagerInputError('request.deleteBranch must be a boolean')
  }
  const signal = optionalSignal(record.signal, 'request.signal')
  return {
    repo,
    worktreePath,
    deleteBranch: record.deleteBranch,
    ...signal !== undefined ? { signal } : {},
  }
}

/**
 * Derive the unique task branch for one run attempt.
 * @param config - resolved provider limits carrying the branch prefix.
 * @param runId - validated run identity.
 * @param attemptOrdinal - validated 1-based attempt ordinal.
 * @returns the deterministic branch name for that attempt.
 */
export function taskBranchName(config: ResolvedConfig, runId: string, attemptOrdinal: number): string {
  return `${config.branchPrefix}/${runId}/attempt-${attemptOrdinal}`
}

/**
 * Derive the managed worktree directory for one run attempt.
 * @param config - resolved provider limits carrying the managed worktree root.
 * @param runId - validated run identity.
 * @param attemptOrdinal - validated 1-based attempt ordinal.
 * @returns the deterministic absolute worktree path for that attempt.
 */
export function taskWorktreePath(config: ResolvedConfig, runId: string, attemptOrdinal: number): string {
  return resolve(config.worktreeRoot, `${runId.replaceAll('/', '-')}-attempt-${attemptOrdinal}`)
}
