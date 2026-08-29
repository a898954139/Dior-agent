import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { TeamId, TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import { DIOR_PHASE_IDS, DiorError } from '@deepseek-ai/dsh-experimental-dior-agent'
import type {
  DiorProviderProfileInput,
  DiorProviderProfileMap,
  DiorRunSnapshot,
  DiorStartRequest,
} from '@deepseek-ai/dsh-experimental-dior-agent'
import * as commandDiorAgent from '../src/index.ts'

vi.mock('@deepseek-ai/dsh-experimental-dior-agent', () => ({
  DIOR_PHASE_IDS: ['plan', 'plan_audit', 'execute', 'review', 'host_verify'],
  DiorError: class DiorError extends Error {
    constructor(message: string, readonly code: string) {
      super(message)
      this.name = 'DiorError'
    }
  },
}))

const contexts: Context[] = []

class FakeDiorOrchestrationService extends Service {
  private current: DiorRunSnapshot | undefined
  private pendingReject: ((error: Error) => void) | undefined
  hold = false
  delayAbortRejection = false
  lastSignal: AbortSignal | undefined

  constructor(ctx: Context) {
    super(ctx, 'diorOrchestration')
  }

  async start(
    agent: Agent,
    request: DiorStartRequest & { readonly signal?: AbortSignal },
  ): Promise<DiorRunSnapshot> {
    this.lastSignal = request.signal
    if (this.current !== undefined) {
      throw new DiorError(`Dior run "${this.current.id}" already exists`, 'DIOR_ALREADY_EXISTS')
    }
    if (this.hold) {
      return await new Promise<DiorRunSnapshot>((_resolve, reject) => {
        this.pendingReject = reject
        request.signal?.addEventListener('abort', () => {
          if (this.delayAbortRejection) return
          this.pendingReject = undefined
          reject(new Error('Dior provisioning cancelled'))
        }, { once: true })
      })
    }
    return this.commit(agent, request)
  }

  release(error = new Error('Dior provisioning cancelled')): void {
    this.pendingReject?.(error)
    this.pendingReject = undefined
  }

  private commit(
    agent: Agent,
    request: DiorStartRequest,
  ): DiorRunSnapshot {
    let previous: TeamTaskId | undefined
    const phases = DIOR_PHASE_IDS.map((phase) => {
      const taskId = `command-task-${phase}` as TeamTaskId
      const blockedBy = previous === undefined ? [] : [previous]
      agent.session.append('team/task', {
        version: 1,
        teamId: agent.id as unknown as TeamId,
        task: {
          id: taskId,
          revision: 1,
          subject: phase,
          description: `Dior-agent ${phase}`,
          status: 'pending',
          blockedBy,
          writeScopes: [],
        },
      })
      previous = taskId
      return { id: phase, taskId, blockedBy }
    })
    const objective = request.objective.trim()
    const run = {
      id: `dior-run-${DIOR_PHASE_IDS[0]}`,
      revision: 1 as const,
      rootSessionId: agent.id,
      objective,
      status: 'ready' as const,
      goal: {
        id: 'command-goal',
        revision: 1,
        objective,
        phase: 'active' as const,
        maxGoalRounds: 256,
      },
      phases,
      profiles: request.profiles,
    } as unknown as DiorRunSnapshot
    agent.session.append('dior/run', { version: 1, run })
    this.current = run
    return structuredClone(run)
  }

  view(_agent: Agent): DiorRunSnapshot | undefined {
    return this.current === undefined ? undefined : structuredClone(this.current)
  }
}

function profile(phase: string): DiorProviderProfileInput {
  return {
    providerName: `provider-${phase}`,
    model: `model-${phase}`,
    reasoningEffort: 'high',
  }
}

function profiles(): DiorProviderProfileMap {
  return Object.fromEntries(DIOR_PHASE_IDS.map(phase => [phase, profile(phase)])) as DiorProviderProfileMap
}

function stubAgent(session: Session): Agent {
  const inbox = new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} })
  let status: AgentStatus = 'idle'
  return {
    id: session.id,
    options: {},
    session,
    inbox,
    ctx: new Context(),
    get status() { return status },
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject(input) { inbox.append('next-step', input) },
    cancel() { status = 'idle' },
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly session: Session
  readonly dior: FakeDiorOrchestrationService
  readonly plugin: Awaited<ReturnType<Context['plugin']>>
}

async function harness(configuredProfiles = profiles()): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(FakeDiorOrchestrationService)
  await ctx.plugin(CommandRuntime)
  const plugin = await ctx.plugin(commandDiorAgent, { profiles: configuredProfiles })
  const session = ctx.sessions.create(SessionId(`command-dior-agent-${Math.random()}`))
  const agent = stubAgent(session)
  const dior = ctx.get('diorOrchestration') as unknown as FakeDiorOrchestrationService
  return { ctx, agent, session, dior, plugin }
}

async function run(
  test: Harness,
  line = '/create-task',
  signal = new AbortController().signal,
) {
  const execution = await test.ctx.commands.execute(test.agent, line, [], signal)
  if (execution === undefined) throw new Error('create-task command was not registered')
  return execution
}

function eventTypes(test: Harness): string[] {
  return test.session.events.map(event => event.type)
}

describe('@deepseek-ai/dsh-experimental-command-dior-agent registration', () => {
  it('requires all five phase profiles in its explicit Config', () => {
    const parsed = commandDiorAgent.Config({ profiles: profiles() })
    expect(parsed.profiles).toEqual(profiles())
    expect(parsed.profiles.plan).not.toHaveProperty('bounds')
    const withBounds = commandDiorAgent.Config({ profiles: {
      ...profiles(),
      plan: { ...profiles().plan, bounds: { maxTurns: 3 } },
    } })
    expect(withBounds.profiles.plan.bounds).toEqual({ maxTurns: 3 })
    expect(() => commandDiorAgent.Config({} as never)).toThrow()
    const incomplete = Object.fromEntries(
      DIOR_PHASE_IDS.filter(phase => phase !== 'host_verify').map(phase => [phase, profile(phase)]),
    ) as Record<string, DiorProviderProfileInput>
    expect(() => commandDiorAgent.Config({ profiles: incomplete } as never)).toThrow()

    for (const value of [0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => commandDiorAgent.Config({ profiles: {
        ...profiles(),
        plan: { ...profiles().plan, bounds: { maxTurns: value } },
      } })).toThrow()
    }
    expect(() => commandDiorAgent.Config({ profiles: {
      ...profiles(),
      plan: { ...profiles().plan, bounds: { unexpected: 1 } },
    } } as never)).toThrow()
    expect(() => commandDiorAgent.Config({ profiles: {
      ...profiles(),
      plan: { ...profiles().plan, bounds: {} },
    } })).toThrow()
    expect(() => commandDiorAgent.Config({ profiles: {
      ...profiles(),
      plan: { ...profiles().plan, approvalPolicy: 'sometimes' },
    } } as never)).toThrow()
    expect(() => commandDiorAgent.Config({ profiles: {
      ...profiles(),
      plan: { ...profiles().plan, unsupported: true },
    } } as never)).toThrow('provider profile contains an unknown field')
    expect(() => commandDiorAgent.Config({ profiles: {
      ...profiles(),
      unexpected: profile('unexpected'),
    } } as never)).toThrow('Dior profiles contains an unknown field')
    expect(() => commandDiorAgent.Config({ profiles: profiles(), unexpected: true } as never))
      .toThrow('command-dior-agent configuration contains an unknown field')
  })

  it('registers exactly /create-task with Loader-safe exports and disposes it', async () => {
    const test = await harness()
    expect(commandDiorAgent.name).toBe('command-dior-agent')
    expect(commandDiorAgent.inject).toEqual(['commands', 'diorOrchestration'])
    expect('default' in commandDiorAgent).toBe(false)
    const loader = Object.create(Loader.prototype) as Loader
    expect(loader.unwrapExports(commandDiorAgent)).toBe(commandDiorAgent)
    expect(test.ctx.commands.list(test.agent)).toEqual([{
      name: 'create-task',
      description: 'Create a Dior-agent task',
      input: { hint: '<objective>' },
    }])
    expect(test.ctx.commands.find(test.agent, 'create-task')).toMatchObject({ recordInput: false })
    expect(test.ctx.commands.find(test.agent, 'dev')).toBeUndefined()

    await test.plugin.dispose()
    expect(test.ctx.commands.find(test.agent, 'create-task')).toBeUndefined()
  })
})

describe('/create-task human command', () => {
  it('trims only the objective edges, preserves raw command input, and commits five phases', async () => {
    const test = await harness()
    const execution = await run(test, '/create-task \n  ship  Dior-agent  ')
    expect(execution.result.kind).toBe('success')
    if (execution.result.kind !== 'success') throw new Error('expected a successful create-task result')
    expect(execution.result.text)
      .toMatch(/^Dior-agent run dior-run-[a-z0-9-]+ created \(status: ready\)\.$/u)
    const runEvent = test.session.events.find(event => event.type === 'command/run')
    expect(runEvent?.type === 'command/run' && Object.hasOwn(runEvent.data, 'args')).toBe(false)
    expect(test.ctx.diorOrchestration.view(test.agent)?.objective).toBe('ship  Dior-agent')
    expect(eventTypes(test)).toEqual([
      'command/run',
      'team/task',
      'team/task',
      'team/task',
      'team/task',
      'team/task',
      'dior/run',
      'command/done',
    ])
    expect(eventTypes(test).some(type => /(?:^|\/)(?:turn|step|request)(?:\/|$)/u.test(type))).toBe(false)
    expect(execution.commandId).toBe(runEvent?.type === 'command/run' ? runEvent.data.commandId : undefined)
  })

  it('rejects empty input and the old /dev alias without a service call', async () => {
    const test = await harness()
    const empty = await run(test, '/create-task \t\n ')
    expect(empty.result).toEqual({ kind: 'error', text: 'Usage: /create-task <objective>' })
    expect(eventTypes(test).filter(type => type === 'team/task')).toHaveLength(0)
    expect(eventTypes(test)).toEqual(['command/run', 'command/done'])

    const before = structuredClone(test.session.events)
    await expect(test.ctx.commands.execute(
      test.agent,
      '/dev ship something',
      [],
      new AbortController().signal,
    )).resolves.toBeUndefined()
    expect(test.session.events).toEqual(before)
  })

  it('returns a Dior business rejection as a command error without model events', async () => {
    const test = await harness()
    await run(test, '/create-task first objective')
    const second = await run(test, '/create-task second objective')
    expect(second.result.kind).toBe('error')
    if (second.result.kind !== 'error') throw new Error('expected a duplicate create-task error')
    expect(second.result.text).toContain('already has a run')
    expect(eventTypes(test).filter(type => type === 'team/task')).toHaveLength(5)
    expect(eventTypes(test).filter(type => type === 'dior/run')).toHaveLength(1)
    expect(eventTypes(test).some(type => /(?:^|\/)(?:turn|step|request)(?:\/|$)/u.test(type))).toBe(false)
  })

  it('does not mutate anything when cancellation arrives before command admission', async () => {
    const test = await harness()
    const before = structuredClone(test.session.events)
    const controller = new AbortController()
    controller.abort(new Error('operator cancelled'))
    await expect(run(test, '/create-task cancelled objective', controller.signal))
      .rejects.toThrow('operator cancelled')
    expect(test.session.events).toEqual(before)
    expect(eventTypes(test).filter(type => type === 'team/task')).toHaveLength(0)
  })

  it('propagates caller cancellation into held provisioning before any domain commit', async () => {
    const test = await harness()
    test.dior.hold = true
    const controller = new AbortController()
    const executing = test.ctx.commands.execute(
      test.agent,
      '/create-task held objective',
      [],
      controller.signal,
    )
    await Promise.resolve()
    expect(test.dior.lastSignal).toBeDefined()
    controller.abort(new Error('operator cancelled'))
    await expect(executing).rejects.toThrow('operator cancelled')
    expect(test.dior.lastSignal?.aborted).toBe(true)
    expect(eventTypes(test)).toEqual(['command/run', 'command/done'])
  })

  it('stops new admissions and drains a held handler before HMR unregisters the command', async () => {
    const test = await harness()
    test.dior.hold = true
    test.dior.delayAbortRejection = true
    const command = test.ctx.commands.find(test.agent, 'create-task')
    if (command === undefined) throw new Error('create-task command was not registered')
    const executing = test.ctx.commands.execute(
      test.agent,
      '/create-task held for disposal',
      [],
      new AbortController().signal,
    )
    await Promise.resolve()
    let disposed = false
    const disposing = test.plugin.dispose().then(() => { disposed = true })
    await Promise.resolve()
    expect(test.dior.lastSignal?.aborted).toBe(true)
    expect(disposed).toBe(false)

    await expect(command.handler({
      commandId: 'command-unloading' as never,
      agent: test.agent,
      rawInput: 'after unload',
      attachments: [],
      signal: new AbortController().signal,
    })).resolves.toEqual({
      kind: 'error',
      text: 'Dior-agent command is unavailable while unloading.',
    })

    test.dior.release()
    await expect(executing).rejects.toThrow('Dior provisioning cancelled')
    await disposing
    expect(test.ctx.commands.find(test.agent, 'create-task')).toBeUndefined()
    expect(eventTypes(test).filter(type => type === 'team/task' || type === 'dior/run')).toEqual([])
  })

  it('keeps the configured five profiles detached from later caller mutation', async () => {
    const configured = {
      ...profiles(),
      plan: { ...profiles().plan, bounds: { maxTurns: 3 } },
    }
    const test = await harness(configured)
    const mutablePlan = configured.plan as { model: string }
    mutablePlan.model = 'mutated-after-mount'
    await run(test, '/create-task detached profile')
    expect(test.ctx.diorOrchestration.view(test.agent)?.profiles.plan.model)
      .toBe('model-plan')
    expect(test.ctx.diorOrchestration.view(test.agent)?.profiles.plan.bounds)
      .toEqual({ maxTurns: 3 })
  })

  it('returns cancellation before the domain service when the handler is entered directly', async () => {
    const test = await harness()
    const command = test.ctx.commands.find(test.agent, 'create-task')
    if (command === undefined) throw new Error('create-task command was not registered')
    const controller = new AbortController()
    controller.abort(new Error('cancelled before domain commit'))
    await expect(command.handler({
      commandId: 'command-cancelled' as never,
      agent: test.agent,
      rawInput: ' objective ',
      attachments: [],
      signal: controller.signal,
    })).resolves.toEqual({
      kind: 'error',
      text: 'Dior-agent task creation cancelled.',
    })
    expect(test.session.events).toEqual([])
  })
})

describe('Dior business-error mapping', () => {
  it('keeps unexpected handler failures distinct from expected DiorError values', async () => {
    const test = await harness()
    const start = vi.spyOn(test.ctx.diorOrchestration, 'start')
    start.mockRejectedValueOnce(new DiorError('Dior service unavailable', 'DIOR_NOT_READY'))
    const execution = await run(test, '/create-task service rejection')
    expect(execution.result).toEqual({
      kind: 'error',
      text: 'Dior-agent is not ready because a required service is unavailable.',
    })

    const unexpected = new Error('unexpected Dior adapter failure')
    start.mockRejectedValueOnce(unexpected)
    await expect(run(test, '/create-task unexpected failure')).rejects.toBe(unexpected)

    start.mockRejectedValueOnce(new DiorError('ignored raw message', 'DIOR_UNKNOWN' as never))
    const unknown = await run(test, '/create-task unknown Dior failure')
    expect(unknown.result).toEqual({ kind: 'error', text: 'Dior-agent rejected the request.' })

    const stableErrors = [
      ['DIOR_RESUME_REQUIRED', 'Dior-agent has an incomplete run; resume it before starting another.'],
      ['DIOR_ABORTED', 'Dior-agent creation was cancelled.'],
      ['DIOR_DURABILITY_UNAVAILABLE', 'Dior-agent cannot start because Session durability is unavailable.'],
    ] as const
    for (const [code, text] of stableErrors) {
      start.mockRejectedValueOnce(new DiorError('/private/token=secret\u0000', code))
      const result = await run(test, `/create-task ${code}`)
      expect(result.result).toEqual({ kind: 'error', text })
      if (result.result.kind !== 'error') throw new Error('expected a stable Dior business error')
      expect(result.result.text).not.toContain('secret')
    }
  })
})

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})
