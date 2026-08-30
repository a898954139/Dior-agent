/** Public request, result, and failure vocabulary for the Dior-agent worktree manager. */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** Stable identity of one Dior-agent orchestration run. */
export type DiorWorktreeRunId = Branded<'DiorWorktreeRunId'>

/**
 * Brand a run identity supplied by the orchestration caller.
 * @param id - raw run identifier.
 * @returns the same identifier with its compile-time brand.
 */
export function DiorWorktreeRunId(id: string): DiorWorktreeRunId {
  return id as DiorWorktreeRunId
}

/** Closed failure codes emitted by the worktree manager. */
export type WorktreeManagerErrorCode =
  | 'invalid-input'
  | 'path-not-absolute'
  | 'path-traversal'
  | 'path-outside-root'
  | 'git-executable-invalid'
  | 'not-repository'
  | 'repo-identity-mismatch'
  | 'base-ref-unavailable'
  | 'base-ref-mismatch'
  | 'branch-already-exists'
  | 'worktree-already-exists'
  | 'worktree-path-occupied'
  | 'worktree-not-found'
  | 'worktree-unmanaged'
  | 'worktree-dirty'
  | 'unexpected-paths'
  | 'git-failed'
  | 'git-spawn-failed'
  | 'output-overflow'
  | 'git-output-invalid'
  | 'host-unavailable'
  | 'cancelled'
  | 'timeout'
  | 'quiescence-timeout'

/** One bounded, machine-readable reason attached to an operation result. */
export interface WorktreeManagerFailure {
  /** Closed reason that consumers can present or branch on. */
  readonly code: WorktreeManagerErrorCode
  /** Bounded human-readable diagnostic. */
  readonly message: string
}

/** Expected repository identity supplied by the caller for one operation. */
export interface WorktreeExpectedRepo {
  /** Exact absolute path of the primary checkout that owns the managed worktree root. */
  readonly repositoryPath: string
  /** Expected canonical Git common-directory identity (`.git` of the primary checkout). */
  readonly repoIdentity: string
}

/** One explicit request to create an isolated worktree and unique task branch. */
export interface WorktreeCreateRequest {
  /** The primary repository this run operates on. */
  readonly repo: WorktreeExpectedRepo
  /** Base branch or ref the task branch must start from. */
  readonly baseRef: string
  /** Stable run identity; scopes the managed worktree root and branch name. */
  readonly runId: DiorWorktreeRunId
  /** 1-based attempt ordinal; retries never reuse a predecessor's worktree. */
  readonly attemptOrdinal: number
  /** Caller cancellation. */
  readonly signal?: AbortSignal
}

/** Detached identity facts observed for one managed worktree. */
export interface WorktreeIdentity {
  /** Exact absolute managed worktree path. */
  readonly worktreePath: string
  /** Unique task branch created for this attempt. */
  readonly branch: string
  /** Full commit id at `HEAD`. */
  readonly head: string
  /** Full commit id the branch was created from. */
  readonly baseCommit: string
}

/** Result of one `create` operation. */
export interface WorktreeCreateResult {
  /** True only when the worktree and branch were created and verified. */
  readonly ok: boolean
  /** Detached identity of the created worktree, when creation succeeded. */
  readonly identity: WorktreeIdentity | null
  /** Fail-closed reasons; empty when `ok` is true. */
  readonly failures: readonly WorktreeManagerFailure[]
}

/** One explicit request to report status for a previously created worktree. */
export interface WorktreeStatusRequest {
  /** The primary repository this run operates on. */
  readonly repo: WorktreeExpectedRepo
  /** Exact absolute managed worktree path to inspect. */
  readonly worktreePath: string
  /** Relative paths (from `worktreePath`) the caller expects to see changed or untracked. */
  readonly expectedPaths: readonly string[]
  /** Caller cancellation. */
  readonly signal?: AbortSignal
}

/** Independent status facts for one managed worktree. */
export interface WorktreeStatusResult {
  /** True only when the worktree was found, is git-clean-checked, and has no unexpected paths. */
  readonly ok: boolean
  /** Detached identity, when the worktree could be inspected. */
  readonly identity: WorktreeIdentity | null
  /** Whether Git reported no tracked or untracked changes. */
  readonly clean: boolean | null
  /** Changed/untracked paths reported by Git, relative to `worktreePath`. */
  readonly changedPaths: readonly string[]
  /** Paths from `changedPaths` not named by `expectedPaths`. */
  readonly unexpectedPaths: readonly string[]
  /** Fail-closed reasons; empty when `ok` is true. */
  readonly failures: readonly WorktreeManagerFailure[]
}

/** One explicit request to remove a single managed worktree. */
export interface WorktreeCleanupRequest {
  /** The primary repository this run operates on. */
  readonly repo: WorktreeExpectedRepo
  /** Exact absolute managed worktree path to remove. */
  readonly worktreePath: string
  /** When true, also delete the task branch this worktree was created for. */
  readonly deleteBranch: boolean
  /** Caller cancellation. */
  readonly signal?: AbortSignal
}

/** Result of one `cleanup` operation. */
export interface WorktreeCleanupResult {
  /** True only when the managed worktree (and, if requested, its branch) was removed. */
  readonly ok: boolean
  /** Fail-closed reasons; empty when `ok` is true. */
  readonly failures: readonly WorktreeManagerFailure[]
}

/** Deployment limits for the local worktree manager. */
export interface Config {
  /** Exact absolute Git executable path; PATH lookup is never used. */
  readonly gitPath: string
  /** Exact absolute directory managed worktrees are created under. */
  readonly worktreeRoot: string
  /** Branch name prefix for created task branches; joined with `runId`/`attemptOrdinal`. */
  readonly branchPrefix?: string
  /** Maximum bytes retained from each Git stdout/stderr stream. */
  readonly maxOutputBytes?: number
  /** Maximum changed paths parsed from one Git status response. */
  readonly maxStatusPaths?: number
  /** Whole-operation timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Process termination and quiescence grace in milliseconds. */
  readonly graceMs?: number
}
