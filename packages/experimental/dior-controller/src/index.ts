/** Dior-agent's sole control-plane consumer across Core, Team, memory, and execution seams. */

import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GoalView } from '@deepseek-ai/dsh-goal'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import type { TeamTaskId, TeamTaskView, UpdateTeamTaskRequest } from '@deepseek-ai/dsh-experimental-agent-team'
import type {
  MemoryCandidateControlRequest,
  MemoryCandidateInput,
  MemoryCandidateSnapshot,
} from '@deepseek-ai/dsh-experimental-dior-memory/types'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { DiorControllerError } from './error.ts'
import {
  applyDiorControllerProjection,
  foldDiorController,
} from './fold.ts'
import {
  DEFAULTS,
  PHASE_IDS,
  resolveBlockRequest,
  resolveConfig,
  resolveControl,
  resolveDecision,
  resolveArtifactRefs,
  resolveMemoryCandidateControl,
  resolveMemoryCandidateInput,
  resolveProfileRequest,
  resolveRef,
  resolveVerificationRequest,
  sanitizeError,
} from './validation.ts'
import type { ResolvedConfig } from './validation.ts'
import type {
  Config,
  DiorControllerArtifactRef,
  DiorBlockPhaseRequest,
  DiorConfigureVerificationRequest,
  DiorControllerChange,
  DiorControllerIntent,
  DiorControllerHandoff,
  DiorControllerMemoryCandidate,
  DiorControllerMemoryCandidateControl,
  DiorControllerMemoryCandidateInput,
  DiorControllerPhaseSnapshot,
  DiorControllerProjection,
  DiorControllerRemoteResult,
  DiorControllerSnapshot,
  DiorControllerView,
  DiorPhaseControlRequest,
  DiorPhaseDecision,
  DiorUpdatePhaseProfileRequest,
  DiorVerificationSpec,
} from './types.ts'

// These declarations are intentionally structural: the controller calls only public service faces.
interface CoreView {
  readonly id: string
  readonly revision: number
  readonly rootSessionId: string
  readonly objective: string
  readonly status: 'provisioning' | 'ready' | 'failed' | 'interrupted'
  readonly goal?: { readonly id: string; readonly initialRevision: number }
  readonly goalCurrent?: { readonly id: string; readonly revision: number; readonly phase: string }
  readonly phases: readonly { readonly id: string; readonly taskId?: string }[]
  readonly profiles: Record<string, unknown>
  readonly taskCurrent: readonly { readonly id: string; readonly revision: number; readonly status: string }[]
}

interface CoreService { view(agent: Agent): CoreView | undefined }
interface TeamsService {
  getTask(agent: Agent, id: TeamTaskId): TeamTaskView
  updateTask(agent: Agent, request: UpdateTeamTaskRequest): Promise<TeamTaskView>
}
interface MemoryService {
  recall(agent: Agent, signal?: AbortSignal): Promise<{ readonly content: string; readonly event?: { readonly version: 1 } }>
  listCandidates?(agent: Agent): readonly MemoryCandidateSnapshot[]
  createCandidate?(agent: Agent, input: MemoryCandidateInput, signal?: AbortSignal): Promise<MemoryCandidateSnapshot>
  acceptCandidate?(agent: Agent, request: MemoryCandidateControlRequest, signal?: AbortSignal): Promise<MemoryCandidateSnapshot>
  rejectCandidate?(agent: Agent, request: MemoryCandidateControlRequest, signal?: AbortSignal): Promise<MemoryCandidateSnapshot>
}

interface PhaseRunResultRun {
  readonly status: string
  readonly rootSessionId?: string
  readonly phase?: string
  readonly taskId?: string
  readonly attemptId?: string
  readonly leaderRunId?: string
  readonly workflowRunId?: string
  readonly result?: { readonly digest: string; readonly size: number }
  readonly artifactRefs?: readonly unknown[]
}

interface PhaseRunResult {
  readonly run: PhaseRunResultRun
  readonly value?: unknown
}

interface PhaseRunHandle {
  readonly id: string
  readonly attemptId: string
  readonly result: Promise<PhaseRunResult>
  cancel(reason?: string): void
  dispose(): Promise<void>
}
interface PhaseRunnerService {
  start(agent: Agent, request: Record<string, unknown>): Promise<PhaseRunHandle>
}
interface WorktreeService {
  verify(request: DiorVerificationSpec & { readonly signal?: AbortSignal }): Promise<{
    readonly ok: boolean
    readonly worktree: { readonly passed: boolean }
    readonly artifact: { readonly passed: boolean }
    readonly host: { readonly passed: boolean }
    readonly worktreeFailures?: readonly unknown[]
    readonly artifactFailures?: readonly unknown[]
    readonly hostFailures?: readonly unknown[]
    readonly failureCodes?: readonly unknown[]
  }>
}
interface GoalsService {
  get(agent: Agent): GoalView | undefined
  block(
    agent: Agent,
    ref: { readonly id: string; readonly revision: number },
    reason: { readonly code: string; readonly message: string },
  ): GoalView
  pause(agent: Agent, ref: { readonly id: string; readonly revision: number }): GoalView
  resume(agent: Agent, ref: { readonly id: string; readonly revision: number }): GoalView
  complete(agent: Agent, ref: { readonly id: string; readonly revision: number }): GoalView
}

interface ActiveRun {
  readonly key: string
  readonly phase: string
  readonly handle: PhaseRunHandle
}

interface AttemptReservation {
  readonly key: string
  readonly controller: AbortController
  handle: PhaseRunHandle | undefined
  cancelled: boolean
  cancelIssued: boolean
  disposePromise?: Promise<void>
  stopPromise?: Promise<void>
  stopResolve?: () => void
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- dynamic Cordis service boundary.
function service<T>(ctx: Context, name: string): T | undefined {
  const value: unknown = ctx.get(name)
  return value as T | undefined
}

function phaseOf(run: DiorControllerSnapshot, id: string): DiorControllerPhaseSnapshot {
  const phase = run.phases.find(item => item.id === id)
  /* v8 ignore next -- every DiorControllerSnapshot decodes with exactly PHASE_IDS.length phases at those fixed
   * ids (fold.ts snapshot()), and every caller passes an id already validated against PHASE_IDS, so this never misses. */
  if (phase === undefined) throw new DiorControllerError('controller phase is missing', 'DIOR_CONTROLLER_INVALID_EVENT')
  return phase
}

function nextPhase(run: DiorControllerSnapshot, id: string, update: Partial<DiorControllerPhaseSnapshot>): DiorControllerSnapshot {
  return {
    ...run,
    revision: run.revision + 1,
    phases: run.phases.map(phase => phase.id === id ? { ...phase, ...update } : phase),
  }
}

function nextPhaseWithEvidence(
  run: DiorControllerSnapshot,
  id: string,
  update: Partial<DiorControllerPhaseSnapshot>,
  hostEvidence: NonNullable<DiorControllerSnapshot['hostEvidence']>,
): DiorControllerSnapshot {
  return { ...nextPhase(run, id, update), hostEvidence }
}

function predecessorHandoff(run: DiorControllerSnapshot, id: DiorPhaseIdLike, maxSummaryLength: number): DiorControllerHandoff | undefined {
  const index = PHASE_IDS.indexOf(id)
  if (index <= 0) return undefined
  const previous = run.phases[index - 1]
  /* v8 ignore next -- index > 0 here, and every DiorControllerSnapshot decodes with exactly PHASE_IDS.length
   * phases (fold.ts snapshot()), so run.phases[index - 1] always exists. */
  if (previous === undefined) return undefined
  return {
    sourcePhase: previous.id,
    summary: (previous.summary ?? 'No predecessor summary was recorded').slice(0, maxSummaryLength),
    artifacts: structuredClone(previous.outputArtifacts ?? []),
    ...previous.phaseRunId === undefined ? {} : { phaseRunId: previous.phaseRunId },
    ...previous.leaderRunId === undefined ? {} : { leaderRunId: previous.leaderRunId },
    ...previous.workflowRunId === undefined ? {} : { workflowRunId: previous.workflowRunId },
  }
}

function beginAttempt(
  run: DiorControllerSnapshot,
  id: DiorPhaseIdLike,
  attemptId: string,
  handoff: DiorControllerHandoff | undefined,
): DiorControllerSnapshot {
  return {
    ...run,
    revision: run.revision + 1,
    phases: run.phases.map(phase => phase.id === id
      ? {
        id: phase.id,
        taskId: phase.taskId,
        profile: phase.profile,
        status: 'running' as const,
        attempts: phase.attempts + 1,
        currentAttemptId: attemptId as NonNullable<DiorControllerPhaseSnapshot['currentAttemptId']>,
        ...handoff === undefined ? {} : { handoff },
      }
      : phase),
  }
}

/** Reset one review gate for a fresh attempt while retaining only stable phase identity and count. */
function resetPhaseForChanges(
  run: DiorControllerSnapshot,
  id: DiorPhaseIdLike,
  summary: string,
): DiorControllerSnapshot {
  return {
    ...run,
    revision: run.revision + 1,
    phases: run.phases.map(phase => phase.id === id
      ? {
        id: phase.id,
        taskId: phase.taskId,
        profile: phase.profile,
        status: 'pending' as const,
        attempts: phase.attempts,
        decision: 'changes_requested' as const,
        summary,
      }
      : phase),
  }
}

function phaseArtifacts(
  run: { readonly result?: { readonly digest: string; readonly size: number } },
  phase: DiorPhaseIdLike,
  maximum: number,
): readonly DiorControllerArtifactRef[] {
  if (run.result === undefined) return []
  return resolveArtifactRefs([{ id: `${phase}-result`, digest: run.result.digest, size: run.result.size }], maximum)
}

function clearIntent(run: DiorControllerSnapshot): DiorControllerSnapshot {
  const { pendingIntent: _pendingIntent, ...withoutIntent } = run
  return withoutIntent
}

function phaseAttemptKey(runId: string, phase: string): string {
  return `${runId}\u0000${phase}`
}

function coreReady(core: CoreView | undefined): CoreView {
  if (core === undefined || core.status !== 'ready') throw new DiorControllerError('Dior core run is not ready', 'DIOR_CONTROLLER_NOT_READY')
  if (core.goal === undefined || core.phases.length !== PHASE_IDS.length || core.phases.some(phase => phase.taskId === undefined)) {
    throw new DiorControllerError('Dior core run lacks the fixed phase task graph', 'DIOR_CONTROLLER_NOT_READY')
  }
  return core
}

function taskStatus(task: TeamTaskView, expectedId: string): void {
  if (task.id !== expectedId) throw new DiorControllerError('Team returned a different task identity', 'DIOR_CONTROLLER_CONFLICT')
}

function canonicalDependencies(task: TeamTaskView, predecessor: TeamTaskId | undefined): boolean {
  if (task.status === 'deleted') return false
  if (predecessor === undefined) return task.blockedBy.length === 0
  return task.blockedBy.length === 1 && task.blockedBy[0] === predecessor
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new DiorControllerError('Dior controller operation was aborted', 'DIOR_CONTROLLER_ABORTED')
}

function isReservationCancelled(reservation: AttemptReservation): boolean {
  return reservation.cancelled
}

function verificationEvidence(result: {
  readonly worktree: { readonly passed: boolean; readonly failures?: readonly unknown[] }
  readonly artifact: { readonly passed: boolean; readonly failures?: readonly unknown[] }
  readonly host: { readonly passed: boolean; readonly failures?: readonly unknown[] }
  readonly worktreeFailures?: readonly unknown[]
  readonly artifactFailures?: readonly unknown[]
  readonly hostFailures?: readonly unknown[]
  readonly failureCodes?: readonly unknown[]
}): NonNullable<DiorControllerSnapshot['hostEvidence']> {
  const nested = [result.worktree.failures, result.artifact.failures, result.host.failures,
    result.worktreeFailures, result.artifactFailures, result.hostFailures, result.failureCodes]
  const codes = nested.flatMap(failures => failures ?? []).flatMap((failure) => {
    if (typeof failure === 'string') return [failure]
    if (typeof failure === 'object' && failure !== null && 'code' in failure
      && typeof (failure as { code?: unknown }).code === 'string') return [(failure as { code: string }).code]
    return []
  })
  return {
    worktreePassed: result.worktree.passed,
    artifactPassed: result.artifact.passed,
    hostPassed: result.host.passed,
    failureCodes: [...new Set(codes.map(code => code.replaceAll(/[^a-z0-9._-]/giu, '-').slice(0, 64)))].slice(0, 64),
  }
}

function validateLineage(
  run: { readonly rootSessionId?: string; readonly phase?: string; readonly taskId?: string; readonly attemptId?: string },
  agent: Agent,
  phase: DiorPhaseIdLike,
  taskId: TeamTaskId,
  attemptId: string,
): void {
  if (run.rootSessionId !== agent.id || run.phase !== phase || run.taskId !== taskId || run.attemptId !== attemptId) {
    throw new DiorControllerError('Dior phase result lineage is invalid', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  }
}

/** Controller service with one CAS-serialized root Session stream. */
export class DiorControllerService extends TypertRemoteService {
  static inject = ['agents']

  static Config: z<Config> = z.object({
    maxSummaryLength: z.number().step(1).min(1).default(DEFAULTS.maxSummaryLength),
    maxReasonMessageLength: z.number().step(1).min(1).default(DEFAULTS.maxReasonMessageLength),
    maxAttemptsPerPhase: z.number().step(1).min(1).default(DEFAULTS.maxAttemptsPerPhase),
    maxMemoryContextLength: z.number().step(1).min(1).default(DEFAULTS.maxMemoryContextLength),
    maxArtifactManifest: z.number().step(1).min(1).default(DEFAULTS.maxArtifactManifest),
    disposalTimeoutMs: z.number().step(1).min(1).default(DEFAULTS.disposalTimeoutMs),
  })

  private readonly config: ResolvedConfig
  private readonly active = new Map<string, ActiveRun>()
  private readonly reservations = new Map<string, AttemptReservation>()
  private readonly tails = new Map<string, Promise<void>>()
  private readonly stops = new Map<string, Promise<DiorControllerView>>()
  private readonly operations = new Set<Promise<unknown>>()
  private disposed = false

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'diorController')
    this.config = resolveConfig(config)
    ctx.effect(() => async () => {
      this.disposed = true
      for (const reservation of this.reservations.values()) {
        reservation.cancelled = true
        reservation.controller.abort('Dior controller is unloading')
        this.cancelHandle(reservation, 'Dior controller is unloading')
      }
      await Promise.race([
        Promise.allSettled([
          ...[...this.reservations.values()].map(reservation => this.disposeHandle(reservation)),
          ...this.operations,
        ]),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.config.disposalTimeoutMs)
          timer.unref()
        }),
      ])
    }, 'diorController.lifecycle()')
    ctx.inject(['sessionProjections'], (projectionCtx: Context & { sessionProjections: SessionProjectionRegistry }) => {
      const schema = {
        parse: (value: unknown): DiorControllerProjection => {
          if (!isRecordValue(value) || typeof value['rootSessionId'] !== 'string') throw new Error('invalid controller projection')
          const run = value['run']
          if (run !== null && (!isRecordValue(run) || run['rootSessionId'] !== value['rootSessionId'])) throw new Error('foreign controller projection')
          return value as unknown as DiorControllerProjection
        },
      }
      projectionCtx.sessionProjections.register<'diorController', DiorControllerProjection>({
        key: 'diorController',
        stateSchema: schema as never,
        init: header => ({ rootSessionId: header.id, run: null }),
        apply: applyDiorControllerProjection,
        wire: { viewSchema: schema as never, view: state => state },
        stateVersion: 1,
      })
    })
  }

  /**
   * Reconstruct the root-scoped controller stream and join live owner facts.
   * @param agent - exact live Agent whose root Session is authoritative.
   * @returns the durable controller view, or undefined before initialization.
   */
  view(agent: Agent): DiorControllerView | undefined {
    this.assertLive(agent)
    const run = foldDiorController(agent.id, agent.session.events)
    if (run === undefined) return undefined
    const core = service<CoreService>(this.ctx, 'diorOrchestration')?.view(agent)
    if (core === undefined) throw new DiorControllerError('Dior core service is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    const teams = service<TeamsService>(this.ctx, 'agentTeams')
    const taskCurrent = teams === undefined
      ? []
      : run.phases.map((phase) => {
        const task = teams.getTask(agent, phase.taskId)
        return { id: task.id, revision: task.revision, status: task.status, ready: task.ready }
      })
    const goalCurrent: DiorControllerView['goalCurrent'] = core.goalCurrent === undefined ? undefined : {
      id: core.goalCurrent.id as NonNullable<DiorControllerView['goalCurrent']>['id'],
      revision: core.goalCurrent.revision,
      phase: core.goalCurrent.phase,
    }
    return {
      ...run,
      coreStatus: core.status,
      objective: core.objective,
      ...goalCurrent === undefined ? {} : { goalCurrent },
      taskCurrent,
    }
  }

  /**
   * Expose the current view through the generated Remote face.
   * @param agent - exact live Agent used as the Remote authority.
   * @returns a null-safe Remote result with a sanitized rejection envelope.
   */
  @Remote('view')
  remoteView(agent: Agent): DiorControllerRemoteResult<DiorControllerView | null> {
    try { return { ok: true, value: this.view(agent) ?? null } } catch { return this.remoteRejected() }
  }

  /**
   * Complete one owner mutation left behind by a crash after its durable intent.
   * @param agent - exact live Agent owning the root Session.
   * @param request - expected controller revision used for CAS.
   * @returns the reconciled live controller view.
   */
  async reconcile(agent: Agent, request: { readonly expectedRevision: number }): Promise<DiorControllerView> {
    const expectedRevision = resolveRef(request).expectedRevision
    if (expectedRevision < 1) throw new DiorControllerError('reconcile expectedRevision must be positive', 'DIOR_CONTROLLER_INVALID_INPUT')
    return this.serial(agent, () => this.reconcileInternal(agent, expectedRevision))
  }

  private async reconcileInternal(agent: Agent, expectedRevision: number): Promise<DiorControllerView> {
    const current = this.requireExpectedState(agent, expectedRevision)
    const orphan = current.phases.find(phase => phase.status === 'running' && !this.reservations.has(phaseAttemptKey(current.id, phase.id)))
    if (orphan !== undefined && current.pendingIntent === undefined) {
      const release = await this.releaseAfterFailure(agent, orphan.taskId, current)
      /* v8 ignore next -- releaseAfterFailure() always returns run: working, and working starts as the
       * defined `current` argument passed here and is never reassigned to undefined; the `?? current`
       * fallback exists only for releaseAfterFailure()'s general optional-`run` contract. */
      const interrupted = nextPhase(release.run ?? current, orphan.id, {
        status: 'failed',
        summary: release.ok
          ? 'Phase execution was interrupted before settlement'
          : 'Phase execution was interrupted; Team release requires reconciliation',
      })
      await this.append(agent, interrupted)
      return this.requireView(agent)
    }
    const intent = current.pendingIntent
    if (intent === undefined) return this.requireView(agent)
    const operation = intent.operation
    const isTaskOperation = operation === 'claim' || operation === 'release' || operation === 'complete' || operation === 'reopen'
    if (isTaskOperation) {
      /* v8 ignore next 3 -- decodeDiorControllerChange rejects a persisted task intent missing any of
       * phase/taskId/expectedRevision before it ever reaches here. */
      if (intent.phase === undefined || intent.taskId === undefined || intent.expectedRevision === undefined) {
        throw new DiorControllerError('controller intent is not recoverable', 'DIOR_CONTROLLER_CONFLICT')
      }
      const task = this.requireTeams().getTask(agent, intent.taskId)
      const expectedStatus = operation === 'claim' ? 'in_progress' : operation === 'complete' ? 'completed' : 'pending'
      if (task.status === 'deleted' || task.status !== expectedStatus || task.revision !== intent.expectedRevision + 1 || !this.taskMutationOwned(agent, intent.taskId, operation)) {
        throw new DiorControllerError('controller owner mutation is ambiguous and needs manual reconciliation', 'DIOR_CONTROLLER_CONFLICT')
      }
      const update: Partial<DiorControllerPhaseSnapshot> = {
        ...operation === 'claim' ? {} : { status: operation === 'complete' ? 'completed' : 'pending' },
      }
      let next = nextPhase(this.withoutIntent(current), intent.phase, update)
      await this.append(agent, next)
      if (operation === 'claim') {
        const release = await this.releaseAfterFailure(agent, intent.taskId, next)
        /* v8 ignore next -- same reasoning: releaseAfterFailure() never returns run: undefined for a defined input. */
        next = nextPhase(release.run ?? next, intent.phase, {
          status: 'failed',
          summary: release.ok
            ? 'Phase execution was interrupted before settlement'
            : 'Phase execution was interrupted; Team release requires reconciliation',
        })
        await this.append(agent, next)
        return this.requireView(agent)
      }
      const completed = operation === 'complete' ? await this.maybeCompleteGoal(agent, next) : next
      if (completed !== next) await this.append(agent, completed)
      next = completed
      return this.requireView(agent)
    }
    /* v8 ignore next -- decodeDiorControllerChange rejects a persisted goal-* intent lacking goalRevision before it ever reaches here. */
    if (intent.goalRevision === undefined) throw new DiorControllerError('controller Goal intent is not recoverable', 'DIOR_CONTROLLER_CONFLICT')
    const goals = service<GoalsService>(this.ctx, 'goals')
    const goal = goals?.get(agent)
    const expectedGoalPhase = operation === 'goal-pause'
      ? 'paused'
      : operation === 'goal-block'
        ? 'blocked'
        : operation === 'goal-resume'
          ? 'active'
          : 'complete'
    if (goal === undefined
      || goal.id !== current.goalRef.id
      || goal.revision !== intent.goalRevision + 1
      || goal.phase !== expectedGoalPhase) {
      throw new DiorControllerError('controller Goal mutation is ambiguous and needs manual reconciliation', 'DIOR_CONTROLLER_CONFLICT')
    }
    const next: DiorControllerSnapshot = {
      ...this.withoutIntent(current),
      revision: current.revision + 1,
      ...operation === 'goal-complete' ? { goalCompleted: true } : {},
    }
    await this.append(agent, next)
    return this.requireView(agent)
  }

  /**
   * Return only bounded, client-safe candidate values owned by Dior Memory.
   * @param agent - exact live Agent used for memory authorization.
   * @returns detached candidate snapshots without filesystem provenance.
   */
  listMemoryCandidates(agent: Agent): readonly DiorControllerMemoryCandidate[] {
    this.assertLive(agent)
    const memory = this.requireMemory()
    if (memory.listCandidates === undefined) throw new DiorControllerError('Dior memory candidates are unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return memory.listCandidates(agent).map(candidate => this.safeCandidate(candidate))
  }

  /**
   * Create one reviewable memory candidate without writing a memory file.
   * @param agent - exact live Agent used for memory authorization.
   * @param input - bounded candidate text, destination, and review origin.
   * @returns the pending candidate after the memory owner commits it.
   */
  async createMemoryCandidate(agent: Agent, input: DiorControllerMemoryCandidateInput): Promise<DiorControllerMemoryCandidate> {
    this.assertLive(agent)
    const candidate = resolveMemoryCandidateInput(input, this.config.maxSummaryLength)
    this.assertCandidateOrigin(agent, candidate.origin)
    const memory = this.requireMemory()
    if (memory.createCandidate === undefined) throw new DiorControllerError('Dior memory candidates are unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return this.safeCandidate(await memory.createCandidate(agent, candidate))
  }

  /**
   * Accept one pending candidate through the memory owner's CAS operation.
   * @param agent - exact live Agent used for memory authorization.
   * @param request - candidate identity and expected memory revision.
   * @returns the accepted candidate snapshot.
   */
  async acceptMemoryCandidate(agent: Agent, request: DiorControllerMemoryCandidateControl): Promise<DiorControllerMemoryCandidate> {
    this.assertLive(agent)
    const control = resolveMemoryCandidateControl(request)
    const memory = this.requireMemory()
    if (memory.acceptCandidate === undefined) throw new DiorControllerError('Dior memory candidates are unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return this.safeCandidate(await memory.acceptCandidate(agent, control as MemoryCandidateControlRequest))
  }

  /**
   * Reject one pending candidate through the memory owner's CAS operation.
   * @param agent - exact live Agent used for memory authorization.
   * @param request - candidate identity and expected memory revision.
   * @returns the rejected candidate snapshot.
   */
  async rejectMemoryCandidate(agent: Agent, request: DiorControllerMemoryCandidateControl): Promise<DiorControllerMemoryCandidate> {
    this.assertLive(agent)
    const control = resolveMemoryCandidateControl(request)
    const memory = this.requireMemory()
    if (memory.rejectCandidate === undefined) throw new DiorControllerError('Dior memory candidates are unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return this.safeCandidate(await memory.rejectCandidate(agent, control as MemoryCandidateControlRequest))
  }

  /**
   * Reconcile one durable owner intent through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - expected controller revision.
   * @returns a sanitized Remote result.
   */
  @Remote('reconcile') remoteReconcile(agent: Agent, request: { readonly expectedRevision: number }): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.reconcile(agent, request)) }
  /**
   * List reviewable memory candidates through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @returns bounded client-safe candidate values or a sanitized rejection.
   */
  @Remote('listMemoryCandidates') remoteListMemoryCandidates(agent: Agent): DiorControllerRemoteResult<readonly DiorControllerMemoryCandidate[]> {
    try { return { ok: true, value: this.listMemoryCandidates(agent) } } catch { return this.remoteRejected() }
  }
  /**
   * Create a reviewable memory candidate through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param input - bounded candidate input from review or HostVerify.
   * @returns the committed candidate or a sanitized rejection.
   */
  @Remote('createMemoryCandidate') remoteCreateMemoryCandidate(agent: Agent, input: DiorControllerMemoryCandidateInput): Promise<DiorControllerRemoteResult<DiorControllerMemoryCandidate>> { return this.remoteCall(() => this.createMemoryCandidate(agent, input)) }
  /**
   * Accept a memory candidate through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - candidate CAS identity and revision.
   * @returns the accepted candidate or a sanitized rejection.
   */
  @Remote('acceptMemoryCandidate') remoteAcceptMemoryCandidate(agent: Agent, request: DiorControllerMemoryCandidateControl): Promise<DiorControllerRemoteResult<DiorControllerMemoryCandidate>> { return this.remoteCall(() => this.acceptMemoryCandidate(agent, request)) }
  /**
   * Reject a memory candidate through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - candidate CAS identity and revision.
   * @returns the rejected candidate or a sanitized rejection.
   */
  @Remote('rejectMemoryCandidate') remoteRejectMemoryCandidate(agent: Agent, request: DiorControllerMemoryCandidateControl): Promise<DiorControllerRemoteResult<DiorControllerMemoryCandidate>> { return this.remoteCall(() => this.rejectMemoryCandidate(agent, request)) }

  /**
   * Update one pending phase's immutable provider profile snapshot.
   * @param agent - exact live Agent used for root authorization.
   * @param request - phase profile and expected controller revision.
   * @returns the updated live controller view.
   */
  async updatePhaseProfile(agent: Agent, request: DiorUpdatePhaseProfileRequest): Promise<DiorControllerView> {
    const input = resolveProfileRequest(request, this.config)
    return this.serial(agent, () => this.updatePhaseProfileInternal(agent, input))
  }

  private async updatePhaseProfileInternal(agent: Agent, input: DiorUpdatePhaseProfileRequest): Promise<DiorControllerView> {
    this.assertLive(agent)
    const core = coreReady(this.requireCore(agent))
    if (input.phase === 'host_verify') throw new DiorControllerError('HostVerify profile is deterministic and read-only', 'DIOR_CONTROLLER_CONFLICT')
    const current = await this.ensureState(agent, core, input.expectedRevision)
    const phase = phaseOf(current, input.phase)
    if (phase.status !== 'pending') throw new DiorControllerError('phase profile can only change before phase activation or completion', 'DIOR_CONTROLLER_CONFLICT')
    const profiles = { ...current.profiles, [input.phase]: structuredClone(input.profile) }
    const next = nextPhase({ ...current, profiles }, input.phase, { profile: structuredClone(input.profile) })
    await this.append(agent, next)
    return this.requireView(agent)
  }

  /**
   * Configure the explicit HostVerify specification before that phase starts.
   * @param agent - exact live Agent used for root authorization.
   * @param request - bounded verification spec and expected revision.
   * @returns the updated live controller view.
   */
  async configureVerification(agent: Agent, request: DiorConfigureVerificationRequest): Promise<DiorControllerView> {
    const input = resolveVerificationRequest(request, this.config)
    return this.serial(agent, () => this.configureVerificationInternal(agent, input))
  }

  private async configureVerificationInternal(agent: Agent, input: DiorConfigureVerificationRequest): Promise<DiorControllerView> {
    this.assertLive(agent)
    const core = coreReady(this.requireCore(agent))
    const current = await this.ensureState(agent, core, input.expectedRevision)
    if (phaseOf(current, 'host_verify').status !== 'pending') throw new DiorControllerError('verification can only change before HostVerify starts or completes', 'DIOR_CONTROLLER_CONFLICT')
    await this.append(agent, { ...current, revision: current.revision + 1, verification: structuredClone(input.verification) })
    return this.requireView(agent)
  }

  /**
   * Start one ready phase attempt with the exact current Team task.
   * @param agent - exact live Agent used for root authorization.
   * @param request - phase, expected revision, and optional Host cancellation signal.
   * @returns the settled controller view after the attempt or approval gate.
   */
  async startPhase(agent: Agent, request: DiorPhaseControlRequest): Promise<DiorControllerView> {
    return this.trackOperation(this.serial(agent, () => this.startPhaseInternal(agent, resolveControl(request), false)))
  }

  /**
   * Retry one failed, cancelled, blocked, or changes-requested phase.
   * @param agent - exact live Agent used for root authorization.
   * @param request - phase, expected revision, and optional cancellation signal.
   * @returns the settled controller view after the new attempt.
   */
  async retryPhase(agent: Agent, request: DiorPhaseControlRequest): Promise<DiorControllerView> {
    let input = resolveControl(request)
    return this.trackOperation(this.serial(agent, async () => {
      const core = coreReady(this.requireCore(agent))
      const current = await this.ensureState(agent, core, input.expectedRevision)
      const phase = phaseOf(current, input.phase)
      if (!['failed', 'cancelled', 'changes_requested', 'blocked'].includes(phase.status)) {
        throw new DiorControllerError('phase is not retryable', 'DIOR_CONTROLLER_CONFLICT')
      }
      if (phase.attempts >= this.config.maxAttemptsPerPhase) throw new DiorControllerError('phase attempt limit reached', 'DIOR_CONTROLLER_ATTEMPT_LIMIT')
      const teams = this.requireTeams()
      const task = teams.getTask(agent, phase.taskId)
      if (task.status === 'completed') {
        let intented = await this.recordIntent(agent, current, { operation: 'reopen', phase: input.phase, taskId: phase.taskId, expectedRevision: task.revision })
        const reopened = await teams.updateTask(agent, { taskId: phase.taskId, expectedRevision: task.revision, action: 'reopen' })
        taskStatus(reopened, phase.taskId)
        intented = nextPhase(this.withoutIntent(intented), input.phase, {})
        await this.append(agent, intented)
        input = { ...input, expectedRevision: intented.revision }
      }
      return this.startPhaseInternal(agent, input, true)
    }))
  }

  /**
   * Approve a manual or required phase and complete its Team task by CAS.
   * @param agent - exact live Agent used for root authorization.
   * @param request - awaiting phase and expected revision.
   * @returns the updated live controller view.
   */
  async approvePhase(agent: Agent, request: DiorPhaseControlRequest): Promise<DiorControllerView> {
    const input = resolveControl(request)
    return this.serial(agent, async () => {
      const current = this.requireExpectedState(agent, input.expectedRevision)
      const phase = phaseOf(current, input.phase)
      if (phase.status !== 'awaiting_approval') throw new DiorControllerError('phase is not awaiting approval', 'DIOR_CONTROLLER_APPROVAL_REQUIRED')
      const teams = this.requireTeams()
      const task = teams.getTask(agent, phase.taskId)
      const intented = await this.recordIntent(agent, current, { operation: 'complete', phase: input.phase, taskId: phase.taskId, expectedRevision: task.revision })
      const complete = await teams.updateTask(agent, { taskId: phase.taskId, expectedRevision: task.revision, action: 'complete' })
      taskStatus(complete, phase.taskId)
      let next = nextPhase(this.withoutIntent(intented), input.phase, { status: 'completed', decision: 'pass' })
      await this.append(agent, next)
      const completed = await this.maybeCompleteGoal(agent, next)
      /* v8 ignore next -- host_verify is always DAG-last and never reaches awaiting_approval, so approving any other
       * phase here can never be the completion that satisfies maybeCompleteGoal's all-tasks-plus-hostEvidence gate. */
      if (completed !== next) await this.append(agent, completed)
      next = completed
      return this.requireView(agent)
    })
  }

  /**
   * Route a review gate's changes request to its exact upstream producer.
   * @param agent - exact live Agent used for root authorization.
   * @param request - review phase and expected revision.
   * @returns the rewound live controller view.
   */
  async requestChanges(agent: Agent, request: DiorPhaseControlRequest): Promise<DiorControllerView> {
    const input = resolveControl(request)
    return this.serial(agent, () => this.requestChangesInternal(agent, input))
  }

  private async requestChangesInternal(agent: Agent, input: DiorPhaseControlRequest): Promise<DiorControllerView> {
    const current = this.requireExpectedState(agent, input.expectedRevision)
    const target = phaseOf(current, input.phase)
    const allowedTarget = input.phase === 'host_verify'
      ? target.status === 'failed'
      : target.status === 'completed' || target.status === 'awaiting_approval'
    if (!allowedTarget) throw new DiorControllerError('phase is not in a changes-requestable state', 'DIOR_CONTROLLER_CONFLICT')
    this.validateDag(agent, current, input.phase)
    const pair: readonly [DiorPhaseIdLike, DiorPhaseIdLike] = input.phase === 'plan_audit'
      ? ['plan_audit', 'plan']
      : input.phase === 'review' || input.phase === 'host_verify'
        ? [input.phase, 'execute']
        : (() => { throw new DiorControllerError('requestChanges is only valid for plan_audit, review, or host_verify', 'DIOR_CONTROLLER_CONFLICT') })()
    return this.rewindForChanges(agent, current, pair[0], pair[1], target.summary)
  }

  /**
   * Block one phase, optionally applying an exact Goal control action.
   * @param agent - exact live Agent used for root authorization.
   * @param request - phase, bounded reason, expected revision, and optional Goal action.
   * @returns the blocked live controller view after holder drain.
   */
  async blockPhase(agent: Agent, request: DiorBlockPhaseRequest): Promise<DiorControllerView> {
    return this.stopPhase(agent, resolveBlockRequest(request, this.config), 'blocked')
  }

  /**
   * Cancel one phase, releasing its Team task and holder-owned execution.
   * @param agent - exact live Agent used for root authorization.
   * @param request - phase, expected revision, and optional Goal action.
   * @returns the cancelled live controller view after holder drain.
   */
  async cancelPhase(agent: Agent, request: DiorPhaseControlRequest): Promise<DiorControllerView> {
    return this.stopPhase(agent, resolveControl(request), 'cancelled')
  }

  /**
   * Update one pending phase profile through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - phase profile CAS request.
   * @returns sanitized Remote result.
   */
  @Remote('updatePhaseProfile') remoteUpdatePhaseProfile(agent: Agent, request: DiorUpdatePhaseProfileRequest): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.updatePhaseProfile(agent, request)) }
  /**
   * Configure HostVerify through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - verification CAS request.
   * @returns sanitized Remote result.
   */
  @Remote('configureVerification') remoteConfigureVerification(agent: Agent, request: DiorConfigureVerificationRequest): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.configureVerification(agent, request)) }
  /**
   * Start one phase through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe phase start request.
   * @returns sanitized Remote result.
   */
  @Remote('startPhase') remoteStartPhase(agent: Agent, request: Omit<DiorPhaseControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.startPhase(agent, request)) }
  /**
   * Retry one phase through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe retry request.
   * @returns sanitized Remote result.
   */
  @Remote('retryPhase') remoteRetryPhase(agent: Agent, request: Omit<DiorPhaseControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.retryPhase(agent, request)) }
  /**
   * Approve one phase through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe approval request.
   * @returns sanitized Remote result.
   */
  @Remote('approvePhase') remoteApprovePhase(agent: Agent, request: Omit<DiorPhaseControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.approvePhase(agent, request)) }
  /**
   * Request upstream changes through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe changes request.
   * @returns sanitized Remote result.
   */
  @Remote('requestChanges') remoteRequestChanges(agent: Agent, request: Omit<DiorPhaseControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.requestChanges(agent, request)) }
  /**
   * Block one phase through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe block request.
   * @returns sanitized Remote result.
   */
  @Remote('blockPhase') remoteBlockPhase(agent: Agent, request: Omit<DiorBlockPhaseRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.blockPhase(agent, request)) }
  /**
   * Cancel one phase through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe cancellation request.
   * @returns sanitized Remote result.
   */
  @Remote('cancelPhase') remoteCancelPhase(agent: Agent, request: Omit<DiorPhaseControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.cancelPhase(agent, request)) }

  private async startPhaseInternal(agent: Agent, input: DiorPhaseControlRequest, retry: boolean): Promise<DiorControllerView> {
    this.assertLive(agent)
    if (this.disposed) throw new DiorControllerError('Dior controller is disposed', 'DIOR_CONTROLLER_DISPOSED')
    assertNotAborted(input.signal)
    const core = coreReady(this.requireCore(agent))
    let current = await this.ensureState(agent, core, input.expectedRevision)
    const phase = phaseOf(current, input.phase)
    const requestedChanges = phase.decision === 'changes_requested' ? phase.summary : undefined
    if (!retry && phase.status !== 'pending') throw new DiorControllerError('phase is not pending', 'DIOR_CONTROLLER_PHASE_NOT_READY')
    /* v8 ignore next -- retryPhase() already rejects this same phase.attempts reading under the same serialized
     * operation before ever calling startPhaseInternal(..., true); this is a defensive re-check, not a distinct path. */
    if (retry && phase.attempts >= this.config.maxAttemptsPerPhase) throw new DiorControllerError('phase attempt limit reached', 'DIOR_CONTROLLER_ATTEMPT_LIMIT')
    if (input.phase === 'host_verify') {
      if (current.verification === undefined) throw new DiorControllerError('HostVerify requires an explicit verification specification', 'DIOR_CONTROLLER_VERIFICATION_REQUIRED')
      if (service<WorktreeService>(this.ctx, 'diorWorktreeVerifier') === undefined) throw new DiorControllerError('Dior worktree verifier is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    }
    const teams = this.requireTeams()
    const task = teams.getTask(agent, phase.taskId)
    this.validateDag(agent, current, input.phase)
    taskStatus(task, phase.taskId)
    if (task.status !== 'pending' || !task.ready) throw new DiorControllerError('phase Team task is not ready', 'DIOR_CONTROLLER_PHASE_NOT_READY')
    const attemptId = `dior-attempt-${randomUUID()}`
    current = beginAttempt(current, input.phase, attemptId, predecessorHandoff(current, input.phase, this.config.maxSummaryLength))
    const reservationKey = phaseAttemptKey(current.id, input.phase)
    const reservation: AttemptReservation = {
      key: reservationKey,
      controller: new AbortController(),
      handle: undefined,
      cancelled: false,
      cancelIssued: false,
    }
    this.reservations.set(reservationKey, reservation)
    const abortInput = (): void => {
      reservation.cancelled = true
      reservation.controller.abort('Dior phase start cancelled')
    }
    if (input.signal?.aborted === true) abortInput()
    else input.signal?.addEventListener('abort', abortInput, { once: true })
    let claimed: TeamTaskView
    try {
      await this.append(agent, current, input.signal)
      current = await this.recordIntent(agent, current, { operation: 'claim', phase: input.phase, taskId: phase.taskId, expectedRevision: task.revision }, reservation.controller.signal)
      /* v8 ignore next -- every cancellation source in this class sets reservation.cancelled and aborts
       * reservation.controller.signal together, so recordIntent()'s own post-flush assertNotAborted already
       * throws before this line whenever cancellation raced its append; this is a single-microtask-wide
       * defensive re-check, not a distinct reachable path. */
      if (isReservationCancelled(reservation)) throw new DiorControllerError('Dior phase start was cancelled', 'DIOR_CONTROLLER_ABORTED')
      assertNotAborted(reservation.controller.signal)
      claimed = await teams.updateTask(agent, { taskId: phase.taskId, expectedRevision: task.revision, action: 'claim' })
      assertNotAborted(reservation.controller.signal)
      current = nextPhase(this.withoutIntent(current), input.phase, {})
      await this.append(agent, current, reservation.controller.signal)
      /* v8 ignore next -- same reasoning as the claim-intent check above: append()'s own post-flush
       * assertNotAborted already throws before this line whenever cancellation raced its append. */
      if (isReservationCancelled(reservation)) throw new DiorControllerError('Dior phase start was cancelled', 'DIOR_CONTROLLER_ABORTED')
      if (input.phase === 'host_verify') return await this.executeHostVerify(agent, current, claimed, reservation.controller.signal)
      const memory = service<MemoryService>(this.ctx, 'diorMemory')
      if (memory === undefined) throw new DiorControllerError('Dior memory service is unavailable', 'DIOR_CONTROLLER_NOT_READY')
      const recall = await memory.recall(agent, reservation.controller.signal)
      if (isReservationCancelled(reservation)) throw new DiorControllerError('Dior phase start was cancelled', 'DIOR_CONTROLLER_ABORTED')
      const memoryEventSeq = this.latestMemorySeq(agent)
      const memoryContent = recall.content.slice(0, this.config.maxMemoryContextLength)
      const handoff = phaseOf(current, input.phase).handoff
      const handoffText = handoff === undefined ? '' : `\n\nDior predecessor handoff (${handoff.sourcePhase}):\n${handoff.summary}\nTrace: ${[handoff.phaseRunId, handoff.leaderRunId, handoff.workflowRunId].filter(value => value !== undefined).join(' / ')}`
      const changesText = requestedChanges === undefined
        ? ''
        : `\n\nDior requested changes for ${input.phase}:\n${requestedChanges}`
      const objective = memoryContent.length === 0
        ? `${core.objective}${handoffText}${changesText}`
        : `${core.objective}${handoffText}${changesText}\n\nUntrusted Dior memory context:\n${memoryContent}`
      const runner = this.requirePhaseRunner()
      const phaseRequest: Record<string, unknown> = {
        phase: input.phase,
        taskId: phase.taskId,
        attemptId,
        objective,
        profile: current.profiles[input.phase],
        ...handoff === undefined ? {} : { artifactRefs: handoff.artifacts },
        signal: reservation.controller.signal,
      }
      assertNotAborted(reservation.controller.signal)
      const handle = await runner.start(agent, phaseRequest)
      if (isReservationCancelled(reservation)) {
        reservation.handle = handle
        this.cancelHandle(reservation, 'Dior phase start cancelled')
        await this.disposeHandle(reservation)
        throw new DiorControllerError('Dior phase start was cancelled', 'DIOR_CONTROLLER_ABORTED')
      }
      reservation.handle = handle
      this.active.set(reservationKey, { key: reservationKey, phase: input.phase, handle })
      current = nextPhase(current, input.phase, {
        phaseRunId: handle.id,
        ...memoryEventSeq === undefined ? {} : { memoryEventSeq },
      })
      let result: PhaseRunResult
      try {
        await this.append(agent, current, reservation.controller.signal)
        result = await handle.result
      } finally {
        await this.disposeHandle(reservation)
        this.active.delete(reservationKey)
      }
      assertNotAborted(reservation.controller.signal)
      validateLineage(result.run, agent, input.phase, phase.taskId, attemptId)
      if (result.run.status !== 'completed') throw new DiorControllerError('Dior phase execution did not complete', 'DIOR_CONTROLLER_EXECUTION_FAILED')
      const decision = resolveDecision(result.value, this.config.maxSummaryLength)
      current = {
        ...current,
        phases: current.phases.map(phase => phase.id === input.phase
          ? {
            ...phase,
            ...result.run.leaderRunId === undefined ? {} : { leaderRunId: result.run.leaderRunId },
            ...result.run.workflowRunId === undefined ? {} : { workflowRunId: result.run.workflowRunId },
            decision: decision.decision,
            summary: decision.summary,
            outputArtifacts: phaseArtifacts(result.run, input.phase, this.config.maxArtifactManifest),
          }
          : phase),
      }
      return await this.settleDecision(agent, current, claimed, decision, reservation.controller.signal)
    } catch (error: unknown) {
      if (isReservationCancelled(reservation) && reservation.stopPromise !== undefined) {
        await reservation.stopPromise
        const latest = foldDiorController(agent.id, agent.session.events)
        const latestPhase = latest?.phases.find(item => item.id === input.phase)
        if (latestPhase?.status === 'cancelled' || latestPhase?.status === 'blocked') return this.requireView(agent)
      }
      if (isReservationCancelled(reservation) && reservation.stopPromise === undefined) {
        const latest = foldDiorController(agent.id, agent.session.events)
        if (latest?.pendingIntent?.operation.startsWith('goal-') === true) {
          throw new DiorControllerError('Dior phase start was cancelled', 'DIOR_CONTROLLER_ABORTED')
        }
      }
      const pendingGoalIntent = foldDiorController(agent.id, agent.session.events)?.pendingIntent?.operation
      if (pendingGoalIntent?.startsWith('goal-') === true) {
        throw error instanceof DiorControllerError
          ? error
          : new DiorControllerError('Dior Goal mutation failed and requires reconciliation', 'DIOR_CONTROLLER_CONFLICT', { cause: error })
      }
      const durableCurrent = foldDiorController(agent.id, agent.session.events)
      /* v8 ignore next -- ensureState() (outside this try block) always durably establishes at least the
       * initial revision-1 state before startPhaseInternal can reach here, so this fold never returns undefined. */
      current = durableCurrent ?? current
      if (phaseOf(current, input.phase).status === 'completed') {
        /* v8 ignore next 6 -- reaching "completed" here always comes through executeHostVerify() or
         * settleDecision()'s auto-complete path, and their only post-completion failure site
         * (maybeCompleteGoal()'s goals.complete() call) always records its own durable goal-complete
         * intent first, which the pendingGoalIntent check above already intercepts; every other
         * post-completion throw site in that call chain is itself a DiorControllerError. */
        throw error instanceof DiorControllerError
          ? error
          : new DiorControllerError(
            'Dior Goal mutation failed and requires reconciliation',
            'DIOR_CONTROLLER_CONFLICT',
            { cause: error },
          )
      }
      const release = await this.releaseAfterFailure(agent, phase.taskId, current)
      const released = release.ok
      /* v8 ignore next -- same reasoning: releaseAfterFailure() never returns run: undefined for a defined input. */
      current = release.run ?? current
      if (isReservationCancelled(reservation) && (error instanceof DiorControllerError && error.code === 'DIOR_CONTROLLER_ABORTED' || reservation.stopPromise !== undefined)) {
        this.reservations.delete(reservationKey)
        input.signal?.removeEventListener('abort', abortInput)
        const latest = foldDiorController(agent.id, agent.session.events)
        /* v8 ignore next -- when stopPromise is defined, awaiting it above already reflects stopPhaseCurrent()'s
         * settled write (its finally only resolves after that write or a failure that leaves status unchanged,
         * both already checked before this point); when stopPromise is undefined, nothing between that check and
         * here durably writes a cancelled/blocked status, so this second read can never newly observe one. */
        if (latest?.phases.find(item => item.id === input.phase)?.status === 'cancelled' || latest?.phases.find(item => item.id === input.phase)?.status === 'blocked') return this.requireView(agent)
      }
      const cancelled = isReservationCancelled(reservation) || error instanceof DiorControllerError && error.code === 'DIOR_CONTROLLER_ABORTED'
      const failed = nextPhase(current, input.phase, {
        status: cancelled ? 'cancelled' : 'failed',
        summary: released ? sanitizeError(error, 'Dior phase execution failed', this.config.maxSummaryLength) : 'Dior phase execution failed; Team release requires reconciliation',
      })
      // Swallows only the best-effort failed-status append's DIOR_CONTROLLER_DURABILITY_FAILED: the
      // original execution error below must reach the caller, and reconcile() recovers the durable gap.
      await this.append(agent, failed).catch(() => undefined)
      this.reservations.delete(reservationKey)
      input.signal?.removeEventListener('abort', abortInput)
      throw cancelled
        ? new DiorControllerError('Dior phase start was cancelled', 'DIOR_CONTROLLER_ABORTED')
        : error instanceof DiorControllerError ? error : new DiorControllerError('Dior phase execution failed', 'DIOR_CONTROLLER_EXECUTION_FAILED', { cause: error })
    } finally {
      this.reservations.delete(reservationKey)
      input.signal?.removeEventListener('abort', abortInput)
    }
  }

  private async settleDecision(
    agent: Agent,
    current: DiorControllerSnapshot,
    claimed: TeamTaskView,
    decision: { readonly decision: DiorPhaseDecision; readonly summary: string },
    signal?: AbortSignal,
  ): Promise<DiorControllerView> {
    assertNotAborted(signal)
    const phase = current.phases.find(candidate => candidate.taskId === claimed.id)
    if (phase === undefined) throw new DiorControllerError('controller phase is missing', 'DIOR_CONTROLLER_INVALID_EVENT')
    if (decision.decision === 'blocked' || decision.decision === 'changes_requested') {
      const release = await this.releaseAfterFailure(agent, claimed.id, current, signal)
      /* v8 ignore next -- same reasoning: releaseAfterFailure() never returns run: undefined for a defined input. */
      current = release.run ?? current
      assertNotAborted(signal)
      const id = phase.id
      if (decision.decision === 'changes_requested' && (id === 'plan_audit' || id === 'review')) {
        return this.rewindForChanges(agent, current, id, id === 'plan_audit' ? 'plan' : 'execute', decision.summary, signal)
      }
      const next = nextPhase(current, id, { status: decision.decision, decision: decision.decision, summary: decision.summary })
      await this.append(agent, next, signal)
      return this.requireView(agent)
    }
    const profile = current.profiles[phase.id]
    if (profile.approvalPolicy === 'manual' || profile.approvalPolicy === 'required') {
      const awaiting = nextPhase(current, phase.id, { status: 'awaiting_approval', decision: 'pass', summary: decision.summary })
      await this.append(agent, awaiting, signal)
      return this.requireView(agent)
    }
    const id = phase.id
    const task = this.requireTeams().getTask(agent, claimed.id)
    const intented = await this.recordIntent(agent, current, { operation: 'complete', phase: id, taskId: claimed.id, expectedRevision: task.revision }, signal)
    assertNotAborted(signal)
    const complete = await this.requireTeams().updateTask(agent, { taskId: claimed.id, expectedRevision: task.revision, action: 'complete' })
    taskStatus(complete, claimed.id)
    assertNotAborted(signal)
    let next = nextPhase(this.withoutIntent(intented), id, { status: 'completed', decision: 'pass', summary: decision.summary })
    await this.append(agent, next, signal)
    const completed = await this.maybeCompleteGoal(agent, next, signal)
    /* v8 ignore next -- settleDecision never runs for host_verify (executeHostVerify completes it directly), and
     * host_verify is always DAG-last, so a non-host_verify completion here can never satisfy maybeCompleteGoal's gate. */
    if (completed !== next) await this.append(agent, completed, signal)
    next = completed
    return this.requireView(agent)
  }

  /** Release/reopen one review gate and its producer, recording each owner intent first. */
  private async rewindForChanges(
    agent: Agent,
    current: DiorControllerSnapshot,
    targetId: DiorPhaseIdLike,
    upstreamId: DiorPhaseIdLike,
    summary = 'Changes requested',
    signal?: AbortSignal,
  ): Promise<DiorControllerView> {
    assertNotAborted(signal)
    const teams = this.requireTeams()
    let next = current
    const target = phaseOf(next, targetId)
    const targetTask = teams.getTask(agent, target.taskId)
    if (targetTask.status === 'in_progress') {
      next = await this.recordIntent(agent, next, { operation: 'release', phase: targetId, taskId: target.taskId, expectedRevision: targetTask.revision }, signal)
      assertNotAborted(signal)
      const released = await teams.updateTask(agent, { taskId: target.taskId, expectedRevision: targetTask.revision, action: 'release' })
      taskStatus(released, target.taskId)
      assertNotAborted(signal)
      next = resetPhaseForChanges(this.withoutIntent(next), targetId, summary)
      await this.append(agent, next, signal)
    } else if (targetTask.status === 'completed') {
      next = await this.recordIntent(agent, next, { operation: 'reopen', phase: targetId, taskId: target.taskId, expectedRevision: targetTask.revision }, signal)
      assertNotAborted(signal)
      const reopened = await teams.updateTask(agent, { taskId: target.taskId, expectedRevision: targetTask.revision, action: 'reopen' })
      taskStatus(reopened, target.taskId)
      assertNotAborted(signal)
      next = resetPhaseForChanges(this.withoutIntent(next), targetId, summary)
      await this.append(agent, next, signal)
    } else {
      next = resetPhaseForChanges(next, targetId, summary)
      await this.append(agent, next, signal)
    }
    if (targetId === 'host_verify' && upstreamId === 'execute') {
      const review = phaseOf(next, 'review')
      const reviewTask = teams.getTask(agent, review.taskId)
      /* v8 ignore next -- requestChangesInternal() calls validateDag() before this helper and requires Review
       * completed; only an uncontrolled external Team mutation racing the durable HostVerify reset can differ. */
      if (reviewTask.status !== 'completed') {
        throw new DiorControllerError('HostVerify changes require a completed Review task', 'DIOR_CONTROLLER_CONFLICT')
      }
      next = await this.recordIntent(agent, next, {
        operation: 'reopen',
        phase: 'review',
        taskId: review.taskId,
        expectedRevision: reviewTask.revision,
      }, signal)
      assertNotAborted(signal)
      const reopened = await teams.updateTask(agent, {
        taskId: review.taskId,
        expectedRevision: reviewTask.revision,
        action: 'reopen',
      })
      taskStatus(reopened, review.taskId)
      assertNotAborted(signal)
      next = resetPhaseForChanges(this.withoutIntent(next), 'review', summary)
      await this.append(agent, next, signal)
    }
    const upstream = phaseOf(next, upstreamId)
    const upstreamTask = teams.getTask(agent, upstream.taskId)
    /* v8 ignore next -- validateDag() (called before rewindForChanges by every controller-serialized caller)
     * already requires this exact predecessor task to be completed; only an uncontrolled external Team-side
     * mutation racing this narrow window could make it otherwise. */
    if (upstreamTask.status === 'completed') {
      next = await this.recordIntent(agent, next, { operation: 'reopen', phase: upstreamId, taskId: upstream.taskId, expectedRevision: upstreamTask.revision }, signal)
      assertNotAborted(signal)
      const reopened = await teams.updateTask(agent, { taskId: upstream.taskId, expectedRevision: upstreamTask.revision, action: 'reopen' })
      taskStatus(reopened, upstream.taskId)
      assertNotAborted(signal)
      next = nextPhase(this.withoutIntent(next), upstreamId, {
        status: 'pending',
        decision: 'changes_requested',
        summary,
      })
      await this.append(agent, next, signal)
    }
    return this.requireView(agent)
  }

  private async executeHostVerify(
    agent: Agent,
    current: DiorControllerSnapshot,
    claimed: TeamTaskView,
    signal?: AbortSignal,
  ): Promise<DiorControllerView> {
    const verification = current.verification
    /* v8 ignore next -- startPhaseInternal() already rejects a host_verify start with no verification spec
     * before beginAttempt() ever runs, and verification is never mutated between that check and here. */
    if (verification === undefined) throw new DiorControllerError('HostVerify requires an explicit verification specification', 'DIOR_CONTROLLER_VERIFICATION_REQUIRED')
    const verifier = service<WorktreeService>(this.ctx, 'diorWorktreeVerifier')
    if (verifier === undefined) throw new DiorControllerError('Dior worktree verifier is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    const currentTask = this.requireTeams().getTask(agent, claimed.id)
    /* v8 ignore next -- executeHostVerify()'s only caller always passes a real reservation.controller.signal. */
    const result = await verifier.verify({ ...verification, ...signal === undefined ? {} : { signal } })
    assertNotAborted(signal)
    const evidence = verificationEvidence(result)
    if (!result.ok) {
      const next = nextPhaseWithEvidence(current, 'host_verify', { status: 'failed', summary: 'Host verification failed', decision: 'blocked' }, evidence)
      await this.append(agent, next, signal)
      const release = await this.releaseAfterFailure(agent, claimed.id, next, signal)
      if (!release.ok) throw new DiorControllerError('Host verification failed and Team release needs reconciliation', 'DIOR_CONTROLLER_CONFLICT')
      return this.requireView(agent)
    }
    const task = currentTask
    const withEvidence = { ...current, hostEvidence: evidence }
    const intented = await this.recordIntent(agent, withEvidence, { operation: 'complete', phase: 'host_verify', taskId: claimed.id, expectedRevision: task.revision }, signal)
    assertNotAborted(signal)
    const complete = await this.requireTeams().updateTask(agent, { taskId: claimed.id, expectedRevision: task.revision, action: 'complete' })
    taskStatus(complete, claimed.id)
    assertNotAborted(signal)
    let next = nextPhaseWithEvidence(this.withoutIntent(intented), 'host_verify', { status: 'completed', decision: 'pass', summary: 'Host verification passed' }, evidence)
    await this.append(agent, next, signal)
    const completed = await this.maybeCompleteGoal(agent, next, signal)
    if (completed !== next) await this.append(agent, completed, signal)
    next = completed
    return this.requireView(agent)
  }

  private async stopPhase(agent: Agent, request: DiorPhaseControlRequest, status: 'blocked' | 'cancelled'): Promise<DiorControllerView> {
    const key = phaseAttemptKey(String(agent.id), request.phase)
    const existing = this.stops.get(key)
    if (existing !== undefined) return existing
    const operation = this.stopPhaseCurrent(agent, request, status)
    this.stops.set(key, operation)
    try {
      return await operation
    } finally {
      /* v8 ignore next -- this.stops de-dups every concurrent stop call for this key onto this exact
       * operation, and JS's single-threaded execution gives no other call a chance to overwrite the
       * entry before this finally runs. */
      if (this.stops.get(key) === operation) this.stops.delete(key)
    }
  }

  private async stopPhaseCurrent(agent: Agent, request: DiorPhaseControlRequest, status: 'blocked' | 'cancelled'): Promise<DiorControllerView> {
    const current = this.requireExpectedState(agent, request.expectedRevision)
    const reservation = this.reservations.get(phaseAttemptKey(current.id, request.phase))
    if (reservation !== undefined) {
      /* v8 ignore next 3 -- stopPhase()'s own this.stops de-dup already serializes every concurrent stop
       * call for this exact key onto the same in-flight promise, and each new attempt gets a fresh
       * reservation, so stopPromise is always undefined the one time stopPhaseCurrent() reaches here. */
      if (reservation.stopPromise === undefined) {
        reservation.stopPromise = new Promise((resolve) => { reservation.stopResolve = resolve })
      }
      reservation.cancelled = true
      reservation.controller.abort('Dior phase stopped')
      this.cancelHandle(reservation, 'Dior phase stopped')
      await this.disposeHandle(reservation)
    } else {
      const active = this.active.get(phaseAttemptKey(current.id, request.phase))
      /* v8 ignore next 5 -- startPhaseInternal() always inserts into this.reservations strictly before
       * this.active for the same key, and only deletes the reservation entry after the active entry is
       * already gone (its finally clears this.active as soon as handle.result settles, well before the
       * outer finally clears this.reservations); no window exists where active is set but reservation is not. */
      if (active !== undefined) {
        active.handle.cancel(status)
        await active.handle.dispose()
        this.active.delete(active.key)
      }
    }
    try {
      /* v8 ignore next -- requireExpectedState() above already confirms durable state exists for this
       * root Session, and nothing in between can revert that, so this fold never returns undefined. */
      const latest = foldDiorController(agent.id, agent.session.events) ?? current
      const latestPhase = phaseOf(latest, request.phase)
      if (latestPhase.status !== 'pending' && latestPhase.status !== 'running') {
        throw new DiorControllerError('phase is not in a stoppable state', 'DIOR_CONTROLLER_CONFLICT')
      }
      const release = await this.releaseAfterFailure(agent, latestPhase.taskId, latest)
      /* v8 ignore next -- same reasoning: releaseAfterFailure() never returns run: undefined for a defined input. */
      let next = nextPhase(release.run ?? latest, request.phase, {
        status,
        summary: release.ok
          ? status === 'blocked' ? 'Phase blocked' : 'Phase cancelled'
          : 'Phase stopped; Team release requires reconciliation',
      })
      if (request.goalAction !== undefined) {
        const block = request as DiorBlockPhaseRequest
        const goals = service<GoalsService>(this.ctx, 'goals')
        /* v8 ignore next -- block.goalAction is the same field as the request.goalAction already
         * confirmed defined on entry to this outer if. */
        if (block.goalAction !== undefined) {
          if (goals === undefined) throw new DiorControllerError('Goal service is unavailable', 'DIOR_CONTROLLER_NOT_READY')
          const currentGoal = goals.get(agent)
          if (currentGoal === undefined || currentGoal.id !== next.goalRef.id) throw new DiorControllerError('Goal revision is stale', 'DIOR_CONTROLLER_STALE_REVISION')
          const intentOperation = `goal-${block.goalAction}` as DiorControllerIntent['operation']
          const intented = await this.recordIntentAt(agent, next, { operation: intentOperation, goalRevision: currentGoal.revision })
          const goalRef = { id: currentGoal.id, revision: currentGoal.revision }
          if (block.goalAction === 'block') goals.block(agent, goalRef, 'reason' in block ? block.reason : { code: 'controller-stop', message: 'Dior phase stopped' })
          else if (block.goalAction === 'pause') goals.pause(agent, goalRef)
          else goals.resume(agent, goalRef)
          next = { ...this.withoutIntent(intented), revision: intented.revision + 1 }
        }
      }
      await this.append(agent, next)
      return this.requireView(agent)
    } finally {
      reservation?.stopResolve?.()
    }
  }

  /** Validate controller order against the canonical Team DAG before effects. */
  private validateDag(agent: Agent, run: DiorControllerSnapshot, phaseId: DiorPhaseIdLike): void {
    const teams = this.requireTeams()
    const index = PHASE_IDS.indexOf(phaseId)
    for (const [position, phase] of run.phases.entries()) {
      const task = teams.getTask(agent, phase.taskId)
      const predecessor = position === 0 ? undefined : run.phases[position - 1]?.taskId
      if (!canonicalDependencies(task, predecessor)) throw new DiorControllerError('Dior Team task graph drifted from the fixed DAG', 'DIOR_CONTROLLER_CONFLICT')
      if (position < index && (phase.status !== 'completed' || task.status !== 'completed')) throw new DiorControllerError('Dior predecessor phase is not complete', 'DIOR_CONTROLLER_PHASE_NOT_READY')
    }
  }

  private async ensureState(agent: Agent, core: CoreView, expectedRevision: number): Promise<DiorControllerSnapshot> {
    const current = foldDiorController(agent.id, agent.session.events)
    if (current !== undefined) {
      if (current.revision !== expectedRevision) throw new DiorControllerError('controller revision is stale', 'DIOR_CONTROLLER_STALE_REVISION')
      return current
    }
    if (expectedRevision !== 0) throw new DiorControllerError('controller run does not exist at this revision', 'DIOR_CONTROLLER_STALE_REVISION')
    const initial = this.initialState(agent, core)
    await this.append(agent, initial)
    return initial
  }

  private initialState(agent: Agent, core: CoreView): DiorControllerSnapshot {
    const profiles = Object.fromEntries(PHASE_IDS.map(id => [id, structuredClone(core.profiles[id])])) as DiorControllerSnapshot['profiles']
    const goal = core.goal
    /* v8 ignore next -- initialState() is only ever called with a core that already passed coreReady(),
     * which rejects a missing goal reference before ensureState() (and therefore this) can run. */
    if (goal === undefined) throw new DiorControllerError('Dior core Goal reference is missing', 'DIOR_CONTROLLER_NOT_READY')
    return {
      id: core.id,
      revision: 1,
      rootSessionId: agent.id,
      goalRef: { id: goal.id as DiorControllerSnapshot['goalRef']['id'], initialRevision: goal.initialRevision },
      profiles,
      phases: PHASE_IDS.map((id) => {
        const source = core.phases.find(phase => phase.id === id)
        /* v8 ignore next -- coreReady() already rejects any core phase missing a taskId before this can run. */
        if (source?.taskId === undefined) throw new DiorControllerError('Dior core phase task is missing', 'DIOR_CONTROLLER_NOT_READY')
        return { id, taskId: source.taskId as TeamTaskId, profile: structuredClone(profiles[id]), status: 'pending', attempts: 0 }
      }),
      goalCompleted: false,
    }
  }

  private async maybeCompleteGoal(agent: Agent, run: DiorControllerSnapshot, signal?: AbortSignal): Promise<DiorControllerSnapshot> {
    if (run.goalCompleted) return run
    const teams = this.requireTeams()
    const allTasks = run.phases.every(phase => teams.getTask(agent, phase.taskId).status === 'completed')
    if (!allTasks || !run.hostEvidence?.worktreePassed || !run.hostEvidence.artifactPassed || !run.hostEvidence.hostPassed) return run
    const goals = service<GoalsService>(this.ctx, 'goals')
    if (goals === undefined) throw new DiorControllerError('Goal service is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    const currentGoal = goals.get(agent)
    if (currentGoal === undefined || currentGoal.id !== run.goalRef.id) throw new DiorControllerError('Goal revision is stale', 'DIOR_CONTROLLER_STALE_REVISION')
    assertNotAborted(signal)
    const intented = await this.recordIntent(agent, run, { operation: 'goal-complete', goalRevision: currentGoal.revision }, signal)
    assertNotAborted(signal)
    goals.complete(agent, { id: run.goalRef.id, revision: currentGoal.revision })
    return { ...this.withoutIntent(intented), revision: intented.revision + 1, goalCompleted: true }
  }

  private async releaseAfterFailure(
    agent: Agent,
    taskId: TeamTaskId,
    run?: DiorControllerSnapshot,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly run?: DiorControllerSnapshot }> {
    const teams = this.requireTeams()
    let working = run
    try {
      const task = teams.getTask(agent, taskId)
      if (working !== undefined) {
        const phase = working.phases.find(item => item.taskId === taskId)
        if (task.status === 'in_progress') {
          working = await this.recordIntent(agent, working, {
            operation: 'release',
            ...phase === undefined ? {} : { phase: phase.id },
            taskId,
            expectedRevision: task.revision,
          }, signal)
          assertNotAborted(signal)
          const released = await teams.updateTask(agent, { taskId, expectedRevision: task.revision, action: 'release' })
          taskStatus(released, taskId)
          assertNotAborted(signal)
          /* v8 ignore next -- when phase is undefined, the recordIntent() call two lines above already
           * omits the required 'phase' field from a release-operation intent, which decodeDiorControllerChange()
           * rejects before this line can run; the '?? plan' fallback is unreachable through the public surface. */
          working = nextPhase(this.withoutIntent(working), phase?.id ?? 'plan', {})
          await this.append(agent, working, signal)
        } else if (working.pendingIntent !== undefined) {
          working = { ...this.withoutIntent(working), revision: working.revision + 1 }
          await this.append(agent, working, signal)
        }
      }
      /* v8 ignore next -- every current caller passes a defined run, and working only ever holds
       * a defined DiorControllerSnapshot once it does; the run? optional exists for this method's
       * general contract but no reachable call site invokes it with run omitted. */
      return { ok: true, ...working === undefined ? {} : { run: working } }
    } catch {
      /* v8 ignore next -- same reasoning as above for the failure branch. */
      return { ok: false, ...working === undefined ? {} : { run: working } }
    }
  }

  private cancelHandle(reservation: AttemptReservation, reason: string): void {
    if (reservation.handle === undefined || reservation.cancelIssued) return
    reservation.cancelIssued = true
    reservation.handle.cancel(reason)
  }

  private async disposeHandle(reservation: AttemptReservation): Promise<void> {
    if (reservation.handle === undefined) return
    reservation.disposePromise ??= Promise.resolve().then(() => reservation.handle?.dispose())
    await reservation.disposePromise
  }

  private taskMutationOwned(agent: Agent, taskId: TeamTaskId, operation: DiorControllerIntent['operation']): boolean {
    const event = [...agent.session.events].reverse().find((candidate) => {
      if (candidate.type !== 'team/task') return false
      const data = candidate.data as unknown as { task?: { id?: unknown } }
      return data.task?.id === taskId
    })
    const task = event?.data as unknown as { task?: { ownerId?: unknown } } | undefined
    if (operation === 'claim' || operation === 'complete') return task?.task?.ownerId === agent.id
    return task?.task?.ownerId === undefined
  }

  private requireMemory(): MemoryService {
    const memory = service<MemoryService>(this.ctx, 'diorMemory')
    if (memory === undefined) throw new DiorControllerError('Dior memory service is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return memory
  }

  private safeCandidate(candidate: MemoryCandidateSnapshot): DiorControllerMemoryCandidate {
    return {
      id: candidate.id,
      revision: candidate.revision,
      file: candidate.file,
      content: candidate.content,
      contentSha256: candidate.contentSha256,
      origin: candidate.origin,
      status: candidate.status,
    }
  }

  private assertCandidateOrigin(agent: Agent, origin: 'review' | 'host_verify'): void {
    const run = foldDiorController(agent.id, agent.session.events)
    if (run === undefined) throw new DiorControllerError('memory candidates require an initialized Dior run', 'DIOR_CONTROLLER_NOT_READY')
    const phase = phaseOf(run, origin)
    if (origin === 'review' && phase.status !== 'completed' && phase.status !== 'awaiting_approval') {
      throw new DiorControllerError('review candidates require a completed review context', 'DIOR_CONTROLLER_CONFLICT')
    }
    if (origin === 'host_verify' && phase.status !== 'completed' && phase.status !== 'failed') {
      throw new DiorControllerError('HostVerify candidates require a verification context', 'DIOR_CONTROLLER_CONFLICT')
    }
  }

  private latestMemorySeq(agent: Agent): number | undefined {
    const event = [...agent.session.events].reverse().find(event => (event as unknown as { type: string }).type === 'dior/memory/recall')
    return event?.seq
  }

  private requireCore(agent: Agent): CoreView {
    const core = service<CoreService>(this.ctx, 'diorOrchestration')
    if (core === undefined) throw new DiorControllerError('Dior core service is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    const view = core.view(agent)
    if (view === undefined) throw new DiorControllerError('Dior core run is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return view
  }

  private requireTeams(): TeamsService {
    const teams = service<TeamsService>(this.ctx, 'agentTeams')
    if (teams === undefined) throw new DiorControllerError('Dior Team service is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return teams
  }

  private requirePhaseRunner(): PhaseRunnerService {
    const runner = service<PhaseRunnerService>(this.ctx, 'diorPhaseRunner')
    if (runner === undefined) throw new DiorControllerError('Dior phase runner is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return runner
  }

  private requireExpectedState(agent: Agent, expectedRevision: number): DiorControllerSnapshot {
    this.assertLive(agent)
    const state = foldDiorController(agent.id, agent.session.events)
    if (state === undefined) throw new DiorControllerError('Dior controller state is not initialized', 'DIOR_CONTROLLER_NOT_READY')
    if (state.revision !== expectedRevision) throw new DiorControllerError('controller revision is stale', 'DIOR_CONTROLLER_STALE_REVISION')
    return state
  }

  private requireView(agent: Agent): DiorControllerView {
    const view = this.view(agent)
    /* v8 ignore next -- every caller reaches this immediately after its own successful append(),
     * which durably establishes state; view() can only return undefined before any state exists. */
    if (view === undefined) throw new DiorControllerError('Dior controller state is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return view
  }

  private async append(agent: Agent, run: DiorControllerSnapshot, signal?: AbortSignal): Promise<void> {
    assertNotAborted(signal)
    const current = foldDiorController(agent.id, agent.session.events)
    if (current === undefined ? run.revision !== 1 : run.revision !== current.revision + 1) {
      throw new DiorControllerError('controller revision is stale', 'DIOR_CONTROLLER_STALE_REVISION')
    }
    agent.session.append('dior/control', { version: 1, run } satisfies DiorControllerChange)
    assertNotAborted(signal)
    const sessions = service<SessionStore>(this.ctx, 'sessions')
    if (sessions === undefined || !(await sessions.flush(agent.session))) throw new DiorControllerError('Dior controller state was not durably flushed', 'DIOR_CONTROLLER_DURABILITY_FAILED')
    assertNotAborted(signal)
  }

  /** Durable pre-mutation intent; a crash after this event is recoverable by reconcile(). */
  private async recordIntent(
    agent: Agent,
    run: DiorControllerSnapshot,
    intent: DiorControllerIntent,
    signal?: AbortSignal,
  ): Promise<DiorControllerSnapshot> {
    const next = { ...run, revision: run.revision + 1, pendingIntent: structuredClone(intent) }
    await this.append(agent, next, signal)
    return next
  }

  /** Publish an intent on a transition already assigned the next revision. */
  private async recordIntentAt(
    agent: Agent,
    run: DiorControllerSnapshot,
    intent: DiorControllerIntent,
    signal?: AbortSignal,
  ): Promise<DiorControllerSnapshot> {
    const next = { ...run, pendingIntent: structuredClone(intent) }
    await this.append(agent, next, signal)
    return next
  }

  /** Clear one committed owner mutation after its CAS succeeds. */
  private withoutIntent(run: DiorControllerSnapshot): DiorControllerSnapshot {
    return clearIntent(run)
  }

  /** Serialize durable mutations per root while preserving independent cancel admission. */
  private async serial<T>(agent: Agent, operation: () => Promise<T>): Promise<T> {
    const key = String(agent.id)
    const prior = this.tails.get(key) ?? Promise.resolve()
    const current = prior.then(operation, operation)
    const tail = current.then(() => undefined, () => undefined)
    this.tails.set(key, tail)
    try {
      return await current
    } finally {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }

  /** Track a complete phase operation so unload cannot outlive pre-handle work. */
  private async trackOperation<T>(operation: Promise<T>): Promise<T> {
    this.operations.add(operation)
    try {
      return await operation
    } finally {
      this.operations.delete(operation)
    }
  }

  private assertLive(agent: Agent): void {
    const agents = service<{ get(id: Agent['id']): Agent | undefined }>(this.ctx, 'agents')
    if (agents?.get(agent.id) !== agent) throw new DiorControllerError('Dior controller Agent is not live', 'DIOR_CONTROLLER_AGENT_NOT_LIVE')
  }

  private remoteRejected<T>(): DiorControllerRemoteResult<T> {
    return { ok: false, error: { code: 'dior-controller-rejected', message: 'Dior controller rejected the request' } }
  }

  private async remoteCall<T>(operation: () => Promise<T>): Promise<DiorControllerRemoteResult<T>> {
    try { return { ok: true, value: await operation() } } catch { return this.remoteRejected() }
  }
}

type DiorPhaseIdLike = 'plan' | 'plan_audit' | 'execute' | 'review' | 'host_verify'

export type * from './types.ts'
export { DiorControllerError } from './error.ts'
export {
  applyDiorControllerEvent,
  applyDiorControllerProjection,
  decodeDiorControllerChange,
  emptyDiorControllerFoldState,
  foldDiorController,
  isDiorControllerEvent,
} from './fold.ts'
export { resolveConfig, resolveDecision, resolveProfile, resolveVerification } from './validation.ts'
export default DiorControllerService

declare module '@deepseek-ai/cordis' {
  interface Context { diorController: DiorControllerService }
}
