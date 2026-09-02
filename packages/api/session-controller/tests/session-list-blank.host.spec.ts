/**
 * The summary blank bit means "conversation not started" (no turn has run
 * AND no registered content event), not "log empty": standalone plugin
 * events — command lifecycle records, plan/mode, permission knob events,
 * session titles — never flip it on their own, so running /plan or /goal on
 * a fresh session keeps it list-hidden and reusable, while the first
 * accepted prompt's turn/start clears it. A domain whose standalone log
 * content is itself the point (e.g. a Dior-agent run) registers its event
 * type through `registerContentEvent` to clear `blank` the same way, without
 * widening the rule for every other standalone event. The host/session-added
 * frame shares the same predicate function (covered by the workspace spec's
 * frame assertion).
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { CommandId } from '@deepseek-ai/dsh-commands/brand'
// Side-effect type imports: the configuration-event SessionEventMap merges.
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import SessionController from '../src/index.ts'
import { createSessionTestController, createSessionTestRemote, type TestSessionRemote } from './test-remote.ts'

async function harness(): Promise<{
  ctx: Context
  remote: TestSessionRemote
  controller: SessionController
  attach: (session: Session) => void
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  const defaults = { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }
  return {
    ctx,
    remote: createSessionTestRemote(ctx, defaults),
    controller: createSessionTestController(ctx, defaults),
    attach: (session) => {
      ctx.agents.register({ id: session.id, session, status: 'idle', ctx } as Agent)
    },
  }
}

/** Append the standalone (non-conversation) event family a fresh session can accumulate. */
function appendStandalone(session: Session): void {
  session.append('command/run', {
    commandId: CommandId('blank-cmd-1'), name: 'plan', args: '', source: { kind: 'user' },
  })
  session.append('plan/mode', { active: true })
  session.append('command/done', { commandId: CommandId('blank-cmd-1'), kind: 'success', text: 'Plan mode on.' })
  session.append('session/title', {
    title: 'standalone title', messageSeqs: [], source: { kind: 'fallback' },
  })
  // Permission configuration events from a /permission switch on a fresh session.
  session.append('permission/preset', { preset: 'danger-full-access' })
  session.append('sandbox/mode', { mode: 'danger-full-access' })
}

async function listBlank(remote: TestSessionRemote, id: string): Promise<boolean | undefined> {
  const result = await remote.list({})
  if (!result.ok) throw new Error('list failed')
  return result.value.items.find(item => item.sessionId === id)?.blank
}

describe('summary blank = conversation not started', () => {
  it('standalone events (command lifecycle, plan/mode, title) keep the session blank', async () => {
    const { ctx, remote, attach } = await harness()
    const session = ctx.sessions.create()
    attach(session)
    expect(await listBlank(remote, session.id)).toBe(true)
    appendStandalone(session)
    expect(await listBlank(remote, session.id)).toBe(true)
  })

  it('the first turn clears blank', async () => {
    const { ctx, remote, attach } = await harness()
    const session = ctx.sessions.create()
    attach(session)
    appendStandalone(session)
    session.append('turn/start', { turn: 0 })
    expect(await listBlank(remote, session.id)).toBe(false)
  })

  it('a registered content event clears blank without any turn', async () => {
    const { ctx, remote, controller, attach } = await harness()
    const dispose = controller.registerContentEvent('command/run')
    try {
      const session = ctx.sessions.create()
      attach(session)
      expect(await listBlank(remote, session.id)).toBe(true)
      appendStandalone(session)
      // command/run is the first event appendStandalone appends and is now
      // registered as content — blank clears on it, before plan/mode, title,
      // or any of the other standalone events that follow it.
      expect(await listBlank(remote, session.id)).toBe(false)
    } finally {
      dispose()
    }
  })

  it('the disposer un-registers the content event type', async () => {
    const { ctx, remote, controller, attach } = await harness()
    const dispose = controller.registerContentEvent('command/run')
    dispose()
    const session = ctx.sessions.create()
    attach(session)
    appendStandalone(session)
    // Same event, no longer registered: back to the baseline standalone behavior.
    expect(await listBlank(remote, session.id)).toBe(true)
  })

  it('an unregistered event type does not clear blank even alongside a registered one', async () => {
    const { ctx, remote, controller, attach } = await harness()
    // Only session/title is registered; command/run, plan/mode, and the rest stay ordinary standalone events.
    const dispose = controller.registerContentEvent('session/title')
    try {
      const session = ctx.sessions.create()
      attach(session)
      session.append('command/run', {
        commandId: CommandId('unregistered-cmd-1'), name: 'plan', args: '', source: { kind: 'user' },
      })
      session.append('plan/mode', { active: true })
      expect(await listBlank(remote, session.id)).toBe(true)
      session.append('session/title', {
        title: 'registered content', messageSeqs: [], source: { kind: 'fallback' },
      })
      expect(await listBlank(remote, session.id)).toBe(false)
    } finally {
      dispose()
    }
  })
})
