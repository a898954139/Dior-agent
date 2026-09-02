/**
 * Real-composition proof that `dior-agent`'s `ctx.inject(['sessionController'], ...)`
 * registration actually reaches the Session Controller regardless of plugin
 * load order, and that a completed Dior-agent run clears a session's
 * list-summary `blank` bit without any conversation turn. A constructor-time
 * `ctx.get` throw cannot prove this — it only proves presence at one
 * synchronous instant, not that the two plugins converge through Cordis's own
 * injection machinery the way a real deployment composes them (see the
 * session-list-content-event-registration Agent Note).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, ModelSelection as AgentModelSelection } from '@deepseek-ai/dsh-agent'
import GoalService from '@deepseek-ai/dsh-goal'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SubagentService from '@deepseek-ai/dsh-subagent'
import TeamService from '@deepseek-ai/dsh-experimental-agent-team'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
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

/** No search capability is exercised in this suite. */
class NoSearchQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

/**
 * Mount the real `SessionController` with the minimal services its
 * `static inject` requires stubbed — the same shape `session-controller`'s
 * own `installControllers` test helper uses, reproduced here because that
 * helper is private to its package's `tests/` directory.
 */
async function installRealSessionController(ctx: Context): Promise<void> {
  ctx.provide('typert', {
    lookups: { configure: () => () => {} },
    contexts: { configureHost: () => () => {} },
  } as never)
  ctx.provide('agentDefaultModel', {
    currentSelection: (): AgentModelSelection => ({ provider: 'p', model: 'm' }),
    saveSelection: async () => {},
  } as never)
  ctx.provide('llm', {
    listProviders: () => [{ id: 'p', name: 'p' }],
  } as never)
  ctx.provide('attachments', {
    imageLimits: {
      maxImageBytes: 1, maxImagesPerMessage: 1, maxMessageImageBytes: 1,
      maxImagePixels: 1, maxImageDimension: 1, mediaTypes: [],
    },
  } as never)
  ctx.provide('workspaceRegistry', {} as never)
  if (ctx.get('sessionProjections') === undefined) new SessionProjectionRegistry(ctx)
  if (ctx.get('sessionQuery') === undefined) new NoSearchQuery(ctx)
  await ctx.plugin(SessionController, { coldBlankProbeMaxBytes: 1_024, nativeOpen: false })
}

function lead(ctx: Context) {
  const session = ctx.sessions.create(SessionId('dior-real-session-controller'))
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

describe('Dior orchestration with the real Session Controller', () => {
  it('registers dior/run as list content through declared injection, regardless of plugin load order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-real-session-controller-'))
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
    // dior-agent mounts BEFORE the Session Controller — the exact ordering
    // the demo's real profile composition hit and a synchronous `ctx.get`
    // check cannot tolerate.
    await ctx.plugin(DiorOrchestrationService)
    await installRealSessionController(ctx)
    const agent = lead(ctx)

    const summaryBefore = await ctx.sessionController.list({}, new AbortController().signal)
    expect(summaryBefore.items.find(item => item.sessionId === agent.session.id)?.blank).toBe(true)

    const run = await ctx.diorOrchestration.start(agent, {
      objective: 'real Session Controller',
      graphSpec: diamondGraph(),
      repository: 'repo',
      targetBranch: 'main',
    })
    expect(run.status).toBe('ready')

    // No turn/start was ever appended — only dior/run — so this proves the
    // registration, not a coincidental blank clear from conversation activity.
    expect(agent.session.events.some(event => event.type === 'turn/start')).toBe(false)
    const summaryAfter = await ctx.sessionController.list({}, new AbortController().signal)
    expect(summaryAfter.items.find(item => item.sessionId === agent.session.id)?.blank).toBe(false)
  })
})
