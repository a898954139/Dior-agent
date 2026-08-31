/** Runtime invariant companion for the Dior-agent durable graph run stream. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { applyDiorEvent, foldDior, isDiorEvent } from './fold.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-agent'

/** Cordis companion plugin name. */
export const name = 'dior-agent-invariant'
/** Invariant registry required by the companion. */
export const inject = ['invariants']

/** Validate each Dior event against its committed Session prefix before append. */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    if (!isDiorEvent(event)) return
    try {
      const state = foldDior(session.id, session.events)
      const folded = { rootSessionId: session.id, run: state }
      applyDiorEvent(folded, event)
    } catch (error: unknown) {
      /* v8 ignore next -- the strict Dior fold throws Error instances. */
      const message = error instanceof Error ? error.message : String(error)
      fail(`session event ${event.seq} violates the Dior-agent stream: ${message}`)
    }
  }, { global: true })
}, { inject: ['sessions'] })

/** Register the Dior-agent invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
