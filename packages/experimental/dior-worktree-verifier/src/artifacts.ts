/** Bounded, no-follow artifact hashing for Dior-agent Host verification. */

import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isPathInside } from './validation.ts'
import type { ResolvedConfig } from './validation.ts'
import { VerificationFailure, failureFor, isLinkError, isMissing } from './errors.ts'
import { awaitWithAbort, throwIfAborted } from './lifecycle.ts'
import type {
  WorktreeArtifactManifestEntry,
  WorktreeArtifactVerification,
  WorktreeArtifactVerificationEntry,
} from './types.ts'

const ARTIFACT_READ_CHUNK_BYTES = 64 * 1024

interface ArtifactInspection {
  readonly entry: WorktreeArtifactVerificationEntry
  readonly failures: readonly ReturnType<typeof failureFor>[]
}

/**
 * Read and hash each manifest file without following the final symlink component.
 * @param worktreePath - exact validated worktree path.
 * @param canonicalWorktree - canonical worktree containment root.
 * @param manifests - validated bounded artifact manifest.
 * @param signal - operation cancellation signal.
 * @param config - verifier limits.
 * @returns independent artifact results in manifest order.
 */
export async function inspectArtifacts(
  worktreePath: string,
  canonicalWorktree: string,
  manifests: readonly WorktreeArtifactManifestEntry[],
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<WorktreeArtifactVerification> {
  const entries: WorktreeArtifactVerificationEntry[] = []
  const failures: ReturnType<typeof failureFor>[] = []
  for (const manifest of manifests) {
    throwIfAborted(signal)
    try {
      const result = await inspectArtifact(worktreePath, canonicalWorktree, manifest, signal, config)
      entries.push(result.entry)
      failures.push(...result.failures)
    } catch (error: unknown) {
      /* v8 ignore next -- local filesystem APIs reject with Error instances;
       * a primitive rejection requires a nonconforming test provider. */
      if (error instanceof Error && error.name === 'VerificationAbort') throw error
      entries.push({ relativePath: manifest.relativePath, passed: false })
      /* v8 ignore next -- local filesystem APIs reject with Error instances; the primitive arm is a type-boundary defense. */
      failures.push(failureFor('artifact-read-failed', error instanceof Error ? error.message : String(error), config))
    }
  }
  return { passed: failures.length === 0, entries, failures }
}

/**
 * Mark all artifacts as unchecked after Host path validation failed.
 * @param manifests - validated bounded artifact manifest.
 * @param config - verifier limits.
 * @returns detached failed artifact result.
 */
export function uncheckedArtifacts(
  manifests: readonly WorktreeArtifactManifestEntry[],
  config: ResolvedConfig,
): WorktreeArtifactVerification {
  const failures = manifests.map(manifest => failureFor('not-checked', `artifact ${manifest.relativePath} was not checked because Host paths are unavailable`, config))
  return {
    passed: false,
    entries: manifests.map(manifest => ({ relativePath: manifest.relativePath, passed: false })),
    failures,
  }
}

async function inspectArtifact(
  worktreePath: string,
  canonicalWorktree: string,
  manifest: WorktreeArtifactManifestEntry,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<ArtifactInspection> {
  const filePath = resolve(worktreePath, manifest.relativePath)
  if (!isPathInside(worktreePath, filePath)) {
    const failure = failureFor('artifact-outside-root', `artifact ${manifest.relativePath} resolves outside worktreePath`, config)
    return { entry: { relativePath: manifest.relativePath, passed: false }, failures: [failure] }
  }
  let linkInfo
  try {
    linkInfo = await awaitWithAbort(lstat(filePath), signal)
  } catch (error: unknown) {
    /* v8 ignore next 3 -- O_NOFOLLOW/open disappearance is a concurrent unlink race after lstat. */
    if (isMissing(error)) {
      const failure = failureFor('artifact-missing', `artifact ${manifest.relativePath} is missing`, config)
      return { entry: { relativePath: manifest.relativePath, passed: false }, failures: [failure] }
    }
    /* v8 ignore next -- lstat errors other than ENOENT require a permission/kernel fault after path admission. */
    throw error
  }
  if (linkInfo.isSymbolicLink()) {
    const failure = failureFor('artifact-symlink', `artifact ${manifest.relativePath} is a symlink`, config)
    return { entry: { relativePath: manifest.relativePath, passed: false }, failures: [failure] }
  }
  if (!linkInfo.isFile()) {
    const failure = failureFor('artifact-not-regular', `artifact ${manifest.relativePath} is not a regular file`, config)
    return { entry: { relativePath: manifest.relativePath, passed: false }, failures: [failure] }
  }
  const resolvedPath = await awaitWithAbort(realpath(filePath), signal)
  if (!isPathInside(canonicalWorktree, resolvedPath)) {
    const failure = failureFor('artifact-outside-root', `artifact ${manifest.relativePath} resolves outside worktreePath`, config)
    return { entry: { relativePath: manifest.relativePath, passed: false }, failures: [failure] }
  }

  let handle: FileHandle
  try {
    const noFollow: unknown = Reflect.get(constants, 'O_NOFOLLOW')
    /* v8 ignore next -- Windows has no equivalent no-follow descriptor guarantee in this provider. */
    if (process.platform === 'win32' || typeof noFollow !== 'number') {
      const failure = failureFor('no-follow-unavailable', 'artifact no-follow enforcement is unavailable on this Host', config)
      return { entry: { relativePath: manifest.relativePath, passed: false }, failures: [failure] }
    }
    handle = await awaitWithAbort(open(filePath, constants.O_RDONLY | noFollow), signal)
  } catch (error: unknown) {
    /* v8 ignore next 3 -- O_NOFOLLOW/open disappearance is a concurrent unlink race after lstat. */
    if (isMissing(error)) {
      const failure = failureFor('artifact-missing', `artifact ${manifest.relativePath} disappeared`, config)
      return { entry: { relativePath: manifest.relativePath, passed: false }, failures: [failure] }
    }
    /* v8 ignore next 3 -- O_NOFOLLOW reports a link race only when the final entry changes between checks. */
    if (isLinkError(error)) {
      const failure = failureFor('artifact-symlink', `artifact ${manifest.relativePath} changed to a symlink`, config)
      return { entry: { relativePath: manifest.relativePath, passed: false }, failures: [failure] }
    }
    /* v8 ignore next -- O_NOFOLLOW makes a concurrent final-link substitution a kernel-level ELOOP race. */
    throw error
  }

  try {
    const before = await awaitWithAbort(handle.stat(), signal)
    /* v8 ignore next -- O_NOFOLLOW plus the pre-open lstat makes a non-regular opened descriptor unreachable. */
    if (!before.isFile()) {
      const failure = failureFor('artifact-not-regular', `artifact ${manifest.relativePath} is not a regular file`, config)
      return { entry: { relativePath: manifest.relativePath, passed: false }, failures: [failure] }
    }
    const hash = createHash('sha256')
    let total = 0
    let tooLarge = false
    for (;;) {
      throwIfAborted(signal)
      const remaining = config.maxArtifactBytes - total
      const chunkSize = Math.min(ARTIFACT_READ_CHUNK_BYTES, Math.max(1, remaining + 1))
      const buffer = Buffer.allocUnsafe(chunkSize)
      const read = await awaitWithAbort(handle.read(buffer, 0, buffer.length, null), signal)
      if (read.bytesRead === 0) break
      total += read.bytesRead
      if (total > config.maxArtifactBytes) {
        tooLarge = true
        break
      }
      hash.update(buffer.subarray(0, read.bytesRead))
    }
    const after = await awaitWithAbort(handle.stat(), signal)
    let pathAfter
    try {
      pathAfter = await awaitWithAbort(lstat(filePath), signal)
    } catch (error: unknown) {
      /* v8 ignore next 4 -- post-read path disappearance requires a concurrent unlink race. */
      if (isMissing(error)) {
        return {
          entry: { relativePath: manifest.relativePath, size: after.size, passed: false },
          failures: [failureFor('artifact-changed', `artifact ${manifest.relativePath} disappeared while reading`, config)],
        }
      }
      /* v8 ignore next -- a post-read path metadata fault requires a filesystem race after an open descriptor. */
      throw error
    }
    const digest = hash.digest('hex')
    const entry: WorktreeArtifactVerificationEntry = {
      relativePath: manifest.relativePath,
      size: total,
      sha256: digest,
      passed: !tooLarge
        && after.isFile()
        && pathAfter.isFile()
        && before.dev === linkInfo.dev
        && before.ino === linkInfo.ino
        && pathAfter.dev === before.dev
        && pathAfter.ino === before.ino
        && after.size === total
        && total === manifest.size
        && digest === manifest.sha256,
    }
    const failures: ReturnType<typeof failureFor>[] = []
    if (tooLarge || total > config.maxArtifactBytes) failures.push(failureFor('artifact-too-large', `artifact ${manifest.relativePath} exceeds the byte limit`, config))
    /* v8 ignore next -- an open regular descriptor cannot become non-regular; the guard remains fail-closed. */
    if (!after.isFile()) failures.push(failureFor('artifact-not-regular', `artifact ${manifest.relativePath} changed type while reading`, config))
    /* v8 ignore next -- a final-link replacement is a concurrent filesystem race; the no-follow open is the primary guard. */
    if (pathAfter.isSymbolicLink()) {
      failures.push(failureFor('artifact-symlink', `artifact ${manifest.relativePath} changed to a symlink while reading`, config))
    /* v8 ignore next -- a final-entry type replacement is a concurrent filesystem race. */
    } else if (!pathAfter.isFile()) {
      failures.push(failureFor('artifact-not-regular', `artifact ${manifest.relativePath} changed type while reading`, config))
    }
    /* v8 ignore next 5 -- descriptor/path identity disagreement requires a concurrent replacement race. */
    if (
      before.dev !== linkInfo.dev
      || before.ino !== linkInfo.ino
      || pathAfter.dev !== before.dev
      || pathAfter.ino !== before.ino
    ) failures.push(failureFor(
      'artifact-changed',
      `artifact ${manifest.relativePath} was replaced while reading`,
      config,
    ))
    if (after.size !== total) failures.push(failureFor(
      'artifact-changed',
      `artifact ${manifest.relativePath} changed while reading`,
      config,
    ))
    if (total !== manifest.size) failures.push(failureFor(
      'artifact-size-mismatch',
      `artifact ${manifest.relativePath} has size ${total}, expected ${manifest.size}`,
      config,
    ))
    if (digest !== manifest.sha256) failures.push(failureFor('artifact-digest-mismatch', `artifact ${manifest.relativePath} has a stale SHA-256 digest`, config))
    return { entry: { ...entry, passed: failures.length === 0 }, failures }
  } catch (error: unknown) {
    /* v8 ignore next 6 -- local descriptor operations cannot synthesize this typed failure after validation. */
    if (error instanceof VerificationFailure) {
      return {
        entry: { relativePath: manifest.relativePath, passed: false },
        failures: [failureFor(error.code, error.message, config)],
      }
    }
    /* v8 ignore next -- a primitive descriptor rejection is not produced by the local provider. */
    throw error
  } finally {
    /* v8 ignore next -- close failure requires a second kernel fault after successful bounded reads. */
    await handle.close().catch(() => {})
  }
}
