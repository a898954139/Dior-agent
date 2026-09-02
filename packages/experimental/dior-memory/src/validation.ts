/** Bounded text, path, hashing, and input validation used by Dior memory. */

import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DiorMemoryError } from './error.ts'
import { MEMORY_FILE_NAMES } from './config.ts'
import type {
  MemoryCandidateCategory,
  MemoryCandidateInput,
  MemoryFileName,
} from './types.ts'

const UTF8 = new TextEncoder()
const SHA256 = 'sha256'
const CANDIDATE_ID_PATTERN = /^memory-candidate-(\d+)$/u

/**
 * Return the UTF-8 byte length of one string.
 * @param value - string to measure.
 * @returns encoded UTF-8 byte length.
 */
export function utf8Bytes(value: string): number {
  return UTF8.encode(value).byteLength
}

/**
 * Hash exact UTF-8 text with the package's stable digest algorithm.
 * @param value - text to hash.
 * @returns lowercase SHA-256 hex digest.
 */
export function sha256Text(value: string): string {
  return createHash(SHA256).update(value, 'utf8').digest('hex')
}

/**
 * Keep a string within a UTF-8 byte budget without returning a partial code point.
 * @param value - source string to bound.
 * @param maxBytes - inclusive byte budget.
 * @returns the longest prefix whose encoded bytes fit the budget.
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (utf8Bytes(value) <= maxBytes) return value
  if (maxBytes <= 0) return ''
  let result = ''
  for (const character of value) {
    const next = result + character
    if (utf8Bytes(next) > maxBytes) break
    result = next
  }
  return result
}

/**
 * Return whether a path is the root or a descendant of the canonical root.
 * @param root - trusted root path.
 * @param candidate - path to test against the root.
 * @returns true when candidate is root or contained by it.
 */
export function isWithinRoot(root: string, candidate: string): boolean {
  const rootPath = resolve(root)
  const candidatePath = resolve(candidate)
  const child = relative(rootPath, candidatePath)
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

/**
 * Build one of the two fixed source paths without accepting arbitrary names.
 * @param root - trusted memory root path.
 * @param file - fixed memory file basename.
 * @returns absolute path to the selected fixed memory source.
 */
export function memoryPath(root: string, file: MemoryFileName): string {
  if (!MEMORY_FILE_NAMES.includes(file)) {
    throw new DiorMemoryError(`unsupported Dior memory source ${JSON.stringify(file)}`, 'DIOR_MEMORY_INVALID_INPUT')
  }
  const path = join(root, file)
  /* v8 ignore next 2 -- fixed basenames joined to an absolute root cannot escape it. */
  if (!isWithinRoot(root, path)) {
    throw new DiorMemoryError('Dior memory source escapes its trusted root', 'DIOR_MEMORY_SOURCE_REJECTED')
  }
  return path
}

/**
 * Return whether text resembles a secret or credential rather than a reusable lesson.
 * @param value - candidate memory content.
 * @returns true when the content matches a sensitive-value pattern.
 */
export function looksSensitive(value: string): boolean {
  return [
    /-----BEGIN [^-\n]*PRIVATE KEY-----/iu,
    /(?:^|[^A-Z0-9])(?:api(?:_| |-)?key|secret|token|password|passwd|authorization)\s*[:=]\s*[^\s]+/iu,
    /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/u,
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u,
    /\b(?:ghp|gho|ghs|github_pat|glpat|xox[baprs])[-_][A-Z0-9_]{12,}\b/iu,
    /\bsk-[A-Za-z0-9]{20,}\b/u,
  ].some(pattern => pattern.test(value))
}

/**
 * Normalize one user-authored candidate field set before any durable mutation.
 * @param input - unknown candidate input.
 * @param maxCandidateBytes - inclusive UTF-8 byte limit.
 * @returns normalized candidate content, target file, and origin.
 */
export function resolveCandidateInput(
  input: unknown,
  maxCandidateBytes: number,
): Required<Pick<MemoryCandidateInput, 'content' | 'file' | 'origin' | 'category'>> {
  if (!isRecord(input)) throw new DiorMemoryError('memory candidate must be a record', 'DIOR_MEMORY_INVALID_INPUT')
  const allowed = new Set(['content', 'file', 'target', 'origin', 'category'])
  if (Object.keys(input).some(key => !allowed.has(key))) {
    throw new DiorMemoryError('memory candidate contains an unknown field', 'DIOR_MEMORY_INVALID_INPUT')
  }
  if (typeof input.content !== 'string' || input.content.trim().length === 0) {
    throw new DiorMemoryError('memory candidate content must be non-empty text', 'DIOR_MEMORY_INVALID_INPUT')
  }
  const content = input.content.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()
  /* v8 ignore next -- trim already rejected every input that can become empty. */
  if (content.length === 0) throw new DiorMemoryError('memory candidate content must be non-empty text', 'DIOR_MEMORY_INVALID_INPUT')
  if (utf8Bytes(content) > maxCandidateBytes) {
    throw new DiorMemoryError(
      `memory candidate content exceeds ${maxCandidateBytes} UTF-8 bytes`,
      'DIOR_MEMORY_INVALID_INPUT',
    )
  }
  if (looksSensitive(content)) {
    throw new DiorMemoryError(
      'memory candidate resembles a secret or credential and was rejected',
      'DIOR_MEMORY_SECRET_REJECTED',
    )
  }
  const fileValue = input.file
  const targetValue = input.target
  if (fileValue !== undefined && !isMemoryFileName(fileValue)) {
    throw new DiorMemoryError('memory candidate file must be MEMORY.md or USER.md', 'DIOR_MEMORY_INVALID_INPUT')
  }
  if (targetValue !== undefined && !isMemoryFileName(targetValue)) {
    throw new DiorMemoryError('memory candidate target must be MEMORY.md or USER.md', 'DIOR_MEMORY_INVALID_INPUT')
  }
  if (fileValue !== undefined && targetValue !== undefined && fileValue !== targetValue) {
    throw new DiorMemoryError('memory candidate file and target disagree', 'DIOR_MEMORY_INVALID_INPUT')
  }
  const originValue = input.origin ?? 'review'
  if (originValue !== 'review' && originValue !== 'host_verify') {
    throw new DiorMemoryError('memory candidate origin must be review or host_verify', 'DIOR_MEMORY_INVALID_INPUT')
  }
  const categoryValue = input.category ?? 'project'
  if (!isMemoryCandidateCategory(categoryValue)) {
    throw new DiorMemoryError('memory candidate category must be user, project, or skill-domain', 'DIOR_MEMORY_INVALID_INPUT')
  }
  return {
    content,
    file: fileValue ?? targetValue ?? 'MEMORY.md',
    origin: originValue,
    category: categoryValue,
  }
}

/**
 * Normalize one CAS control request before reading current durable state.
 * @param input - unknown control request.
 * @returns normalized candidate id and expected revision.
 */
export function resolveCandidateControl(input: unknown): {
  readonly candidateId: string
  readonly expectedRevision: number
} {
  if (!isRecord(input)) throw new DiorMemoryError('memory candidate control must be a record', 'DIOR_MEMORY_INVALID_INPUT')
  const candidateId = input.candidateId ?? input.id
  if (typeof candidateId !== 'string' || candidateId.trim().length === 0) {
    throw new DiorMemoryError('memory candidate control requires candidateId', 'DIOR_MEMORY_INVALID_INPUT')
  }
  if (input.candidateId !== undefined && input.id !== undefined && input.candidateId !== input.id) {
    throw new DiorMemoryError('memory candidate control id fields disagree', 'DIOR_MEMORY_INVALID_INPUT')
  }
  const expectedRevision = input.expectedRevision
  if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1) {
    throw new DiorMemoryError('memory candidate expectedRevision must be a positive safe integer', 'DIOR_MEMORY_INVALID_INPUT')
  }
  return { candidateId, expectedRevision: expectedRevision as number }
}

/**
 * Parse a generated id suffix for the next monotonic candidate id.
 * @param id - candidate id string.
 * @returns numeric suffix when the id matches the generated format.
 */
export function candidateNumber(id: string): number | undefined {
  const match = CANDIDATE_ID_PATTERN.exec(id)
  if (match === null) return undefined
  const number = Number(match[1])
  return Number.isSafeInteger(number) && number >= 1 ? number : undefined
}

/**
 * Test one fixed memory basename at a runtime input boundary.
 * @param value - unknown file name value.
 * @returns true when value names a supported memory source.
 */
export function isMemoryFileName(value: unknown): value is MemoryFileName {
  return value === 'MEMORY.md' || value === 'USER.md'
}

/**
 * Test one closed candidate category at a runtime input boundary.
 * @param value - unknown category value.
 * @returns true when value names a supported candidate category.
 */
export function isMemoryCandidateCategory(value: unknown): value is MemoryCandidateCategory {
  return value === 'user' || value === 'project' || value === 'skill-domain'
}

/**
 * Check whether one opaque filesystem error carries a selected code.
 * @param error - unknown caught filesystem error.
 * @param code - code to compare.
 * @returns true when the error carries the requested code.
 */
export function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === code
}

/** Type guard for hostile input objects. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
