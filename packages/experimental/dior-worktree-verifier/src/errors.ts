/** Internal error and bounded-diagnostic helpers shared by Host verification modules. */

import type { ResolvedConfig } from './validation.ts'
import type { WorktreeVerificationErrorCode, WorktreeVerificationFailure } from './types.ts'

/** Provider-level failure with a stable code and bounded message. */
export class VerificationFailure extends Error {
  /**
   * @param code - stable verifier failure code.
   * @param message - diagnostic before the result-level byte cap.
   */
  constructor(readonly code: WorktreeVerificationErrorCode, message: string) {
    super(message)
    this.name = 'VerificationFailure'
  }
}

/** Cancellation or timeout raised while an owned process is being joined. */
export class VerificationAbort extends Error {
  /**
   * @param code - cancellation, timeout, or quiescence code.
   * @param message - operation diagnostic.
   */
  constructor(readonly code: 'cancelled' | 'timeout' | 'quiescence-timeout', message: string) {
    super(message)
    this.name = 'VerificationAbort'
  }
}

/**
 * Create a result-level failure whose message cannot exceed the output bound.
 * @param code - stable public failure code.
 * @param message - diagnostic text to bound.
 * @param config - verifier output limits.
 * @returns a detached bounded failure value.
 */
export function failureFor(
  code: WorktreeVerificationErrorCode,
  message: string,
  config: ResolvedConfig,
): WorktreeVerificationFailure {
  // Bound before regex work so a hostile provider error cannot force an
  // unbounded redaction allocation.
  const bounded = boundedText(message, config.maxOutputBytes)
  return { code, message: boundedText(redactDiagnostic(bounded), config.maxOutputBytes) }
}

/**
 * Read a bounded error message without exposing unbounded provider output.
 * @param error - unknown thrown value.
 * @param config - verifier output limits.
 * @returns a bounded error message.
 */
export function messageOf(error: unknown, config: ResolvedConfig): string {
  return boundedText(error instanceof Error ? error.message : String(error), config.maxOutputBytes)
}

/**
 * Return UTF-8 byte-bound diagnostic text.
 * @param text - source diagnostic text.
 * @param maxBytes - inclusive UTF-8 byte limit.
 * @returns text truncated at the byte limit.
 */
export function boundedText(text: string, maxBytes: number): string {
  // Slice by code units before encoding so a hostile multi-gigabyte string
  // cannot make the diagnostic helper allocate its complete UTF-8 buffer.
  const candidate = text.length > maxBytes ? text.slice(0, maxBytes) : text
  const bytes = Buffer.from(candidate, 'utf8')
  if (bytes.length <= maxBytes) return candidate
  let end = candidate.length
  while (end > 0) {
    const bounded = Buffer.from(candidate.slice(0, end), 'utf8')
    if (bounded.length <= maxBytes) return bounded.toString('utf8')
    end -= 1
  }
  return ''
}

/** Remove credentials, absolute host paths, and control bytes from diagnostics. */
function redactDiagnostic(text: string): string {
  const withoutControls = text.replace(/[\u0000-\u001f\u007f]/g, ' ')
  const withoutCredentials = withoutControls
    .replace(/\b(?:[A-Z_][A-Z0-9_-]*(?:KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL|AUTH)[A-Z0-9_-]*)\s*[:=]\s*[^\s,;]+/gi, '[redacted-credential]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, '[redacted-credential]')
  return withoutCredentials.replace(/(^|[\s(=:'"])(?:\/|[A-Za-z]:[\\/])[^,;)}\]\n\r'"`]*/g, '$1[path]').trim()
}

/**
 * Convert an unknown exception into a bounded closed failure.
 * @param error - unknown thrown value.
 * @param fallback - code used for an unrecognized error.
 * @param config - verifier output limits.
 * @returns a detached bounded failure value.
 */
export function toFailure(
  error: unknown,
  fallback: WorktreeVerificationErrorCode,
  config: ResolvedConfig,
): WorktreeVerificationFailure {
  if (error instanceof VerificationFailure) return failureFor(error.code, error.message, config)
  if (error instanceof VerificationAbort) return failureFor(error.code, error.message, config)
  return failureFor(fallback, messageOf(error, config), config)
}

/**
 * Add a failure once by code and message.
 * @param list - mutable destination failure list.
 * @param failure - candidate failure to append.
 */
export function appendFailure(list: WorktreeVerificationFailure[], failure: WorktreeVerificationFailure): void {
  if (!list.some(existing => existing.code === failure.code && existing.message === failure.message)) list.push(failure)
}

/**
 * Identify ordinary missing-file races without depending on an external error class.
 * @param error - unknown filesystem error.
 * @returns whether the error denotes a missing path.
 */
export function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

/**
 * Identify no-follow failures caused by a final symlink substitution.
 * @param error - unknown filesystem error.
 * @returns whether the error denotes a no-follow link rejection.
 */
export function isLinkError(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ELOOP' || code === 'EMLINK'
}
