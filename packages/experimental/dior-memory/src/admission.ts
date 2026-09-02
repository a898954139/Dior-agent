/** Admission, cancellation, and quiescent disposal for memory operations. */

import { DiorMemoryError } from './error.ts'

interface ActiveOperation {
  readonly controller: AbortController
  promise: Promise<unknown>
}

/** Owns operation admission and drains every admitted async operation at dispose. */
export class MemoryAdmission {
  private state: 'open' | 'closing' | 'closed' = 'open'
  private readonly active = new Set<ActiveOperation>()
  private drained: Promise<void> | undefined

  /** Number of currently admitted operations, exposed for lifecycle tests. */
  get activeCount(): number {
    return this.active.size
  }

  /** Whether disposal has stopped admission. */
  get closing(): boolean {
    return this.state !== 'open'
  }

  /** Reject work after disposal starts. */
  assertOpen(): void {
    if (this.state !== 'open') {
      throw new DiorMemoryError('Dior memory service is disposed', 'DIOR_MEMORY_DISPOSED')
    }
  }

  /**
   * Admit one operation and connect caller cancellation to the operation signal.
   * @param operation - operation that must observe the supplied signal.
   * @param callerSignal - optional caller cancellation.
   * @returns the operation result after it leaves the active set.
   */
  run<T>(operation: (signal: AbortSignal) => Promise<T>, callerSignal?: AbortSignal): Promise<T> {
    this.assertOpen()
    const controller = new AbortController()
    const active: ActiveOperation = { controller, promise: Promise.resolve() }
    const onCallerAbort = (): void => {
      controller.abort(callerSignal?.reason)
    }
    if (callerSignal?.aborted === true) onCallerAbort()
    else callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    const task = Promise.resolve().then(() => operation(controller.signal))
    active.promise = task
    this.active.add(active)
    const settled = task.finally(() => {
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.active.delete(active)
      this.finishDrainIfIdle()
    })
    active.promise = settled
    return settled
  }

  /** Stop new work and abort every admitted operation. */
  close(): void {
    if (this.state !== 'open') return
    this.state = 'closing'
    for (const active of this.active) active.controller.abort(new Error('Dior memory service disposed'))
    this.finishDrainIfIdle()
  }

  /** Close admission and await every active read, write, and flush operation. */
  async dispose(): Promise<void> {
    this.close()
    if (this.state === 'closed') return
    if (this.drained === undefined) {
      this.drained = new Promise<void>((resolve) => {
        this.resolveDrain = resolve
      })
    }
    await this.drained
    this.state = 'closed'
  }

  private resolveDrain: (() => void) | undefined

  private finishDrainIfIdle(): void {
    if (this.state !== 'closing' || this.active.size !== 0) return
    this.state = 'closed'
    this.resolveDrain?.()
    this.resolveDrain = undefined
  }
}
