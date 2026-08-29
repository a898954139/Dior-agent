/** Dior-agent's durable five-phase orchestration policy. */

import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GoalService, GoalView } from '@deepseek-ai/dsh-goal'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { TeamId, TeamService, TeamTaskView } from '@deepseek-ai/dsh-experimental-agent-team'
import { DiorError } from './error.ts'
import {
  applyDiorProjection,
  diorRunSchema,
  foldDior,
} from './fold.ts'
import type {
  Config,
  DiorFailure,
  DiorGoalCurrent,
  DiorGoalRef,
  DiorPhaseId,
  DiorPhaseSnapshot,
  DiorProjection,
  DiorProviderBounds,
  DiorProviderProfileMap,
  DiorProviderProfileSnapshot,
  DiorRemoteResumeRequest,
  DiorRemoteResult,
  DiorRemoteStartRequest,
  DiorResumeRequest,
  DiorRunSnapshot,
  DiorRunStatus,
  DiorRunView,
  DiorStartRequest,
  DiorTaskCurrent,
} from './types.ts'
import { DIOR_PHASE_IDS, DiorRunId } from './types.ts'

// Type-only imports keep the Host service declarations available without
// pulling optional package runtime entrypoints into this package's module.
import type {} from '@deepseek-ai/dsh-goal'
import type {} from '@deepseek-ai/dsh-experimental-agent-team'
import type {} from '@deepseek-ai/dsh-session-projection'

export type * from './types.ts'
export { DIOR_PHASE_IDS, DiorRunId } from './types.ts'
export { DiorError } from './error.ts'
export {
  applyDiorEvent,
  applyDiorProjection,
  decodeDiorRunChange,
  diorRunSchema,
  emptyDiorFoldState,
  foldDior,
  isDiorEvent,
} from './fold.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    diorOrchestration: DiorOrchestrationService
  }
}

const DEFAULT_MAX_OBJECTIVE_LENGTH = 16_384
const DEFAULT_MAX_PROFILE_TEXT_LENGTH = 256
const DEFAULT_MAX_IDEMPOTENCY_KEY_LENGTH = 256
const DEFAULT_MAX_FAILURE_MESSAGE_LENGTH = 512
const DEFAULT_DISPOSAL_TIMEOUT_MS = 5_000
const PHASE_TASK_DESCRIPTIONS: Readonly<Record<DiorPhaseId, string>> = {
  plan: 'Dior-agent phase plan',
  plan_audit: 'Dior-agent phase plan_audit',
  execute: 'Dior-agent phase execute',
  review: 'Dior-agent phase review',
  host_verify: 'Dior-agent phase host_verify',
}

/** Config values after direct-constructor validation. */
interface ResolvedConfig {
  readonly maxObjectiveLength: number
  readonly maxProfileTextLength: number
  readonly maxIdempotencyKeyLength: number
  readonly maxFailureMessageLength: number
  readonly disposalTimeoutMs: number
}

/** Validated request used by the provisioning path. */
interface ResolvedStartRequest {
  readonly objective: string
  readonly profiles: DiorProviderProfileMap
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

/** Provisioning dependencies resolved at each operation boundary. */
interface DiorDependencies {
  readonly goals: GoalService
  readonly teams: TeamService
  readonly sessions: SessionStore
}

/** Tracks an operation while the service fiber owns it. */
interface ActiveOperation {
  readonly controller: AbortController
  done: Promise<unknown>
}

/** Mutable commit marker for an append whose flush may fail afterward. */
interface CommitMarker {
  value: boolean
}

/** Reject one deployment limit before the service becomes usable. */
function positiveLimit(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new DiorError(`${name} must be a positive safe integer`, 'DIOR_INVALID_CONFIG')
  }
  return value
}

/** Reject a deployment limit above the durable format's bounded maximum. */
function boundedLimit(name: string, value: number, maximum: number): number {
  const resolved = positiveLimit(name, value)
  if (resolved > maximum) {
    throw new DiorError(`${name} must not exceed ${maximum}`, 'DIOR_INVALID_CONFIG')
  }
  return resolved
}

/** Return whether a value is a non-array object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalize one bounded non-empty profile text field. */
function profileText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DiorError(`provider profile ${field} must be a non-empty string`, 'DIOR_INVALID_PROFILE')
  }
  const normalized = value.trim()
  if (normalized.length > maxLength) {
    throw new DiorError(`provider profile ${field} exceeds ${maxLength} characters`, 'DIOR_INVALID_PROFILE')
  }
  return normalized
}

/** Normalize one positive provider bound. */
function profileBound(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new DiorError(`provider profile bounds.${field} must be a positive safe integer`, 'DIOR_INVALID_PROFILE')
  }
  return value as number
}

/** Normalize optional profile bounds without retaining caller-owned objects. */
function resolveBounds(value: unknown): DiorProviderBounds | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    throw new DiorError('provider profile bounds must be a record', 'DIOR_INVALID_PROFILE')
  }
  const keys = Object.keys(value).sort()
  const allowed = ['maxTokens', 'maxTurns', 'timeoutMs']
  if (keys.some(key => !allowed.includes(key))) {
    throw new DiorError('provider profile bounds contains an unknown field', 'DIOR_INVALID_PROFILE')
  }
  if (keys.length === 0) {
    throw new DiorError('provider profile bounds must contain at least one limit', 'DIOR_INVALID_PROFILE')
  }
  return {
    ...value['maxTurns'] === undefined ? {} : { maxTurns: profileBound(value['maxTurns'], 'maxTurns') },
    ...value['maxTokens'] === undefined ? {} : { maxTokens: profileBound(value['maxTokens'], 'maxTokens') },
    ...value['timeoutMs'] === undefined ? {} : { timeoutMs: profileBound(value['timeoutMs'], 'timeoutMs') },
  }
}

/** Normalize one provider profile into a detached snapshot value. */
function resolveProfile(value: unknown, maxTextLength: number): DiorProviderProfileSnapshot {
  if (!isRecord(value)) {
    throw new DiorError('each Dior phase requires a provider profile', 'DIOR_INVALID_PROFILE')
  }
  const allowed = ['approvalPolicy', 'bounds', 'model', 'providerName', 'reasoningEffort']
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw new DiorError('provider profile contains an unknown field', 'DIOR_INVALID_PROFILE')
  }
  const approvalPolicy = value['approvalPolicy']
  if (approvalPolicy !== undefined
    && approvalPolicy !== 'manual'
    && approvalPolicy !== 'automatic'
    && approvalPolicy !== 'required'
    && approvalPolicy !== 'not-required') {
    throw new DiorError('provider profile approvalPolicy is invalid', 'DIOR_INVALID_PROFILE')
  }
  const bounds = resolveBounds(value['bounds'])
  return {
    providerName: profileText(value['providerName'], 'providerName', maxTextLength),
    model: profileText(value['model'], 'model', maxTextLength),
    reasoningEffort: profileText(value['reasoningEffort'], 'reasoningEffort', maxTextLength),
    ...bounds === undefined ? {} : { bounds },
    ...approvalPolicy === undefined ? {} : { approvalPolicy },
  }
}

/** Validate and detach all required profiles in fixed phase order. */
function resolveProfiles(value: unknown, maxTextLength: number): DiorProviderProfileMap {
  if (!isRecord(value)) {
    throw new DiorError('Dior profiles must be a record', 'DIOR_INVALID_PROFILE')
  }
  const keys = Object.keys(value).sort()
  const expected = [...DIOR_PHASE_IDS].sort()
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new DiorError(
      `Dior profiles must provide exactly ${DIOR_PHASE_IDS.join(', ')}`,
      'DIOR_INVALID_PROFILE',
    )
  }
  return Object.fromEntries(DIOR_PHASE_IDS.map(phase => [
    phase,
    resolveProfile(value[phase], maxTextLength),
  ])) as DiorProviderProfileMap
}

/** Normalize a caller-supplied idempotency key. */
function resolveIdempotencyKey(value: unknown, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DiorError('Dior idempotencyKey must be a non-empty string', 'DIOR_INVALID_OBJECTIVE')
  }
  const normalized = value.trim()
  if (normalized.length > maxLength) {
    throw new DiorError(`Dior idempotencyKey exceeds ${maxLength} characters`, 'DIOR_INVALID_OBJECTIVE')
  }
  return normalized
}

/** Validate an optional cancellation signal at the operation boundary. */
function resolveSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null
    || typeof (value as { addEventListener?: unknown }).addEventListener !== 'function'
    || typeof (value as { removeEventListener?: unknown }).removeEventListener !== 'function') {
    throw new DiorError('Dior signal must be an AbortSignal', 'DIOR_INVALID_OBJECTIVE')
  }
  return value as AbortSignal
}

/** Validate and normalize operation input before any durable mutation. */
function resolveStartRequest(request: DiorStartRequest, config: ResolvedConfig): ResolvedStartRequest {
  if (!isRecord(request)) {
    throw new DiorError('Dior start request must be a record', 'DIOR_INVALID_OBJECTIVE')
  }
  const objectiveValue = request['objective']
  if (typeof objectiveValue !== 'string' || objectiveValue.trim().length === 0) {
    throw new DiorError('Dior objective must be a non-empty string', 'DIOR_INVALID_OBJECTIVE')
  }
  const objective = objectiveValue.trim()
  if (objective.length > config.maxObjectiveLength) {
    throw new DiorError(
      `Dior objective exceeds ${config.maxObjectiveLength} characters`,
      'DIOR_INVALID_OBJECTIVE',
    )
  }
  const idempotencyKey = resolveIdempotencyKey(request['idempotencyKey'], config.maxIdempotencyKeyLength)
  const signal = resolveSignal(request['signal'])
  return {
    objective,
    profiles: resolveProfiles(request['profiles'], config.maxProfileTextLength),
    ...idempotencyKey === undefined ? {} : { idempotencyKey },
    ...signal === undefined ? {} : { signal },
  }
}

/** Require cancellation to be clear before a side effect or checkpoint. */
function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new DiorError('Dior operation was cancelled', 'DIOR_ABORTED')
}

/** Render one bounded durable Team task description independent of objective length. */
function phaseDescription(phase: DiorPhaseId, runId: string): string {
  return `${PHASE_TASK_DESCRIPTIONS[phase]} for ${runId}`
}

/** Build the immutable Goal reference captured at creation. */
function goalRef(view: GoalView): DiorGoalRef {
  return { id: view.id, initialRevision: view.revision }
}

/** Build the bounded exact-run marker retained in the Goal objective. */
function goalObjective(runId: string): string {
  return `Dior-agent run ${runId}`
}

/** Sanitize one failure for durable and Remote surfaces. */
function sanitizedFailure(config: ResolvedConfig, status: DiorRunStatus): DiorFailure {
  const code = status === 'interrupted' ? 'operation-interrupted' : 'provisioning-failed'
  const message = status === 'interrupted' ? 'Dior provisioning was interrupted' : 'Dior provisioning failed'
  return {
    code,
    message: message.slice(0, config.maxFailureMessageLength),
  }
}

/** Build a failure snapshot without copying any unbounded provider error text. */
function failureSnapshot(
  run: DiorRunSnapshot,
  status: Extract<DiorRunStatus, 'failed' | 'interrupted'>,
  failure: DiorFailure,
): DiorRunSnapshot {
  return {
    ...run,
    revision: run.revision + 1,
    status,
    failure,
  }
}

/** Whether a Team task is the fixed task created by one Dior phase. */
function isDiorTask(
  task: TeamTaskView,
  runId: string,
  phase: DiorPhaseId,
  predecessor: TeamTaskView['id'] | undefined,
): boolean {
  const blockedBy = predecessor === undefined ? [] : [predecessor]
  return task.subject === phase
    && task.description === phaseDescription(phase, runId)
    && JSON.stringify(task.blockedBy) === JSON.stringify(blockedBy)
}

/** Return one unique recovered Team task or fail closed on ambiguity. */
function recoveredTask(
  tasks: readonly TeamTaskView[],
  runId: string,
  phase: DiorPhaseId,
  predecessor: TeamTaskView['id'] | undefined,
): TeamTaskView | undefined {
  const marked = tasks.filter(task => task.subject === phase && task.description === phaseDescription(phase, runId))
  if (marked.some(task => !isDiorTask(task, runId, phase, predecessor))) {
    throw new DiorError(`Dior Team task for phase ${phase} has an invalid predecessor`, 'DIOR_PROVISIONING_FAILED')
  }
  const matches = marked
  if (matches.length > 1) {
    throw new DiorError(`multiple Team tasks match Dior phase ${phase}`, 'DIOR_PROVISIONING_FAILED')
  }
  return matches[0]
}

/** Recover Team task markers from the authoritative root log, including tombstones. */
function historicalDiorTasks(agent: Agent, runId: string): TeamTaskView[] {
  const latest = new Map<string, TeamTaskView>()
  const teamId = agent.id as unknown as TeamId
  for (const event of agent.session.events) {
    if (event.type !== 'team/task' || event.data.teamId !== teamId) continue
    const phase = DIOR_PHASE_IDS.find(candidate => event.data.task.description === phaseDescription(candidate, runId))
    if (phase === undefined || event.data.task.subject !== phase) continue
    const task = event.data.task
    latest.set(task.id, {
      id: task.id,
      revision: task.revision,
      subject: task.subject,
      description: task.description,
      status: task.status,
      blockedBy: [...task.blockedBy],
      writeScopes: [...task.writeScopes],
      ready: task.status === 'pending' && task.blockedBy.length === 0,
      writeScopeWarnings: [],
    })
  }
  return [...latest.values()]
}

/** Dior orchestration service backed by the exact live Agent's root Session. */
export class DiorOrchestrationService extends TypertRemoteService {
  static inject = ['agents']

  static Config: z<Config> = z.object({
    maxObjectiveLength: z.number().step(1).min(1).default(DEFAULT_MAX_OBJECTIVE_LENGTH),
    maxProfileTextLength: z.number().step(1).min(1).default(DEFAULT_MAX_PROFILE_TEXT_LENGTH),
    maxIdempotencyKeyLength: z.number().step(1).min(1).default(DEFAULT_MAX_IDEMPOTENCY_KEY_LENGTH),
    maxFailureMessageLength: z.number().step(1).min(1).default(DEFAULT_MAX_FAILURE_MESSAGE_LENGTH),
    disposalTimeoutMs: z.number().step(1).min(1).default(DEFAULT_DISPOSAL_TIMEOUT_MS),
  })

  private readonly config: ResolvedConfig
  private readonly activeOperations = new Set<ActiveOperation>()
  private disposed = false

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'diorOrchestration')
    this.config = {
      maxObjectiveLength: boundedLimit('maxObjectiveLength', config.maxObjectiveLength ?? DEFAULT_MAX_OBJECTIVE_LENGTH, 16_384),
      maxProfileTextLength: boundedLimit('maxProfileTextLength', config.maxProfileTextLength ?? DEFAULT_MAX_PROFILE_TEXT_LENGTH, 256),
      maxIdempotencyKeyLength: boundedLimit('maxIdempotencyKeyLength', config.maxIdempotencyKeyLength ?? DEFAULT_MAX_IDEMPOTENCY_KEY_LENGTH, 256),
      maxFailureMessageLength: boundedLimit('maxFailureMessageLength', config.maxFailureMessageLength ?? DEFAULT_MAX_FAILURE_MESSAGE_LENGTH, 512),
      disposalTimeoutMs: positiveLimit('disposalTimeoutMs', config.disposalTimeoutMs ?? DEFAULT_DISPOSAL_TIMEOUT_MS),
    }
    ctx.effect(() => async () => {
      this.disposed = true
      for (const operation of this.activeOperations) operation.controller.abort()
      await Promise.race([
        Promise.allSettled([...this.activeOperations].map(operation => operation.done)),
        new Promise<undefined>((resolve) => {
          const timer = setTimeout(() => { resolve(undefined) }, this.config.disposalTimeoutMs)
          timer.unref()
        }),
      ])
    }, 'diorOrchestration.lifecycle()')
    // Projection registration is optional; headless compositions remain valid.
    ctx.inject(['sessionProjections'], (projectionCtx: Context & { sessionProjections: SessionProjectionRegistry }) => {
      const projectionSchema = zod.object({
        rootSessionId: zod.string().min(1),
        run: zod.union([diorRunSchema, zod.null()]),
      }) as unknown as zod.ZodType<DiorProjection>
      projectionCtx.sessionProjections.register<'dior', DiorProjection>({
        key: 'dior',
        stateSchema: projectionSchema,
        init: header => ({ rootSessionId: header.id, run: null }),
        apply: applyDiorProjection,
        wire: { viewSchema: projectionSchema, view: state => state },
        stateVersion: 2,
      })
    })
  }

  /**
   * Reconstruct the current run and join current owner views.
   * @param agent - live Agent whose root Session is the authority.
   * @returns the durable run with current Goal/Team facts, or undefined before intent.
   */
  view(agent: Agent): DiorRunView | undefined {
    this.assertLive(agent)
    const snapshot = foldDior(agent.id, agent.session.events)
    if (snapshot === undefined) return undefined
    const goals = this.ctx.get('goals')
    const teams = this.ctx.get('agentTeams')
    const goal = goals?.get(agent)
    const goalCurrent: DiorGoalCurrent | undefined = snapshot.goal === undefined || goal === undefined || goal.id !== snapshot.goal.id
      ? undefined
      : { id: goal.id, revision: goal.revision, phase: goal.phase }
    const taskCurrent: DiorTaskCurrent[] = teams === undefined
      ? []
      : snapshot.phases.flatMap(phase => phase.taskId === undefined
        ? []
        : [teams.getTask(agent, phase.taskId)].map(task => ({
          id: task.id,
          revision: task.revision,
          status: task.status,
        })))
    return {
      ...snapshot,
      ...goalCurrent === undefined ? {} : { goalCurrent },
      taskCurrent,
    }
  }

  /**
   * Begin one run after recording a durable provisioning intent.
   * @param agent - exact live Agent authorizing the run.
   * @param request - objective, profile snapshots, optional idempotency key, and cancellation.
   * @returns the ready run with joined owner views after every checkpoint flushes.
   */
  async start(agent: Agent, request: DiorStartRequest): Promise<DiorRunView> {
    const spec = resolveStartRequest(request, this.config)
    this.assertLive(agent)
    if (this.disposed) throw new DiorError('Dior orchestration service is disposed', 'DIOR_DISPOSED')
    const existing = foldDior(agent.id, agent.session.events)
    if (existing !== undefined) {
      throw new DiorError(
        `Dior run already exists; resume requires revision ${existing.revision}`,
        existing.status === 'ready' ? 'DIOR_ALREADY_EXISTS' : 'DIOR_RESUME_REQUIRED',
      )
    }
    const dependencies = this.dependencies()
    const runId = DiorRunId(`dior-run-${randomUUID()}`)
    const intent: DiorRunSnapshot = {
      id: runId,
      revision: 1,
      rootSessionId: agent.id,
      objective: spec.objective,
      idempotencyKey: spec.idempotencyKey ?? runId,
      status: 'provisioning',
      phases: DIOR_PHASE_IDS.map(id => ({ id })),
      profiles: structuredClone(spec.profiles),
    }
    const committed: CommitMarker = { value: false }
    return await this.trackOperation(spec.signal, async (signal) => {
      try {
        await this.appendAndFlush(agent, intent, signal, committed)
      } catch (error: unknown) {
        if (committed.value) {
          await this.recordFailure(agent, intent, error, signal.aborted ? 'interrupted' : 'failed')
          if (signal.aborted) throw new DiorError('Dior provisioning was interrupted', 'DIOR_ABORTED')
        }
        throw error
      }
      return await this.provision(agent, intent, dependencies, signal)
    })
  }

  /**
   * Resume a recoverable provisioning intent with an explicit CAS reference.
   * @param agent - exact live Agent authorizing the retry.
   * @param request - expected run id/revision and cancellation signal.
   * @returns the ready run with joined owner views after recovery.
   */
  async resume(agent: Agent, request: DiorResumeRequest): Promise<DiorRunView> {
    this.assertLive(agent)
    if (this.disposed) throw new DiorError('Dior orchestration service is disposed', 'DIOR_DISPOSED')
    if (!isRecord(request) || !isRecord(request['ref'])) {
      throw new DiorError('Dior resume requires a run reference', 'DIOR_RUN_NOT_FOUND')
    }
    const signal = resolveSignal(request['signal'])
    const refValue = request['ref']
    if (typeof refValue['id'] !== 'string' || refValue['id'].trim().length === 0
      || !Number.isSafeInteger(refValue['revision']) || refValue['revision'] < 1) {
      throw new DiorError('Dior resume reference is invalid', 'DIOR_RUN_NOT_FOUND')
    }
    const ref = { id: DiorRunId(refValue['id']), revision: refValue['revision'] }
    const current = foldDior(agent.id, agent.session.events)
    if (current === undefined || current.id !== ref.id) {
      throw new DiorError('Dior run was not found', 'DIOR_RUN_NOT_FOUND')
    }
    if (current.revision !== ref.revision) {
      throw new DiorError(`Dior run revision ${ref.revision} is stale`, 'DIOR_STALE_REVISION')
    }
    if (current.status === 'ready') {
      throw new DiorError('ready Dior run cannot be resumed', 'DIOR_ALREADY_EXISTS')
    }
    const dependencies = this.dependencies()
    return await this.trackOperation(signal, async (operationSignal) => {
      const resumed = this.restartingSnapshot(current)
      await this.appendAndFlush(agent, resumed, operationSignal)
      return await this.provision(agent, resumed, dependencies, operationSignal)
    })
  }

  /**
   * Expose a current run through Typert while retaining sanitized business errors.
   * @param agent - Exact live root Agent whose run is requested.
   * @returns The current joined run, `null` before creation, or a sanitized rejection.
   */
  @Remote('view')
  remoteView(agent: Agent): DiorRemoteResult<DiorRunView | null> {
    try {
      return { ok: true, value: this.view(agent) ?? null }
    } catch (error: unknown) {
      return this.remoteFailure(error)
    }
  }

  /**
   * Start one run through Typert while retaining sanitized business errors.
   * @param agent - Exact live root Agent that will own the run.
   * @param request - Client-safe objective, profiles, and optional idempotency key.
   * @returns The ready joined run or a sanitized rejection.
   */
  @Remote('start')
  async remoteStart(agent: Agent, request: DiorRemoteStartRequest): Promise<DiorRemoteResult<DiorRunView>> {
    try {
      return { ok: true, value: await this.start(agent, request) }
    } catch (error: unknown) {
      return this.remoteFailure(error)
    }
  }

  /**
   * Resume one run through Typert while retaining sanitized business errors.
   * @param agent - Exact live root Agent that owns the interrupted run.
   * @param request - Client-safe compare-and-set run reference.
   * @returns The recovered joined run or a sanitized rejection.
   */
  @Remote('resume')
  async remoteResume(agent: Agent, request: DiorRemoteResumeRequest): Promise<DiorRemoteResult<DiorRunView>> {
    try {
      return { ok: true, value: await this.resume(agent, request) }
    } catch (error: unknown) {
      return this.remoteFailure(error)
    }
  }

  /** Resolve required cross-service authorities at the operation boundary. */
  private dependencies(): DiorDependencies {
    const goals = this.ctx.get('goals')
    const teams = this.ctx.get('agentTeams')
    const sessions = this.ctx.get('sessions')
    if (goals === undefined || teams === undefined || sessions === undefined) {
      throw new DiorError(
        'Dior orchestration requires Goals, Agent Teams, and Session services',
        'DIOR_NOT_READY',
      )
    }
    return { goals, teams, sessions }
  }

  /** Recover immutable references already committed by owner services. */
  private recoverReferences(agent: Agent, run: DiorRunSnapshot, dependencies: DiorDependencies): DiorRunSnapshot {
    let goal = run.goal
    const currentGoal = dependencies.goals.get(agent)
    if (goal === undefined && currentGoal !== undefined && currentGoal.objective === goalObjective(run.id)) {
      goal = goalRef(currentGoal)
    }
    const tasksById = new Map<string, TeamTaskView>()
    for (const task of dependencies.teams.listTasks(agent)) tasksById.set(task.id, task)
    for (const task of historicalDiorTasks(agent, run.id)) tasksById.set(task.id, task)
    const existingTasks = [...tasksById.values()]
    let phases = run.phases
    const recovered: DiorPhaseSnapshot[] = []
    let changed = goal !== run.goal
    let missing = false
    for (const phase of run.phases) {
      let taskId = phase.taskId
      if (taskId === undefined && !missing) {
        const predecessor = recovered.at(-1)?.taskId
        const task = recoveredTask(existingTasks, run.id, phase.id, predecessor)
        if (task !== undefined) taskId = task.id
        else missing = true
      }
      /* v8 ignore next -- the strict fold already rejects a non-prefix phase reference. */
      if (missing && phase.taskId !== undefined) {
        throw new DiorError('Dior Team task references are not a recoverable prefix', 'DIOR_PROVISIONING_FAILED')
      }
      if (taskId !== phase.taskId) changed = true
      if (taskId !== undefined && phase.taskId === undefined) {
        const predecessor = recovered.at(-1)?.taskId
        const task = dependencies.teams.getTask(agent, taskId)
        if (!isDiorTask(task, run.id, phase.id, predecessor) || task.status === 'deleted') {
          throw new DiorError(`Dior Team task for phase ${phase.id} is not owned by this run`, 'DIOR_PROVISIONING_FAILED')
        }
      }
      recovered.push({ id: phase.id, ...taskId === undefined ? {} : { taskId } })
    }
    if (changed) phases = recovered
    if (!changed) return run
    return {
      ...run,
      revision: run.revision + 1,
      ...goal === undefined ? {} : { goal },
      phases,
    }
  }

  /** Provision the missing Goal/task prefix and finalize with a durable ready snapshot. */
  private async provision(
    agent: Agent,
    initial: DiorRunSnapshot,
    dependencies: DiorDependencies,
    signal: AbortSignal,
  ): Promise<DiorRunView> {
    let current = initial
    try {
      const recovered = this.recoverReferences(agent, current, dependencies)
      if (recovered.revision !== current.revision) {
        assertNotAborted(signal)
        await this.appendAndFlush(agent, recovered, signal)
        current = recovered
      }
      if (current.goal === undefined) {
        assertNotAborted(signal)
        const createdView = dependencies.goals.create(agent, { objective: goalObjective(current.id) })
        dependencies.goals.disarm(agent)
        const created = goalRef(createdView)
        current = { ...current, revision: current.revision + 1, goal: created }
        await this.appendAndFlush(agent, current, signal)
      }
      let previousTaskId: TeamTaskView['id'] | undefined
      for (const [index, phase] of DIOR_PHASE_IDS.entries()) {
        assertNotAborted(signal)
        const existing = current.phases[index]
        if (existing?.taskId !== undefined) {
          const recovered = dependencies.teams.getTask(agent, existing.taskId)
          if (!isDiorTask(recovered, current.id, phase, previousTaskId) || recovered.status === 'deleted') {
            throw new DiorError(`Dior Team task for phase ${phase} is not owned by this run`, 'DIOR_PROVISIONING_FAILED')
          }
          previousTaskId = existing.taskId
          continue
        }
        const task = await dependencies.teams.createTask(agent, {
          subject: phase,
          description: phaseDescription(phase, current.id),
          blockedBy: previousTaskId === undefined ? [] : [previousTaskId],
        })
        const phases = current.phases.map((candidate, candidateIndex) => candidateIndex === index
          ? { id: candidate.id, taskId: task.id }
          : candidate)
        current = { ...current, revision: current.revision + 1, phases }
        await this.appendAndFlush(agent, current, signal)
        previousTaskId = task.id
      }
      assertNotAborted(signal)
      const ready: DiorRunSnapshot = { ...current, revision: current.revision + 1, status: 'ready' }
      await this.appendAndFlush(agent, ready, signal)
      const view = this.view(agent)
      /* v8 ignore next -- appending the ready snapshot makes its immediate fold observable. */
      if (view === undefined) throw new DiorError('Dior ready run could not be reconstructed', 'DIOR_PROVISIONING_FAILED')
      return view
    } catch (error: unknown) {
      const interrupted = signal.aborted || (error instanceof DiorError && error.code === 'DIOR_ABORTED')
      await this.recordFailure(agent, current, error, interrupted ? 'interrupted' : 'failed')
      throw new DiorError(
        interrupted ? 'Dior provisioning was interrupted' : 'Dior provisioning failed',
        interrupted ? 'DIOR_ABORTED' : 'DIOR_PROVISIONING_FAILED',
      )
    }
  }

  /** Append one snapshot and require a positive durability checkpoint. */
  private async appendAndFlush(
    agent: Agent,
    run: DiorRunSnapshot,
    signal: AbortSignal | undefined,
    committed?: CommitMarker,
  ): Promise<void> {
    assertNotAborted(signal)
    agent.session.append('dior/run', { version: 1, run })
    if (committed !== undefined) committed.value = true
    assertNotAborted(signal)
    const durable = await this.dependencies().sessions.flush(agent.session)
    if (!durable) {
      throw new DiorError('Dior Session durability is unavailable', 'DIOR_DURABILITY_UNAVAILABLE')
    }
  }

  /** Record a bounded failure or interruption state, logging raw causes only on Host. */
  private async recordFailure(
    agent: Agent,
    run: DiorRunSnapshot,
    cause: unknown,
    status: Extract<DiorRunStatus, 'failed' | 'interrupted'>,
  ): Promise<void> {
    const resolvedStatus = status
    this.ctx.logger.warn(`Dior provisioning ${resolvedStatus}: ${cause instanceof Error ? cause.message : String(cause)}`)
    /* v8 ignore next -- recordFailure is entered only after the intent event is committed. */
    const committed = foldDior(agent.id, agent.session.events) ?? run
    const failure = cause instanceof DiorError && cause.code === 'DIOR_DURABILITY_UNAVAILABLE'
      ? { code: 'durability-unavailable', message: 'Dior Session durability is unavailable' }
      : sanitizedFailure(this.config, resolvedStatus)
    const failed = failureSnapshot(committed, resolvedStatus, failure)
    try {
      await this.appendAndFlush(agent, failed, undefined)
    } catch (error: unknown) {
      this.ctx.logger.warn(`Dior failure state was not flushed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Build the explicit resume transition after a compare-and-set check. */
  private restartingSnapshot(run: DiorRunSnapshot): DiorRunSnapshot {
    const { failure: _failure, ...withoutFailure } = run
    return { ...withoutFailure, revision: run.revision + 1, status: 'provisioning' }
  }

  /** Track an operation until all owner-service work and failure recording settle. */
  private async trackOperation<T>(signal: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    /* v8 ignore next -- public start/resume check disposal before entering this helper. */
    if (this.disposed) throw new DiorError('Dior orchestration service is disposed', 'DIOR_DISPOSED')
    const controller = new AbortController()
    const onAbort = (): void => { controller.abort() }
    if (signal?.aborted === true) controller.abort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    const entry: ActiveOperation = { controller, done: Promise.resolve() }
    const done = operation(controller.signal).finally(() => {
      signal?.removeEventListener('abort', onAbort)
      this.activeOperations.delete(entry)
    })
    entry.done = done
    this.activeOperations.add(entry)
    return await done
  }

  /** Reject a stale or impostor Agent before reading or writing its Session. */
  private assertLive(agent: Agent): void {
    if (this.ctx.agents.get(agent.id) !== agent) {
      throw new DiorError(`agent "${agent.id}" is not live in this registry`, 'DIOR_AGENT_NOT_LIVE')
    }
  }

  /** Convert expected business errors to one bounded Remote result. */
  private remoteFailure<T>(error: unknown): DiorRemoteResult<T> {
    const message = error instanceof DiorError
      ? error.message
      : 'Dior orchestration failed'
    return {
      ok: false,
      error: {
        code: 'dior-rejected',
        message: message.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, this.config.maxFailureMessageLength),
      },
    }
  }
}

export default DiorOrchestrationService
