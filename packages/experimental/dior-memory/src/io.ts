/** Trusted fixed-file reads for Dior memory through the Host filesystem capability. */

import { TextDecoder } from 'node:util'
import type { FileSystem, FsTarget, FsVersion } from '@deepseek-ai/dsh-fs'
import { DiorMemoryError } from './error.ts'
import { memoryPath, hasCode, truncateUtf8, utf8Bytes } from './validation.ts'
import type { MemoryFileName } from './types.ts'

/** A bounded fixed-source read and the freshness observation used by writes. */
export interface TrustedMemoryRead {
  readonly file: MemoryFileName
  readonly path: string
  readonly content: string
  readonly bytes: number
  readonly truncated: boolean
  readonly target: FsTarget
  readonly version?: FsVersion
}

/**
 * Resolve one fixed memory path through the Host filesystem and reject aliases.
 * @param fileSystem - Host filesystem capability.
 * @param root - trusted memory root path.
 * @param file - fixed memory file basename.
 * @param signal - optional cancellation signal for host I/O.
 * @returns resolved target facts, or undefined when the fixed file is absent.
 */
export async function resolveTrustedMemoryTarget(
  fileSystem: FileSystem,
  root: string,
  file: MemoryFileName,
  signal?: AbortSignal,
): Promise<{ readonly path: string; readonly target: FsTarget; readonly version?: FsVersion } | undefined> {
  const path = memoryPath(root, file)
  await assertFsRoot(fileSystem, root, signal)
  const rootTarget = await fileSystem.resolve(root, resolveOptions(signal))
  const pathInfo = await fileSystem.lstat(path, undefined, signal)
  if (pathInfo === undefined) {
    const target = await fileSystem.resolve(path, resolveOptions(signal))
    if (!fileSystem.contains(rootTarget, target)) {
      throw new DiorMemoryError(
        `Dior memory source ${file} resolves outside its trusted root`,
        'DIOR_MEMORY_SOURCE_REJECTED',
      )
    }
    return { path, target }
  }
  if (pathInfo.type !== 'file') {
    throw new DiorMemoryError(
      `Dior memory source ${file} is not a regular file`,
      'DIOR_MEMORY_SOURCE_REJECTED',
    )
  }
  const target = await fileSystem.resolve(path, resolveOptions(signal))
  const info = await fileSystem.stat(target, signal)
  if (info?.type !== 'file' || !fileSystem.contains(rootTarget, target)) {
    throw new DiorMemoryError(
      `Dior memory source ${file} resolves outside its trusted root`,
      'DIOR_MEMORY_SOURCE_REJECTED',
    )
  }
  return { path, target, version: info.version }
}

/**
 * Read a fixed file with a complete UTF-8 byte cap through `ctx.fs`.
 * @param fileSystem - existing Host filesystem capability.
 * @param root - absolute trusted root.
 * @param file - one of the two fixed source basenames.
 * @param maxBytes - inclusive source byte bound.
 * @param signal - cancellation signal for host I/O.
 * @returns a bounded source read, or undefined when the fixed file is absent.
 */
export async function readTrustedMemoryFile(
  fileSystem: FileSystem,
  root: string,
  file: MemoryFileName,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<TrustedMemoryRead | undefined> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new DiorMemoryError('Dior memory read bound must be positive', 'DIOR_MEMORY_INVALID_CONFIG')
  }
  const path = memoryPath(root, file)
  const targetInfo = await resolveTrustedMemoryTarget(fileSystem, root, file, signal)
  /* v8 ignore next -- resolveTrustedMemoryTarget returns a target for both existing and absent fixed paths. */
  if (targetInfo === undefined) return undefined
  const info = await fileSystem.stat(targetInfo.target, signal)
  if (info === undefined) return undefined
  try {
    const read = await readCapabilityText(fileSystem, targetInfo.target, info.size, maxBytes, signal)
    return {
      file,
      path,
      content: read.content,
      bytes: utf8Bytes(read.content),
      truncated: read.truncated,
      target: targetInfo.target,
      /* v8 ignore next -- present FsInfo observations always carry an opaque version. */
      ...targetInfo.version === undefined ? {} : { version: targetInfo.version },
    }
  } catch (error: unknown) {
    if (error instanceof DiorMemoryError) throw error
    throw new DiorMemoryError(
      `Dior memory source ${file} could not be read`,
      'DIOR_MEMORY_RECALL_FAILED',
      { cause: error },
    )
  }
}

async function readCapabilityText(
  fileSystem: FileSystem,
  target: FsTarget,
  knownSize: number | undefined,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ readonly content: string; readonly truncated: boolean }> {
  if (knownSize === undefined || knownSize <= maxBytes) {
    try {
      const bytes = await fileSystem.readBytes(target, signal, maxBytes)
      return { content: decodeUtf8(bytes), truncated: false }
    } catch (error: unknown) {
      if (!hasCode(error, 'FS_TOO_LARGE')) throw error
      // A race may replace a previously small file. Continue through the bounded
      // stream path so a complete result is still capped instead of failing open.
    }
  }
  const iterable = await fileSystem.streamText(target, signal)
  let content = ''
  let truncated = knownSize !== undefined && knownSize > maxBytes
  for await (const chunk of iterable) {
    if (typeof chunk !== 'string') throw new Error('filesystem stream yielded non-text data')
    const next = content + chunk
    if (utf8Bytes(next) > maxBytes) {
      content = truncateUtf8(next, maxBytes)
      truncated = true
      break
    }
    content = next
    /* v8 ignore next -- stream providers report oversize content in one bounded chunk. */
    if (truncated && utf8Bytes(content) >= maxBytes) break
  }
  return { content, truncated }
}

async function assertFsRoot(fileSystem: FileSystem, root: string, signal?: AbortSignal): Promise<void> {
  const info = await fileSystem.lstat(root, undefined, signal)
  if (info === undefined || info.type !== 'directory') {
    throw new DiorMemoryError('Dior memory trusted root must be a real directory', 'DIOR_MEMORY_SOURCE_REJECTED')
  }
  const target = await fileSystem.resolve(root, resolveOptions(signal))
  const resolved = await fileSystem.stat(target, signal)
  if (resolved?.type !== 'directory') {
    throw new DiorMemoryError('Dior memory trusted root must resolve to a directory', 'DIOR_MEMORY_SOURCE_REJECTED')
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error: unknown) {
    throw new DiorMemoryError('Dior memory source is not valid UTF-8 text', 'DIOR_MEMORY_SOURCE_REJECTED', { cause: error })
  }
}

function resolveOptions(signal: AbortSignal | undefined): { readonly signal: AbortSignal } | Record<string, never> {
  return signal === undefined ? {} : { signal }
}
