import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as invariant from '../src/invariant.ts'

describe('Dior node-runner invariant companion', () => {
  it('exports the package registration and can be disposed', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry)
    const fiber = await ctx.plugin(invariant)
    expect(invariant.name).toBe('dior-node-runner-invariant')
    expect(invariant.inject).toEqual(['invariants'])
    expect(typeof invariant.apply).toBe('function')
    await fiber.dispose()
  })

  it('checks valid and malformed node-run events at the Session append boundary', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry)
    await ctx.plugin(invariant)
    const session = ctx.sessions.create(SessionId('phase-invariant'))
    const bounds = {
      maxLeaderOutputBytes: 1,
      maxWorkflowScriptBytes: 1,
      maxWorkflowArgsBytes: 1,
      maxWorkflowResultBytes: 1,
      maxWorkflowItems: 1,
      maxTotalAgents: 1,
    }
    const run = {
      id: 'run-1', revision: 1, rootSessionId: session.id, nodeId: 'node-1', kind: 'plan', taskId: 'task-1', attemptId: 'attempt-1',
      profile: { provider: 'claude-code', model: 'm', reasoningEffort: 'high' }, bounds,
      objectiveText: 'objective',
      objective: { digest: 'sha256:o', size: 1 }, artifactRefs: [], status: 'running',
    }
    session.append('dior/node-run', { version: 1, kind: 'start', run } as never)
    session.append('turn/start', { turn: 1 })
    expect(() => session.append('dior/node-run', { version: 1, kind: 'start', run: { ...run, id: '' } } as never)).toThrow()
    await ctx.fiber.dispose()
  })
})
