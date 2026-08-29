import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantService, { InvariantError } from '@deepseek-ai/dsh-invariants'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as DiorInvariant from '../src/invariant.ts'
import { DIOR_PHASE_IDS, DiorRunId } from '../src/types.ts'

function run(rootSessionId: SessionId) {
  return {
    id: DiorRunId('dior-invariant-run'),
    revision: 1,
    rootSessionId,
    objective: 'invariant',
    idempotencyKey: 'invariant',
    status: 'provisioning' as const,
    phases: DIOR_PHASE_IDS.map(id => ({ id })),
    profiles: Object.fromEntries(DIOR_PHASE_IDS.map(id => [id, {
      providerName: 'deepseek', model: 'reasoner', reasoningEffort: 'medium',
    }])),
  }
}

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantService, { enabled: true })
  await ctx.plugin(DiorInvariant)
  return ctx
}

describe('Dior stream invariant', () => {
  it('accepts an intent and rejects an invalid successor before append', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create(SessionId('dior-invariant'))
    const data = { version: 1 as const, run: run(session.id) }
    expect(() => session.append('dior/run', data as never)).not.toThrow()
    expect(() => session.append('dior/run', {
      version: 1,
      run: { ...data.run, revision: 3 },
    } as never)).toThrow(expect.objectContaining<Partial<InvariantError>>({
      code: 'INVARIANT',
      packageName: '@deepseek-ai/dsh-experimental-dior-agent',
    }))
    expect(session.events).toHaveLength(1)
  })

  it('fails closed when the current-root snapshot is malformed', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create(SessionId('dior-invariant-invalid'))
    expect(() => session.append('dior/run', {
      version: 1,
      run: { ...run(session.id), profiles: {} },
    } as never)).toThrow(expect.objectContaining<Partial<InvariantError>>({
      code: 'INVARIANT',
      packageName: '@deepseek-ai/dsh-experimental-dior-agent',
    }))
    expect(session.events).toEqual([])
  })
})
