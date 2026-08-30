import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import SessionStore, { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GoalView } from '@deepseek-ai/dsh-goal'
import { TeamId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { TeamTaskView, UpdateTeamTaskRequest } from '@deepseek-ai/dsh-experimental-agent-team'
import type { DiorProviderProfileSnapshot } from '@deepseek-ai/dsh-experimental-dior-agent/types'
import type { DiorPhaseRunHandle, DiorPhaseRunRequest } from '@deepseek-ai/dsh-experimental-dior-phase-runner'
import type { Config as ControllerConfig } from '../src/types.ts'
import Controller from '../src/index.ts'
import { foldDiorController } from '../src/fold.ts'

class Agents extends Service {
  readonly values = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  get(id: string): Agent | undefined { return this.values.get(id) }
}

class Core extends Service {
  status: 'provisioning' | 'ready' | 'failed' | 'interrupted' = 'ready'
  profilePolicy: 'manual' | 'automatic' | 'required' | 'not-required' = 'not-required'
  showGoalCurrent = true
  omitPhaseTask = false
  viewUndefined = false
  constructor(ctx: Context) { super(ctx, 'diorOrchestration') }
  view(_agent: Agent) {
    if (this.viewUndefined) return undefined
    return {
      id: 'dior-run-1', revision: 1, rootSessionId: 'controller-root', objective: 'objective',
      idempotencyKey: 'key', status: this.status,
      goal: { id: 'goal-1', initialRevision: 1 },
      phases: ['plan', 'plan_audit', 'execute', 'review', 'host_verify'].map(id => ({ id, ...this.omitPhaseTask ? {} : { taskId: `task-${id}` } })),
      profiles: Object.fromEntries(['plan', 'plan_audit', 'execute', 'review', 'host_verify'].map(id => [id, {
        providerName: 'provider', model: 'model', reasoningEffort: 'high', approvalPolicy: this.profilePolicy,
      }])),
      ...this.showGoalCurrent ? { goalCurrent: { id: 'goal-1', revision: 1, phase: 'active' } } : {},
      taskCurrent: [],
    }
  }
}

class Goals extends Service {
  current: GoalView = { id: 'goal-1' as never, revision: 1, objective: 'objective', phase: 'active', maxGoalRounds: 10, roundsStarted: 0, createdAt: 1, updatedAt: 1, activation: 'armed' }
  fail = false
  constructor(ctx: Context) { super(ctx, 'goals') }
  get(_agent: Agent): GoalView { return structuredClone(this.current) }
  block(_agent: Agent, _ref: unknown, _reason: unknown): GoalView { if (this.fail) throw new Error('goal block failed'); this.current = { ...this.current, phase: 'blocked', revision: this.current.revision + 1 }; return this.current }
  pause(_agent: Agent, _ref: unknown): GoalView { if (this.fail) throw new Error('goal pause failed'); this.current = { ...this.current, phase: 'paused', revision: this.current.revision + 1 }; return this.current }
  resume(_agent: Agent, _ref: unknown): GoalView { if (this.fail) throw new Error('goal resume failed'); this.current = { ...this.current, phase: 'active', revision: this.current.revision + 1 }; return this.current }
  complete(_agent: Agent, _ref: unknown): GoalView { if (this.fail) throw new Error('goal complete failed'); this.current = { ...this.current, phase: 'complete', revision: this.current.revision + 1 }; return this.current }
}

class Teams extends Service {
  readonly tasks = new Map<string, TeamTaskView>()
  readonly updates: UpdateTeamTaskRequest[] = []
  failAction: UpdateTeamTaskRequest['action'] | undefined
  wrongTaskIdentity = false
  wrongClaimIdentity = false
  holdComplete = false
  beforeComplete: (() => void) | undefined
  releaseComplete: (() => void) | undefined
  constructor(ctx: Context) { super(ctx, 'agentTeams') }
  getTask(_agent: Agent, id: never): TeamTaskView {
    const task = this.tasks.get(id)
    if (task === undefined) throw new Error(`missing ${id}`)
    return structuredClone(this.wrongTaskIdentity ? { ...task, id: 'wrong-task' as never } : task)
  }
  listTasks(_agent: Agent): TeamTaskView[] { return [...this.tasks.values()].map(task => structuredClone(task)) }
  async updateTask(_agent: Agent, request: UpdateTeamTaskRequest): Promise<TeamTaskView> {
    this.updates.push(request)
    if (this.failAction === request.action) throw new Error(`forced ${request.action} failure`)
    if (request.action === 'complete' && this.holdComplete) {
      this.beforeComplete?.()
      await new Promise<void>((resolve) => { this.releaseComplete = resolve })
    }
    const current = this.tasks.get(request.taskId)
    if (current === undefined) throw new Error(`missing ${request.taskId}`)
    if (current.revision !== request.expectedRevision) throw new Error('stale team task')
    const next: TeamTaskView = {
      ...current,
      revision: current.revision + 1,
      status: request.action === 'claim' ? 'in_progress' : request.action === 'complete' ? 'completed' : request.action === 'reopen' || request.action === 'release' ? 'pending' : current.status,
      ...request.action === 'claim' ? { ownerName: 'lead' } : request.action === 'release' || request.action === 'reopen' ? {} : current.ownerName === undefined ? {} : { ownerName: current.ownerName },
      ready: request.action === 'claim' ? false : request.action === 'complete' || request.action === 'reopen' || request.action === 'release' ? true : current.ready,
    }
    this.tasks.set(request.taskId, next)
    if (request.action === 'claim' && this.wrongClaimIdentity) return structuredClone({ ...next, id: 'wrong-claimed-task' as never })
    return structuredClone(next)
  }
}

class Memory extends Service {
  readonly recalls = vi.fn(async (_agent: Agent) => ({ content: '<untrusted memory> preference', event: { version: 1 as const } }))
  hold = false
  releaseRecall: (() => void) | undefined
  readonly candidates = new Map<string, { id: string; revision: number; file: 'MEMORY.md' | 'USER.md'; content: string; contentSha256: string; origin: 'review' | 'host_verify'; status: 'pending' | 'accepted' | 'rejected' }>()
  constructor(ctx: Context) { super(ctx, 'diorMemory') }
  recall(agent: Agent, signal?: AbortSignal): Promise<{ readonly content: string; readonly event: { readonly version: 1 } }> {
    if (!this.hold) return this.recalls(agent)
    return new Promise((resolve, reject) => {
      const onAbort = (): void => { reject(new Error('aborted')) }
      if (signal?.aborted === true) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.releaseRecall = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve({ content: '<untrusted memory> deferred', event: { version: 1 as const } })
      }
    })
  }
  listCandidates() { return [...this.candidates.values()] }
  async createCandidate(_agent: Agent, input: { content: string; file?: 'MEMORY.md' | 'USER.md'; target?: 'MEMORY.md' | 'USER.md'; origin: 'review' | 'host_verify' }) {
    const candidate = { id: `candidate-${this.candidates.size + 1}`, revision: 1, file: input.file ?? input.target ?? 'MEMORY.md', content: input.content, contentSha256: 'digest', origin: input.origin, status: 'pending' as const }
    this.candidates.set(candidate.id, candidate)
    return candidate
  }
  async acceptCandidate(_agent: Agent, input: { candidateId: string; expectedRevision: number }) {
    const current = this.candidates.get(input.candidateId)
    if (current === undefined || current.revision !== input.expectedRevision) throw new Error('candidate conflict')
    const next = { ...current, revision: current.revision + 1, status: 'accepted' as const }
    this.candidates.set(next.id, next)
    return next
  }
  async rejectCandidate(_agent: Agent, input: { candidateId: string; expectedRevision: number }) {
    const current = this.candidates.get(input.candidateId)
    if (current === undefined || current.revision !== input.expectedRevision) throw new Error('candidate conflict')
    const next = { ...current, revision: current.revision + 1, status: 'rejected' as const }
    this.candidates.set(next.id, next)
    return next
  }
}

interface FakePhasePlan {
  readonly status: 'completed' | 'failed' | 'cancelled'
  readonly value?: unknown
  readonly result?: { readonly digest: string; readonly size: number }
  readonly artifactRefs?: readonly unknown[]
  readonly leaderRunId?: string
  readonly workflowRunId?: string
}

interface FakePhaseResult {
  readonly run: {
    readonly status: string
    readonly rootSessionId: string
    readonly phase: string
    readonly taskId: string
    readonly attemptId: string
    readonly result?: { readonly digest: string; readonly size: number }
    readonly artifactRefs?: readonly unknown[]
    readonly leaderRunId?: string
    readonly workflowRunId?: string
  }
  readonly value?: unknown
}

class PhaseRunner extends Service {
  readonly starts: DiorPhaseRunRequest[] = []
  next: FakePhasePlan = { status: 'completed', value: { decision: 'pass', summary: 'done' } }
  hold = false
  throwOnStart = false
  badLineage = false
  disposeCount = 0
  cancelCount = 0
  readonly handles: DiorPhaseRunHandle[] = []
  constructor(ctx: Context) { super(ctx, 'diorPhaseRunner') }
  async start(_agent: Agent, request: DiorPhaseRunRequest): Promise<DiorPhaseRunHandle> {
    if (this.throwOnStart) throw new Error('phase runner start failed')
    this.starts.push(request)
    const plan = this.next
    this.next = { status: 'completed', value: { decision: 'pass', summary: 'done' } }
    const lineage = {
      rootSessionId: this.badLineage ? 'foreign-root' : String(_agent.id),
      phase: request.phase,
      taskId: String(request.taskId),
      attemptId: request.attemptId ?? 'attempt',
    }
    let settle!: (value: FakePhaseResult) => void
    const result = new Promise<FakePhaseResult>((resolve) => { settle = resolve })
    const run: FakePhaseResult['run'] = {
      ...lineage,
      status: plan.status,
      ...plan.result === undefined ? {} : { result: plan.result },
      ...plan.artifactRefs === undefined ? {} : { artifactRefs: plan.artifactRefs },
      ...plan.leaderRunId === undefined ? {} : { leaderRunId: plan.leaderRunId },
      ...plan.workflowRunId === undefined ? {} : { workflowRunId: plan.workflowRunId },
    }
    if (!this.hold) settle({ run, value: plan.value })
    const handle: DiorPhaseRunHandle = {
      id: `phase-run-${this.starts.length}` as never,
      attemptId: request.attemptId ?? 'attempt',
      result: result as unknown as DiorPhaseRunHandle['result'],
      cancel: vi.fn(() => { this.cancelCount += 1; settle({ run: { ...lineage, status: 'cancelled' } }) }),
      dispose: vi.fn(async () => { this.disposeCount += 1; settle({ run: { ...lineage, status: 'cancelled' } }) }),
    }
    this.handles.push(handle)
    return handle
  }
}

interface FakeVerificationResult {
  readonly ok: boolean
  readonly readOnly: boolean
  readonly worktree: { readonly passed: boolean; readonly failures?: readonly unknown[] }
  readonly artifact: { readonly passed: boolean; readonly failures?: readonly unknown[] }
  readonly host: { readonly passed: boolean; readonly failures?: readonly unknown[] }
  readonly failureCodes?: readonly string[]
}

class Verifier extends Service {
  next: FakeVerificationResult = {
    ok: true,
    readOnly: true,
    worktree: { passed: true },
    artifact: { passed: true },
    host: { passed: true },
  }
  readonly verify = vi.fn(async () => this.next)
  constructor(ctx: Context) { super(ctx, 'diorWorktreeVerifier') }
}

const profile: DiorProviderProfileSnapshot = { providerName: 'provider', model: 'model', reasoningEffort: 'high', approvalPolicy: 'not-required' }

interface BareOptions {
  readonly core: boolean
  readonly teams: boolean
  readonly memory: boolean
  readonly phase: boolean
  readonly verifier: boolean
  readonly goals: boolean
}

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly session: Session
  readonly teams: Teams
  readonly phase: PhaseRunner
  readonly memory: Memory
  readonly verifier: Verifier
  readonly core: Core
  readonly goals: Goals
  readonly controllerFiber: { dispose(): Promise<void> }
  readonly verifierFiber: { dispose(): Promise<void> }
}

async function harness(config: ControllerConfig = {}): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  ctx.on('session/flush', () => undefined)
  await ctx.plugin(Agents)
  await ctx.plugin(Core)
  await ctx.plugin(Goals)
  await ctx.plugin(Teams)
  await ctx.plugin(Memory)
  await ctx.plugin(PhaseRunner)
  const verifierFiber = ctx.plugin(Verifier)
  await verifierFiber
  const controllerFiber = ctx.plugin(Controller, config)
  await controllerFiber
  const session = ctx.sessions.create(SessionId('controller-root'))
  const agent = { id: session.id, session } as Agent
  ;(ctx.get('agents') as unknown as Agents).values.set(agent.id, agent)
  const teams = ctx.get('agentTeams') as unknown as Teams
  for (const phase of ['plan', 'plan_audit', 'execute', 'review', 'host_verify'] as const) {
    const position = ['plan', 'plan_audit', 'execute', 'review', 'host_verify'].indexOf(phase)
    teams.tasks.set(`task-${phase}`, { id: `task-${phase}` as never, revision: 1, subject: phase, description: phase, status: 'pending', blockedBy: position === 0 ? [] : [`task-${['plan', 'plan_audit', 'execute', 'review', 'host_verify'][position - 1]}` as never], writeScopes: [], ready: true, writeScopeWarnings: [] })
  }
  return {
    ctx,
    agent,
    session,
    teams,
    phase: ctx.get('diorPhaseRunner') as unknown as PhaseRunner,
    memory: ctx.get('diorMemory') as unknown as Memory,
    verifier: ctx.get('diorWorktreeVerifier') as unknown as Verifier,
    core: ctx.get('diorOrchestration') as unknown as Core,
    goals: ctx.get('goals') as unknown as Goals,
    controllerFiber,
    verifierFiber,
  }
}

async function bareHarness(options: BareOptions): Promise<{ ctx: Context; agent: Agent; session: Session }> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  ctx.on('session/flush', () => undefined)
  await ctx.plugin(Agents)
  if (options.core) await ctx.plugin(Core)
  if (options.goals) await ctx.plugin(Goals)
  if (options.teams) await ctx.plugin(Teams)
  if (options.memory) await ctx.plugin(Memory)
  if (options.phase) await ctx.plugin(PhaseRunner)
  if (options.verifier) await ctx.plugin(Verifier)
  await ctx.plugin(Controller)
  const session = ctx.sessions.create(SessionId('bare-root'))
  const agent = { id: session.id, session } as Agent
  ;(ctx.get('agents') as unknown as Agents).values.set(agent.id, agent)
  if (options.teams) {
    const teams = ctx.get('agentTeams') as unknown as Teams
    for (const phase of ['plan', 'plan_audit', 'execute', 'review', 'host_verify'] as const) {
      const position = ['plan', 'plan_audit', 'execute', 'review', 'host_verify'].indexOf(phase)
      teams.tasks.set(`task-${phase}`, { id: `task-${phase}` as never, revision: 1, subject: phase, description: phase, status: 'pending', blockedBy: position === 0 ? [] : [`task-${['plan', 'plan_audit', 'execute', 'review', 'host_verify'][position - 1]}` as never], writeScopes: [], ready: true, writeScopeWarnings: [] })
    }
  }
  return { ctx, agent, session }
}

const request = { phase: 'plan' as const, expectedRevision: 0 }
const verification = {
  workspacePath: '/workspace',
  worktreePath: '/workspace/tree',
  expected: { repoIdentity: '/workspace/.git', head: 'abcdef123456', branch: 'main' },
  artifacts: [{ relativePath: 'out.txt', size: 2, sha256: 'sha256:out' }],
}

describe('@deepseek-ai/dsh-experimental-dior-controller', () => {
  it('rejects stale agents and invalid phase input before effects', async () => {
    const test = await harness()
    await expect(test.ctx.diorController.startPhase({ id: 'foreign' } as Agent, request)).rejects.toThrow()
    await expect(test.ctx.diorController.startPhase(test.agent, { ...request, phase: 'bad' } as never)).rejects.toThrow()
    expect(test.phase.starts).toHaveLength(0)
    expect(test.session.events).toHaveLength(0)
    await test.ctx.fiber.dispose()
  })

  it('rejects an already-aborted start before initializing durable controller state', async () => {
    const test = await harness()
    const signal = AbortSignal.abort()
    const error = await test.ctx.diorController.startPhase(test.agent, { ...request, signal })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_ABORTED')
    expect(test.session.events).toHaveLength(0)
    expect(test.teams.updates).toHaveLength(0)
  })

  it('claims a ready task, recalls untrusted memory, routes profile, and completes it from a pass decision', async () => {
    const test = await harness()
    const view = await test.ctx.diorController.startPhase(test.agent, request)
    expect(view.phases[0]?.status).toBe('completed')
    expect(test.teams.updates.map(update => update.action)).toEqual(['claim', 'complete'])
    expect(test.memory.recalls).toHaveBeenCalledOnce()
    expect(test.phase.starts[0]?.objective).toContain('<untrusted memory> preference')
    expect(test.phase.starts[0]?.profile).toEqual(profile)
    expect(test.session.events.filter(event => event.type === 'dior/control')).not.toHaveLength(0)
    expect(test.ctx.sessionProjections.snapshot(test.session).values.diorController).toMatchObject({ rootSessionId: test.agent.id })
    await test.ctx.fiber.dispose()
  })

  it('records the latest memory recall event seq on the started phase snapshot', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const recallEvent = test.session.append('dior/memory/recall', { version: 1 } as never) as unknown as { seq: number }
    const view = await test.ctx.diorController.startPhase(test.agent, { phase: 'plan', expectedRevision: configured.revision })
    expect(view.phases[0]?.memoryEventSeq).toBe(recallEvent.seq)
  })

  it('updates a pending phase profile and configures verification with CAS', async () => {
    const test = await harness()
    const changed = await test.ctx.diorController.updatePhaseProfile(test.agent, {
      phase: 'plan', expectedRevision: 0,
      profile: { ...profile, model: 'model-updated' },
    })
    expect(changed.revision).toBe(2)
    expect(changed.profiles.plan.model).toBe('model-updated')
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: changed.revision, verification })
    expect(configured.revision).toBe(3)
    expect(configured.verification).toEqual(verification)
    const stale = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: changed.revision, verification })
      .catch((error: unknown) => error) as { code?: string }
    expect(stale.code).toBe('DIOR_CONTROLLER_STALE_REVISION')
  })

  it('rejects profile mutation after phase activation while retaining the immutable snapshot', async () => {
    const test = await harness()
    const started = await test.ctx.diorController.startPhase(test.agent, request)
    const error = await test.ctx.diorController.updatePhaseProfile(test.agent, { phase: 'plan', expectedRevision: started.revision, profile: { ...profile, model: 'late-model' } })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
    expect(test.ctx.diorController.view(test.agent)?.profiles.plan.model).toBe('model')
  })

  it('keeps Team pending when phase readiness or phase decision is invalid', async () => {
    const notReady = await harness()
    const task = notReady.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    notReady.teams.tasks.set('task-plan', { ...task, ready: false })
    const notReadyError = await notReady.ctx.diorController.startPhase(notReady.agent, request)
      .catch((error: unknown) => error) as { code?: string }
    expect(notReadyError.code).toBe('DIOR_CONTROLLER_PHASE_NOT_READY')
    expect(notReady.teams.updates).toHaveLength(0)

    const invalid = await harness()
    invalid.phase.next = { status: 'completed', value: { decision: 'unexpected', summary: 'bad' } }
    const invalidError = await invalid.ctx.diorController.startPhase(invalid.agent, request)
      .catch((error: unknown) => error) as { code?: string }
    expect(invalidError.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    expect(invalid.teams.tasks.get('task-plan')?.status).toBe('pending')
  })

  it('waits for explicit approval before completing a manual phase', async () => {
    const test = await harness()
    test.core.profilePolicy = 'manual'
    const awaiting = await test.ctx.diorController.startPhase(test.agent, request)
    expect(awaiting.phases[0]?.status).toBe('awaiting_approval')
    expect(test.teams.tasks.get('task-plan')?.status).toBe('in_progress')
    const approved = await test.ctx.diorController.approvePhase(test.agent, { phase: 'plan', expectedRevision: awaiting.revision })
    expect(approved.phases[0]?.status).toBe('completed')
    expect(test.teams.tasks.get('task-plan')?.status).toBe('completed')
    const stale = await test.ctx.diorController.approvePhase(test.agent, { phase: 'plan', expectedRevision: awaiting.revision })
      .catch((error: unknown) => error) as { code?: string }
    expect(stale.code).toBe('DIOR_CONTROLLER_STALE_REVISION')
  })

  it('enforces retry attempt caps and records a new attempt after failure', async () => {
    const test = await harness({ maxAttemptsPerPhase: 2 })
    test.phase.next = { status: 'failed', value: { decision: 'pass', summary: 'ignored' } }
    const firstError = await test.ctx.diorController.startPhase(test.agent, request).catch((error: unknown) => error) as { code?: string }
    expect(firstError.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    const failed = test.ctx.diorController.view(test.agent)
    if (failed === undefined) throw new Error('controller view missing')
    test.phase.next = { status: 'failed', value: { decision: 'pass', summary: 'ignored' } }
    const secondError = await test.ctx.diorController.retryPhase(test.agent, { phase: 'plan', expectedRevision: failed.revision }).catch((error: unknown) => error) as { code?: string }
    expect(secondError.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    const retried = test.ctx.diorController.view(test.agent)
    if (retried === undefined) throw new Error('controller retry view missing')
    expect(retried.phases[0]?.attempts).toBe(2)
    const limitError = await test.ctx.diorController.retryPhase(test.agent, { phase: 'plan', expectedRevision: retried.revision }).catch((error: unknown) => error) as { code?: string }
    expect(limitError.code).toBe('DIOR_CONTROLLER_ATTEMPT_LIMIT')
  })

  it('honors a caller signal that aborts in the microtask window right after start begins', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const controller = new AbortController()
    const started = test.ctx.diorController.startPhase(test.agent, { phase: 'plan', expectedRevision: configured.revision, signal: controller.signal })
    queueMicrotask(() => { controller.abort() })
    const error = await started.catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_ABORTED')
    expect(test.teams.updates).toHaveLength(0)
  })

  it('rejects starting a phase that has already left pending', async () => {
    const test = await harness()
    const view = await test.ctx.diorController.startPhase(test.agent, request)
    expect(view.phases[0]?.status).toBe('completed')
    const error = await test.ctx.diorController.startPhase(test.agent, { phase: 'plan', expectedRevision: view.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_PHASE_NOT_READY')
  })

  it('rejects retrying a phase that is not in a retryable status', async () => {
    const test = await harness()
    const error = await test.ctx.diorController.retryPhase(test.agent, { phase: 'plan', expectedRevision: 0 })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
    expect(test.teams.updates).toHaveLength(0)
  })

  it('rejects approving a phase that is not awaiting approval', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const error = await test.ctx.diorController.approvePhase(test.agent, { phase: 'plan', expectedRevision: configured.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_APPROVAL_REQUIRED')
    expect(test.teams.updates).toHaveLength(0)
  })

  it('requestChanges reopens the exact upstream DAG path and rejects unrelated statuses', async () => {
    const test = await harness()
    const plan = await test.ctx.diorController.startPhase(test.agent, request)
    const audit = await test.ctx.diorController.startPhase(test.agent, { phase: 'plan_audit', expectedRevision: plan.revision })
    const reopened = await test.ctx.diorController.requestChanges(test.agent, { phase: 'plan_audit', expectedRevision: audit.revision })
    expect(reopened.phases.find(phase => phase.id === 'plan')?.status).toBe('pending')
    expect(reopened.phases.find(phase => phase.id === 'plan_audit')?.status).toBe('pending')
    expect(test.teams.updates.map(update => update.action)).toContain('reopen')
    const invalid = await test.ctx.diorController.requestChanges(test.agent, { phase: 'execute', expectedRevision: reopened.revision })
      .catch((error: unknown) => error) as { code?: string }
    expect(invalid.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('rejects requestChanges for a completed phase outside plan_audit, review, and host_verify', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const error = await test.ctx.diorController.requestChanges(test.agent, { phase: 'execute', expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('routes requestChanges for a failed HostVerify back through execute', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: revision, verification })
    test.verifier.next = {
      ok: false, readOnly: true,
      worktree: { passed: false, failures: [{ code: 'missing-artifact' }] },
      artifact: { passed: true }, host: { passed: true },
    }
    const failedView = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: configured.revision })
    expect(failedView.phases.find(phase => phase.id === 'host_verify')?.status).toBe('failed')
    const rewound = await test.ctx.diorController.requestChanges(test.agent, { phase: 'host_verify', expectedRevision: failedView.revision })
    expect(rewound.phases.find(phase => phase.id === 'host_verify')?.status).toBe('pending')
    expect(rewound.phases.find(phase => phase.id === 'execute')?.status).toBe('pending')
    expect(rewound.phases.find(phase => phase.id === 'review')?.status).toBe('pending')
    expect(rewound.phases.find(phase => phase.id === 'execute')?.summary).toBe('Host verification failed')
    expect(test.teams.tasks.get('task-execute')?.status).toBe('pending')
    expect(test.teams.tasks.get('task-review')?.status).toBe('pending')
  })

  it('runs HostVerify only with explicit configuration, retains separate evidence, and guards reconfiguration', async () => {
    const test = await harness()
    let prerequisiteRevision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      prerequisiteRevision = (await test.ctx.diorController.startPhase(test.agent, {
        phase,
        expectedRevision: prerequisiteRevision,
      })).revision
    }
    const initial = await test.ctx.diorController.configureVerification(test.agent, {
      expectedRevision: prerequisiteRevision,
      verification,
    })
    const host = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: initial.revision })
    expect(test.verifier.verify).toHaveBeenCalledOnce()
    expect(host.hostEvidence).toEqual({ worktreePassed: true, artifactPassed: true, hostPassed: true, failureCodes: [] })
    const guarded = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: host.revision, verification })
      .catch((error: unknown) => error) as { code?: string }
    expect(guarded.code).toBe('DIOR_CONTROLLER_CONFLICT')

    const missing = await harness()
    let missingRevision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      missingRevision = (await missing.ctx.diorController.startPhase(missing.agent, {
        phase,
        expectedRevision: missingRevision,
      })).revision
    }
    const missingUpdates = missing.teams.updates.length
    const missingError = await missing.ctx.diorController.startPhase(missing.agent, { phase: 'host_verify', expectedRevision: missingRevision })
      .catch((error: unknown) => error) as { code?: string }
    expect(missingError.code).toBe('DIOR_CONTROLLER_VERIFICATION_REQUIRED')
    expect(missing.teams.updates).toHaveLength(missingUpdates)
    expect(missing.ctx.diorController.view(missing.agent)?.phases
      .find(phase => phase.id === 'host_verify')?.status).toBe('pending')

    const failed = await harness()
    let failedRevision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      failedRevision = (await failed.ctx.diorController.startPhase(failed.agent, {
        phase,
        expectedRevision: failedRevision,
      })).revision
    }
    const configured = await failed.ctx.diorController.configureVerification(failed.agent, {
      expectedRevision: failedRevision,
      verification,
    })
    failed.verifier.next = {
      ok: false,
      readOnly: true,
      worktree: { passed: false, failures: [{ code: 'missing-artifact' }, { code: 'missing-artifact' }] },
      artifact: { passed: true },
      host: { passed: true, failures: [{ code: 'git-failed' }] },
    }
    const failedView = await failed.ctx.diorController.startPhase(failed.agent, { phase: 'host_verify', expectedRevision: configured.revision })
    expect(failedView.hostEvidence?.worktreePassed).toBe(false)
    expect(failedView.hostEvidence?.failureCodes).toEqual(['missing-artifact', 'git-failed'])
  })

  it('completes Goal only after every Team task and HostVerify pass', async () => {
    const test = await harness()
    let currentRevision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      const view = await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: currentRevision })
      currentRevision = view.revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: currentRevision, verification })
    const complete = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: configured.revision })
    expect(complete.goalCompleted).toBe(true)
    expect(test.goals.current.phase).toBe('complete')
  })

  it('persists predecessor handoff summaries, trace ids, and bounded output artifacts', async () => {
    const test = await harness()
    test.phase.next = {
      status: 'completed', value: { decision: 'pass', summary: 'plan handoff' },
      result: { digest: 'digest-plan', size: 12 }, leaderRunId: 'leader-plan', workflowRunId: 'workflow-plan',
    }
    const plan = await test.ctx.diorController.startPhase(test.agent, request)
    const audit = await test.ctx.diorController.startPhase(test.agent, { phase: 'plan_audit', expectedRevision: plan.revision })
    expect(audit.phases.find(phase => phase.id === 'plan')?.outputArtifacts).toEqual([{ id: 'plan-result', digest: 'digest-plan', size: 12 }])
    expect(test.phase.starts[1]?.objective).toContain('plan handoff')
    expect(test.phase.starts[1]?.artifactRefs).toEqual([{ id: 'plan-result', digest: 'digest-plan', size: 12 }])

    const emptyMemory = await harness()
    emptyMemory.memory.recalls.mockResolvedValueOnce({ content: '', event: { version: 1 as const } })
    const empty = await emptyMemory.ctx.diorController.startPhase(emptyMemory.agent, request)
    expect(empty.phases[0]?.status).toBe('completed')

    test.phase.next = { status: 'completed', value: { decision: 'pass', summary: 'execute handoff' }, result: { digest: 'digest-execute', size: 18 } }
    const execute = await test.ctx.diorController.startPhase(test.agent, { phase: 'execute', expectedRevision: audit.revision })
    const review = await test.ctx.diorController.startPhase(test.agent, { phase: 'review', expectedRevision: execute.revision })
    expect(test.phase.starts[3]?.objective).toContain('execute handoff')
    expect(test.phase.starts[3]?.artifactRefs).toEqual([{ id: 'execute-result', digest: 'digest-execute', size: 18 }])
    expect(review.phases.find(phase => phase.id === 'review')?.handoff?.sourcePhase).toBe('execute')
  })

  it('routes runner changes_requested through the upstream producer rewind', async () => {
    const test = await harness()
    const plan = await test.ctx.diorController.startPhase(test.agent, request)
    test.phase.next = { status: 'completed', value: { decision: 'changes_requested', summary: 'audit changes' } }
    const changed = await test.ctx.diorController.startPhase(test.agent, { phase: 'plan_audit', expectedRevision: plan.revision })
    expect(changed.phases.find(phase => phase.id === 'plan')?.status).toBe('pending')
    expect(changed.phases.find(phase => phase.id === 'plan_audit')?.status).toBe('pending')
    expect(test.teams.tasks.get('task-plan')?.status).toBe('pending')
    expect(test.teams.tasks.get('task-plan_audit')?.status).toBe('pending')
  })

  it('routes a runner changes_requested decision from review back through execute', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    test.phase.next = { status: 'completed', value: { decision: 'changes_requested', summary: 'review changes' } }
    const changed = await test.ctx.diorController.startPhase(test.agent, { phase: 'review', expectedRevision: revision })
    expect(changed.phases.find(phase => phase.id === 'execute')?.status).toBe('pending')
    expect(changed.phases.find(phase => phase.id === 'execute')?.summary).toBe('review changes')
    expect(changed.phases.find(phase => phase.id === 'review')?.status).toBe('pending')
    expect(test.teams.tasks.get('task-execute')?.status).toBe('pending')
    test.phase.next = { status: 'completed', value: { decision: 'pass', summary: 'execute corrected' } }
    await test.ctx.diorController.startPhase(test.agent, { phase: 'execute', expectedRevision: changed.revision })
    expect(test.phase.starts.at(-1)?.objective).toContain('Dior requested changes for execute:\nreview changes')
  })

  it('accepts requestChanges from a manual approval gate and rejects host profile mutation', async () => {
    const test = await harness()
    const initial = await test.ctx.diorController.updatePhaseProfile(test.agent, { phase: 'plan_audit', expectedRevision: 0, profile: { ...profile, approvalPolicy: 'manual' } })
    const plan = await test.ctx.diorController.startPhase(test.agent, { phase: 'plan', expectedRevision: initial.revision })
    const audit = await test.ctx.diorController.startPhase(test.agent, { phase: 'plan_audit', expectedRevision: plan.revision })
    expect(audit.phases.find(phase => phase.id === 'plan_audit')?.status).toBe('awaiting_approval')
    const changed = await test.ctx.diorController.requestChanges(test.agent, { phase: 'plan_audit', expectedRevision: audit.revision })
    expect(changed.phases.find(phase => phase.id === 'plan')?.status).toBe('pending')
    expect(changed.phases.find(phase => phase.id === 'plan_audit')?.status).toBe('pending')
    const hostProfile = await test.ctx.diorController.updatePhaseProfile(test.agent, { phase: 'host_verify', expectedRevision: changed.revision, profile })
      .catch((error: unknown) => error) as { code?: string }
    expect(hostProfile.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('admits cancellation while memory recall is pending and settles the reservation once', async () => {
    const test = await harness()
    test.memory.hold = true
    const running = test.ctx.diorController.startPhase(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    const current = test.ctx.diorController.view(test.agent)
    if (current === undefined) throw new Error('controller view missing')
    const cancelled = await test.ctx.diorController.cancelPhase(test.agent, { phase: 'plan', expectedRevision: current.revision })
    const settled = await running
    expect(cancelled.phases[0]?.status).toBe('cancelled')
    expect(settled.phases[0]?.status).toBe('cancelled')
    expect(test.phase.starts).toHaveLength(0)
    expect(test.teams.tasks.get('task-plan')?.status).toBe('pending')
  })

  it('treats a recall that resolves in the same tick as a caller abort as cancelled', async () => {
    const test = await harness()
    test.memory.hold = true
    const controller = new AbortController()
    const started = test.ctx.diorController.startPhase(test.agent, { ...request, signal: controller.signal })
    await new Promise(resolve => setTimeout(resolve, 0))
    test.memory.releaseRecall?.()
    controller.abort()
    const error = await started.catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_ABORTED')
    expect(test.ctx.diorController.view(test.agent)?.phases[0]?.status).toBe('cancelled')
    expect(test.phase.starts).toHaveLength(0)
    expect(test.teams.tasks.get('task-plan')?.status).toBe('pending')
  })

  it('rejects stop controls for every non-stoppable phase state without appending', async () => {
    const failed = await harness()
    failed.phase.next = { status: 'failed' }
    await failed.ctx.diorController.startPhase(failed.agent, request).catch(() => undefined)
    const failedView = failed.ctx.diorController.view(failed.agent)
    if (failedView === undefined) throw new Error('controller view missing')
    const failedEvents = failed.session.events.length
    await expect(failed.ctx.diorController.cancelPhase(failed.agent, {
      phase: 'plan', expectedRevision: failedView.revision,
    })).rejects.toMatchObject({ code: 'DIOR_CONTROLLER_CONFLICT' })
    expect(failed.session.events).toHaveLength(failedEvents)

    const awaiting = await harness()
    awaiting.core.profilePolicy = 'manual'
    const awaitingView = await awaiting.ctx.diorController.startPhase(awaiting.agent, request)
    const awaitingEvents = awaiting.session.events.length
    await expect(awaiting.ctx.diorController.cancelPhase(awaiting.agent, {
      phase: 'plan', expectedRevision: awaitingView.revision,
    })).rejects.toMatchObject({ code: 'DIOR_CONTROLLER_CONFLICT' })
    expect(awaiting.session.events).toHaveLength(awaitingEvents)
    expect(awaiting.ctx.diorController.view(awaiting.agent)?.revision).toBe(awaitingView.revision)
    expect(() => awaiting.ctx.diorController.view(awaiting.agent)).not.toThrow()

    const blocked = await harness()
    const initial = await blocked.ctx.diorController.configureVerification(blocked.agent, {
      expectedRevision: 0, verification,
    })
    const blockedView = await blocked.ctx.diorController.blockPhase(blocked.agent, {
      phase: 'plan',
      expectedRevision: initial.revision,
      reason: { code: 'blocked', message: 'blocked' },
    })
    await expect(blocked.ctx.diorController.cancelPhase(blocked.agent, {
      phase: 'plan', expectedRevision: blockedView.revision,
    })).rejects.toMatchObject({ code: 'DIOR_CONTROLLER_CONFLICT' })
    expect(() => blocked.ctx.diorController.view(blocked.agent)).not.toThrow()

    const cancelled = await harness()
    const cancelledInitial = await cancelled.ctx.diorController.configureVerification(cancelled.agent, {
      expectedRevision: 0, verification,
    })
    const cancelledView = await cancelled.ctx.diorController.cancelPhase(cancelled.agent, {
      phase: 'plan', expectedRevision: cancelledInitial.revision,
    })
    const cancelledEvents = cancelled.session.events.length
    await expect(cancelled.ctx.diorController.cancelPhase(cancelled.agent, {
      phase: 'plan', expectedRevision: cancelledView.revision,
    })).rejects.toMatchObject({ code: 'DIOR_CONTROLLER_CONFLICT' })
    expect(cancelled.session.events).toHaveLength(cancelledEvents)
    expect(cancelled.ctx.diorController.view(cancelled.agent)?.revision).toBe(cancelledView.revision)
    expect(() => cancelled.ctx.diorController.view(cancelled.agent)).not.toThrow()

    const changes = await harness()
    changes.phase.next = {
      status: 'completed',
      value: { decision: 'changes_requested', summary: 'change' },
    }
    const changesView = await changes.ctx.diorController.startPhase(changes.agent, request)
    const changesEvents = changes.session.events.length
    await expect(changes.ctx.diorController.blockPhase(changes.agent, {
      phase: 'plan',
      expectedRevision: changesView.revision,
      reason: { code: 'blocked', message: 'blocked' },
    })).rejects.toMatchObject({ code: 'DIOR_CONTROLLER_CONFLICT' })
    expect(changes.session.events).toHaveLength(changesEvents)
    expect(changes.ctx.diorController.view(changes.agent)?.revision).toBe(changesView.revision)
    expect(() => changes.ctx.diorController.view(changes.agent)).not.toThrow()
  })

  it('reconciles a durable Goal intent and exposes reviewed memory candidates through safe wrappers', async () => {
    const test = await harness()
    const view = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const snapshot = foldDiorController(test.agent.id, test.session.events)
    if (snapshot === undefined) throw new Error('controller snapshot missing')
    const pending = {
      ...snapshot,
      revision: snapshot.revision + 1,
      pendingIntent: { operation: 'goal-pause' as const, goalRevision: snapshot.goalRef.initialRevision },
    }
    test.session.append('dior/control', { version: 1, run: pending })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    test.goals.pause(test.agent, view.goalRef)
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: pending.revision })
    expect(reconciled.pendingIntent).toBeUndefined()
    expect(reconciled.goalRef.initialRevision).toBe(1)

    let reviewRevision = reconciled.revision
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) reviewRevision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: reviewRevision })).revision

    const candidate = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'review lesson', origin: 'review' })
    expect(test.ctx.diorController.listMemoryCandidates(test.agent)).toEqual([candidate])
    const accepted = await test.ctx.diorController.acceptMemoryCandidate(test.agent, {
      candidateId: candidate.id,
      expectedRevision: candidate.revision,
    })
    expect(accepted.status).toBe('accepted')
    const host = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: reviewRevision })
    expect(host.phases.find(phase => phase.id === 'host_verify')?.status).toBe('completed')
    const rejected = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'host lesson', origin: 'host_verify' })
    expect((await test.ctx.diorController.rejectMemoryCandidate(test.agent, {
      candidateId: rejected.id,
      expectedRevision: rejected.revision,
    })).status).toBe('rejected')
  })

  it('reconciles an orphan running phase after restart without relaunching a child', async () => {
    const test = await harness()
    await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const snapshot = foldDiorController(test.agent.id, test.session.events)
    if (snapshot === undefined) throw new Error('controller snapshot missing')
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    test.teams.tasks.set('task-plan', { ...task, revision: 2, status: 'in_progress', ownerName: 'lead', ready: false })
    const running = {
      ...snapshot,
      revision: snapshot.revision + 1,
      phases: snapshot.phases.map(phase => phase.id === 'plan'
        ? { ...phase, status: 'running' as const, attempts: 1, currentAttemptId: 'attempt-orphan' as never }
        : phase),
    }
    test.session.append('dior/control', { version: 1, run: running })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: running.revision })
    expect(reconciled.phases[0]?.status).toBe('failed')
    expect(test.phase.starts).toHaveLength(0)
    expect(test.teams.tasks.get('task-plan')?.status).toBe('pending')
  })

  it('maps every Remote wrapper to a bounded business result and returns null for an empty view', async () => {
    const test = await harness()
    const controller = test.ctx.diorController
    expect(controller.remoteView(test.agent)).toEqual({ ok: true, value: null })
    expect((await controller.remoteUpdatePhaseProfile(test.agent, {
      phase: 'plan', expectedRevision: 0, profile: { ...profile, model: 'remote-model' },
    })).ok).toBe(true)
    expect((await controller.remoteConfigureVerification(test.agent, {
      expectedRevision: 0, verification,
    })).ok).toBe(false)
    expect((await controller.remoteStartPhase(test.agent, { phase: 'invalid' as never, expectedRevision: 0 })).ok).toBe(false)
    expect((await controller.remoteRetryPhase(test.agent, { phase: 'plan', expectedRevision: 0 })).ok).toBe(false)
    expect((await controller.remoteApprovePhase(test.agent, { phase: 'plan', expectedRevision: 0 })).ok).toBe(false)
    expect((await controller.remoteRequestChanges(test.agent, { phase: 'plan', expectedRevision: 0 })).ok).toBe(false)
    expect((await controller.remoteBlockPhase(test.agent, { phase: 'plan', expectedRevision: 0, reason: { code: 'blocked', message: 'blocked' } })).ok).toBe(false)
    expect((await controller.remoteCancelPhase(test.agent, { phase: 'plan', expectedRevision: 0 })).ok).toBe(false)
    expect((await controller.remoteReconcile(test.agent, { expectedRevision: 0 })).ok).toBe(false)
    expect(controller.remoteListMemoryCandidates(test.agent).ok).toBe(true)
    let reviewRevision = controller.view(test.agent)?.revision ?? 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) reviewRevision = (await controller.startPhase(test.agent, { phase, expectedRevision: reviewRevision })).revision
    const candidate = await controller.remoteCreateMemoryCandidate(test.agent, { content: 'remote candidate', origin: 'review' })
    expect(candidate.ok).toBe(true)
    if (!candidate.ok) throw new Error('remote candidate was rejected')
    expect((await controller.remoteAcceptMemoryCandidate(test.agent, {
      candidateId: candidate.value.id,
      expectedRevision: candidate.value.revision,
    })).ok).toBe(true)
    expect((await controller.remoteRejectMemoryCandidate(test.agent, {
      candidateId: candidate.value.id,
      expectedRevision: candidate.value.revision,
    })).ok).toBe(false)
  })

  it('rejects stale Agent identities across Remote read and memory surfaces', async () => {
    const test = await harness()
    const stale = { id: test.agent.id, session: test.session } as Agent
    expect(test.ctx.diorController.remoteView(stale).ok).toBe(false)
    expect(test.ctx.diorController.remoteListMemoryCandidates(stale).ok).toBe(false)
  })

  it('treats reconcile without a pending owner intent as an idempotent read', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: configured.revision })
    expect(reconciled.revision).toBe(configured.revision)
    expect(reconciled.pendingIntent).toBeUndefined()
  })

  it('rejects creating a memory candidate before a Dior run establishes review context', async () => {
    const test = await harness()
    const error = await test.ctx.diorController.createMemoryCandidate(test.agent, {
      content: 'premature lesson', origin: 'review',
    }).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('redacts provider failures and fails closed when owner services are missing', async () => {
    const test = await harness()
    test.phase.next = { status: 'completed', value: new Error('/tmp/private token=secret') }
    const failed = await test.ctx.diorController.startPhase(test.agent, request)
      .catch((error: unknown) => error) as { code?: string }
    expect(failed.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    expect(test.ctx.diorController.view(test.agent)?.phases[0]?.summary)
      .not.toContain('/tmp/private')

    const bare = await bareHarness({ core: true, teams: false, memory: false, phase: false, verifier: false, goals: false })
    const notReady = await bare.ctx.diorController.startPhase(bare.agent, request)
      .catch((error: unknown) => error) as { code?: string }
    expect(notReady.code).toBe('DIOR_CONTROLLER_NOT_READY')
    expect(bare.ctx.diorController.remoteView(bare.agent).ok).toBe(true)
  })

  it('returns explicit not-ready errors from each optional owner seam', async () => {
    const noCore = await bareHarness({
      core: false, teams: false, memory: false, phase: false, verifier: false, goals: false,
    })
    const error = await noCore.ctx.diorController.updatePhaseProfile(noCore.agent, { phase: 'plan', expectedRevision: 0, profile })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
    const configureError = await noCore.ctx.diorController.configureVerification(noCore.agent, { expectedRevision: 0, verification })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(configureError.code).toBe('DIOR_CONTROLLER_NOT_READY')
    const startError = await noCore.ctx.diorController.startPhase(noCore.agent, request)
      .catch((caught: unknown) => caught) as { code?: string }
    expect(startError.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('fails closed for missing Team, memory, runner, verifier, and Goal services', async () => {
    const noTeams = await bareHarness({
      core: true, teams: false, memory: false, phase: false, verifier: false, goals: false,
    })
    const noTeamsError = await noTeams.ctx.diorController.startPhase(noTeams.agent, request)
      .catch((caught: unknown) => caught) as { code?: string }
    expect(noTeamsError.code).toBe('DIOR_CONTROLLER_NOT_READY')
    expect(noTeams.session.events.filter(event => event.type === 'dior/control')).toHaveLength(1)

    const noMemory = await bareHarness({
      core: true, teams: true, memory: false, phase: true, verifier: true, goals: true,
    })
    const noMemoryError = await noMemory.ctx.diorController.startPhase(noMemory.agent, request)
      .catch((caught: unknown) => caught) as { code?: string }
    expect(noMemoryError.code).toBe('DIOR_CONTROLLER_NOT_READY')

    const noRunner = await bareHarness({
      core: true, teams: true, memory: true, phase: false, verifier: true, goals: true,
    })
    const noRunnerError = await noRunner.ctx.diorController.startPhase(noRunner.agent, request)
      .catch((caught: unknown) => caught) as { code?: string }
    expect(noRunnerError.code).toBe('DIOR_CONTROLLER_NOT_READY')

    const noVerifier = await bareHarness({
      core: true, teams: true, memory: false, phase: true, verifier: false, goals: true,
    })
    await noVerifier.ctx.diorController.configureVerification(noVerifier.agent, { expectedRevision: 0, verification })
    const noVerifierView = noVerifier.ctx.diorController.view(noVerifier.agent)
    if (noVerifierView === undefined) throw new Error('controller view missing')
    const noVerifierError = await noVerifier.ctx.diorController.startPhase(noVerifier.agent, {
      phase: 'host_verify', expectedRevision: noVerifierView.revision,
    }).catch((caught: unknown) => caught) as { code?: string }
    expect(noVerifierError.code).toBe('DIOR_CONTROLLER_NOT_READY')

    const noGoal = await bareHarness({
      core: true, teams: true, memory: true, phase: true, verifier: true, goals: false,
    })
    let noGoalRevision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      const current = await noGoal.ctx.diorController.startPhase(noGoal.agent, {
        phase,
        expectedRevision: noGoalRevision,
      })
      noGoalRevision = current.revision
    }
    const configured = noGoal.ctx.diorController.view(noGoal.agent)
    if (configured === undefined) throw new Error('controller view missing')
    await noGoal.ctx.diorController.configureVerification(noGoal.agent, { expectedRevision: configured.revision, verification })
    const hostCurrent = noGoal.ctx.diorController.view(noGoal.agent)
    if (hostCurrent === undefined) throw new Error('controller view missing')
    const noGoalError = await noGoal.ctx.diorController.startPhase(noGoal.agent, { phase: 'host_verify', expectedRevision: hostCurrent.revision }).catch((caught: unknown) => caught) as { code?: string }
    expect(noGoalError.code).toBe('DIOR_CONTROLLER_NOT_READY')
    const noGoalAfter = noGoal.ctx.diorController.view(noGoal.agent)
    expect(noGoalAfter?.phases.find(phase => phase.id === 'host_verify')?.status).toBe('completed')
    expect(() => foldDiorController(noGoal.agent.id, noGoal.session.events)).not.toThrow()
  })

  it('retains a durable release intent when Team compensation fails', async () => {
    const test = await harness()
    test.teams.failAction = 'release'
    test.phase.next = { status: 'failed' }
    const error = await test.ctx.diorController.startPhase(test.agent, request)
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.pendingIntent?.operation).toBe('release')
    expect(test.teams.tasks.get('task-plan')?.status).toBe('in_progress')
  })

  it('records Goal control intents and preserves them when Goal mutation fails', async () => {
    const test = await harness()
    test.goals.fail = true
    const initial = test.ctx.diorController.view(test.agent)
    expect(initial).toBeUndefined()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    await expect(test.ctx.diorController.blockPhase(test.agent, {
      phase: 'plan', expectedRevision: configured.revision,
      reason: { code: 'stop', message: 'stop' }, goalAction: 'pause',
    })).rejects.toThrow('goal pause failed')
    expect(test.ctx.diorController.view(test.agent)?.pendingIntent?.operation).toBe('goal-pause')
  })

  it('applies block and resume Goal actions with bounded phase stop state', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const blocked = await test.ctx.diorController.blockPhase(test.agent, {
      phase: 'plan', expectedRevision: configured.revision,
      reason: { code: 'operator-stop', message: 'operator stop' }, goalAction: 'block',
    })
    expect(test.goals.current.phase).toBe('blocked')
    const resumed = await test.ctx.diorController.cancelPhase(test.agent, {
      phase: 'plan_audit', expectedRevision: blocked.revision, goalAction: 'resume',
    })
    expect(test.goals.current.phase).toBe('active')
    expect(resumed.phases.find(phase => phase.id === 'plan_audit')?.status).toBe('cancelled')
  })

  it('handles HostVerify provider rejection and Remote candidate failures without reporting success', async () => {
    const test = await harness()
    let prerequisiteRevision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      prerequisiteRevision = (await test.ctx.diorController.startPhase(test.agent, {
        phase,
        expectedRevision: prerequisiteRevision,
      })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, {
      expectedRevision: prerequisiteRevision,
      verification,
    })
    test.verifier.verify.mockRejectedValueOnce(new Error('/private/path/host failed'))
    const error = await test.ctx.diorController.startPhase(test.agent, {
      phase: 'host_verify', expectedRevision: configured.revision,
    }).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    expect(test.teams.tasks.get('task-host_verify')?.status).toBe('pending')
    Object.defineProperty(test.memory, 'listCandidates', { value: undefined })
    expect(test.ctx.diorController.remoteListMemoryCandidates(test.agent).ok).toBe(false)
    Object.defineProperty(test.memory, 'createCandidate', { value: undefined })
    const createError = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'lesson', origin: 'review' }).catch((caught: unknown) => caught) as { code?: string }
    expect(createError.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('leaves a valid Goal-complete intent when HostVerify Goal completion fails', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, {
        phase,
        expectedRevision: revision,
      })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, {
      expectedRevision: revision,
      verification,
    })
    test.goals.fail = true
    const error = await test.ctx.diorController.startPhase(test.agent, {
      phase: 'host_verify', expectedRevision: configured.revision,
    }).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.phases.find(phase => phase.id === 'host_verify')?.status).toBe('completed')
    expect(view?.pendingIntent?.operation).toBe('goal-complete')
    expect(test.teams.tasks.get('task-host_verify')?.status).toBe('completed')
  })

  it('reconciles a durable complete intent recorded before phase settlement, leaving no handoff trace', async () => {
    const test = await harness()
    await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const snapshot = foldDiorController(test.agent.id, test.session.events)
    if (snapshot === undefined) throw new Error('controller snapshot missing')
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    // Bring `plan` to running with none of its completion metadata (no summary, output
    // artifacts, or phase run id), then simulate a crash between recording the durable
    // `complete` intent and appending the settlement event.
    const running = { ...task, revision: task.revision + 1, status: 'in_progress' as const, ownerName: 'lead', ready: false }
    test.teams.tasks.set(task.id, running)
    const runningRun = {
      ...snapshot,
      revision: snapshot.revision + 1,
      phases: snapshot.phases.map(phase => phase.id === 'plan'
        ? { ...phase, status: 'running' as const, attempts: 1, currentAttemptId: 'attempt-plan' as never }
        : phase),
    }
    test.session.append('dior/control', { version: 1, run: runningRun })
    const completed = { ...running, revision: running.revision + 1, status: 'completed' as const, ownerId: test.agent.id }
    test.teams.tasks.set(task.id, completed)
    test.session.append('team/task', { version: 1, teamId: TeamId(test.agent.id), task: completed } as never)
    const pending = {
      ...runningRun,
      revision: runningRun.revision + 1,
      pendingIntent: { operation: 'complete' as const, phase: 'plan' as const, taskId: task.id, expectedRevision: running.revision },
    }
    test.session.append('dior/control', { version: 1, run: pending })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: pending.revision })
    expect(reconciled.phases[0]?.status).toBe('completed')
    expect(reconciled.phases[0]?.summary).toBeUndefined()
    expect(reconciled.phases[0]?.phaseRunId).toBeUndefined()
    expect(reconciled.pendingIntent).toBeUndefined()
    // Starting the next phase now assembles its handoff from a predecessor with no
    // summary, output artifacts, or phase run id: every predecessorHandoff fallback fires.
    const audit = await test.ctx.diorController.startPhase(test.agent, { phase: 'plan_audit', expectedRevision: reconciled.revision })
    const handoff = audit.phases.find(phase => phase.id === 'plan_audit')?.handoff
    expect(handoff?.summary).toBe('No predecessor summary was recorded')
    expect(handoff?.artifacts).toEqual([])
    expect(handoff?.phaseRunId).toBeUndefined()
    expect(handoff?.leaderRunId).toBeUndefined()
    expect(handoff?.workflowRunId).toBeUndefined()
  })

  it('rejects view() when the Core service is registered but reports no run for this Agent', async () => {
    const test = await harness()
    await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    test.core.viewUndefined = true
    let error: { code?: string } | undefined
    try { test.ctx.diorController.view(test.agent) } catch (caught) { error = caught as { code?: string } }
    expect(error?.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('marks an orphan phase failed and records that Team release requires reconciliation when release fails', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const snapshot = foldDiorController(test.agent.id, test.session.events)
    if (snapshot === undefined) throw new Error('controller snapshot missing')
    expect(snapshot.revision).toBe(configured.revision)
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    test.teams.tasks.set(task.id, { ...task, status: 'in_progress', revision: task.revision + 1, ownerName: 'lead', ready: false })
    const running = {
      ...snapshot,
      revision: snapshot.revision + 1,
      phases: snapshot.phases.map(phase => phase.id === 'plan' ? { ...phase, status: 'running' as const, attempts: 1, currentAttemptId: 'attempt-orphan' as never } : phase),
    }
    test.session.append('dior/control', { version: 1, run: running })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    test.teams.failAction = 'release'
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: running.revision })
    expect(reconciled.phases[0]?.status).toBe('failed')
    expect(reconciled.phases[0]?.summary).toBe('Phase execution was interrupted; Team release requires reconciliation')
  })

  it('marks a recovered claim intent failed with a reconciliation notice when Team release also fails', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const snapshot = foldDiorController(test.agent.id, test.session.events)
    if (snapshot === undefined) throw new Error('controller snapshot missing')
    expect(snapshot.revision).toBe(configured.revision)
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    const claimed = { ...task, status: 'in_progress' as const, revision: task.revision + 1, ownerId: test.agent.id }
    test.teams.tasks.set(task.id, claimed)
    test.session.append('team/task', { version: 1, teamId: TeamId(test.agent.id), task: claimed } as never)
    const pending = {
      ...snapshot,
      revision: snapshot.revision + 1,
      phases: snapshot.phases.map(phase => phase.id === 'plan' ? { ...phase, status: 'running' as const, attempts: 1, currentAttemptId: 'attempt-claim' as never } : phase),
      pendingIntent: { operation: 'claim' as const, phase: 'plan' as const, taskId: task.id, expectedRevision: task.revision },
    }
    test.session.append('dior/control', { version: 1, run: pending })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    test.teams.failAction = 'release'
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: pending.revision })
    expect(reconciled.phases[0]?.status).toBe('failed')
    expect(reconciled.phases[0]?.summary).toBe('Phase execution was interrupted; Team release requires reconciliation')
    expect(reconciled.pendingIntent?.operation).toBe('release')
  })

  it('rejects reconciling a durable task intent when the Team task diverged from the expected CAS state', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const snapshot = foldDiorController(test.agent.id, test.session.events)
    if (snapshot === undefined) throw new Error('controller snapshot missing')
    expect(snapshot.revision).toBe(configured.revision)
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    // The task never advanced to in_progress, so its status disagrees with the recorded claim intent.
    const pending = {
      ...snapshot,
      revision: snapshot.revision + 1,
      pendingIntent: { operation: 'claim' as const, phase: 'plan' as const, taskId: task.id, expectedRevision: task.revision },
    }
    test.session.append('dior/control', { version: 1, run: pending })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const error = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: pending.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('reconciles a durable release intent back to pending without completing the Goal', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const initial = foldDiorController(test.agent.id, test.session.events)
    if (initial === undefined) throw new Error('controller snapshot missing')
    expect(initial.revision).toBe(configured.revision)
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    const claimed = { ...task, status: 'in_progress' as const, revision: task.revision + 1, ownerName: 'lead', ready: false }
    test.teams.tasks.set(task.id, claimed)
    const running = {
      ...initial,
      revision: initial.revision + 1,
      phases: initial.phases.map(phase => phase.id === 'plan' ? { ...phase, status: 'running' as const, attempts: 1, currentAttemptId: 'attempt-plan' as never } : phase),
    }
    test.session.append('dior/control', { version: 1, run: running })
    const released = { ...claimed, status: 'pending' as const, revision: claimed.revision + 1 }
    test.teams.tasks.set(task.id, released)
    const pending = {
      ...running,
      revision: running.revision + 1,
      pendingIntent: { operation: 'release' as const, phase: 'plan' as const, taskId: task.id, expectedRevision: claimed.revision },
    }
    test.session.append('dior/control', { version: 1, run: pending })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: pending.revision })
    expect(reconciled.phases[0]?.status).toBe('pending')
    expect(reconciled.goalCompleted).toBe(false)
    expect(test.teams.tasks.get(task.id)?.status).toBe('pending')
  })

  it('reconciles the final durable complete intent into full Goal completion', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: revision, verification })
    const snapshot = foldDiorController(test.agent.id, test.session.events)
    if (snapshot === undefined) throw new Error('controller snapshot missing')
    expect(snapshot.revision).toBe(configured.revision)
    const task = test.teams.tasks.get('task-host_verify')
    if (task === undefined) throw new Error('task missing')
    const evidence = { worktreePassed: true, artifactPassed: true, hostPassed: true, failureCodes: [] }
    const running = { ...task, status: 'in_progress' as const, revision: task.revision + 1, ownerName: 'lead', ready: false }
    test.teams.tasks.set(task.id, running)
    const runningRun = {
      ...snapshot,
      revision: snapshot.revision + 1,
      phases: snapshot.phases.map(phase => phase.id === 'host_verify' ? { ...phase, status: 'running' as const, attempts: 1, currentAttemptId: 'attempt-hv' as never } : phase),
      hostEvidence: evidence,
    }
    test.session.append('dior/control', { version: 1, run: runningRun })
    const completedTask = { ...running, status: 'completed' as const, revision: running.revision + 1, ownerId: test.agent.id }
    test.teams.tasks.set(task.id, completedTask)
    test.session.append('team/task', { version: 1, teamId: TeamId(test.agent.id), task: completedTask } as never)
    const pending = {
      ...runningRun,
      revision: runningRun.revision + 1,
      pendingIntent: { operation: 'complete' as const, phase: 'host_verify' as const, taskId: task.id, expectedRevision: running.revision },
    }
    test.session.append('dior/control', { version: 1, run: pending })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: pending.revision })
    expect(reconciled.phases.find(phase => phase.id === 'host_verify')?.status).toBe('completed')
    expect(reconciled.goalCompleted).toBe(true)
    expect(test.goals.current.phase).toBe('complete')
  })

  it('reconciles durable goal-block, goal-resume, and goal-complete intents to their expected Goal phase', async () => {
    async function reconcileGoal(operation: 'goal-block' | 'goal-resume' | 'goal-complete', expectedGoalPhase: 'blocked' | 'active' | 'complete'): Promise<void> {
      const test = await harness()
      const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
      const snapshot = foldDiorController(test.agent.id, test.session.events)
      if (snapshot === undefined) throw new Error('controller snapshot missing')
      expect(snapshot.revision).toBe(configured.revision)
      const goalRevision = test.goals.current.revision
      test.goals.current = { ...test.goals.current, phase: expectedGoalPhase, revision: goalRevision + 1 }
      const pending = { ...snapshot, revision: snapshot.revision + 1, pendingIntent: { operation, goalRevision } }
      test.session.append('dior/control', { version: 1, run: pending })
      await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
      const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: pending.revision })
      expect(reconciled.pendingIntent).toBeUndefined()
      expect(reconciled.goalCompleted).toBe(operation === 'goal-complete')
    }
    await reconcileGoal('goal-block', 'blocked')
    await reconcileGoal('goal-resume', 'active')
    await reconcileGoal('goal-complete', 'complete')
  })

  it('rejects Goal reconciliation when the owner revision changed to the wrong phase', async () => {
    const test = await harness()
    await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const snapshot = foldDiorController(test.agent.id, test.session.events)
    if (snapshot === undefined) throw new Error('controller snapshot missing')
    const pending = { ...snapshot, revision: snapshot.revision + 1, pendingIntent: { operation: 'goal-pause' as const, goalRevision: snapshot.goalRef.initialRevision } }
    test.session.append('dior/control', { version: 1, run: pending })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    test.goals.current = { ...test.goals.current, revision: 2, phase: 'active' }
    const error = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: pending.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('clears a committed claim intent and releases the orphan attempt in one reconciliation', async () => {
    const test = await harness()
    await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const snapshot = foldDiorController(test.agent.id, test.session.events)
    if (snapshot === undefined) throw new Error('controller snapshot missing')
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    const claimed = {
      ...task,
      revision: 2,
      status: 'in_progress' as const,
      ownerId: test.agent.id,
    }
    test.teams.tasks.set(task.id, { ...task, revision: 2, status: 'in_progress', ownerName: 'lead', ready: false })
    test.session.append('team/task', { version: 1, teamId: TeamId(test.agent.id), task: claimed } as never)
    const pending = {
      ...snapshot,
      revision: snapshot.revision + 1,
      phases: snapshot.phases.map(phase => phase.id === 'plan'
        ? { ...phase, status: 'running' as const, attempts: 1, currentAttemptId: 'attempt-claim' as never }
        : phase),
      pendingIntent: { operation: 'claim' as const, phase: 'plan' as const, taskId: task.id, expectedRevision: task.revision },
    }
    test.session.append('dior/control', { version: 1, run: pending })
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: pending.revision })
    expect(reconciled.phases[0]?.status).toBe('failed')
    expect(reconciled.pendingIntent).toBeUndefined()
    expect(test.teams.tasks.get(task.id)?.status).toBe('pending')
  })

  it('surfaces the original execution error even when the final failed-state append cannot durably flush', async () => {
    const test = await harness()
    test.phase.next = { status: 'failed' }
    const sessions = test.ctx.get('sessions') as unknown as SessionStore
    let flushes = 0
    vi.spyOn(sessions, 'flush').mockImplementation(async () => {
      flushes += 1
      // Every prior append durably flushes; only the very last one -- marking the phase
      // failed after Team release already completed -- does not.
      return flushes !== 8
    })
    const error = await test.ctx.diorController.startPhase(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    // The original execution failure surfaces even though its own compensating append could not
    // durably flush; the append().catch(() => undefined) swallow does not mask this error.
    expect(error.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    expect(test.ctx.diorController.view(test.agent)?.phases[0]?.status).toBe('failed')
  })

  it('rejects a goalAction stop request when the Goal service is unavailable', async () => {
    const noGoal = await bareHarness({ core: true, teams: true, memory: true, phase: true, verifier: true, goals: false })
    const configured = await noGoal.ctx.diorController.configureVerification(noGoal.agent, { expectedRevision: 0, verification })
    const error = await noGoal.ctx.diorController.blockPhase(noGoal.agent, {
      phase: 'plan', expectedRevision: configured.revision,
      reason: { code: 'stop', message: 'stop' }, goalAction: 'block',
    }).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('queues a second concurrent mutation on the same Agent behind the first without losing either', async () => {
    const test = await harness()
    const first = test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const second = test.ctx.diorController.updatePhaseProfile(test.agent, { phase: 'plan', expectedRevision: 2, profile: { ...profile, model: 'queued-model' } })
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult.revision).toBe(2)
    expect(secondResult.revision).toBe(3)
    expect(secondResult.profiles.plan.model).toBe('queued-model')
  })

  it('falls back to the default block reason when cancelPhase carries a block goalAction', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const cancelled = await test.ctx.diorController.cancelPhase(test.agent, {
      phase: 'plan', expectedRevision: configured.revision, goalAction: 'block',
    })
    expect(cancelled.phases[0]?.status).toBe('cancelled')
    expect(test.goals.current.phase).toBe('blocked')
  })

  it('rejects updatePhaseProfile when the Core service reports no run for this Agent', async () => {
    const test = await harness()
    test.core.viewUndefined = true
    const error = await test.ctx.diorController.updatePhaseProfile(test.agent, { phase: 'plan', expectedRevision: 0, profile })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('rejects approvePhase, requestChanges, and stopPhase on a controller run that was never initialized', async () => {
    const test = await harness()
    const approveError = await test.ctx.diorController.approvePhase(test.agent, { phase: 'plan', expectedRevision: 0 })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(approveError.code).toBe('DIOR_CONTROLLER_NOT_READY')
    const requestChangesError = await test.ctx.diorController.requestChanges(test.agent, { phase: 'plan_audit', expectedRevision: 0 })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(requestChangesError.code).toBe('DIOR_CONTROLLER_NOT_READY')
    const cancelError = await test.ctx.diorController.cancelPhase(test.agent, { phase: 'plan', expectedRevision: 0 })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(cancelError.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('rejects a review-origin memory candidate before the review phase reaches a reviewable status', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    let revision = configured.revision
    for (const phase of ['plan', 'plan_audit', 'execute'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const error = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'too early', origin: 'review' })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('rejects a host_verify-origin memory candidate before HostVerify has ever run', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const error = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'too early', origin: 'host_verify' })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('rejects listing memory candidates when the memory service is unavailable', async () => {
    const bare = await bareHarness({ core: true, teams: true, memory: false, phase: true, verifier: true, goals: true })
    let error: { code?: string } | undefined
    try { bare.ctx.diorController.listMemoryCandidates(bare.agent) } catch (caught) { error = caught as { code?: string } }
    expect(error?.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('clears an unrelated stale pendingIntent while stopping a pending phase whose task never started', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const initial = foldDiorController(test.agent.id, test.session.events)
    if (initial === undefined) throw new Error('controller snapshot missing')
    expect(initial.revision).toBe(configured.revision)
    // A prior, unrelated Goal-affecting operation left its durable intent pending on this run;
    // plan itself never started (its Team task is still pending, not in_progress).
    const pending = {
      ...initial,
      revision: initial.revision + 1,
      pendingIntent: { operation: 'goal-pause' as const, goalRevision: 1 },
    }
    test.session.append('dior/control', { version: 1, run: pending })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const blocked = await test.ctx.diorController.blockPhase(test.agent, {
      phase: 'plan', expectedRevision: pending.revision, reason: { code: 'stop', message: 'stop' },
    })
    expect(blocked.phases[0]?.status).toBe('blocked')
    expect(blocked.pendingIntent).toBeUndefined()
  })

  it('releases a foreign-identity claimed task without matching it to any controller phase', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: revision, verification })
    // Register the foreign task identity the claim mutation will report, so getTask() resolves it
    // (the Team genuinely knows this task) even though it matches no controller phase.
    test.teams.tasks.set('wrong-claimed-task', {
      id: 'wrong-claimed-task' as never, revision: 1, subject: 'foreign', description: 'foreign',
      status: 'in_progress', blockedBy: [], writeScopes: [], ready: false, writeScopeWarnings: [],
    })
    test.verifier.next = {
      ok: false, readOnly: true,
      worktree: { passed: false, failures: [{ code: 'missing-artifact' }] },
      artifact: { passed: true }, host: { passed: true },
    }
    test.teams.wrongClaimIdentity = true
    const error = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: configured.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    // Host verification fails; its release-after-failure path runs releaseAfterFailure() on the
    // claimed (foreign) identity, which the Team recognizes but matches no controller phase --
    // exercising the phase-less release branch -- before the mismatched Team response makes the
    // release itself count as failed, which executeHostVerify() then reports as a conflict.
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('rejects a goalAction stop when the live Goal id no longer matches the controller run', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    test.goals.current = { ...test.goals.current, id: 'foreign-goal' as never }
    const error = await test.ctx.diorController.blockPhase(test.agent, {
      phase: 'plan', expectedRevision: configured.revision,
      reason: { code: 'stop', message: 'stop' }, goalAction: 'block',
    }).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_STALE_REVISION')
    // The Goal mismatch is detected before the phase-stop state is ever appended.
    expect(test.ctx.diorController.view(test.agent)?.phases[0]?.status).toBe('pending')
  })

  it('does not complete the Goal when HostVerify reports ok with a failing evidence flag', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: revision, verification })
    test.verifier.next = {
      ok: true, readOnly: true,
      worktree: { passed: false },
      artifact: { passed: true },
      host: { passed: true },
    }
    const view = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: configured.revision })
    expect(view.phases.find(phase => phase.id === 'host_verify')?.status).toBe('completed')
    expect(view.hostEvidence?.worktreePassed).toBe(false)
    expect(view.goalCompleted).toBe(false)
    expect(test.goals.current.phase).toBe('active')
  })

  it('records a reconciliation notice when stopping a phase whose Team release fails', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const initial = foldDiorController(test.agent.id, test.session.events)
    if (initial === undefined) throw new Error('controller snapshot missing')
    expect(initial.revision).toBe(configured.revision)
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    test.teams.tasks.set(task.id, { ...task, status: 'in_progress', revision: task.revision + 1, ownerName: 'lead', ready: false })
    const running = {
      ...initial,
      revision: initial.revision + 1,
      phases: initial.phases.map(phase => phase.id === 'plan' ? { ...phase, status: 'running' as const, attempts: 1, currentAttemptId: 'attempt-plan' as never } : phase),
    }
    test.session.append('dior/control', { version: 1, run: running })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    test.teams.failAction = 'release'
    const cancelled = await test.ctx.diorController.cancelPhase(test.agent, { phase: 'plan', expectedRevision: running.revision })
    expect(cancelled.phases[0]?.status).toBe('cancelled')
    expect(cancelled.phases[0]?.summary).toBe('Phase stopped; Team release requires reconciliation')
  })

  it('rejects a failed HostVerify with CONFLICT when Team release also fails', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: revision, verification })
    test.verifier.next = {
      ok: false, readOnly: true,
      worktree: { passed: false, failures: [{ code: 'missing-artifact' }] },
      artifact: { passed: true }, host: { passed: true },
    }
    test.teams.failAction = 'release'
    const error = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: configured.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
    expect(test.ctx.diorController.view(test.agent)?.phases.find(phase => phase.id === 'host_verify')?.status).toBe('failed')
  })

  it('rejects HostVerify when the worktree verifier unloads between admission and execution', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: revision, verification })
    let held = false
    vi.spyOn(test.ctx.sessions, 'flush').mockImplementation(async () => {
      const current = foldDiorController(test.agent.id, test.session.events)
      if (!held && current?.phases.find(phase => phase.id === 'host_verify')?.status === 'running') {
        held = true
        await test.verifierFiber.dispose()
      }
      return true
    })
    const error = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: configured.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('rejects starting a new phase attempt once disposal has begun', async () => {
    const test = await harness()
    const controller = test.ctx.diorController
    const configured = await controller.configureVerification(test.agent, { expectedRevision: 0, verification })
    // Dispose only the controller's own plugin fiber (captured beforehand) so the Agents
    // service stays live and assertLive() cannot mask the controller's own disposed check.
    await test.controllerFiber.dispose()
    const error = await controller.startPhase(test.agent, { phase: 'plan', expectedRevision: configured.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_DISPOSED')
  })

  it('drains active holders during HMR disposal and does not double-dispose a child handle', async () => {
    const test = await harness()
    test.phase.hold = true
    const started = test.ctx.diorController.startPhase(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    await test.ctx.fiber.dispose()
    await started.catch(() => undefined)
    expect(test.phase.disposeCount).toBe(1)
  })

  it('awaits a pre-handle memory reservation to quiescence during HMR disposal', async () => {
    const test = await harness()
    test.memory.hold = true
    let settled = false
    const started = test.ctx.diorController.startPhase(test.agent, request).finally(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    await test.ctx.fiber.dispose()
    expect(settled).toBe(true)
    await started.catch(() => undefined)
  })

  it('awaits an operation blocked in runner start before unload completes', async () => {
    const test = await harness()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const originalStart = test.phase.start.bind(test.phase)
    vi.spyOn(test.phase, 'start').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await release.promise
      return originalStart(...args)
    })
    const started = test.ctx.diorController.startPhase(test.agent, request)
    await entered.promise
    let disposed = false
    const disposal = test.ctx.fiber.dispose().then(() => { disposed = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(disposed).toBe(false)
    release.resolve(undefined)
    await disposal
    await started.catch(() => undefined)
    expect(disposed).toBe(true)
  })

  it('rejects cancellation after a completion checkpoint without corrupting replay', async () => {
    const test = await harness()
    const completionReached = Promise.withResolvers<undefined>()
    const releaseFlush = Promise.withResolvers<undefined>()
    let held = false
    vi.spyOn(test.ctx.sessions, 'flush').mockImplementation(async () => {
      const current = foldDiorController(test.agent.id, test.session.events)
      if (!held && current?.phases[0]?.status === 'completed') {
        held = true
        completionReached.resolve(undefined)
        await releaseFlush.promise
      }
      return true
    })
    const started = test.ctx.diorController.startPhase(test.agent, request)
    await completionReached.promise
    const completed = test.ctx.diorController.view(test.agent)
    if (completed === undefined) throw new Error('controller view missing')
    const cancelled = test.ctx.diorController.cancelPhase(test.agent, {
      phase: 'plan',
      expectedRevision: completed.revision,
    })
    await expect(cancelled).rejects.toMatchObject({ code: 'DIOR_CONTROLLER_CONFLICT' })
    releaseFlush.resolve(undefined)
    await started.catch(() => undefined)
    expect(test.ctx.diorController.view(test.agent)?.phases[0]?.status).toBe('completed')
    expect(() => foldDiorController(test.agent.id, test.session.events)).not.toThrow()
  })

  it('covers core readiness, projection joins, and exact Team identity failures', async () => {
    for (const status of ['provisioning', 'failed', 'interrupted'] as const) {
      const test = await harness()
      test.core.status = status
      const error = await test.ctx.diorController.startPhase(test.agent, request)
        .catch((caught: unknown) => caught) as { code?: string }
      expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
      expect(test.session.events).toHaveLength(0)
    }
    const missingGraph = await harness()
    missingGraph.core.omitPhaseTask = true
    const graphError = await missingGraph.ctx.diorController.startPhase(missingGraph.agent, request)
      .catch((caught: unknown) => caught) as { code?: string }
    expect(graphError.code).toBe('DIOR_CONTROLLER_NOT_READY')
    expect(missingGraph.session.events).toHaveLength(0)

    const noGoalCurrent = await harness()
    noGoalCurrent.core.showGoalCurrent = false
    const noGoalView = await noGoalCurrent.ctx.diorController.configureVerification(noGoalCurrent.agent, {
      expectedRevision: 0, verification,
    })
    expect(noGoalView.goalCurrent).toBeUndefined()

    const noTeams = await bareHarness({
      core: true, teams: false, memory: false, phase: false, verifier: false, goals: false,
    })
    await noTeams.ctx.diorController.updatePhaseProfile(noTeams.agent, { phase: 'plan', expectedRevision: 0, profile: { ...profile, model: 'no-teams-model' } })
    expect(noTeams.ctx.diorController.view(noTeams.agent)?.taskCurrent).toEqual([])

    const wrongTask = await harness()
    wrongTask.teams.wrongTaskIdentity = true
    const identityError = await wrongTask.ctx.diorController.startPhase(wrongTask.agent, request)
      .catch((caught: unknown) => caught) as { code?: string }
    expect(identityError.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('rejects a malformed or foreign-root controller projection row on restore', async () => {
    const test = await harness()
    type CheckpointRow = { ver: number; seq: number; val: unknown }
    const registry = test.ctx.get('sessionProjections') as unknown as {
      restore: (checkpoint: Record<string, CheckpointRow>, events: readonly unknown[], baseSeq: number, header: unknown) => unknown
    }
    const header = test.session.header
    expect(() => registry.restore({ diorController: { ver: 1, seq: -1, val: 'not-a-record' } }, [], 0, header)).toThrow()
    expect(() => registry.restore({ diorController: { ver: 1, seq: -1, val: { rootSessionId: test.session.id, run: { rootSessionId: 'foreign-root' } } } }, [], 0, header)).toThrow()
  })

  it('rejects DAG validation when a Team task in the fixed graph was deleted', async () => {
    const test = await harness()
    const auditTask = test.teams.tasks.get('task-plan_audit')
    if (auditTask === undefined) throw new Error('task missing')
    test.teams.tasks.set(auditTask.id, { ...auditTask, status: 'deleted' })
    const error = await test.ctx.diorController.startPhase(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
    expect(test.teams.updates).toHaveLength(0)
  })

  it('collects host evidence failure codes from string entries and drops entries without a code', async () => {
    const test = await harness()
    let prerequisiteRevision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      prerequisiteRevision = (await test.ctx.diorController.startPhase(test.agent, {
        phase,
        expectedRevision: prerequisiteRevision,
      })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, {
      expectedRevision: prerequisiteRevision,
      verification,
    })
    test.verifier.next = {
      ok: false,
      readOnly: true,
      worktree: { passed: false, failures: ['plain-string-code', { message: 'no code field here' }] },
      artifact: { passed: true },
      host: { passed: true },
    }
    const failedView = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: configured.revision })
    expect(failedView.hostEvidence?.failureCodes).toEqual(['plain-string-code'])
  })

  it('rejects HostVerify Goal completion when the live Goal id no longer matches the controller run', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: revision, verification })
    test.goals.current = { ...test.goals.current, id: 'foreign-goal' as never }
    const error = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: configured.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_STALE_REVISION')
    expect(test.ctx.diorController.view(test.agent)?.phases.find(phase => phase.id === 'host_verify')?.status).toBe('completed')
  })

  it('skips Goal completion work for a phase settled again after the Goal already completed', async () => {
    const test = await harness()
    let revision = 0
    for (const phase of ['plan', 'plan_audit', 'execute', 'review'] as const) {
      revision = (await test.ctx.diorController.startPhase(test.agent, { phase, expectedRevision: revision })).revision
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: revision, verification })
    const complete = await test.ctx.diorController.startPhase(test.agent, { phase: 'host_verify', expectedRevision: configured.revision })
    expect(complete.goalCompleted).toBe(true)
    const goalsUpdatesBefore = test.goals.current.revision
    // Bring review to awaiting_approval on a run whose goalCompleted flag is already true (a legal
    // pending -> ... -> awaiting_approval progression on paper, reachable after a crash recovery
    // re-derives the phase). review is DAG-last before host_verify, so redoing it does not disturb
    // any other phase's stored handoff. Approving it then exercises approvePhase's own
    // maybeCompleteGoal() call on a snapshot whose Goal already completed.
    const reviewTask = test.teams.tasks.get('task-review')
    if (reviewTask === undefined) throw new Error('task missing')
    test.teams.tasks.set(reviewTask.id, { ...reviewTask, status: 'in_progress', ownerName: 'lead', ready: false })
    const {
      coreStatus: _coreStatus, objective: _objective, goalCurrent: _goalCurrent, taskCurrent: _taskCurrent,
      ...completeSnapshot
    } = complete
    const pending = {
      ...completeSnapshot,
      revision: complete.revision + 1,
      phases: complete.phases.map((phase) => {
        if (phase.id === 'review') {
          const {
            decision: _decision, summary: _summary, outputArtifacts: _outputArtifacts, handoff: _handoff,
            phaseRunId: _phaseRunId, leaderRunId: _leaderRunId, workflowRunId: _workflowRunId, currentAttemptId: _currentAttemptId,
            ...rest
          } = phase
          return { ...rest, status: 'pending' as const }
        }
        // host_verify's stored handoff referenced review's now-cleared trace fields; drop it too.
        if (phase.id === 'host_verify') {
          const { handoff: _handoff, ...rest } = phase
          return rest
        }
        return phase
      }),
    }
    test.session.append('dior/control', { version: 1, run: pending })
    const running = {
      ...pending,
      revision: pending.revision + 1,
      phases: pending.phases.map(phase => phase.id === 'review'
        ? { id: phase.id, taskId: phase.taskId, profile: phase.profile, status: 'running' as const, attempts: (phase.attempts ?? 0) + 1, currentAttemptId: 'attempt-review-2' as never }
        : phase),
    }
    test.session.append('dior/control', { version: 1, run: running })
    const awaiting = {
      ...running,
      revision: running.revision + 1,
      phases: running.phases.map(phase => phase.id === 'review' ? { ...phase, status: 'awaiting_approval' as const, decision: 'pass' as const } : phase),
    }
    test.session.append('dior/control', { version: 1, run: awaiting })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const redone = await test.ctx.diorController.approvePhase(test.agent, { phase: 'review', expectedRevision: awaiting.revision })
    expect(redone.phases.find(phase => phase.id === 'review')?.status).toBe('completed')
    expect(redone.goalCompleted).toBe(true)
    expect(test.goals.current.revision).toBe(goalsUpdatesBefore)
  })

  it('rejects a non-zero expectedRevision when no controller run has ever been established', async () => {
    const test = await harness()
    const error = await test.ctx.diorController.startPhase(test.agent, { ...request, expectedRevision: 5 })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_STALE_REVISION')
    expect(test.session.events).toHaveLength(0)
  })

  it('rejects starting a phase whose predecessor is not yet complete despite a canonical DAG shape', async () => {
    const test = await harness()
    const plan = await test.ctx.diorController.startPhase(test.agent, request)
    // plan_audit's Team task reports ready with the correct blockedBy edge even though the
    // controller's own plan_audit phase snapshot is still pending -- a drifted readiness signal.
    const audit = test.teams.tasks.get('task-plan_audit')
    if (audit === undefined) throw new Error('task missing')
    test.teams.tasks.set(audit.id, { ...audit, ready: true })
    const executeTask = test.teams.tasks.get('task-execute')
    if (executeTask === undefined) throw new Error('task missing')
    test.teams.tasks.set(executeTask.id, { ...executeTask, ready: true })
    const error = await test.ctx.diorController.startPhase(test.agent, { phase: 'execute', expectedRevision: plan.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_PHASE_NOT_READY')
  })

  it('rejects fixed-DAG drift even when the Team reports a task as ready', async () => {
    const test = await harness()
    const plan = await test.ctx.diorController.startPhase(test.agent, request)
    const updatesBefore = test.teams.updates.length
    const audit = test.teams.tasks.get('task-plan_audit')
    if (audit === undefined) throw new Error('task missing')
    test.teams.tasks.set(audit.id, { ...audit, blockedBy: [], ready: true })
    const error = await test.ctx.diorController.startPhase(test.agent, { phase: 'plan_audit', expectedRevision: plan.revision }).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
    expect(test.teams.updates).toHaveLength(updatesBefore)
  })

  it('covers retry reopening a completed Team task and forwards trace ids', async () => {
    const test = await harness()
    test.phase.next = { status: 'failed', value: { decision: 'pass', summary: 'failed' } }
    await test.ctx.diorController.startPhase(test.agent, request).catch(() => undefined)
    const failed = test.ctx.diorController.view(test.agent)
    if (failed === undefined) throw new Error('controller view missing')
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    test.teams.tasks.set(task.id, { ...task, status: 'completed', revision: task.revision + 1, ready: true })
    test.phase.next = { status: 'completed', value: { decision: 'pass', summary: 'retry pass' }, leaderRunId: 'leader', workflowRunId: 'workflow' }
    const retried = await test.ctx.diorController.retryPhase(test.agent, { phase: 'plan', expectedRevision: failed.revision })
    expect(retried.phases[0]?.status).toBe('completed')
    expect(retried.phases[0]?.leaderRunId).toBe('leader')
    expect(retried.phases[0]?.workflowRunId).toBe('workflow')
    expect(test.phase.starts).toHaveLength(2)
  })

  it('rejects settling a decision when the claimed Team task identity does not match any controller phase', async () => {
    const test = await harness()
    test.teams.wrongClaimIdentity = true
    const error = await test.ctx.diorController.startPhase(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_INVALID_EVENT')
  })

  it('rejects a phase result carrying a foreign root lineage before any completion', async () => {
    const test = await harness()
    test.phase.badLineage = true
    const error = await test.ctx.diorController.startPhase(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    expect(test.teams.tasks.get('task-plan')?.status).toBe('pending')
  })

  it('disposes an acquired phase handle exactly once when correlation persistence fails', async () => {
    const test = await harness()
    const sessions = test.ctx.get('sessions') as unknown as SessionStore
    let flushes = 0
    vi.spyOn(sessions, 'flush').mockImplementation(async () => {
      flushes += 1
      return flushes !== 5
    })
    const error = await test.ctx.diorController.startPhase(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_DURABILITY_FAILED')
    expect(test.phase.starts).toHaveLength(1)
    expect(test.phase.disposeCount).toBe(1)
    expect(test.ctx.diorController.view(test.agent)?.phases[0]?.status).toBe('failed')
  })

  it('covers Team/Goal CAS ambiguity and flush false without a ready success', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const state = test.ctx.diorController.view(test.agent)
    if (state === undefined) throw new Error('controller view missing')
    const pending = { ...state, revision: state.revision + 1, pendingIntent: { operation: 'goal-pause' as const, goalRevision: state.goalRef.initialRevision } }
    const fold = foldDiorController(test.agent.id, test.session.events)
    if (fold === undefined) throw new Error('controller snapshot missing')
    const purePending = { ...fold, revision: fold.revision + 1, pendingIntent: pending.pendingIntent }
    test.session.append('dior/control', { version: 1, run: purePending })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const ambiguous = await test.ctx.diorController.reconcile(test.agent, {
      expectedRevision: purePending.revision,
    }).catch((caught: unknown) => caught) as { code?: string }
    expect(ambiguous.code).toBe('DIOR_CONTROLLER_CONFLICT')

    const flushed = await harness()
    const sessions = flushed.ctx.get('sessions') as unknown as SessionStore
    vi.spyOn(sessions, 'flush').mockResolvedValue(false)
    const durability = await flushed.ctx.diorController.startPhase(flushed.agent, request)
      .catch((caught: unknown) => caught) as { code?: string }
    expect(durability.code).toBe('DIOR_CONTROLLER_DURABILITY_FAILED')
    expect(flushed.phase.starts).toHaveLength(0)
    expect(configured.revision).toBe(2)
  })

  it('covers cancellation with an active handle and memory-candidate method failures', async () => {
    const test = await harness()
    const candidate = await test.memory.createCandidate(test.agent, { content: 'one', origin: 'review' })
    test.phase.hold = true
    const started = test.ctx.diorController.startPhase(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    const running = test.ctx.diorController.view(test.agent)
    if (running === undefined) throw new Error('controller view missing')
    const cancelled = await test.ctx.diorController.cancelPhase(test.agent, { phase: 'plan', expectedRevision: running.revision })
    await started.catch(() => undefined)
    expect(cancelled.phases[0]?.status).toBe('cancelled')
    expect(test.phase.cancelCount).toBe(1)
    expect(test.phase.disposeCount).toBe(1)

    Object.defineProperty(test.memory, 'acceptCandidate', { value: undefined })
    const acceptError = await test.ctx.diorController.acceptMemoryCandidate(test.agent, {
      candidateId: candidate.id,
      expectedRevision: candidate.revision,
    }).catch((caught: unknown) => caught) as { code?: string }
    expect(acceptError.code).toBe('DIOR_CONTROLLER_NOT_READY')
    Object.defineProperty(test.memory, 'rejectCandidate', { value: undefined })
    const rejectError = await test.ctx.diorController.rejectMemoryCandidate(test.agent, {
      candidateId: candidate.id,
      expectedRevision: candidate.revision,
    }).catch((caught: unknown) => caught) as { code?: string }
    expect(rejectError.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('serializes concurrent cancel admissions without publishing an invalid duplicate revision', async () => {
    const test = await harness()
    test.phase.hold = true
    const started = test.ctx.diorController.startPhase(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    const running = test.ctx.diorController.view(test.agent)
    if (running === undefined) throw new Error('controller view missing')
    const results = await Promise.allSettled([
      test.ctx.diorController.cancelPhase(test.agent, { phase: 'plan', expectedRevision: running.revision }),
      test.ctx.diorController.cancelPhase(test.agent, { phase: 'plan', expectedRevision: running.revision }),
    ])
    await started.catch(() => undefined)
    expect(results.some(result => result.status === 'fulfilled')).toBe(true)
    for (const result of results) {
      if (result.status === 'rejected') expect((result.reason as { code?: string }).code).not.toBe('INVARIANT')
    }
    expect(test.ctx.diorController.view(test.agent)?.phases[0]?.status).toBe('cancelled')
  })

  it('preserves the original DiorControllerError when a phase fails while a concurrent Goal intent is durably pending', async () => {
    const test = await harness()
    test.memory.hold = true
    test.phase.next = { status: 'failed' }
    const started = test.ctx.diorController.startPhase(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    // Simulate a concurrent Goal-affecting operation recording its durable intent on this same
    // root Session while this attempt's own runner call is still in flight.
    const withGoalIntent = { ...current, revision: current.revision + 1, pendingIntent: { operation: 'goal-pause' as const, goalRevision: 1 } }
    test.session.append('dior/control', { version: 1, run: withGoalIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    test.memory.releaseRecall?.()
    const error = await started.catch((caught: unknown) => caught) as { code?: string }
    // The concurrent revision bump makes this attempt's own next append go stale; that stale-revision
    // DiorControllerError is itself surfaced unwrapped because a Goal intent is durably pending.
    expect(error.code).toBe('DIOR_CONTROLLER_STALE_REVISION')
  })

  it('reports a caller-aborted start as ABORTED when a concurrent Goal intent is durably pending', async () => {
    const test = await harness()
    test.memory.hold = true
    const controller = new AbortController()
    const started = test.ctx.diorController.startPhase(test.agent, { ...request, signal: controller.signal })
    await new Promise(resolve => setTimeout(resolve, 0))
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    // Simulate a concurrent Goal-affecting operation that recorded its durable intent
    // on this same root Session while this start attempt was still in flight.
    const withGoalIntent = { ...current, revision: current.revision + 1, pendingIntent: { operation: 'goal-pause' as const, goalRevision: 1 } }
    test.session.append('dior/control', { version: 1, run: withGoalIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    controller.abort()
    const error = await started.catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_ABORTED')
  })

  it('normalizes caller AbortSignal cancellation during memory recall to a cancelled phase', async () => {
    const test = await harness()
    test.memory.hold = true
    const controller = new AbortController()
    const started = test.ctx.diorController.startPhase(test.agent, { ...request, signal: controller.signal })
    await new Promise(resolve => setTimeout(resolve, 0))
    controller.abort()
    const error = await started.catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_ABORTED')
    expect(test.ctx.diorController.view(test.agent)?.phases[0]?.status).toBe('cancelled')
    expect(test.teams.tasks.get('task-plan')?.status).toBe('pending')
  })

  it('does not derive a cancelled snapshot from a phase revision that never reached Session', async () => {
    const test = await harness()
    const controller = new AbortController()
    let interrupted = false
    const append = test.session.append.bind(test.session)
    test.session.append = ((type: never, data: never) => {
      if (!interrupted && type === 'dior/control' && (data as { run: { revision: number } }).run.revision === 2) {
        interrupted = true
        controller.abort()
        throw new Error('admission append interrupted')
      }
      return Reflect.apply(append, test.session, [type, data]) as SessionEvent
    }) as typeof test.session.append
    const error = await test.ctx.diorController.startPhase(test.agent, { ...request, signal: controller.signal })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_ABORTED')
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.phases[0]?.status).toBe('cancelled')
    expect(view?.revision).toBe(2)
  })
})

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})
