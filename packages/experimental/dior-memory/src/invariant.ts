/** Package-owned invariant companion for the Dior-agent memory event stream. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { applyDiorMemoryEvent, foldDiorMemory, isDiorMemoryEvent } from './fold.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-memory'

/** Cordis companion plugin name. */
export const name = 'dior-memory-invariant'
/** Invariant registry required by the companion. */
export const inject = ['invariants']

/** Validate one candidate memory event against its committed Session prefix. */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    /* v8 ignore next -- the listener is only installed for the typed Session event feed. */
    if (!isDiorMemoryEvent(event)) return
    try {
      const state = foldDiorMemory(session.id, session.events)
      applyDiorMemoryEvent(state, event)
    } catch (error: unknown) {
      /* v8 ignore next -- fold failures are Error instances by construction. */
      const message = error instanceof Error ? error.message : String(error)
      fail(`session event ${event.seq} violates the Dior memory stream: ${message}`)
    }
  }, { global: true })
}, { inject: ['sessions'] })

/** Register the package invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
