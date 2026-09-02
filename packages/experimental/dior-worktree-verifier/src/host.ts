/** Host path admission and pre/post identity checks for explicit worktrees. */

import { lstat, realpath } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import type { WorktreeVerifyRequest } from './types.ts'
import { VerificationFailure, isMissing } from './errors.ts'
import { awaitWithAbort, throwIfAborted } from './lifecycle.ts'
import { isPathInside } from './validation.ts'

/** Device/inode and canonical path identity of one final directory entry. */
export interface HostPathIdentity {
  readonly realpath: string
  readonly dev: number
  readonly ino: number
}

/** Host facts captured before Git and artifact inspection. */
export interface HostFacts {
  readonly workspace: HostPathIdentity
  readonly worktree: HostPathIdentity
}

/**
 * Capture and validate the exact workspace/worktree directories before any
 * Git or artifact evidence is read.
 * @param request - validated explicit paths.
 * @param signal - operation cancellation signal.
 * @returns pre-check identities and canonical containment roots.
 */
export async function inspectHostPaths(request: WorktreeVerifyRequest, signal: AbortSignal): Promise<HostFacts> {
  throwIfAborted(signal)
  const workspace = await captureDirectory(request.workspacePath, 'workspacePath', signal)
  const worktree = await captureDirectory(request.worktreePath, 'worktreePath', signal)
  if (!isPathInside(workspace.realpath, worktree.realpath)) {
    throw new VerificationFailure('path-outside-root', 'worktreePath resolves outside workspacePath')
  }
  return { workspace, worktree }
}

/**
 * Re-capture both roots after all Git and artifact reads and reject any path,
 * device, or inode replacement observed during the operation.
 * @param request - validated explicit paths.
 * @param before - identities captured before evidence collection.
 * @param signal - operation cancellation signal.
 * @returns nothing when both roots are unchanged.
 */
export async function assertHostUnchanged(
  request: WorktreeVerifyRequest,
  before: HostFacts,
  signal: AbortSignal,
): Promise<void> {
  throwIfAborted(signal)
  let after: HostFacts
  try {
    after = await inspectHostPaths(request, signal)
  } catch (error: unknown) {
    /* v8 ignore next -- the revalidation race can abort between lstat and the error translation. */
    if (error instanceof Error && error.name === 'VerificationAbort') throw error
    /* v8 ignore next -- inspectHostPaths emits Error instances for every non-abort failure. */
    const detail = error instanceof Error ? error.message : String(error)
    throw new VerificationFailure('host-state-changed', `Host root identity could not be revalidated: ${detail}`)
  }
  if (!sameIdentity(before.workspace, after.workspace) || !sameIdentity(before.worktree, after.worktree)) {
    throw new VerificationFailure('host-state-changed', 'workspacePath or worktreePath identity changed during verification')
  }
}

/** Capture one non-symlink directory's lstat and realpath identity. */
async function captureDirectory(path: string, name: string, signal: AbortSignal): Promise<HostPathIdentity> {
  let info: Stats
  try {
    info = await awaitWithAbort(lstat(path), signal)
  } catch (error: unknown) {
    const code = name === 'workspacePath' ? 'workspace-unavailable' as const : 'worktree-unavailable' as const
    if (isMissing(error)) throw new VerificationFailure(code, `${name} is unavailable`)
    /* v8 ignore next -- node:fs lstat rejects with Error instances. */
    const detail = error instanceof Error ? error.message : String(error)
    throw new VerificationFailure(code, `${name} could not be inspected: ${detail}`)
  }
  if (info.isSymbolicLink()) {
    const code = name === 'workspacePath' ? 'workspace-unavailable' as const : 'worktree-symlink' as const
    throw new VerificationFailure(code, `${name} must not be a symlink`)
  }
  if (!info.isDirectory()) {
    const code = name === 'workspacePath' ? 'workspace-unavailable' as const : 'worktree-unavailable' as const
    throw new VerificationFailure(code, `${name} is not a directory`)
  }
  let canonical: string
  try {
    canonical = await awaitWithAbort(realpath(path), signal)
  } catch (error: unknown) {
    /* v8 ignore start -- realpath failure after a successful lstat needs a filesystem race. */
    if (error instanceof Error && error.name === 'VerificationAbort') throw error
    const code = name === 'workspacePath' ? 'workspace-unavailable' as const : 'worktree-unavailable' as const
    throw new VerificationFailure(code, `${name} realpath could not be verified`)
    /* v8 ignore stop */
  }
  return { realpath: canonical, dev: info.dev, ino: info.ino }
}

/** Compare complete path identity, not merely a display path. */
function sameIdentity(before: HostPathIdentity, after: HostPathIdentity): boolean {
  return before.realpath === after.realpath && before.dev === after.dev && before.ino === after.ino
}
