import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import { DiorError } from '@deepseek-ai/dsh-experimental-dior-agent'
import type { DiorRunSnapshot, DiorStartRequest } from '@deepseek-ai/dsh-experimental-dior-agent'
import { LocalWorkflowCatalog } from '@deepseek-ai/dsh-experimental-dior-workflow-catalog'
import { TeamId, TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { GraphSpec, PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import * as commandDiorAgent from '../src/index.ts'

vi.mock('@deepseek-ai/dsh-experimental-dior-agent', () => ({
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
  lastRequest: (DiorStartRequest & { readonly signal?: AbortSignal }) | undefined

  constructor(ctx: Context) {
    super(ctx, 'diorOrchestration')
  }

  async start(
    agent: Agent,
    request: DiorStartRequest & { readonly signal?: AbortSignal },
  ): Promise<DiorRunSnapshot> {
    this.lastSignal = request.signal
    this.lastRequest = request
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
    const graphSpec = request.graphSpec as GraphSpec
    const firstNode = graphSpec.nodes[0]
    if (firstNode === undefined) throw new Error('fixture GraphSpec must contain at least one node')
    agent.session.append('team/task', {
      version: 1,
      teamId: TeamId(agent.id),
      task: {
        id: TeamTaskId('command-task-0'),
        revision: 1,
        subject: firstNode.kind,
        description: `Dior-agent node ${firstNode.id}`,
        status: 'pending',
        blockedBy: [],
        writeScopes: [],
      },
    })
    const objective = request.objective.trim()
    const run = {
      id: 'dior-run-fake-1',
      revision: 1 as const,
      rootSessionId: agent.id,
      objective,
      idempotencyKey: 'dior-run-fake-1',
      status: 'ready' as const,
      graphSpec,
      nodes: graphSpec.nodes.map(node => ({ nodeId: node.id })),
      repository: request.repository,
      targetBranch: request.targetBranch,
    } as unknown as DiorRunSnapshot
    agent.session.append('dior/run', { version: 1, run })
    this.current = run
    return structuredClone(run)
  }

  view(_agent: Agent): DiorRunSnapshot | undefined {
    return this.current === undefined ? undefined : structuredClone(this.current)
  }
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

function fixtureProfiles(): { readonly [profileId: string]: PhaseProfile } {
  return {
    reasoning: { provider: 'claude-code', model: 'fixture-reasoning', reasoningEffort: 'high' },
    critique: { provider: 'codex', model: 'fixture-critique', reasoningEffort: 'high' },
    implementation: { provider: 'codex', model: 'fixture-implementation', reasoningEffort: 'medium' },
    host: { provider: 'deepseek', model: 'host-verify', reasoningEffort: 'deterministic' },
  }
}

const NO_CWD = Symbol('no session cwd')
const NO_PROFILES = Symbol('no configured profiles')

async function harness(
  configuredProfiles: { readonly [profileId: string]: PhaseProfile } | typeof NO_PROFILES = fixtureProfiles(),
  cwd: string | typeof NO_CWD = '/workspace/default',
): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(FakeDiorOrchestrationService)
  await ctx.plugin(LocalWorkflowCatalog)
  await ctx.plugin(CommandRuntime)
  const plugin = await ctx.plugin(
    commandDiorAgent,
    configuredProfiles === NO_PROFILES ? {} : { profiles: configuredProfiles },
  )
  const session = ctx.sessions.create(
    SessionId(`command-dior-agent-${Math.random()}`),
    cwd === NO_CWD ? undefined : { meta: { cwd } },
  )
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
  it('accepts an omitted profiles config and rejects unknown fields', () => {
    expect(commandDiorAgent.Config({}).profiles).toBeUndefined()
    const parsed = commandDiorAgent.Config({ profiles: fixtureProfiles() })
    expect(parsed.profiles).toEqual(fixtureProfiles())
    expect(() => commandDiorAgent.Config({ profiles: fixtureProfiles(), unexpected: true } as never))
      .toThrow('command-dior-agent configuration contains an unknown field')
    expect(() => commandDiorAgent.Config({ profiles: {
      reasoning: { provider: 'not-a-real-provider', model: 'x', reasoningEffort: 'high' },
    } } as never)).toThrow()
    expect(() => commandDiorAgent.Config({ profiles: {
      reasoning: { provider: 'codex', model: 'x', reasoningEffort: 'high', unsupported: true },
    } } as never)).toThrow()
  })

  it('registers exactly /create-task with Loader-safe exports and disposes it', async () => {
    const test = await harness()
    expect(commandDiorAgent.name).toBe('command-dior-agent')
    expect(commandDiorAgent.inject).toEqual(['commands', 'diorOrchestration', 'diorWorkflowCatalog'])
    expect('default' in commandDiorAgent).toBe(false)
    const loader = Object.create(Loader.prototype) as Loader
    expect(loader.unwrapExports(commandDiorAgent)).toBe(commandDiorAgent)
    expect(test.ctx.commands.list(test.agent)).toEqual([{
      name: 'create-task',
      description: 'Create a Dior-agent task',
      input: { hint: '<objective> [--repository <path>] --target-branch <branch> [--workflow <name>]' },
    }])
    expect(test.ctx.commands.find(test.agent, 'create-task')).toMatchObject({ recordInput: false })
    expect(test.ctx.commands.find(test.agent, 'dev')).toBeUndefined()

    await test.plugin.dispose()
    expect(test.ctx.commands.find(test.agent, 'create-task')).toBeUndefined()
  })
})

describe('/create-task human command', () => {
  it('selects a workflow, materializes it, and starts immediately with no approval prompt', async () => {
    const test = await harness()
    const execution = await run(test, '/create-task \n  fix the broken login bug  --target-branch fix/login ')
    expect(execution.result.kind).toBe('success')
    if (execution.result.kind !== 'success') throw new Error('expected a successful create-task result')
    expect(execution.result.text)
      .toMatch(/^Dior-agent run dior-run-fake-1 created \(workflow: bug-fix, reason: selected bug-fix:.*, nodes: \d+, status: ready\)\.$/u)
    expect(test.dior.lastRequest?.repository).toBe('/workspace/default')
    expect(test.dior.lastRequest?.targetBranch).toBe('fix/login')
    expect(test.dior.lastRequest?.objective).toBe('fix the broken login bug')
    const runEvent = test.session.events.find(event => event.type === 'command/run')
    expect(runEvent?.type === 'command/run' && Object.hasOwn(runEvent.data, 'args')).toBe(false)
    expect(eventTypes(test)).toEqual(['command/run', 'team/task', 'dior/run', 'command/done'])
    expect(eventTypes(test).some(type => /(?:^|\/)(?:turn|step|request)(?:\/|$)/u.test(type))).toBe(false)
    expect(execution.commandId).toBe(runEvent?.type === 'command/run' ? runEvent.data.commandId : undefined)
  })

  it('selects the named workflow with --workflow, skipping the objective selector', async () => {
    const test = await harness()
    const execution = await run(test, '/create-task investigate the login flow --target-branch fix/login --workflow bug-fix')
    expect(execution.result.kind).toBe('success')
    if (execution.result.kind !== 'success') throw new Error('expected a successful create-task result')
    expect(execution.result.text).toContain('workflow: bug-fix')
    expect(execution.result.text).toContain('reason: selected bug-fix: chosen explicitly by --workflow')
    expect((test.dior.lastRequest?.graphSpec as GraphSpec | undefined)?.workflowDefinitionId).toBe('bug-fix')
  })

  it('refuses an unknown --workflow name without calling the service', async () => {
    const test = await harness()
    const result = await run(test, '/create-task fix it --target-branch fix/x --workflow nope')
    expect(result.result.kind).toBe('error')
    if (result.result.kind !== 'error') throw new Error('expected a refusal')
    expect(result.result.text).toContain('does not know workflow "nope"')
    expect(eventTypes(test)).toEqual(['command/run', 'command/done'])
  })

  it('defaults repository to the session cwd and accepts an explicit --repository override', async () => {
    const test = await harness()
    await run(test, '/create-task add a new export button --target-branch feature/export')
    expect(test.dior.lastRequest?.repository).toBe('/workspace/default')

    const second = await harness()
    await run(second, '/create-task add a new export button --repository /elsewhere --target-branch feature/export')
    expect(second.dior.lastRequest?.repository).toBe('/elsewhere')
  })

  it('rejects a missing --target-branch without calling the service', async () => {
    const test = await harness()
    const result = await run(test, '/create-task add a new feature')
    expect(result.result).toEqual({
      kind: 'error',
      text: '/create-task requires --target-branch <branch>: Dior-agent never defaults to main or master.',
    })
    expect(eventTypes(test)).toEqual(['command/run', 'command/done'])
  })

  it('falls back to the catalog definition\'s own profiles when none are configured', async () => {
    const test = await harness(NO_PROFILES)
    await run(test, '/create-task add a new export button --target-branch feature/export')
    const graphSpec = test.dior.lastRequest?.graphSpec as GraphSpec
    expect(graphSpec.profiles.reasoning?.model).toBe('catalog-default')
  })

  it('rejects a flag value beyond its length bound', async () => {
    const test = await harness()
    const overlong = 'x'.repeat(1_025)
    const result = await run(test, `/create-task fix it --target-branch ${overlong}`)
    expect(result.result).toEqual({
      kind: 'error',
      text: '--target-branch value exceeds 1024 characters',
    })
  })

  it('rejects an unresolvable repository when the session has no workspace cwd', async () => {
    const test = await harness(fixtureProfiles(), NO_CWD)
    const result = await run(test, '/create-task add a new feature --target-branch feature/x')
    expect(result.result.kind).toBe('error')
    if (result.result.kind !== 'error') throw new Error('expected a repository resolution error')
    expect(result.result.text).toContain('could not resolve a repository')
    expect(eventTypes(test)).toEqual(['command/run', 'command/done'])
  })

  it('rejects a duplicate flag, a flag missing its value, and an empty objective', async () => {
    const test = await harness()
    const duplicate = await run(test, '/create-task fix it --target-branch a --target-branch b')
    expect(duplicate.result).toEqual({ kind: 'error', text: '--target-branch was supplied more than once' })

    const missingValue = await run(test, '/create-task fix it --target-branch')
    expect(missingValue.result).toEqual({ kind: 'error', text: '--target-branch requires a value' })

    const empty = await run(test, '/create-task \t\n ')
    expect(empty.result).toEqual({
      kind: 'error',
      text: 'Usage: /create-task <objective> [--repository <path>] --target-branch <branch> [--workflow <name>]',
    })
    expect(eventTypes(test).filter(type => type === 'team/task')).toHaveLength(0)
  })

  it('rejects the old /dev alias without a service call', async () => {
    const test = await harness()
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
    await run(test, '/create-task first objective --target-branch first-branch')
    const second = await run(test, '/create-task second objective --target-branch second-branch')
    expect(second.result.kind).toBe('error')
    if (second.result.kind !== 'error') throw new Error('expected a duplicate create-task error')
    expect(second.result.text).toContain('already has a run')
    expect(eventTypes(test).filter(type => type === 'team/task')).toHaveLength(1)
    expect(eventTypes(test).filter(type => type === 'dior/run')).toHaveLength(1)
    expect(eventTypes(test).some(type => /(?:^|\/)(?:turn|step|request)(?:\/|$)/u.test(type))).toBe(false)
  })

  it('does not mutate anything when cancellation arrives before command admission', async () => {
    const test = await harness()
    const before = structuredClone(test.session.events)
    const controller = new AbortController()
    controller.abort(new Error('operator cancelled'))
    await expect(run(test, '/create-task cancelled objective --target-branch cancel', controller.signal))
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
      '/create-task held objective --target-branch held',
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
      '/create-task held for disposal --target-branch held-disposal',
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
      rawInput: 'after unload --target-branch x',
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

  it('keeps the configured profile catalog detached from later caller mutation', async () => {
    const configured = fixtureProfiles()
    const test = await harness(configured)
    const reasoningProfile = configured.reasoning
    if (reasoningProfile === undefined) throw new Error('fixture profiles must define reasoning')
    const mutableReasoning = reasoningProfile as { model: string }
    mutableReasoning.model = 'mutated-after-mount'
    await run(test, '/create-task add a new feature --target-branch feature/detached')
    const startedGraphSpec = test.dior.lastRequest?.graphSpec as GraphSpec
    const startedReasoning = startedGraphSpec.profiles.reasoning
    if (startedReasoning === undefined) throw new Error('started GraphSpec must define reasoning')
    expect(startedReasoning.model).toBe('fixture-reasoning')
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
      rawInput: ' objective --target-branch x ',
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
    const execution = await run(test, '/create-task service rejection --target-branch x')
    expect(execution.result).toEqual({
      kind: 'error',
      text: 'Dior-agent is not ready because a required service is unavailable.',
    })

    const unexpected = new Error('unexpected Dior adapter failure')
    start.mockRejectedValueOnce(unexpected)
    await expect(run(test, '/create-task unexpected failure --target-branch x')).rejects.toBe(unexpected)

    start.mockRejectedValueOnce(new DiorError('ignored raw message', 'DIOR_UNKNOWN' as never))
    const unknown = await run(test, '/create-task unknown Dior failure --target-branch x')
    expect(unknown.result).toEqual({ kind: 'error', text: 'Dior-agent rejected the request.' })

    const stableErrors = [
      ['DIOR_RESUME_REQUIRED', 'Dior-agent has an incomplete run; resume it before starting another.'],
      ['DIOR_ABORTED', 'Dior-agent creation was cancelled.'],
      ['DIOR_DURABILITY_UNAVAILABLE', 'Dior-agent cannot start because Session durability is unavailable.'],
    ] as const
    for (const [code, text] of stableErrors) {
      start.mockRejectedValueOnce(new DiorError('/private/token=secret ', code))
      const result = await run(test, `/create-task ${code} --target-branch x`)
      expect(result.result).toEqual({ kind: 'error', text })
      if (result.result.kind !== 'error') throw new Error('expected a stable Dior business error')
      expect(result.result.text).not.toContain('secret')
    }
  })
})

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})
