/** Runtime invariant companion for the Dior controller event stream. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { applyDiorControllerEvent, emptyDiorControllerFoldState, isDiorControllerEvent } from './fold.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-controller'

export const name = 'dior-controller-invariant'
export const inject = ['invariants']

const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    if (!isDiorControllerEvent(event)) return
    try {
      const state = emptyDiorControllerFoldState(session.id)
      for (const prior of session.events.slice(0, event.seq)) applyDiorControllerEvent(state, prior)
      applyDiorControllerEvent(state, event)
    } catch (error: unknown) {
      /* v8 ignore next -- the strict fold only throws Error instances. */
      const message = error instanceof Error ? error.message : 'invalid controller event'
      fail(`session event ${event.seq} violates the Dior controller stream: ${message}`)
    }
  }, { global: true })
}, { inject: ['sessions'] })

export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
