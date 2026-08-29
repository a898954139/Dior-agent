/** Runtime invariant companion for Dior phase-run lifecycle events. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { applyDiorPhaseRunEvent, emptyDiorPhaseRunFoldState, isDiorPhaseRunEvent } from './fold.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-phase-runner'

/** Cordis companion plugin name. */
export const name = 'dior-phase-runner-invariant'
/** Invariant registry dependency. */
export const inject = ['invariants']

const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    if (!isDiorPhaseRunEvent(event)) return
    try {
      const state = emptyDiorPhaseRunFoldState(session.id)
      for (const prior of session.events.slice(0, event.seq)) applyDiorPhaseRunEvent(state, prior)
      applyDiorPhaseRunEvent(state, event)
    } catch (error: unknown) {
      /* v8 ignore next -- the strict fold only throws Error instances. */
      const message = error instanceof Error ? error.message : 'invalid phase-run event'
      fail(`session event ${event.seq} violates the Dior phase-run stream: ${message}`)
    }
  }, { global: true })
}, { inject: ['sessions'] })

/** Register the package-owned invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
