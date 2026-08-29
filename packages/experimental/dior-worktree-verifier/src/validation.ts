/** Strict runtime validation for Dior-agent Host verifier input and config. */

import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Config, WorktreeArtifactManifestEntry, WorktreeVerifyRequest } from './types.ts'
import type { WorktreeVerificationErrorCode } from './types.ts'

/** Default verifier limits; every complete result stays within these caps. */
export const DEFAULT_MAX_ARTIFACTS = 128
/** Default maximum bytes read from one artifact. */
export const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024
/** Default per-stream Git output cap. */
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
/** Default changed-path cap. */
export const DEFAULT_MAX_STATUS_PATHS = 256
/** Default whole-request timeout. */
export const DEFAULT_TIMEOUT_MS = 30_000
/** Default process termination grace. */
export const DEFAULT_GRACE_MS = 3_000
/** Maximum delay representable by a Node timer. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Fully resolved deployment limits used by the provider. */
export interface ResolvedConfig {
  readonly gitPath: string
  readonly maxArtifacts: number
  readonly maxArtifactBytes: number
  readonly maxOutputBytes: number
  readonly maxStatusPaths: number
  readonly timeoutMs: number
  readonly graceMs: number
}

/** Input validation error; it is converted into a failed result before any spawn. */
export class WorktreeInputError extends Error {
  /**
   * Stable failure code for invalid caller input.
   *
   * @param message - bounded caller-facing validation reason.
   * @param code - specific fail-closed input category.
   */
  constructor(message: string, readonly code: WorktreeVerificationErrorCode = 'invalid-input') {
    super(message)
    this.name = 'WorktreeInputError'
  }
}

const REQUEST_KEYS = new Set(['workspacePath', 'worktreePath', 'expected', 'artifacts', 'signal'])
const EXPECTED_KEYS = new Set(['repoIdentity', 'head', 'branch'])
const ARTIFACT_KEYS = new Set(['relativePath', 'size', 'sha256'])
const CONFIG_KEYS = new Set(['gitPath', 'maxArtifacts', 'maxArtifactBytes', 'maxOutputBytes', 'maxStatusPaths', 'timeoutMs', 'graceMs'])

/** Return a short string for an unknown input value. */
function typeName(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** Assert a plain object with an exact set of keys. */
function plainObject(value: unknown, name: string, keys: ReadonlySet<string>): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorktreeInputError(`${name} must be an object, got ${typeName(value)}`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!keys.has(key)) throw new WorktreeInputError(`${name}.${key} is not a recognized field`)
  }
  return record
}

/** Check one non-empty, exact absolute filesystem path. */
function exactAbsolutePath(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new WorktreeInputError(`${name} must be a non-empty exact absolute path`)
  }
  if (value.includes('\0')) throw new WorktreeInputError(`${name} contains a NUL byte`)
  if (!isAbsolute(value)) throw new WorktreeInputError(`${name} must be absolute`, 'path-not-absolute')
  const segments = value.split(/[\\/]/)
  if (segments.some(segment => segment === '..')) throw new WorktreeInputError(`${name} must not contain ".."`, 'path-traversal')
  if (resolve(value) !== value) throw new WorktreeInputError(`${name} must be normalized without "\." or trailing separators`)
  return value
}

/** Check lexical containment without resolving or following filesystem links. */
function contained(parent: string, child: string, name: string): void {
  const path = relative(parent, child)
  if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new WorktreeInputError(`${name} must be inside workspacePath`, 'path-outside-root')
  }
}

/** Validate a short Git branch name. */
function branch(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || value.includes('\0')) {
    throw new WorktreeInputError('expected.branch must be a normalized branch name or null')
  }
  return value
}

/** Validate a full lowercase Git object id. */
function head(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{40,64}$/.test(value)) {
    throw new WorktreeInputError('expected.head must be a lowercase Git object id')
  }
  return value
}

/** Normalize a slash-separated relative artifact path and reject traversal. */
function artifactPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || value.includes('\0')) {
    throw new WorktreeInputError('artifacts[].relativePath must be a non-empty relative path')
  }
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\')) {
    throw new WorktreeInputError(`artifact path ${JSON.stringify(value)} must be relative`, 'path-not-absolute')
  }
  const normalized = value.replaceAll('\\', '/')
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '..')) {
    throw new WorktreeInputError(`artifact path ${JSON.stringify(value)} must not contain ".."`, 'path-traversal')
  }
  if (segments.some(segment => segment === '' || segment === '.')) {
    throw new WorktreeInputError(`artifact path ${JSON.stringify(value)} must be normalized`)
  }
  return normalized
}

/** Validate one positive safe-integer limit. */
function positiveLimit(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new WorktreeInputError(`${name} must be a positive safe integer`)
  }
  return value as number
}

/**
 * Validate strict provider config and apply only explicit defaults.
 * @param input - raw provider configuration.
 * @returns resolved positive limits.
 */
export function resolveConfig(input: Config | undefined): ResolvedConfig {
  const raw = input ?? {}
  const record = plainObject(raw, 'config', CONFIG_KEYS)
  const gitPath = exactAbsolutePath(record.gitPath, 'config.gitPath')
  const maxArtifacts = record.maxArtifacts ?? DEFAULT_MAX_ARTIFACTS
  const maxArtifactBytes = record.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES
  const maxOutputBytes = record.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const maxStatusPaths = record.maxStatusPaths ?? DEFAULT_MAX_STATUS_PATHS
  const timeoutMs = record.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const graceMs = record.graceMs ?? DEFAULT_GRACE_MS
  const resolved = {
    gitPath,
    maxArtifacts: positiveLimit(maxArtifacts, 'config.maxArtifacts'),
    maxArtifactBytes: positiveLimit(maxArtifactBytes, 'config.maxArtifactBytes'),
    maxOutputBytes: positiveLimit(maxOutputBytes, 'config.maxOutputBytes'),
    maxStatusPaths: positiveLimit(maxStatusPaths, 'config.maxStatusPaths'),
    timeoutMs: positiveLimit(timeoutMs, 'config.timeoutMs'),
    graceMs: positiveLimit(graceMs, 'config.graceMs'),
  }
  if (resolved.timeoutMs > MAX_TIMER_DELAY_MS) throw new WorktreeInputError(`config.timeoutMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  if (resolved.graceMs > MAX_TIMER_DELAY_MS) throw new WorktreeInputError(`config.graceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  return resolved
}

/**
 * Validate and detach one request before any filesystem or subprocess operation.
 * @param input - untrusted request value.
 * @param config - resolved provider limits.
 * @returns detached validated request.
 */
export function validateRequest(input: unknown, config: ResolvedConfig): WorktreeVerifyRequest {
  const record = plainObject(input, 'request', REQUEST_KEYS)
  const workspacePath = exactAbsolutePath(record.workspacePath, 'request.workspacePath')
  const worktreePath = exactAbsolutePath(record.worktreePath, 'request.worktreePath')
  contained(workspacePath, worktreePath, 'request.worktreePath')

  const expected = plainObject(record.expected, 'request.expected', EXPECTED_KEYS)
  const expectedIdentity = exactAbsolutePath(expected.repoIdentity, 'request.expected.repoIdentity')
  const expectedHead = head(expected.head)
  const expectedBranch = branch(expected.branch)

  if (!Array.isArray(record.artifacts)) throw new WorktreeInputError('request.artifacts must be an array')
  if (record.artifacts.length > config.maxArtifacts) {
    throw new WorktreeInputError(`request.artifacts exceeds the ${config.maxArtifacts}-entry limit`)
  }
  const seen = new Set<string>()
  const artifacts: WorktreeArtifactManifestEntry[] = record.artifacts.map((entry, index) => {
    const artifact = plainObject(entry, `request.artifacts[${index}]`, ARTIFACT_KEYS)
    const relativePath = artifactPath(artifact.relativePath)
    if (seen.has(relativePath)) throw new WorktreeInputError(`request.artifacts[${index}] duplicates ${JSON.stringify(relativePath)}`)
    seen.add(relativePath)
    const size = artifact.size
    if (!Number.isSafeInteger(size) || (size as number) < 0 || (size as number) > config.maxArtifactBytes) {
      throw new WorktreeInputError(`request.artifacts[${index}].size must be a safe integer within the artifact byte limit`)
    }
    const sha256 = artifact.sha256
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new WorktreeInputError(`request.artifacts[${index}].sha256 must be a lowercase SHA-256 digest`)
    }
    return { relativePath, size: size as number, sha256 }
  })

  const signal = record.signal
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new WorktreeInputError('request.signal must be an AbortSignal')
  }
  return {
    workspacePath,
    worktreePath,
    expected: { repoIdentity: expectedIdentity, head: expectedHead, branch: expectedBranch },
    artifacts,
    ...signal !== undefined ? { signal } : {},
  }
}

/**
 * Expose lexical containment for focused security tests without exporting path helpers.
 * @param parent - containment root.
 * @param child - candidate child path.
 * @returns whether the child is lexically inside the parent.
 */
export function isPathInside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}
