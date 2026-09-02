/** Create, status, and cleanup operations over one managed Git worktree. */

import { mkdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { ManagerFailure } from './errors.ts'
import {
  canonicalGitPath,
  canonicalPath,
  parseStatusPaths,
  runGit,
  singleLine,
} from './git.ts'
import { throwIfAborted } from './lifecycle.ts'
import type { ResolvedConfig } from './validation.ts'
import { isPathInside, taskBranchName, taskWorktreePath } from './validation.ts'
import type {
  WorktreeCleanupRequest,
  WorktreeCreateRequest,
  WorktreeIdentity,
  WorktreeStatusRequest,
} from './types.ts'

/** Facts observed for one managed worktree, before allowlist comparison. */
export interface WorktreeFacts {
  /** Detached identity read back from Git. */
  readonly identity: WorktreeIdentity
  /** Changed and untracked paths relative to the worktree. */
  readonly changedPaths: readonly string[]
}

/**
 * Confirm the caller's repository is the repository this operation may touch.
 *
 * The primary checkout is identified by its canonical Git common directory, so
 * a caller pointing at a different clone, a nested repository, or a symlink to
 * an unrelated tree is rejected before any mutation.
 *
 * @param ctx - context carrying the subprocess capability.
 * @param repositoryPath - caller-declared primary checkout.
 * @param expectedIdentity - caller-declared canonical Git common directory.
 * @param signal - operation cancellation signal.
 * @param config - manager limits.
 * @returns the confirmed canonical repository identity.
 */
export async function assertRepositoryIdentity(
  ctx: Context,
  repositoryPath: string,
  expectedIdentity: string,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<string> {
  const inside = singleLine(
    await runGit(ctx, repositoryPath, ['rev-parse', '--is-inside-work-tree'], signal, config),
    'inside',
    config,
  )
  if (inside !== 'true') {
    throw new ManagerFailure('not-repository', 'Git did not identify an inside-work-tree checkout')
  }
  const commonDirRaw = singleLine(
    await runGit(ctx, repositoryPath, ['rev-parse', '--git-common-dir'], signal, config),
    'common-dir',
    config,
  )
  const observed = await canonicalGitPath(repositoryPath, commonDirRaw, 'repo-identity-mismatch')
  const expected = await canonicalPath(expectedIdentity, 'repo-identity-mismatch')
  if (observed !== expected) {
    throw new ManagerFailure('repo-identity-mismatch', 'Git repository identity does not match the expected repository')
  }
  return observed
}

/**
 * Create one isolated worktree on a unique task branch for one run attempt.
 *
 * Every attempt gets its own branch and its own directory, so a retry never
 * reuses a predecessor's possibly-dirty tree. Re-creating the same attempt is
 * rejected rather than reopened: a surviving directory means the previous
 * attempt's state is still on disk, and silently adopting it would hand the
 * node a tree whose contents no caller has verified.
 *
 * @param ctx - context carrying the subprocess capability.
 * @param request - validated create request.
 * @param signal - operation cancellation signal.
 * @param config - manager limits.
 * @returns the created worktree's detached identity.
 */
export async function createWorktree(
  ctx: Context,
  request: WorktreeCreateRequest,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<WorktreeIdentity> {
  await assertRepositoryIdentity(ctx, request.repo.repositoryPath, request.repo.repoIdentity, signal, config)
  const branch = taskBranchName(config, request.runId, request.attemptOrdinal)
  const worktreePath = taskWorktreePath(config, request.runId, request.attemptOrdinal)
  if (isPathInside(worktreePath, request.repo.repositoryPath)) {
    throw new ManagerFailure('worktree-path-occupied', 'managed worktree path would contain the primary checkout')
  }

  const baseCommit = singleLine(
    await runGit(ctx, request.repo.repositoryPath, ['rev-parse', '--verify', '--end-of-options', `${request.baseRef}^{commit}`], signal, config),
    'base-commit',
    config,
  )
  if (!/^[0-9a-f]{40,64}$/.test(baseCommit)) {
    throw new ManagerFailure('base-ref-unavailable', 'base ref did not resolve to a commit id')
  }

  const existingBranch = await runGit(
    ctx,
    request.repo.repositoryPath,
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}`],
    signal,
    config,
    true,
  )
  if (existingBranch.outcome.exitCode === 0) {
    throw new ManagerFailure('branch-already-exists', 'task branch for this run attempt already exists')
  }
  if (existingBranch.outcome.exitCode !== 1 || existingBranch.outcome.signal !== null) {
    throw new ManagerFailure('git-failed', 'Git could not determine whether the task branch exists')
  }

  await assertPathAvailable(worktreePath)
  throwIfAborted(signal)
  await mkdir(config.worktreeRoot, { recursive: true })

  await runGit(
    ctx,
    request.repo.repositoryPath,
    ['worktree', 'add', '--no-track', '-b', branch, '--', worktreePath, baseCommit],
    signal,
    config,
  )

  const identity = await readIdentity(ctx, worktreePath, signal, config)
  if (identity.branch !== branch || identity.head !== baseCommit) {
    throw new ManagerFailure('git-output-invalid', 'created worktree did not report the requested branch and base commit')
  }
  return { ...identity, baseCommit }
}

/**
 * Read identity and changed-path facts for one existing managed worktree.
 * @param ctx - context carrying the subprocess capability.
 * @param request - validated status request.
 * @param signal - operation cancellation signal.
 * @param config - manager limits.
 * @returns observed identity and changed paths.
 */
export async function inspectWorktree(
  ctx: Context,
  request: WorktreeStatusRequest,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<WorktreeFacts> {
  await assertRepositoryIdentity(ctx, request.repo.repositoryPath, request.repo.repoIdentity, signal, config)
  await assertManaged(ctx, request.repo.repositoryPath, request.worktreePath, signal, config)
  const identity = await readIdentity(ctx, request.worktreePath, signal, config)
  const status = await runGit(
    ctx,
    request.worktreePath,
    ['status', '--porcelain=v1', '--untracked-files=all', '-z'],
    signal,
    config,
  )
  return { identity, changedPaths: parseStatusPaths(status.stdout, config) }
}

/**
 * Remove exactly one managed worktree registration and its directory.
 *
 * Removal goes through `git worktree remove`, which refuses the primary
 * checkout and refuses a path Git does not know as a linked worktree. This
 * package performs no recursive filesystem delete of its own, so a
 * misidentified path cannot destroy an unrelated tree.
 *
 * @param ctx - context carrying the subprocess capability.
 * @param request - validated cleanup request.
 * @param signal - operation cancellation signal.
 * @param config - manager limits.
 */
export async function removeWorktree(
  ctx: Context,
  request: WorktreeCleanupRequest,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<void> {
  await assertRepositoryIdentity(ctx, request.repo.repositoryPath, request.repo.repoIdentity, signal, config)
  await assertManaged(ctx, request.repo.repositoryPath, request.worktreePath, signal, config)
  await runGit(
    ctx,
    request.repo.repositoryPath,
    ['worktree', 'remove', '--', request.worktreePath],
    signal,
    config,
  )
  await runGit(ctx, request.repo.repositoryPath, ['worktree', 'prune'], signal, config)
}

/** Read a worktree's own identity facts back from Git. */
async function readIdentity(
  ctx: Context,
  worktreePath: string,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<WorktreeIdentity> {
  const topLevelRaw = singleLine(
    await runGit(ctx, worktreePath, ['rev-parse', '--show-toplevel'], signal, config),
    'top-level',
    config,
  )
  const topLevel = await canonicalGitPath(worktreePath, topLevelRaw, 'not-repository')
  const canonicalWorktree = await canonicalPath(worktreePath, 'not-repository')
  if (topLevel !== canonicalWorktree) {
    throw new ManagerFailure('worktree-unmanaged', 'Git top-level does not match the managed worktree path')
  }
  const head = singleLine(await runGit(ctx, worktreePath, ['rev-parse', 'HEAD'], signal, config), 'HEAD', config)
  const branch = singleLine(
    await runGit(ctx, worktreePath, ['branch', '--show-current'], signal, config),
    'branch',
    config,
    true,
  )
  if (branch.length === 0) {
    throw new ManagerFailure('worktree-unmanaged', 'managed worktree is not on a branch')
  }
  return { worktreePath, branch, head, baseCommit: head }
}

/**
 * Confirm Git registers the path as a linked worktree of this repository.
 *
 * `git worktree list` reports the primary checkout first; a request naming it
 * is rejected here, before any removal argv is assembled.
 */
async function assertManaged(
  ctx: Context,
  repositoryPath: string,
  worktreePath: string,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<void> {
  const listed = await runGit(ctx, repositoryPath, ['worktree', 'list', '--porcelain', '-z'], signal, config)
  const canonicalTarget = await canonicalPath(worktreePath, 'not-repository')
  const entries = listed.stdout.split('\0').filter(record => record.startsWith('worktree '))
  if (entries.length === 0) {
    throw new ManagerFailure('git-output-invalid', 'Git worktree list reported no checkout')
  }
  const paths = await Promise.all(entries.map(record => canonicalPath(record.slice('worktree '.length), 'not-repository')))
  const primary = paths[0]
  if (primary === undefined || canonicalTarget === primary) {
    throw new ManagerFailure('worktree-unmanaged', 'the primary checkout is never a managed worktree')
  }
  if (!paths.slice(1).includes(canonicalTarget)) {
    throw new ManagerFailure('worktree-not-found', 'Git does not register the path as a linked worktree of this repository')
  }
}

/** Reject a create whose target directory already exists in any form. */
async function assertPathAvailable(worktreePath: string): Promise<void> {
  try {
    await canonicalPath(worktreePath, 'not-repository')
  } catch {
    // A path that cannot be canonicalized does not exist yet, which is the
    // only state `create` accepts; every other error surfaces from Git below.
    return
  }
  throw new ManagerFailure('worktree-path-occupied', 'managed worktree path for this run attempt already exists')
}
