/** Bounded cancellation and subprocess-tree lifecycle helpers. */

import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { VerificationAbort } from './errors.ts'

/**
 * Ensure an aborted operation is classified before the next Host step.
 * @param signal - operation cancellation signal.
 */
export function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  if (signal.reason instanceof VerificationAbort) throw signal.reason
  throw new VerificationAbort('cancelled', 'Dior-agent verification cancelled')
}

/**
 * Convert an already-aborted signal into the provider's closed abort vocabulary.
 * @param signal - already-aborted operation signal.
 * @returns never; always throws a closed abort error.
 */
export function throwAbort(signal: AbortSignal): never {
  if (signal.reason instanceof VerificationAbort) throw signal.reason
  throw new VerificationAbort('cancelled', 'Dior-agent verification cancelled')
}

/**
 * Wait for an operation or caller cancellation, retaining a handler for late settlement.
 * @param operation - in-flight operation promise.
 * @param signal - operation cancellation signal.
 * @returns the operation result, or rejects with a closed abort error.
 */
export function awaitWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {})
    throwAbort(signal)
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      void operation.catch(() => {})
      rejectPromise(signal.reason instanceof VerificationAbort
        ? signal.reason
        : new VerificationAbort('cancelled', 'Dior-agent verification cancelled'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolvePromise(value) },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        rejectPromise(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/**
 * Terminate and await a subprocess tree within one bounded grace period.
 * @param handle - owned subprocess handle.
 * @param graceMs - maximum wait for tree quiescence.
 * @returns true when the complete process tree is quiescent.
 */
export async function joinHandle(handle: SubprocessHandle, graceMs: number): Promise<boolean> {
  try {
    handle.terminate()
  } catch {
    // The handle owns idempotent termination; a provider exception still fails closed below.
  }
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, graceMs)
  try {
    const wait = handle.waitForExit(controller.signal)
    const exited = await Promise.race([
      wait.catch(() => false),
      new Promise<boolean>((resolvePromise) => {
        controller.signal.addEventListener('abort', () => { resolvePromise(false) }, { once: true })
      }),
    ])
    return exited
  } finally {
    clearTimeout(timer)
  }
}
