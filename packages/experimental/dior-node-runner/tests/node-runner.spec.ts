import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SubagentRun, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import type { DiorProviderProfileSnapshot } from '@deepseek-ai/dsh-experimental-dior-agent/types'
import WorkflowEngine from '@deepseek-ai/dsh-workflow'
import type { WorkflowRun, WorkflowStartRequest } from '@deepseek-ai/dsh-workflow'
import PhaseRunner, { DiorNodeRunnerService } from '../src/index.ts'
import type { Config, DiorNodeRunRequest } from '../src/types.ts'

class Agents extends Service {
  readonly values = new Map<string, Agent>()

  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  get(id: string): Agent | undefined {
    return this.values.get(id)
  }
}

interface LeaderPlan {
  readonly result?: { readonly output: { readonly type: 'text'; readonly text: string }[]; readonly stopReason: 'completed' | 'aborted' | 'error' }
  readonly hold?: boolean
}

class Subagents extends Service {
  readonly starts: { readonly name: string; readonly request: SubagentStartRequest }[] = []
  plans: LeaderPlan[] = []
  readonly disposals: ReturnType<typeof vi.fn>[] = []
  rejectDispose = false

  constructor(ctx: Context) {
    super(ctx, 'subagents')
  }

  async start(name: string, request: SubagentStartRequest): Promise<SubagentRun> {
    this.starts.push({ name, request })
    const plan = this.plans.shift() ?? {}
    let settle!: (value: NonNullable<LeaderPlan['result']>) => void
    const result = new Promise<NonNullable<LeaderPlan['result']>>((resolve) => { settle = resolve })
    const settled = plan.result ?? {
      output: [{ type: 'text' as const, text: JSON.stringify({ meta: { name: 'phase', description: 'phase' }, script: 'return args', args: { ok: true } }) }],
      stopReason: 'completed' as const,
    }
    if (plan.hold !== true) settle(settled)
    const dispose = vi.fn(async () => {
      settle({ output: [], stopReason: 'aborted' })
      if (this.rejectDispose) throw new Error('leader dispose failed')
    })
    this.disposals.push(dispose)
    return {
      id: SessionId(`leader-${this.starts.length}`),
      localAgent: undefined,
      result,
      dispose,
    }
  }
}

class Workflows extends WorkflowEngine {
  readonly starts: WorkflowStartRequest[] = []
  plans: { readonly result?: { readonly value: unknown; readonly stopReason: 'completed' | 'cancelled' | 'error'; readonly agentsStarted: number }; readonly hold?: boolean }[] = []
  readonly disposals: ReturnType<typeof vi.fn>[] = []
  rejectDispose = false

  start(request: WorkflowStartRequest): WorkflowRun {
    this.starts.push(request)
    const plan = this.plans.shift() ?? {}
    let settle!: (value: NonNullable<typeof plan.result>) => void
    const result = new Promise<NonNullable<typeof plan.result>>((resolve) => { settle = resolve })
    const settled = plan.result ?? { value: { done: true }, stopReason: 'completed' as const, agentsStarted: 0 }
    if (plan.hold !== true) settle(settled)
    const dispose = vi.fn(async () => {
      settle({ value: null, stopReason: 'cancelled', agentsStarted: 0 })
      if (this.rejectDispose) throw new Error('workflow dispose failed')
    })
    this.disposals.push(dispose)
    return {
      id: `workflow-${this.starts.length}` as never,
      meta: request.meta,
      result,
      cancel: () => { settle({ value: null, stopReason: 'cancelled', agentsStarted: 0 }) },
      dispose,
    }
  }
}

const profile: DiorProviderProfileSnapshot = {
  provider: 'claude-code',
  model: 'model-a',
  reasoningEffort: 'high',
}

const request: DiorNodeRunRequest = {
  nodeId: 'node-plan' as never,
  kind: 'plan' as const,
  taskId: 'task-1' as never,
  attemptId: 'attempt-1',
  objective: 'inspect the repository',
  profile,
  artifactRefs: [],
}

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly session: Session
  readonly subagents: Subagents
  readonly workflows: Workflows
  readonly phaseFiber: Awaited<ReturnType<Context['plugin']>>
}

async function harness(withProjection = false, config: Config = {}): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  ctx.on('session/flush', () => undefined)
  await ctx.plugin(Agents)
  await ctx.plugin(Subagents)
  await ctx.plugin(Workflows)
  if (withProjection) await ctx.plugin(SessionProjectionRegistry)
  const phaseFiber = await ctx.plugin(PhaseRunner, config)
  const session = ctx.sessions.create(SessionId(`phase-runner-${Math.random()}`))
  const agent = { id: session.id, session } as Agent
  ;(ctx.get('agents') as unknown as Agents).values.set(agent.id, agent)
  return {
    ctx,
    agent,
    session,
    subagents: ctx.get('subagents') as unknown as Subagents,
    workflows: ctx.get('workflowEngine') as unknown as Workflows,
    phaseFiber,
  }
}

const contexts: Context[] = []

describe('@deepseek-ai/dsh-experimental-dior-node-runner', () => {
  it('exports a node runner service', () => {
    expect(PhaseRunner).toBeDefined()
  })

  it('rejects an invalid request before starting a provider', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    await expect(test.ctx.diorNodeRunner.start(test.agent, { ...request, objective: '' })).rejects.toThrow()
    expect(test.subagents.starts).toHaveLength(0)
    expect(test.session.events).toHaveLength(0)
  })

  it('routes profile provider/model/reasoning to the leader and workflow, then records bounded lifecycle events', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    const handle = await test.ctx.diorNodeRunner.start(test.agent, request)
    const result = await handle.result
    expect(result.run.status).toBe('completed')
    expect(result.value).toEqual({ done: true })
    expect(test.subagents.starts[0]?.name).toBe('claude-code')
    expect(test.subagents.starts[0]?.request.agentOptions).toEqual({ model: 'model-a', reasoningEffort: 'high' })
    const leaderPrompt = test.subagents.starts[0]?.request.prompt[0]
    expect(leaderPrompt?.type).toBe('text')
    if (leaderPrompt?.type !== 'text') throw new Error('expected text leader prompt')
    expect(leaderPrompt.text).toContain('Current node contract: Inspect the repository and produce an implementation plan. Do not edit files.')
    expect(leaderPrompt.text).toContain("must perform only this plan node's duties")
    expect(leaderPrompt.text).toContain('Do not use tools or inspect the filesystem')
    expect(leaderPrompt.text).toContain('const child = await agent(')
    expect(leaderPrompt.text).toContain("return { decision: 'pass', summary:")
    expect(leaderPrompt.text).toContain('make it self-contained within 1800 characters')
    expect(leaderPrompt.text).toContain('Never set provider, model, or reasoningEffort on agent()')
    expect(leaderPrompt.text).toContain('however the option is written')
    expect(leaderPrompt.text).toContain('may start several children and synthesize their outputs')
    expect(test.workflows.starts[0]).toMatchObject({
      subagentProvider: 'claude-code',
      subagentModel: 'model-a',
      subagentReasoningEffort: 'high',
      parent: test.agent,
      maxTotalAgents: request.bounds?.maxTotalAgents ?? 64,
      childRouteLocked: true,
    })
    expect(test.session.events.filter(event => event.type === 'dior/node-run')).toHaveLength(2)
    const end = test.session.events.at(-1)
    if (end?.type !== 'dior/node-run') throw new Error('expected node-run end event')
    const objective = end.data.run.objective
    expect((end.data.run as { objectiveText?: string }).objectiveText).toBe(request.objective)
    expect(typeof objective.digest).toBe('string')
    expect(typeof objective.size).toBe('number')
    expect(objective).not.toHaveProperty('value')
    await handle.dispose()
    expect(test.subagents.disposals[0]).toHaveBeenCalledOnce()
    expect(test.workflows.disposals[0]).toHaveBeenCalledOnce()
  })

  it('instructs a verdict-kind node to throw rather than invent a decision with no verdict line', async () => {
    // The exact live defect (session dior-run-951244ce, build-review node): a leader-generated
    // script demanded an exact last-line match and, finding none in the child's real review
    // text, discarded the whole review as an invented { decision: 'blocked', summary: <its own
    // sentence> } — never returning the child's actual text as the summary. The prompt must
    // rule out both failure modes: inventing any verdict, and replacing the child's own text.
    const test = await harness()
    contexts.push(test.ctx)
    const handle = await test.ctx.diorNodeRunner.start(test.agent, { ...request, nodeId: 'node-review' as never, kind: 'review' })
    await handle.result
    const leaderPrompt = test.subagents.starts[0]?.request.prompt[0]
    if (leaderPrompt?.type !== 'text') throw new Error('expected text leader prompt')
    expect(leaderPrompt.text).toContain('This is a verdict-kind node')
    expect(leaderPrompt.text).toContain('must END its reply with exactly one line `decision: pass`, `decision: changes_requested`, or `decision: blocked`')
    expect(leaderPrompt.text).toContain('returned summary must be the judging child\'s full reply text unchanged')
    expect(leaderPrompt.text).toContain('never a sentence the workflow writes itself describing what the child said')
    expect(leaderPrompt.text).toContain('Never invent a verdict when the child\'s reply carries no `decision:` line or an unparseable one')
    expect(leaderPrompt.text).toContain('Throw an Error in that case')
    expect(leaderPrompt.text).toContain("if (verdict === undefined) throw new Error('no verdict line')")
    expect(leaderPrompt.text).toContain('return { decision: verdict, summary: child }')
    await handle.dispose()
  })

  it('dispatches a kind to the duty-specific registered provider for both the leader and the workflow', async () => {
    const providerDispatch: Config['providerDispatch'] = [
      { kind: 'codex', duty: 'read-only', provider: 'dior-codex-audit' },
      { kind: 'codex', duty: 'write', provider: 'dior-codex' },
    ]
    const audit = await harness(false, { providerDispatch })
    contexts.push(audit.ctx)
    const codexProfile = { ...profile, provider: 'codex' as const }
    await (await audit.ctx.diorNodeRunner.start(audit.agent, {
      ...request, kind: 'audit', profile: codexProfile,
    })).result
    expect(audit.subagents.starts[0]?.name).toBe('dior-codex-audit')
    expect(audit.workflows.starts[0]?.subagentProvider).toBe('dior-codex-audit')

    const execute = await harness(false, { providerDispatch })
    contexts.push(execute.ctx)
    await (await execute.ctx.diorNodeRunner.start(execute.agent, {
      ...request, kind: 'execute', profile: codexProfile,
    })).result
    expect(execute.subagents.starts[0]?.name).toBe('dior-codex')
    expect(execute.workflows.starts[0]?.subagentProvider).toBe('dior-codex')
  })

  it('fails a node whose (kind, duty) pair the configured map does not name, before any provider start', async () => {
    const test = await harness(false, {
      providerDispatch: [{ kind: 'codex', duty: 'read-only', provider: 'dior-codex-audit' }],
    })
    contexts.push(test.ctx)
    const result = await (await test.ctx.diorNodeRunner.start(test.agent, {
      ...request, kind: 'execute', profile: { ...profile, provider: 'codex' },
    })).result
    expect(result.run.status).toBe('failed')
    expect(test.subagents.starts).toHaveLength(0)
    expect(test.workflows.starts).toHaveLength(0)
  })

  it('confines the leader and the workflow children to the attempt worktree when one is supplied', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    await (await test.ctx.diorNodeRunner.start(test.agent, {
      ...request, kind: 'execute', worktreePath: '/tmp/dior-attempt-worktree',
    })).result
    expect(test.subagents.starts[0]?.request.cwd).toBe('/tmp/dior-attempt-worktree')
    expect(test.workflows.starts[0]?.subagentCwd).toBe('/tmp/dior-attempt-worktree')
  })

  it('leaves a node with no worktree in the ambient workspace', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    await (await test.ctx.diorNodeRunner.start(test.agent, request)).result
    expect(test.subagents.starts[0]?.request).not.toHaveProperty('cwd')
    expect(test.workflows.starts[0]).not.toHaveProperty('subagentCwd')
  })

  it('rejects a script naming provider, model, or reasoningEffort and starts no workflow', async () => {
    for (const option of ['provider', 'model', 'reasoningEffort']) {
      const test = await harness()
      contexts.push(test.ctx)
      test.subagents.plans = [{
        result: {
          output: [{
            type: 'text',
            text: JSON.stringify({
              meta: { name: 'override', description: 'switch a child route' },
              script: `const child = await agent('do work', { label: 'x', ${option}: 'other' }); return { decision: 'pass', summary: child }`,
              args: {},
            }),
          }],
          stopReason: 'completed',
        },
      }]
      const handle = await test.ctx.diorNodeRunner.start(test.agent, { ...request, attemptId: `override-${option}` })
      const result = await handle.result
      expect(result.run.status).toBe('failed')
      expect(result.run.failure?.code).toBe('route-override')
      expect(test.workflows.starts).toHaveLength(0)
      await handle.dispose()
    }
  })

  it('runs a node kind absent from the former five-phase vocabulary through the full leader path', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    const handle = await test.ctx.diorNodeRunner.start(test.agent, {
      ...request,
      nodeId: 'node-research' as never,
      kind: 'research',
      instructions: 'Cover the three candidate libraries.',
    })
    const result = await handle.result
    expect(result.run.status).toBe('completed')
    expect(result.run.kind).toBe('research')
    expect(result.run.nodeId).toBe('node-research')
    const leaderPrompt = test.subagents.starts[0]?.request.prompt[0]
    if (leaderPrompt?.type !== 'text') throw new Error('expected text leader prompt')
    expect(leaderPrompt.text).toContain('Current node contract: Gather and summarize the evidence the objective asks for.')
    expect(leaderPrompt.text).toContain('Node instructions: Cover the three candidate libraries.')
    expect(test.workflows.starts).toHaveLength(1)
    await handle.dispose()
  })

  it('gives the leader the node profile effort rather than a fixed one', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    const handle = await test.ctx.diorNodeRunner.start(test.agent, {
      ...request,
      attemptId: 'effort-low',
      profile: { ...profile, reasoningEffort: 'low' },
    })
    await handle.result
    expect(test.subagents.starts[0]?.request.agentOptions).toEqual({ model: 'model-a', reasoningEffort: 'low' })
    expect(test.workflows.starts[0]?.subagentReasoningEffort).toBe('low')
    await handle.dispose()
  })

  it('rejects duplicate root/node/task/attempt ownership before a second provider start', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    const first = test.ctx.diorNodeRunner.start(test.agent, request)
    const duplicate = await test.ctx.diorNodeRunner.start(test.agent, request)
      .catch((error: unknown) => error) as { code?: string }
    if (duplicate.code !== 'DIOR_PHASE_DUPLICATE_ATTEMPT') throw new Error(`unexpected duplicate code ${String(duplicate.code)}`)
    const handle = await first
    await handle.result
    expect(test.subagents.starts).toHaveLength(1)
    await handle.dispose()
  })

  it('rejects a non-completed leader without starting WorkflowEngine', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    test.subagents.plans = [{ result: { output: [{ type: 'text', text: 'failed' }], stopReason: 'error' } }]
    const handle = await test.ctx.diorNodeRunner.start(test.agent, request)
    const result = await handle.result
    expect(result.run.status).toBe('failed')
    expect(result.run.failure?.code).toBe('leader-failed')
    expect(test.workflows.starts).toHaveLength(0)
    await handle.dispose()
  })

  it('maps workflow failure and cancellation races to terminal non-success', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    test.workflows.plans = [{ result: { value: null, stopReason: 'error', agentsStarted: 1 } }]
    const failed = await test.ctx.diorNodeRunner.start(test.agent, request)
    await expect(failed.result).resolves.toMatchObject({ run: { status: 'failed', failure: { code: 'workflow-failed' } } })
    await failed.dispose()

    const controller = new AbortController()
    test.subagents.plans = [{ hold: true }]
    const cancelled = await test.ctx.diorNodeRunner.start(test.agent, { ...request, attemptId: 'cancelled', signal: controller.signal })
    controller.abort()
    await expect(cancelled.result).resolves.toMatchObject({ run: { status: 'cancelled', failure: { code: 'cancelled' } } })
    await cancelled.dispose()
  })

  it('rejects a stale Agent, pre-aborted request, missing dependency, and invalid config without effects', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    const stale = { ...test.agent }
    const staleError = await test.ctx.diorNodeRunner.start(stale, request)
      .catch((error: unknown) => error) as { code?: string }
    if (staleError.code !== 'DIOR_PHASE_AGENT_NOT_LIVE') throw new Error(`stale code ${String(staleError.code)}`)
    const controller = new AbortController()
    controller.abort()
    const abortedError = await test.ctx.diorNodeRunner.start(test.agent, { ...request, signal: controller.signal })
      .catch((error: unknown) => error) as { code?: string }
    if (abortedError.code !== 'DIOR_PHASE_ABORTED') throw new Error(`abort code ${String(abortedError.code)}`)
    if (test.session.events.length !== 0) throw new Error(`unexpected events ${test.session.events.length}`)

    const minimal = new Context()
    await minimal.plugin(Agents)
    const phaseSession = Session.create(SessionId('missing-deps'))
    const phaseAgent = { id: phaseSession.id, session: phaseSession } as Agent
    ;(minimal.get('agents') as unknown as Agents).values.set(phaseAgent.id, phaseAgent)
    await minimal.plugin(PhaseRunner)
    const missingError = await minimal.diorNodeRunner.start(phaseAgent, request)
      .catch((error: unknown) => error) as { code?: string }
    if (missingError.code !== 'DIOR_PHASE_NOT_READY') throw new Error(`missing code ${String(missingError.code)}`)
    await minimal.fiber.dispose()
    expect(() => new DiorNodeRunnerService(new Context(), { maxTextLength: 0 })).toThrow()
    expect(() => new DiorNodeRunnerService(new Context(), { unknown: 1 } as never)).toThrow()
  })

  it('maps leader output/schema, workflow result bounds, and false/failed flushes to failure', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    test.subagents.plans = [{ result: { output: [{ type: 'text', text: '```json {} ```' }], stopReason: 'completed' } }]
    const malformed = await test.ctx.diorNodeRunner.start(test.agent, { ...request, attemptId: 'malformed' })
    await expect(malformed.result).resolves.toMatchObject({ run: { status: 'failed', failure: { code: 'output-invalid' } } })
    await malformed.dispose()

    test.workflows.plans = [{ result: { value: { huge: 'x'.repeat(200_000) }, stopReason: 'completed', agentsStarted: 0 } }]
    const oversized = await test.ctx.diorNodeRunner.start(test.agent, { ...request, attemptId: 'oversized' })
    await expect(oversized.result).resolves.toMatchObject({ run: { status: 'failed', failure: { code: 'output-invalid' } } })
    await oversized.dispose()

    const flush = vi.spyOn(test.ctx.sessions, 'flush')
    flush.mockResolvedValueOnce(true).mockResolvedValue(false)
    const falseFlush = await test.ctx.diorNodeRunner.start(test.agent, { ...request, attemptId: 'false-flush' })
    await expect(falseFlush.result).resolves.toMatchObject({ run: { status: 'failed', failure: { code: 'durability-unavailable' } } })
    await falseFlush.dispose()
    flush.mockRestore()

    const falseStartFlush = vi.spyOn(test.ctx.sessions, 'flush').mockResolvedValue(false)
    const falseStartError = await test.ctx.diorNodeRunner.start(test.agent, { ...request, attemptId: 'false-start' })
      .catch((error: unknown) => error) as { code?: string }
    if (falseStartError.code !== 'DIOR_PHASE_DURABILITY_UNAVAILABLE') throw new Error(`unexpected false-start code ${String(falseStartError.code)}`)
    falseStartFlush.mockRestore()

    const throwing = vi.spyOn(test.ctx.sessions, 'flush').mockRejectedValue(new Error('disk secret /tmp/private'))
    await expect(test.ctx.diorNodeRunner.start(test.agent, { ...request, attemptId: 'throwing-flush' })).rejects.toMatchObject({ code: 'DIOR_PHASE_DURABILITY_UNAVAILABLE' })
    throwing.mockRestore()
  })

  it('registers the projection, exposes Remote view, and drains held work on HMR unload', async () => {
    const test = await harness(true)
    contexts.push(test.ctx)
    const service = test.ctx.diorNodeRunner
    const handle = await test.ctx.diorNodeRunner.start(test.agent, request)
    await handle.result
    expect(test.ctx.sessionProjections.stateOf(test.session, 'diorNodeRuns')?.runs).toHaveLength(1)
    expect(test.ctx.sessionProjections.snapshot(test.session, ['diorNodeRuns']).values.diorNodeRuns?.runs).toHaveLength(1)
    expect(test.ctx.sessionProjections.viewCheckpoint({
      diorNodeRuns: { ver: 1, seq: test.session.seq - 1, val: { rootSessionId: test.session.id, runs: [] } },
    }).diorNodeRuns?.runs).toEqual([])
    for (const val of [null, [], {}, { rootSessionId: test.session.id }, { runs: [] }]) {
      expect(test.ctx.sessionProjections.viewCheckpoint({ diorNodeRuns: { ver: 1, seq: 0, val } }).diorNodeRuns).toBeUndefined()
    }
    expect(test.ctx.diorNodeRunner.remoteView(test.agent)).toMatchObject({ ok: true })

    test.subagents.plans = [{ hold: true }]
    const held = await test.ctx.diorNodeRunner.start(test.agent, { ...request, attemptId: 'held' })
    const unloading = test.phaseFiber.dispose()
    await expect(held.result).resolves.toMatchObject({ run: { status: 'cancelled' } })
    await unloading
    expect(test.ctx.get('diorNodeRunner')).toBeUndefined()
    expect(service.remoteView({ id: 'foreign-agent' } as Agent)).toMatchObject({ ok: false })
    await handle.dispose()
    await held.dispose()
  })

  it('covers holder cancellation, pre-launch unload, cleanup failure, and terminal flush races', async () => {
    const leaderCancellation = await harness()
    contexts.push(leaderCancellation.ctx)
    leaderCancellation.subagents.rejectDispose = true
    leaderCancellation.subagents.plans = [{ hold: true }]
    const cancelledLeader = await leaderCancellation.ctx.diorNodeRunner.start(leaderCancellation.agent, request)
    cancelledLeader.cancel()
    await expect(cancelledLeader.result).resolves.toMatchObject({ run: { status: 'cancelled' } })
    await cancelledLeader.dispose()
    expect(leaderCancellation.subagents.disposals[0]).toHaveBeenCalledOnce()

    const directLeaderDispose = await harness()
    contexts.push(directLeaderDispose.ctx)
    directLeaderDispose.subagents.plans = [{ hold: true }]
    const leaderHeld = await directLeaderDispose.ctx.diorNodeRunner.start(directLeaderDispose.agent, request)
    for (let index = 0; index < 5 && directLeaderDispose.subagents.disposals.length === 0; index += 1) await Promise.resolve()
    await leaderHeld.dispose()
    await expect(leaderHeld.result).resolves.toMatchObject({ run: { status: 'cancelled' } })

    const workflowCancellation = await harness()
    contexts.push(workflowCancellation.ctx)
    workflowCancellation.workflows.plans = [{ hold: true }]
    const heldWorkflow = await workflowCancellation.ctx.diorNodeRunner.start(workflowCancellation.agent, request)
    for (let index = 0; index < 5 && workflowCancellation.workflows.starts.length === 0; index += 1) await Promise.resolve()
    heldWorkflow.cancel('operator stop')
    await expect(heldWorkflow.result).resolves.toMatchObject({ run: { status: 'cancelled' } })
    await heldWorkflow.dispose()
    expect(workflowCancellation.workflows.disposals[0]).toHaveBeenCalledOnce()

    const directWorkflowDispose = await harness()
    contexts.push(directWorkflowDispose.ctx)
    directWorkflowDispose.workflows.plans = [{ hold: true }]
    const workflowHeld = await directWorkflowDispose.ctx.diorNodeRunner.start(directWorkflowDispose.agent, request)
    for (let index = 0; index < 5 && directWorkflowDispose.workflows.starts.length === 0; index += 1) await Promise.resolve()
    await workflowHeld.dispose()
    await expect(workflowHeld.result).resolves.toMatchObject({ run: { status: 'cancelled' } })

    const prelaunch = await harness()
    contexts.push(prelaunch.ctx)
    const flush = vi.spyOn(prelaunch.ctx.sessions, 'flush')
    let releaseFlush!: (value: boolean) => void
    flush.mockImplementation(() => new Promise<boolean>((resolve) => { releaseFlush = resolve }))
    const starting = prelaunch.ctx.diorNodeRunner.start(prelaunch.agent, request)
    await Promise.resolve()
    const unloading = prelaunch.phaseFiber.dispose()
    releaseFlush(true)
    const prelaunchError = await starting.catch((error: unknown) => error) as { code?: string }
    if (prelaunchError.code !== 'DIOR_PHASE_DISPOSED') throw new Error(`unexpected prelaunch code ${String(prelaunchError.code)}`)
    await unloading

    const cleanup = await harness()
    contexts.push(cleanup.ctx)
    cleanup.workflows.rejectDispose = true
    const cleanupRun = await cleanup.ctx.diorNodeRunner.start(cleanup.agent, request)
    await expect(cleanupRun.result).resolves.toMatchObject({ run: { status: 'failed', failure: { code: 'workflow-failed' } } })
    await cleanupRun.dispose()

    const failedFlush = await harness()
    contexts.push(failedFlush.ctx)
    failedFlush.workflows.plans = [{ result: { value: null, stopReason: 'error', agentsStarted: 0 } }]
    const failedFlushSpy = vi.spyOn(failedFlush.ctx.sessions, 'flush')
    failedFlushSpy.mockResolvedValueOnce(true).mockResolvedValue(false)
    const failedFlushRun = await failedFlush.ctx.diorNodeRunner.start(failedFlush.agent, request)
    await expect(failedFlushRun.result).resolves.toMatchObject({ run: { status: 'failed', failure: { code: 'workflow-failed' } } })
    await failedFlushRun.dispose()

    const disposed = await harness()
    contexts.push(disposed.ctx)
    const service = disposed.ctx.diorNodeRunner
    await disposed.phaseFiber.dispose()
    const disposedError = await service.start(disposed.agent, request).catch((error: unknown) => error) as { code?: string }
    if (disposedError.code !== 'DIOR_PHASE_DISPOSED') throw new Error(`unexpected disposed code ${String(disposedError.code)}`)
  })
})

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})
