import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import GoalService from '@deepseek-ai/dsh-goal'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { TeamId, TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { CreateTeamTaskRequest, TeamTaskView } from '@deepseek-ai/dsh-experimental-agent-team'
import DiorOrchestrationService, {
  DIOR_PHASE_IDS,
  DiorRunId,
  foldDior,
  type DiorProviderProfileInput,
  type DiorRunView,
} from '../src/index.ts'

const contexts: Context[] = []

class FakeTeamService extends Service {
  static failAt = 0
  static failAfterAppendAt = 0
  static failValue: unknown = new Error('team setup failed')
  static calls = 0
  static gate: Promise<void> | undefined

  constructor(ctx: Context) {
    super(ctx, 'agentTeams')
  }

  async createTask(agent: Agent, request: CreateTeamTaskRequest): Promise<TeamTaskView> {
    FakeTeamService.calls += 1
    const call = FakeTeamService.calls
    if (FakeTeamService.failAt === call) throw FakeTeamService.failValue
    if (FakeTeamService.gate !== undefined) await FakeTeamService.gate
    const id = TeamTaskId(`task-${this.listTasks(agent).length + 1}`)
    const blockedBy = [...request.blockedBy ?? []]
    agent.session.append('team/task', {
      version: 1,
      teamId: TeamId(agent.id),
      task: {
        id,
        revision: 1,
        subject: request.subject,
        description: request.description,
        status: 'pending',
        blockedBy,
        writeScopes: [],
      },
    })
    if (FakeTeamService.failAfterAppendAt === call) throw FakeTeamService.failValue
    return {
      id,
      revision: 1,
      subject: request.subject,
      description: request.description,
      status: 'pending',
      blockedBy,
      writeScopes: [],
      ready: blockedBy.length === 0,
      writeScopeWarnings: [],
    }
  }

  listTasks(agent: Agent): TeamTaskView[] {
    const latest = new Map<string, TeamTaskView>()
    for (const event of agent.session.events
      .filter((event): event is Extract<typeof event, { type: 'team/task' }> => event.type === 'team/task')
    ) {
      const task = event.data.task
      latest.set(task.id, {
        id: event.data.task.id,
        revision: event.data.task.revision,
        subject: event.data.task.subject,
        description: event.data.task.description,
        status: event.data.task.status,
        blockedBy: [...event.data.task.blockedBy],
        writeScopes: [...event.data.task.writeScopes],
        ready: event.data.task.status === 'pending' && event.data.task.blockedBy.length === 0,
        writeScopeWarnings: [],
      })
    }
    return [...latest.values()]
  }

  getTask(agent: Agent, id: TeamTaskView['id']): TeamTaskView {
    const task = this.listTasks(agent).find(candidate => candidate.id === id)
    if (task === undefined) throw new Error(`missing fake Team task ${id}`)
    return task
  }
}

function profile(): DiorProviderProfileInput {
  return { providerName: 'deepseek', model: 'reasoner', reasoningEffort: 'medium' }
}

function profiles(): Record<(typeof DIOR_PHASE_IDS)[number], DiorProviderProfileInput> {
  return Object.fromEntries(DIOR_PHASE_IDS.map(id => [id, profile()])) as Record<(typeof DIOR_PHASE_IDS)[number], DiorProviderProfileInput>
}

function stubAgent(session: Session): Agent {
  return {
    id: session.id,
    options: {},
    session,
    inbox: undefined as never,
    ctx: new Context(),
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel: () => {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

interface SetupOptions {
  readonly failAt?: number
  readonly failAfterAppendAt?: number
  readonly failValue?: unknown
  readonly config?: ConstructorParameters<typeof DiorOrchestrationService>[1]
  readonly withProjection?: boolean
  readonly flush?: 'ok' | 'false' | 'throw'
  readonly flushFailureAt?: number
}

async function setup(options: SetupOptions = {}) {
  FakeTeamService.failAt = options.failAt ?? 0
  FakeTeamService.failAfterAppendAt = options.failAfterAppendAt ?? 0
  FakeTeamService.failValue = options.failValue ?? new Error('team setup failed')
  FakeTeamService.calls = 0
  FakeTeamService.gate = undefined
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  let flushCount = 0
  ctx.on('session/flush', () => {
    flushCount += 1
    if (options.flushFailureAt === flushCount) throw new Error('flush unavailable')
    if (options.flush === 'throw') throw new Error('flush unavailable')
    return
  })
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(GoalService)
  await ctx.plugin(FakeTeamService)
  if (options.flush === 'false') vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(false)
  if (options.flush === 'throw') vi.spyOn(ctx.sessions, 'flush').mockRejectedValue(new Error('flush unavailable'))
  if (options.withProjection === true) await ctx.plugin(SessionProjectionRegistry)
  const serviceFiber = await ctx.plugin(DiorOrchestrationService, options.config)
  const session = ctx.sessions.create(SessionId(`dior-${Math.random()}`))
  const agent = stubAgent(session)
  ctx.agents.register(agent)
  return { ctx, agent, session, serviceFiber, getFlushCount: () => flushCount }
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

function currentView(ctx: Context, agent: Agent): DiorRunView {
  const view = ctx.diorOrchestration.view(agent)
  if (view === undefined) throw new Error('expected Dior run')
  return view
}

describe('Dior orchestration', () => {
  it('rejects invalid input before mutating the session or creating tasks', async () => {
    const { ctx, agent, session } = await setup()
    const before = structuredClone(session.events)
    await expect(ctx.diorOrchestration.start(agent, { objective: ' ', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_INVALID_OBJECTIVE' })
    await expect(ctx.diorOrchestration.start(agent, { objective: 'ship', profiles: {} as never }))
      .rejects.toMatchObject({ code: 'DIOR_INVALID_PROFILE' })
    expect(session.events).toEqual(before)
    expect(FakeTeamService.calls).toBe(0)
  })

  it('rejects direct configuration and every profile-boundary failure before intent', async () => {
    const invalidConfigValues: Array<Partial<ConstructorParameters<typeof DiorOrchestrationService>[1]>> = [
      { maxObjectiveLength: 0 },
      { maxObjectiveLength: 16_385 },
      { maxProfileTextLength: 0 },
      { maxProfileTextLength: 257 },
      { maxIdempotencyKeyLength: 0 },
      { maxIdempotencyKeyLength: 257 },
      { maxFailureMessageLength: 0 },
      { maxFailureMessageLength: 513 },
      { disposalTimeoutMs: 0 },
    ]
    for (const config of invalidConfigValues) {
      const ctx = new Context()
      await ctx.plugin(AgentRegistry)
      expect(() => new DiorOrchestrationService(ctx, config)).toThrow()
      await ctx.fiber.dispose()
    }
    const direct = new Context()
    await direct.plugin(AgentRegistry)
    expect(new DiorOrchestrationService(direct, {})).toBeInstanceOf(DiorOrchestrationService)
    await direct.fiber.dispose()

    const { ctx, agent, session } = await setup()
    const candidates: unknown[] = [
      { objective: 'x', profiles: null },
      { objective: 'x', profiles: { ...profiles(), plan: null } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), providerName: '' } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), providerName: 'x'.repeat(257) } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), unknown: true } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), model: 1 } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), reasoningEffort: ' ' } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), bounds: null } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), bounds: {} } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), bounds: { unknown: 1 } } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), bounds: { maxTurns: 0 } } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), bounds: { maxTokens: 1.5 } } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), bounds: { timeoutMs: Number.MAX_SAFE_INTEGER + 1 } } } },
      { objective: 'x', profiles: { ...profiles(), plan: { ...profile(), approvalPolicy: 'unknown' } } },
      { objective: 'x', profiles: profiles(), idempotencyKey: '' },
      { objective: 'x', profiles: profiles(), idempotencyKey: 'x'.repeat(257) },
      { objective: 'x', profiles: profiles(), signal: {} },
    ]
    for (const candidate of candidates) {
      await expect(ctx.diorOrchestration.start(agent, candidate as never)).rejects.toBeInstanceOf(Error)
    }
    const unknownField = profiles()
    unknownField.plan = { ...profile(), unknownField: true } as never
    await expect(ctx.diorOrchestration.start(agent, { objective: 'x', profiles: unknownField }))
      .rejects.toMatchObject({ code: 'DIOR_INVALID_PROFILE' })
    expect(session.events).toEqual([])
  })

  it('validates every input and deployment bound before the intent effect', async () => {
    const { ctx, agent, session } = await setup({ config: { maxObjectiveLength: 4, maxIdempotencyKeyLength: 4 } })
    const invalid: unknown[] = [
      null,
      { objective: 1, profiles: profiles() },
      { objective: 'okay', profiles: null },
      { objective: 'okay', profiles: { ...profiles(), extra: profile() } },
      { objective: 'okay', profiles: { ...profiles(), plan: null } },
      { objective: 'okay', profiles: { ...profiles(), plan: { ...profile(), providerName: '' } } },
      { objective: 'okay', profiles: { ...profiles(), plan: { ...profile(), model: 1 } } },
      { objective: 'okay', profiles: { ...profiles(), plan: { ...profile(), reasoningEffort: ' ' } } },
      { objective: 'okay', profiles: { ...profiles(), plan: { ...profile(), bounds: null } } },
      { objective: 'okay', profiles: { ...profiles(), plan: { ...profile(), bounds: {} } } },
      { objective: 'okay', profiles: { ...profiles(), plan: { ...profile(), bounds: { unknown: 1 } } } },
      { objective: 'okay', profiles: { ...profiles(), plan: { ...profile(), bounds: { maxTurns: 0 } } } },
      { objective: 'okay', profiles: { ...profiles(), plan: { ...profile(), bounds: { maxTokens: 1.5 } } } },
      { objective: 'okay', profiles: { ...profiles(), plan: { ...profile(), bounds: { timeoutMs: Number.MAX_SAFE_INTEGER + 1 } } } },
      { objective: 'okay', profiles: { ...profiles(), plan: { ...profile(), approvalPolicy: 'unknown' } } },
      { objective: 'okay', profiles: profiles(), idempotencyKey: '' },
      { objective: 'okay', profiles: profiles(), idempotencyKey: '12345' },
      { objective: 'okay', profiles: profiles(), signal: {} },
    ]
    for (const request of invalid) {
      await expect(ctx.diorOrchestration.start(agent, request as never)).rejects.toBeInstanceOf(Error)
    }
    expect(session.events).toEqual([])
    expect(FakeTeamService.calls).toBe(0)

    for (const field of ['maxObjectiveLength', 'maxProfileTextLength', 'maxIdempotencyKeyLength', 'maxFailureMessageLength', 'disposalTimeoutMs'] as const) {
      const broken = new Context()
      await broken.plugin(AgentRegistry)
      expect(() => new DiorOrchestrationService(broken, { [field]: 0 })).toThrow()
      await broken.fiber.dispose()
    }
    const tooLarge = new Context()
    await tooLarge.plugin(AgentRegistry)
    expect(() => new DiorOrchestrationService(tooLarge, { maxObjectiveLength: 16_385 })).toThrow()
    await tooLarge.fiber.dispose()
  })

  it('records the intent before Goal/Team effects and creates a bounded linear graph', async () => {
    const { ctx, agent, session, getFlushCount } = await setup()
    const seen: string[] = []
    ctx.on('session/event', (_session, event) => { seen.push(event.type) })
    const input = profiles()
    input.plan = { ...profile(), bounds: { timeoutMs: 3 }, approvalPolicy: 'manual' }
    const run = await ctx.diorOrchestration.start(agent, {
      objective: '  ship Dior  ', profiles: input, idempotencyKey: '  run-1  ',
    })
    expect(run.status).toBe('ready')
    expect(run.objective).toBe('ship Dior')
    expect(run.idempotencyKey).toBe('run-1')
    expect(run.goal).toEqual({ id: run.goal?.id, initialRevision: 1 })
    expect(ctx.goals.get(agent)?.objective).toBe(`Dior-agent run ${run.id}`)
    expect(run.phases).toEqual(DIOR_PHASE_IDS.map((id, index) => ({ id, taskId: `task-${index + 1}` })))
    expect(run.profiles.plan).toEqual(input.plan)
    expect(run.taskCurrent).toHaveLength(5)
    expect(seen[0]).toBe('dior/run')
    expect(seen.indexOf('goal/change')).toBeGreaterThan(0)
    expect(FakeTeamService.calls).toBe(5)
    expect(getFlushCount()).toBe(8)
    expect(session.events.filter(event => event.type === 'dior/run')).toHaveLength(8)
    expect(session.events.filter(event => event.type === 'goal/change')).toHaveLength(1)
    expect(session.events.filter(event => event.type === 'team/task')).toHaveLength(5)
    expect(session.events.filter(event => event.type === 'team/task').every(event =>
      event.type !== 'team/task' || !event.data.task.description.includes('ship Dior'))).toBe(true)
  })

  it('snapshots a profile with a maxTurns-only bound', async () => {
    const { ctx, agent } = await setup()
    const input = profiles()
    input.plan = { ...profile(), bounds: { maxTurns: 2 } }
    const run = await ctx.diorOrchestration.start(agent, { objective: 'bounded', profiles: input })
    expect(run.profiles.plan.bounds).toEqual({ maxTurns: 2 })
  })

  it('returns deleted Team task tombstones in the joined view', async () => {
    const { ctx, agent, session } = await setup()
    const run = await ctx.diorOrchestration.start(agent, { objective: 'deleted', profiles: profiles() })
    const task = session.events.find(event => event.type === 'team/task')
    if (task === undefined || task.type !== 'team/task') throw new Error('expected Team task')
    session.append('team/task', {
      version: 1,
      teamId: TeamId(agent.id),
      task: { ...task.data.task, revision: 2, status: 'deleted' },
    })
    expect(ctx.diorOrchestration.view(agent)?.taskCurrent.find(item => item.id === run.phases[0]?.taskId)?.status)
      .toBe('deleted')
  })

  it('rejects duplicate start and requires explicit CAS resume for recoverable runs', async () => {
    const { ctx, agent, session } = await setup({ failAt: 3 })
    await expect(ctx.diorOrchestration.start(agent, { objective: 'once', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
    const failed = currentView(ctx, agent)
    const before = structuredClone(session.events)
    await expect(ctx.diorOrchestration.start(agent, { objective: 'once', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_RESUME_REQUIRED' })
    expect(session.events).toEqual(before)
    FakeTeamService.failAt = 0
    const resumed = await ctx.diorOrchestration.resume(agent, { ref: { id: failed.id, revision: failed.revision } })
    expect(resumed.status).toBe('ready')
    expect(resumed.phases.map(phase => phase.taskId)).toEqual([
      'task-1', 'task-2', 'task-3', 'task-4', 'task-5',
    ])
    expect(session.events.filter(event => event.type === 'team/task')).toHaveLength(5)
    await expect(ctx.diorOrchestration.resume(agent, { ref: { id: failed.id, revision: failed.revision } }))
      .rejects.toMatchObject({ code: 'DIOR_STALE_REVISION' })
  })

  it('does not adopt a pre-existing Goal with the same user objective', async () => {
    const { ctx, agent } = await setup()
    const existing = ctx.goals.create(agent, { objective: 'same objective' })
    await expect(ctx.diorOrchestration.start(agent, { objective: 'same objective', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
    const failed = currentView(ctx, agent)
    expect(failed.goal).toBeUndefined()
    expect(failed.goalCurrent?.id).toBeUndefined()
    expect(existing.objective).toBe('same objective')
    expect(FakeTeamService.calls).toBe(0)
  })

  it('recovers an owner mutation committed before the Dior checkpoint', async () => {
    const { ctx, agent, session } = await setup({ failAfterAppendAt: 1 })
    await expect(ctx.diorOrchestration.start(agent, { objective: 'crash', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
    const failed = currentView(ctx, agent)
    FakeTeamService.failAfterAppendAt = 0
    const resumed = await ctx.diorOrchestration.resume(agent, { ref: { id: failed.id, revision: failed.revision } })
    expect(resumed.status).toBe('ready')
    expect(session.events.filter(event => event.type === 'team/task')).toHaveLength(5)
  })

  it('does not recreate an uncheckpointed task after its authoritative tombstone', async () => {
    const { ctx, agent, session } = await setup({ failAfterAppendAt: 1 })
    await expect(ctx.diorOrchestration.start(agent, { objective: 'deleted gap', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
    const failed = currentView(ctx, agent)
    const taskEvent = session.events.find(event => event.type === 'team/task')
    if (taskEvent === undefined || taskEvent.type !== 'team/task') throw new Error('expected uncheckpointed task')
    session.append('team/task', {
      version: 1,
      teamId: TeamId(agent.id),
      task: { ...taskEvent.data.task, revision: 2, status: 'deleted' },
    })
    FakeTeamService.failAfterAppendAt = 0
    await expect(ctx.diorOrchestration.resume(agent, { ref: { id: failed.id, revision: failed.revision } }))
      .rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
    expect(session.events.filter(event => event.type === 'team/task')).toHaveLength(2)
  })

  it('honors cancellation before effects and records interrupted provisioning mid-operation', async () => {
    const { ctx, agent, session } = await setup()
    const before = structuredClone(session.events)
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(ctx.diorOrchestration.start(agent, {
      objective: 'cancelled', profiles: profiles(), signal: preAborted.signal,
    })).rejects.toMatchObject({ code: 'DIOR_ABORTED' })
    expect(session.events).toEqual(before)

    const gate = Promise.withResolvers<undefined>()
    FakeTeamService.gate = gate.promise
    const controller = new AbortController()
    const pending = ctx.diorOrchestration.start(agent, {
      objective: 'interrupt', profiles: profiles(), signal: controller.signal,
    })
    await vi.waitFor(() => { expect(FakeTeamService.calls).toBe(1) })
    controller.abort()
    gate.resolve(undefined)
    await expect(pending).rejects.toMatchObject({ code: 'DIOR_ABORTED' })
    expect(currentView(ctx, agent).status).toBe('interrupted')
  })

  it('treats flush false or throw as non-success and leaves a recoverable state', async () => {
    const noDurability = await setup({ flush: 'false' })
    await expect(noDurability.ctx.diorOrchestration.start(noDurability.agent, {
      objective: 'no durability', profiles: profiles(),
    })).rejects.toMatchObject({ code: 'DIOR_DURABILITY_UNAVAILABLE' })
    expect(noDurability.ctx.diorOrchestration.view(noDurability.agent)?.status).toBe('failed')
    expect(FakeTeamService.calls).toBe(0)
    await noDurability.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(noDurability.ctx), 1)

    const finalFalse = await setup({ flushFailureAt: 8 })
    await expect(finalFalse.ctx.diorOrchestration.start(finalFalse.agent, {
      objective: 'final false', profiles: profiles(),
    })).rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
    expect(finalFalse.ctx.diorOrchestration.view(finalFalse.agent)?.status).toBe('failed')
  })

  it('records an interrupted intent when durability fails after cancellation wins', async () => {
    const { ctx, agent } = await setup()
    const controller = new AbortController()
    vi.spyOn(ctx.sessions, 'flush').mockImplementation(async () => {
      controller.abort()
      throw new Error('flush interrupted')
    })
    await expect(ctx.diorOrchestration.start(agent, {
      objective: 'interrupt flush', profiles: profiles(), signal: controller.signal,
    })).rejects.toMatchObject({ code: 'DIOR_ABORTED' })
    expect(ctx.diorOrchestration.view(agent)?.status).toBe('interrupted')
  })

  it('accepts the exact objective boundary without putting it in Team descriptions', async () => {
    const { ctx, agent } = await setup({ config: { maxObjectiveLength: 4 } })
    await expect(ctx.diorOrchestration.start(agent, { objective: '1234', profiles: profiles() }))
      .resolves.toMatchObject({ objective: '1234', status: 'ready' })
    const tooLong = await setup({ config: { maxObjectiveLength: 1 } })
    await expect(tooLong.ctx.diorOrchestration.start(tooLong.agent, { objective: '12', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_INVALID_OBJECTIVE' })
  })

  it('recovers a Goal committed after the provisioning intent', async () => {
    const { ctx, agent, session } = await setup()
    const intent = {
      id: 'recovery-run', revision: 1, rootSessionId: agent.id, objective: 'recovery',
      idempotencyKey: 'recovery', status: 'provisioning', phases: DIOR_PHASE_IDS.map(id => ({ id })),
      profiles: profiles(),
    }
    session.append('dior/run', { version: 1, run: intent as never })
    ctx.goals.create(agent, { objective: 'Dior-agent run recovery-run' })
    const resumed = await ctx.diorOrchestration.resume(agent, { ref: { id: DiorRunId('recovery-run'), revision: 1 } })
    expect(resumed.status).toBe('ready')
    expect(resumed.goalCurrent?.id).toBe(resumed.goal?.id)
  })

  it('keeps foreign-root events out of the root-scoped projection', async () => {
    const { ctx, agent, session } = await setup({ withProjection: true })
    const foreign = Session.create(SessionId('foreign'))
    const current = {
      id: 'foreign-run', revision: 1, rootSessionId: foreign.id, objective: 'x', idempotencyKey: 'x',
      status: 'provisioning', phases: DIOR_PHASE_IDS.map(id => ({ id })), profiles: profiles(),
    }
    session.append('dior/run', { version: 1, run: current as never })
    const state = ctx.sessionProjections.stateOf(session, 'dior')
    expect(state?.rootSessionId).toBe(session.id)
    expect(state?.run).toBeNull()
    expect(ctx.diorOrchestration.view(agent)).toBeUndefined()
  })

  it('drives the optional projection with a local full run snapshot', async () => {
    const { ctx, agent, session } = await setup({ withProjection: true })
    await ctx.diorOrchestration.start(agent, { objective: 'projected', profiles: profiles() })
    expect(ctx.sessionProjections.snapshot(session, ['dior']).values.dior?.run?.objective).toBe('projected')
  })

  it('reports missing dependencies and ambiguous recovery without mutation', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    const fiber = await ctx.plugin(DiorOrchestrationService)
    const session = Session.create(SessionId('dior-missing-deps'))
    const agent = stubAgent(session)
    ctx.agents.register(agent)
    await expect(ctx.diorOrchestration.start(agent, { objective: 'missing', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_NOT_READY' })
    session.append('dior/run', {
      version: 1,
      run: {
        id: 'missing-dependency-run', revision: 1, rootSessionId: session.id, objective: 'missing',
        idempotencyKey: 'missing', status: 'provisioning', phases: DIOR_PHASE_IDS.map(id => ({ id })),
        profiles: profiles(),
      },
    } as never)
    expect(ctx.diorOrchestration.view(agent)?.taskCurrent).toEqual([])
    await fiber.dispose()
    await ctx.fiber.dispose()

    const mounted = await setup({ failAt: 1 })
    await expect(mounted.ctx.diorOrchestration.start(mounted.agent, { objective: 'ambiguous', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
    const failed = currentView(mounted.ctx, mounted.agent)
    for (const id of ['task-1', 'task-2']) {
      mounted.session.append('team/task', {
        version: 1,
        teamId: TeamId(mounted.agent.id),
        task: {
          id: TeamTaskId(id), revision: 99, subject: 'plan', description: `Dior-agent phase plan for ${failed.id}`,
          status: 'pending', blockedBy: [], writeScopes: [],
        },
      } as never)
    }
    await expect(mounted.ctx.diorOrchestration.resume(mounted.agent, {
      ref: { id: failed.id, revision: failed.revision },
    })).rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
  })

  it('fails closed when a stored task reference belongs to another run', async () => {
    const { ctx, agent, session } = await setup()
    session.append('team/task', {
      version: 1,
      teamId: TeamId(agent.id),
      task: {
        id: TeamTaskId('task-1'), revision: 1, subject: 'plan',
        description: 'Dior-agent phase plan for other-run', status: 'pending', blockedBy: [], writeScopes: [],
      },
    } as never)
    session.append('dior/run', {
      version: 1,
      run: {
        id: 'owner-run', revision: 1, rootSessionId: session.id, objective: 'owner',
        idempotencyKey: 'owner', status: 'provisioning', phases: [{ id: 'plan', taskId: 'task-1' }, ...DIOR_PHASE_IDS.slice(1).map(id => ({ id }))],
        profiles: profiles(),
      },
    } as never)
    await expect(ctx.diorOrchestration.resume(agent, { ref: { id: DiorRunId('owner-run'), revision: 1 } }))
      .rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
  })

  it('fails closed when a matching task marker has the wrong predecessor', async () => {
    const { ctx, agent, session } = await setup()
    session.append('dior/run', {
      version: 1,
      run: {
        id: 'bad-predecessor-run', revision: 1, rootSessionId: session.id, objective: 'bad predecessor',
        idempotencyKey: 'bad-predecessor', status: 'provisioning', phases: DIOR_PHASE_IDS.map(id => ({ id })),
        profiles: profiles(),
      },
    } as never)
    session.append('team/task', {
      version: 1,
      teamId: TeamId(agent.id),
      task: {
        id: TeamTaskId('task-1'), revision: 1, subject: 'plan',
        description: 'Dior-agent phase plan for bad-predecessor-run', status: 'pending',
        blockedBy: [TeamTaskId('unexpected')], writeScopes: [],
      },
    } as never)
    await expect(ctx.diorOrchestration.resume(agent, {
      ref: { id: DiorRunId('bad-predecessor-run'), revision: 1 },
    })).rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
  })

  it('reconstructs after HMR and uses the exact live Agent authority', async () => {
    const { ctx, agent, session, serviceFiber } = await setup()
    const run = await ctx.diorOrchestration.start(agent, { objective: 'reload', profiles: profiles() })
    const first = ctx.diorOrchestration
    await serviceFiber.dispose()
    expect(ctx.get('diorOrchestration')).toBeUndefined()
    await ctx.plugin(DiorOrchestrationService)
    expect(ctx.diorOrchestration).not.toBe(first)
    expect(ctx.diorOrchestration.view(agent)).toMatchObject({ id: run.id, status: 'ready' })
    const impostor = stubAgent(Session.create(session.id))
    expect(() => ctx.diorOrchestration.view(impostor)).toThrow(expect.objectContaining({ code: 'DIOR_AGENT_NOT_LIVE' }))
  })

  it('cancels and drains an active provisioning operation during HMR disposal', async () => {
    const { ctx, agent, serviceFiber } = await setup({ config: { disposalTimeoutMs: 50 } })
    const first = ctx.diorOrchestration
    const gate = Promise.withResolvers<undefined>()
    FakeTeamService.gate = gate.promise
    const pending = ctx.diorOrchestration.start(agent, { objective: 'dispose', profiles: profiles() })
    await vi.waitFor(() => { expect(FakeTeamService.calls).toBe(1) })
    const disposing = serviceFiber.dispose()
    gate.resolve(undefined)
    await disposing
    await expect(pending).rejects.toMatchObject({ code: 'DIOR_ABORTED' })
    expect(ctx.get('diorOrchestration')).toBeUndefined()
    await expect(first.start(agent, { objective: 'disposed', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_DISPOSED' })
    const current = foldDior(agent.id, agent.session.events)
    if (current === undefined) throw new Error('expected interrupted run')
    await expect(first.resume(agent, { ref: { id: current.id, revision: current.revision } }))
      .rejects.toMatchObject({ code: 'DIOR_DISPOSED' })
  })

  it('bounds HMR disposal when a cross-service call does not quiesce', async () => {
    const { ctx, agent, serviceFiber } = await setup({ config: { disposalTimeoutMs: 10 } })
    const gate = Promise.withResolvers<undefined>()
    FakeTeamService.gate = gate.promise
    const pending = ctx.diorOrchestration.start(agent, { objective: 'bounded dispose', profiles: profiles() })
    await vi.waitFor(() => { expect(FakeTeamService.calls).toBe(1) })
    await serviceFiber.dispose()
    gate.resolve(undefined)
    await expect(pending).rejects.toMatchObject({ code: 'DIOR_ABORTED' })
    expect(ctx.get('diorOrchestration')).toBeUndefined()
  })

  it('rejects resuming a ready run', async () => {
    const { ctx, agent } = await setup()
    const run = await ctx.diorOrchestration.start(agent, { objective: 'ready', profiles: profiles() })
    await expect(ctx.diorOrchestration.resume(agent, { ref: { id: run.id, revision: run.revision } }))
      .rejects.toMatchObject({ code: 'DIOR_ALREADY_EXISTS' })
  })

  it('maps only bounded business errors through Remote', async () => {
    const { ctx, agent } = await setup()
    expect(ctx.diorOrchestration.remoteView(agent)).toEqual({ ok: true, value: null })
    const impostor = stubAgent(Session.create(agent.id))
    expect(ctx.diorOrchestration.remoteView(impostor)).toMatchObject({
      ok: false,
      error: { code: 'dior-rejected' },
    })
    expect(await ctx.diorOrchestration.remoteStart(agent, { objective: 'remote', profiles: profiles() }))
      .toMatchObject({ ok: true, value: { status: 'ready' } })
    const duplicate = await ctx.diorOrchestration.remoteStart(agent, { objective: 'remote', profiles: profiles() })
    expect(duplicate).toMatchObject({ ok: false, error: { code: 'dior-rejected' } })
    expect(JSON.stringify(duplicate)).not.toContain('remote')
    const internals = ctx.diorOrchestration as unknown as {
      remoteFailure(error: unknown): { ok: false; error: { code: string; message: string } }
    }
    expect(internals.remoteFailure(new Error('unexpected'))).toEqual({
      ok: false,
      error: { code: 'dior-rejected', message: 'Dior orchestration failed' },
    })
  })

  it('maps resume failures and successes through Remote', async () => {
    const { ctx, agent } = await setup({ failAt: 1 })
    await expect(ctx.diorOrchestration.start(agent, { objective: 'resume', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
    const failed = currentView(ctx, agent)
    const resumed = await ctx.diorOrchestration.remoteResume(agent, {
      ref: { id: failed.id, revision: failed.revision },
    })
    expect(resumed).toMatchObject({ ok: true, value: { status: 'ready' } })
    const stale = await ctx.diorOrchestration.remoteResume(agent, {
      ref: { id: failed.id, revision: failed.revision },
    })
    expect(stale).toMatchObject({ ok: false, error: { code: 'dior-rejected' } })
  })

  it('rejects malformed and missing resume references without mutation', async () => {
    const { ctx, agent, session } = await setup()
    const before = structuredClone(session.events)
    await expect(ctx.diorOrchestration.resume(agent, {} as never)).rejects.toMatchObject({ code: 'DIOR_RUN_NOT_FOUND' })
    await expect(ctx.diorOrchestration.resume(agent, { ref: { id: DiorRunId(''), revision: 1 } })).rejects.toMatchObject({ code: 'DIOR_RUN_NOT_FOUND' })
    await expect(ctx.diorOrchestration.resume(agent, { ref: { id: DiorRunId('run'), revision: 0 } })).rejects.toMatchObject({ code: 'DIOR_RUN_NOT_FOUND' })
    await expect(ctx.diorOrchestration.resume(agent, { ref: { id: DiorRunId('missing'), revision: 1 } })).rejects.toMatchObject({ code: 'DIOR_RUN_NOT_FOUND' })
    expect(session.events).toEqual(before)
  })

  it('retains a recovered task while the Goal reference is still absent', async () => {
    const { ctx, agent, session } = await setup()
    session.append('dior/run', {
      version: 1,
      run: {
        id: 'missing-goal-run', revision: 1, rootSessionId: session.id, objective: 'missing goal',
        idempotencyKey: 'missing-goal', status: 'provisioning', phases: DIOR_PHASE_IDS.map(id => ({ id })),
        profiles: profiles(),
      },
    } as never)
    session.append('team/task', {
      version: 1,
      teamId: TeamId(agent.id),
      task: {
        id: TeamTaskId('task-1'), revision: 1, subject: 'plan', description: 'Dior-agent phase plan for missing-goal-run',
        status: 'pending', blockedBy: [], writeScopes: [],
      },
    } as never)
    const resumed = await ctx.diorOrchestration.resume(agent, { ref: { id: DiorRunId('missing-goal-run'), revision: 1 } })
    expect(resumed.status).toBe('ready')
    expect(resumed.phases[0]?.taskId).toBe('task-1')
  })

  it('bounds non-Error causes and contains a non-Error failure-flush rejection', async () => {
    const { ctx, agent } = await setup({ failAt: 1, failValue: 'provider failed' })
    let flushCount = 0
    vi.spyOn(ctx.sessions, 'flush').mockImplementation(async () => {
      flushCount += 1
      if (flushCount === 2) throw 'flush string failure'
      return true
    })
    await expect(ctx.diorOrchestration.start(agent, { objective: 'bounded failure', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
    expect(flushCount).toBeGreaterThanOrEqual(2)
  })

  it('keeps failure recording bounded for explicit non-Error causes', async () => {
    const { ctx, agent } = await setup({ failAt: 1, failValue: 'provider failed' })
    await expect(ctx.diorOrchestration.start(agent, { objective: 'bounded failure', profiles: profiles() }))
      .rejects.toMatchObject({ code: 'DIOR_PROVISIONING_FAILED' })
    const run = currentView(ctx, agent)
    const internals = ctx.diorOrchestration as unknown as {
      recordFailure(agent: Agent, run: DiorRunView, cause: unknown, status: 'failed'): Promise<void>
    }
    vi.spyOn(ctx.sessions, 'flush').mockRejectedValue('flush failed')
    await internals.recordFailure(agent, run, 'raw provider failure', 'failed')
    vi.restoreAllMocks()
    await internals.recordFailure(agent, run, 'raw provider failure', 'failed')
    expect(ctx.diorOrchestration.view(agent)?.failure?.message).toBe('Dior provisioning failed')
  })
})
