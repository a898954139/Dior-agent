import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import GoalService from '@deepseek-ai/dsh-goal'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentService from '@deepseek-ai/dsh-subagent'
import TeamService, { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import DiorOrchestrationService, { DIOR_PHASE_IDS, type DiorProviderProfileInput } from '../src/index.ts'

const contexts: Context[] = []
const roots: string[] = []

class FlushObserver extends Service {
  constructor(ctx: Context) {
    super(ctx, 'diorFlushObserver')
    ctx.on('session/flush', () => {})
  }
}

function profiles(): Record<(typeof DIOR_PHASE_IDS)[number], DiorProviderProfileInput> {
  return Object.fromEntries(DIOR_PHASE_IDS.map(id => [id, {
    providerName: 'spawn', model: 'mock', reasoningEffort: 'medium',
  }])) as Record<(typeof DIOR_PHASE_IDS)[number], DiorProviderProfileInput>
}

function lead(ctx: Context) {
  const session = ctx.sessions.create(SessionId('dior-real-team'))
  const agent = {
    id: session.id,
    options: {},
    session,
    inbox: undefined as never,
    ctx: new Context(),
    status: 'idle' as const,
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel: () => {},
    runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>) => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  } as unknown as Agent
  ctx.agents.register(agent)
  return agent
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('Dior orchestration with the real Agent Teams service', () => {
  it('persists the intent/checkpoints and creates the real linear task board', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-real-team-'))
    roots.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(FlushObserver)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await ctx.plugin(SubagentService)
    await ctx.plugin(TeamService)
    await ctx.plugin(GoalService)
    await ctx.plugin(DiorOrchestrationService)
    const agent = lead(ctx)

    const run = await ctx.diorOrchestration.start(agent, { objective: 'real Team', profiles: profiles() })
    expect(run.status).toBe('ready')
    const tasks = ctx.agentTeams.listTasks(agent)
    expect(tasks.map(task => [task.subject, task.blockedBy])).toEqual([
      ['plan', []],
      ['plan_audit', [TeamTaskId(tasks[0]!.id)]],
      ['execute', [TeamTaskId(tasks[1]!.id)]],
      ['review', [TeamTaskId(tasks[2]!.id)]],
      ['host_verify', [TeamTaskId(tasks[3]!.id)]],
    ])
    expect(run.phases.map(phase => phase.taskId)).toEqual(tasks.map(task => task.id))
    expect(run.goal).toEqual({ id: run.goal?.id, initialRevision: 1 })
  })
})
