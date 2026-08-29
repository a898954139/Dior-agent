import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantService, { InvariantError } from '@deepseek-ai/dsh-invariants'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import * as ControllerInvariant from '../src/invariant.ts'
import type { DiorControllerSnapshot } from '../src/types.ts'

const phases = ['plan', 'plan_audit', 'execute', 'review', 'host_verify'] as const
const profile = { providerName: 'provider', model: 'model', reasoningEffort: 'high', approvalPolicy: 'not-required' as const }

function snapshot(): DiorControllerSnapshot {
  return {
    id: 'run-invariant', revision: 1, rootSessionId: SessionId('root-invariant'), goalRef: { id: 'goal' as never, initialRevision: 1 },
    profiles: Object.fromEntries(phases.map(phase => [phase, profile])) as DiorControllerSnapshot['profiles'],
    phases: phases.map(phase => ({ id: phase, taskId: TeamTaskId(`task-${phase}`), profile, status: 'pending' as const, attempts: 0 })),
    goalCompleted: false,
  }
}

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantService, { enabled: true })
  await ctx.plugin(ControllerInvariant)
  return ctx
}

describe('Dior controller stream invariant', () => {
  it('accepts a valid first edge and rejects a stale next edge before publication', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create(SessionId('root-invariant'))
    const first = snapshot()
    session.append('turn/start', { turn: 1 })
    expect(() => session.append('dior/control', { version: 1, run: first })).not.toThrow()
    expect(() => session.append('dior/control', { version: 1, run: { ...first, revision: 3 } })).toThrow(expect.objectContaining<Partial<InvariantError>>({
      code: 'INVARIANT', packageName: '@deepseek-ai/dsh-experimental-dior-controller',
    }))
    expect(session.events).toHaveLength(2)
    await ctx.fiber.dispose()
  })
})
