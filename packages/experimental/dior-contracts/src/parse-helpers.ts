/** Shared fail-closed parsing primitives for every Dior contract validator. */

import { DiorContractError } from './error.ts'
import type { DiorContractErrorCode } from './error.ts'

/**
 * Test whether unknown input is a plain object record.
 * @param value - unknown value from a JSON boundary.
 * @returns true when value is a non-array, non-null object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reject an object carrying any field outside the allowed set.
 * @param value - candidate record.
 * @param allowed - exact accepted field names.
 * @param label - field label used in diagnostics.
 * @param code - failure code raised on an unknown field.
 */
export function strictKeys(value: Record<string, unknown>, allowed: readonly string[], label: string, code: DiorContractErrorCode = 'DIOR_CONTRACT_INVALID_INPUT'): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw new DiorContractError(`${label} contains an unknown field`, code)
  }
}

/**
 * Normalize a non-empty bounded text field.
 * @param value - unknown value to validate.
 * @param label - field label used in diagnostics.
 * @param maximum - inclusive character limit.
 * @param code - failure code raised on rejection.
 * @returns trimmed text within the requested limit.
 */
export function boundedText(value: unknown, label: string, maximum: number, code: DiorContractErrorCode = 'DIOR_CONTRACT_INVALID_INPUT'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DiorContractError(`${label} must be non-empty text`, code)
  }
  const normalized = value.trim()
  if (normalized.length > maximum) throw new DiorContractError(`${label} exceeds its bound`, code)
  return normalized
}

/**
 * Validate a positive safe integer within an inclusive maximum.
 * @param value - unknown value to validate.
 * @param label - field label used in diagnostics.
 * @param maximum - inclusive upper bound.
 * @param code - failure code raised on rejection.
 * @returns the validated integer.
 */
export function positiveInt(value: unknown, label: string, maximum: number, code: DiorContractErrorCode = 'DIOR_CONTRACT_INVALID_INPUT'): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new DiorContractError(`${label} must be a positive safe integer within its bound`, code)
  }
  return value as number
}

/**
 * Validate a non-negative safe integer within an inclusive maximum.
 * @param value - unknown value to validate.
 * @param label - field label used in diagnostics.
 * @param maximum - inclusive upper bound.
 * @param code - failure code raised on rejection.
 * @returns the validated integer.
 */
export function nonNegativeInt(value: unknown, label: string, maximum: number, code: DiorContractErrorCode = 'DIOR_CONTRACT_INVALID_INPUT'): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum) {
    throw new DiorContractError(`${label} must be a non-negative safe integer within its bound`, code)
  }
  return value as number
}

/**
 * Validate a bounded array, rejecting non-arrays and over-limit lengths.
 * @param value - unknown value to validate.
 * @param label - field label used in diagnostics.
 * @param maximum - inclusive item-count limit.
 * @param code - failure code raised on rejection.
 * @returns the validated array, untouched.
 */
export function boundedArray(value: unknown, label: string, maximum: number, code: DiorContractErrorCode = 'DIOR_CONTRACT_INVALID_INPUT'): readonly unknown[] {
  if (!Array.isArray(value)) throw new DiorContractError(`${label} must be an array`, code)
  if (value.length > maximum) throw new DiorContractError(`${label} exceeds its item-count bound`, code)
  return value
}

/** Lower-case hex-encoded SHA-256 digest: exactly 64 hex characters. */
const HEX64_PATTERN = /^[0-9a-f]{64}$/u

/**
 * Validate a lower-case hex-encoded SHA-256 digest.
 * @param value - unknown value to validate.
 * @param label - field label used in diagnostics.
 * @returns the validated digest string.
 */
export function hex64Digest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !HEX64_PATTERN.test(value)) {
    throw new DiorContractError(`${label} must be a 64-character lower-case hex SHA-256 digest`, 'DIOR_CONTRACT_DIGEST_INVALID')
  }
  return value
}

/**
 * Validate a POSIX-style relative path with no absolute prefix and no `..` segment.
 * @param value - unknown value to validate.
 * @param label - field label used in diagnostics.
 * @param maximum - inclusive character limit.
 * @returns the validated relative path, normalized to forward slashes.
 */
export function relativePathNoEscape(value: unknown, label: string, maximum: number): string {
  const text = boundedText(value, label, maximum, 'DIOR_CONTRACT_PATH_ESCAPE')
  const normalized = text.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:\//u.test(normalized)) {
    throw new DiorContractError(`${label} must not be an absolute path`, 'DIOR_CONTRACT_PATH_ESCAPE')
  }
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '..')) {
    throw new DiorContractError(`${label} must not contain a ".." segment`, 'DIOR_CONTRACT_PATH_ESCAPE')
  }
  if (segments.some(segment => segment.length === 0)) {
    throw new DiorContractError(`${label} must not contain an empty segment`, 'DIOR_CONTRACT_PATH_ESCAPE')
  }
  return normalized
}
