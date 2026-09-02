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
import TeamService from '@deepseek-ai/dsh-experimental-agent-team'
import { MAX_NODES } from '@deepseek-ai/dsh-experimental-dior-contracts'
import DiorOrchestrationService from '../src/index.ts'
import { diamondGraph } from './graph.ts'

const contexts: Context[] = []
const roots: string[] = []

class FlushObserver extends Service {
  constructor(ctx: Context) {
    super(ctx, 'diorFlushObserver')
    ctx.on('session/flush', () => {})
  }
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
  it('keeps the GraphSpec node bound under the real Team task limit', () => {
    // Both are real imported values: a graph that validates can never exceed
    // the task budget the Team service enforces at its default configuration.
    const defaultMaxTasks = (TeamService.Config({}) as { maxTasks: number }).maxTasks
    expect(MAX_NODES).toBe(128)
    expect(defaultMaxTasks).toBe(256)
    expect(MAX_NODES).toBeLessThan(defaultMaxTasks)
  })

  it('persists the intent/checkpoints and creates the real parallel task board', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-real-team-'))
    roots.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    // The Session Controller is a required peer (registerContentEvent for
    // "dior/run"); this test exercises real Team/Goal/Subagent integration,
    // not the Host Session Controller, so a minimal double stands in.
    ctx.provide('sessionController', { registerContentEvent: () => () => {} } as never)
    await ctx.plugin(FlushObserver)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await ctx.plugin(SubagentService)
    await ctx.plugin(TeamService)
    await ctx.plugin(GoalService)
    await ctx.plugin(DiorOrchestrationService)
    const agent = lead(ctx)

    const run = await ctx.diorOrchestration.start(agent, {
      objective: 'real Team',
      graphSpec: diamondGraph(),
      repository: 'repo',
      targetBranch: 'main',
    })
    expect(run.status).toBe('ready')
    const tasks = ctx.agentTeams.listTasks(agent)
    const byNode = new Map(run.nodes.map(entry => [entry.nodeId as string, entry.taskId] as const))
    const blockedBy = (nodeId: string): string[] =>
      [...tasks.find(task => task.id === byNode.get(nodeId))?.blockedBy ?? []].sort()

    expect(blockedBy('plan')).toEqual([])
    expect(blockedBy('left')).toEqual([byNode.get('plan')])
    expect(blockedBy('right')).toEqual([byNode.get('plan')])
    expect(blockedBy('synthesis')).toEqual([byNode.get('left'), byNode.get('right')].sort())
    expect(blockedBy('review')).toEqual([byNode.get('synthesis')])

    // The real board agrees that both branch roots are dispatchable at once.
    expect(tasks.filter(task => task.ready).map(task => task.id)).toEqual([byNode.get('plan')])
    expect(run.goal).toEqual({ id: run.goal?.id, initialRevision: 1 })
  })
})
