import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SubagentRun, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import type { DiorProviderProfileSnapshot } from '@deepseek-ai/dsh-experimental-dior-agent/types'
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
      output: [{ type: 'text' as const, text: 'Work performed as requested.\ndecision: pass' }],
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
  readonly phaseFiber: Awaited<ReturnType<Context['plugin']>>
}

async function harness(withProjection = false, config: Config = {}): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  ctx.on('session/flush', () => undefined)
  await ctx.plugin(Agents)
  await ctx.plugin(Subagents)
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

  it('routes profile provider/model/reasoning to the leader, then records bounded lifecycle events with the leader text as the node result', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    const handle = await test.ctx.diorNodeRunner.start(test.agent, request)
    const result = await handle.result
    expect(result.run.status).toBe('completed')
    expect(result.value).toEqual({ decision: 'pass', summary: 'Work performed as requested.\ndecision: pass' })
    expect(test.subagents.starts[0]?.name).toBe('claude-code')
    expect(test.subagents.starts[0]?.request.agentOptions).toEqual({ model: 'model-a', reasoningEffort: 'high' })
    const leaderPrompt = test.subagents.starts[0]?.request.prompt[0]
    expect(leaderPrompt?.type).toBe('text')
    if (leaderPrompt?.type !== 'text') throw new Error('expected text leader prompt')
    expect(leaderPrompt.text).toContain('Current node contract: Inspect the repository and produce an implementation plan. Do not edit files.')
    expect(leaderPrompt.text).toContain("must perform only this plan node's duties")
    expect(leaderPrompt.text).toContain('Do the work yourself.')
    expect(leaderPrompt.text).toContain('delegate independent sub-tasks to your own sub-agents')
    expect(leaderPrompt.text).toContain('keep every sub-agent on your own model')
    expect(leaderPrompt.text).toContain('Finish with your conclusion as plain text.')
    expect(leaderPrompt.text).toContain('self-contained within 1800 characters')
    expect(leaderPrompt.text).not.toContain('agent(')
    expect(leaderPrompt.text).not.toContain('1800 characters, start one more child')
    expect(leaderPrompt.text).not.toContain('{ meta, script, args }')
    expect(test.session.events.filter(event => event.type === 'dior/node-run')).toHaveLength(2)
    const end = test.session.events.at(-1)
    if (end?.type !== 'dior/node-run') throw new Error('expected node-run end event')
    const objective = end.data.run.objective
    expect((end.data.run as { objectiveText?: string }).objectiveText).toBe(request.objective)
    expect(typeof objective.digest).toBe('string')
    expect(typeof objective.size).toBe('number')
    expect(objective).not.toHaveProperty('value')
    expect(end.data.run.leaderText).toBe('Work performed as requested.\ndecision: pass')
    await handle.dispose()
    expect(test.subagents.disposals[0]).toHaveBeenCalledOnce()
  })

  it('states the verdict-line requirement on a verdict-kind node', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    const handle = await test.ctx.diorNodeRunner.start(test.agent, { ...request, nodeId: 'node-review' as never, kind: 'review' })
    await handle.result
    const leaderPrompt = test.subagents.starts[0]?.request.prompt[0]
    if (leaderPrompt?.type !== 'text') throw new Error('expected text leader prompt')
    expect(leaderPrompt.text).toContain('This is a verdict-kind node')
    expect(leaderPrompt.text).toContain('the LAST line of your answer must be exactly `decision: pass`, `decision: changes_requested`, or `decision: blocked`')
    expect(leaderPrompt.text).toContain('`blocked` means you cannot judge at all; a rejection is `changes_requested`')
    await handle.dispose()
  })

  it('dispatches a kind to the duty-specific registered provider for the leader', async () => {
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

    const execute = await harness(false, { providerDispatch })
    contexts.push(execute.ctx)
    await (await execute.ctx.diorNodeRunner.start(execute.agent, {
      ...request, kind: 'execute', profile: codexProfile,
    })).result
    expect(execute.subagents.starts[0]?.name).toBe('dior-codex')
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
  })

  it('confines the leader to the attempt worktree when one is supplied', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    await (await test.ctx.diorNodeRunner.start(test.agent, {
      ...request, kind: 'execute', worktreePath: '/tmp/dior-attempt-worktree',
    })).result
    expect(test.subagents.starts[0]?.request.cwd).toBe('/tmp/dior-attempt-worktree')
  })

  it('leaves a node with no worktree in the ambient workspace', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    await (await test.ctx.diorNodeRunner.start(test.agent, request)).result
    expect(test.subagents.starts[0]?.request).not.toHaveProperty('cwd')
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

  it('rejects a non-completed leader', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    test.subagents.plans = [{ result: { output: [{ type: 'text', text: 'failed' }], stopReason: 'error' } }]
    const handle = await test.ctx.diorNodeRunner.start(test.agent, request)
    const result = await handle.result
    expect(result.run.status).toBe('failed')
    expect(result.run.failure?.code).toBe('leader-failed')
    await handle.dispose()
  })

  it('fails a verdict-kind node whose leader gave no verdict line, but passes a non-verdict kind the same way', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    test.subagents.plans = [{ result: { output: [{ type: 'text', text: 'No verdict line here.' }], stopReason: 'completed' } }]
    const verdictKind = await test.ctx.diorNodeRunner.start(test.agent, { ...request, kind: 'review', attemptId: 'no-verdict' })
    const verdictResult = await verdictKind.result
    expect(verdictResult.run.status).toBe('failed')
    expect(verdictResult.run.failure?.code).toBe('leader-failed')
    await verdictKind.dispose()

    const nonVerdict = await harness()
    contexts.push(nonVerdict.ctx)
    nonVerdict.subagents.plans = [{ result: { output: [{ type: 'text', text: 'No verdict line here.' }], stopReason: 'completed' } }]
    const nonVerdictHandle = await nonVerdict.ctx.diorNodeRunner.start(nonVerdict.agent, { ...request, kind: 'plan', attemptId: 'no-verdict-ok' })
    const nonVerdictResult = await nonVerdictHandle.result
    expect(nonVerdictResult.run.status).toBe('completed')
    expect(nonVerdictResult.value).toEqual({ decision: 'pass', summary: 'No verdict line here.' })
    await nonVerdictHandle.dispose()
  })

  it('maps cancellation races and false/failed flushes to terminal non-success', async () => {
    const test = await harness()
    contexts.push(test.ctx)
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

  it('maps oversized leader output and false/failed flushes to failure', async () => {
    const test = await harness()
    contexts.push(test.ctx)
    test.subagents.plans = [{ result: { output: [{ type: 'text', text: `${'x'.repeat(70_000)}\ndecision: pass` }], stopReason: 'completed' } }]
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
    cleanup.subagents.rejectDispose = true
    const cleanupRun = await cleanup.ctx.diorNodeRunner.start(cleanup.agent, request)
    await expect(cleanupRun.result).resolves.toMatchObject({ run: { status: 'failed', failure: { code: 'leader-failed' } } })
    await cleanupRun.dispose()

    const failedFlush = await harness()
    contexts.push(failedFlush.ctx)
    failedFlush.subagents.plans = [{ result: { output: [{ type: 'text', text: 'failed' }], stopReason: 'error' } }]
    const failedFlushSpy = vi.spyOn(failedFlush.ctx.sessions, 'flush')
    failedFlushSpy.mockResolvedValueOnce(true).mockResolvedValue(false)
    const failedFlushRun = await failedFlush.ctx.diorNodeRunner.start(failedFlush.agent, request)
    await expect(failedFlushRun.result).resolves.toMatchObject({ run: { status: 'failed', failure: { code: 'leader-failed' } } })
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
