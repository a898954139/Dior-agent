/** Dior-agent's durable graph provisioning policy. */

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
import { DiorContractError, parseGraphSpec } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorNodeId, GraphSpec, GraphSpecNode } from '@deepseek-ai/dsh-experimental-dior-contracts'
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
  DiorNodeSnapshot,
  DiorProjection,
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
import { DiorRunId } from './types.ts'

// Type-only imports keep the Host service declarations available without
// pulling optional package runtime entrypoints into this package's module.
import type {} from '@deepseek-ai/dsh-goal'
import type {} from '@deepseek-ai/dsh-experimental-agent-team'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-api-session-controller'

export type * from './types.ts'
export { DiorRunId } from './types.ts'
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
const DEFAULT_MAX_REPOSITORY_TEXT_LENGTH = 1_024
const DEFAULT_MAX_IDEMPOTENCY_KEY_LENGTH = 256
const DEFAULT_MAX_FAILURE_MESSAGE_LENGTH = 512
const DEFAULT_DISPOSAL_TIMEOUT_MS = 5_000

/** Config values after direct-constructor validation. */
interface ResolvedConfig {
  readonly maxObjectiveLength: number
  readonly maxRepositoryTextLength: number
  readonly maxIdempotencyKeyLength: number
  readonly maxFailureMessageLength: number
  readonly disposalTimeoutMs: number
}

/** Validated request used by the provisioning path. */
interface ResolvedStartRequest {
  readonly objective: string
  readonly graphSpec: GraphSpec
  readonly repository: string
  readonly targetBranch: string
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

/** Normalize one bounded non-empty repository or branch field. */
function repositoryText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DiorError(`Dior ${field} must be a non-empty string`, 'DIOR_INVALID_REPOSITORY')
  }
  const normalized = value.trim()
  if (normalized.length > maxLength) {
    throw new DiorError(`Dior ${field} exceeds ${maxLength} characters`, 'DIOR_INVALID_REPOSITORY')
  }
  return normalized
}

/** Validate the caller's GraphSpec through the contract parser before any effect. */
function resolveGraphSpec(value: unknown): GraphSpec {
  try {
    return parseGraphSpec(value)
  } catch (error: unknown) {
    // parseGraphSpec rejects only with DiorContractError, whose message is
    // already bounded and safe for a durable and Remote surface.
    const detail = (error as DiorContractError).message
    throw new DiorError(`Dior GraphSpec was rejected: ${detail}`, 'DIOR_INVALID_GRAPH')
  }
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
  const repository = repositoryText(request['repository'], 'repository', config.maxRepositoryTextLength)
  const targetBranch = repositoryText(request['targetBranch'], 'targetBranch', config.maxRepositoryTextLength)
  const idempotencyKey = resolveIdempotencyKey(request['idempotencyKey'], config.maxIdempotencyKeyLength)
  const signal = resolveSignal(request['signal'])
  return {
    objective,
    graphSpec: resolveGraphSpec(request['graphSpec']),
    repository,
    targetBranch,
    ...idempotencyKey === undefined ? {} : { idempotencyKey },
    ...signal === undefined ? {} : { signal },
  }
}

/** Require cancellation to be clear before a side effect or checkpoint. */
function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new DiorError('Dior operation was cancelled', 'DIOR_ABORTED')
}

/**
 * Render one bounded durable Team task description. The node id makes the
 * marker the per-node idempotency key: a resumed provisioning recognizes its
 * own committed task without depending on creation order.
 */
function nodeDescription(nodeId: DiorNodeId, runId: string): string {
  return `Dior-agent node ${nodeId} for ${runId}`
}

/** Build the immutable Goal reference captured at creation. */
function goalRef(view: GoalView): DiorGoalRef {
  return { id: view.id, initialRevision: view.revision }
}

/** Build the bounded exact-run marker retained in the Goal objective. */
function goalObjective(runId: string): string {
  return `Dior-agent run ${runId}`
}

/**
 * Order nodes so every node follows all of its dependencies (Kahn's
 * algorithm). The GraphSpec parser has already rejected cycles and missing
 * dependencies, so every node is emitted exactly once.
 * @param nodes - validated GraphSpec nodes.
 * @returns the same nodes in a dependency-respecting order.
 */
function topologicalOrder(nodes: readonly GraphSpecNode[]): readonly GraphSpecNode[] {
  const remaining = new Map(nodes.map(node => [node.id, new Set(node.dependsOn)] as const))
  const dependents = new Map<DiorNodeId, DiorNodeId[]>()
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      const existing = dependents.get(dep)
      if (existing === undefined) dependents.set(dep, [node.id])
      else existing.push(node.id)
    }
  }
  const byId = new Map(nodes.map(node => [node.id, node] as const))
  const ready = nodes.filter(node => node.dependsOn.length === 0).map(node => node.id)
  const ordered: GraphSpecNode[] = []
  while (ready.length > 0) {
    const id = ready.shift() as DiorNodeId
    ordered.push(byId.get(id) as GraphSpecNode)
    remaining.delete(id)
    for (const dependent of dependents.get(id) ?? []) {
      const pending = remaining.get(dependent)
      /* v8 ignore next -- a dependent already emitted cannot reappear in an acyclic graph. */
      if (pending === undefined) continue
      pending.delete(id)
      if (pending.size === 0) ready.push(dependent)
    }
  }
  /* v8 ignore next -- parseGraphSpec rejects every cycle, so nothing can remain unordered. */
  if (ordered.length !== nodes.length) throw new DiorError('Dior GraphSpec is not orderable', 'DIOR_INVALID_GRAPH')
  return ordered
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

/** Whether a Team task is the exact task this run created for one node. */
function isDiorTask(
  task: TeamTaskView,
  runId: string,
  node: GraphSpecNode,
  blockedBy: readonly TeamTaskView['id'][],
): boolean {
  return task.subject === node.kind
    && task.description === nodeDescription(node.id, runId)
    && JSON.stringify([...task.blockedBy].sort()) === JSON.stringify([...blockedBy].sort())
}

/** Return one unique recovered Team task or fail closed on ambiguity. */
function recoveredTask(
  tasks: readonly TeamTaskView[],
  runId: string,
  node: GraphSpecNode,
  blockedBy: readonly TeamTaskView['id'][],
): TeamTaskView | undefined {
  const marked = tasks.filter(task => task.description === nodeDescription(node.id, runId))
  if (marked.some(task => !isDiorTask(task, runId, node, blockedBy))) {
    throw new DiorError(`Dior Team task for node ${node.id} has invalid dependencies`, 'DIOR_PROVISIONING_FAILED')
  }
  if (marked.length > 1) {
    throw new DiorError(`multiple Team tasks match Dior node ${node.id}`, 'DIOR_PROVISIONING_FAILED')
  }
  return marked[0]
}

/** Recover Team task markers from the authoritative root log, including tombstones. */
function historicalDiorTasks(agent: Agent, run: DiorRunSnapshot): TeamTaskView[] {
  const latest = new Map<string, TeamTaskView>()
  const teamId = agent.id as unknown as TeamId
  const markers = new Map(run.graphSpec.nodes.map(node => [nodeDescription(node.id, run.id), node] as const))
  for (const event of agent.session.events) {
    if (event.type !== 'team/task' || event.data.teamId !== teamId) continue
    const node = markers.get(event.data.task.description)
    if (node === undefined || event.data.task.subject !== node.kind) continue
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
    maxRepositoryTextLength: z.number().step(1).min(1).default(DEFAULT_MAX_REPOSITORY_TEXT_LENGTH),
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
      maxRepositoryTextLength: boundedLimit('maxRepositoryTextLength', config.maxRepositoryTextLength ?? DEFAULT_MAX_REPOSITORY_TEXT_LENGTH, 1_024),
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
        stateVersion: 3,
      })
    })
    // Declared, order-independent injection (the same Cordis pattern as the
    // optional sessionProjections above): a Dior deployment reaches the
    // hero/New-Session product rules through the Session Controller (see the
    // session-list-content-event-registration Agent Note), but Cordis
    // composition order across profiles is not guaranteed, so this must not
    // assume the service is already present the way a synchronous `ctx.get`
    // would — `ctx.inject` waits for it and re-runs across a restart.
    // Whether a deployment lacking the Session Controller entirely is a
    // misconfiguration is a composition-level question the real profile/boot
    // test enforces, not something a constructor can distinguish from
    // "not mounted yet".
    ctx.inject(['sessionController'], scoped => scoped.effect(
      () => scoped.sessionController.registerContentEvent('dior/run'),
      'dior-agent: dior/run is list content',
    ))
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
      : snapshot.nodes.flatMap(node => node.taskId === undefined
        ? []
        : [teams.getTask(agent, node.taskId)].map(task => ({
          id: task.id,
          revision: task.revision,
          status: task.status,
          ready: task.ready,
        })))
    return {
      ...snapshot,
      ...goalCurrent === undefined ? {} : { goalCurrent },
      taskCurrent,
    }
  }

  /**
   * Begin one run after validating its GraphSpec and recording a durable
   * provisioning intent. An invalid GraphSpec creates no Goal and no task.
   * @param agent - exact live Agent authorizing the run.
   * @param request - objective, GraphSpec, repository, target branch, optional idempotency key, and cancellation.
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
      graphSpec: structuredClone(spec.graphSpec),
      nodes: topologicalOrder(spec.graphSpec.nodes).map(node => ({ nodeId: node.id })),
      repository: spec.repository,
      targetBranch: spec.targetBranch,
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
   * @param request - Client-safe objective, GraphSpec, repository, target branch, and optional idempotency key.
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

  /**
   * Resolve the Team task ids one node's `dependsOn` maps to. Returns
   * `undefined` while any predecessor is still unmaterialized, which keeps a
   * node's blocker set exact rather than partially applied.
   */
  private blockersFor(
    node: GraphSpecNode,
    tasksByNode: ReadonlyMap<DiorNodeId, TeamTaskView['id']>,
  ): readonly TeamTaskView['id'][] | undefined {
    const blockers: TeamTaskView['id'][] = []
    for (const dep of node.dependsOn) {
      const taskId = tasksByNode.get(dep)
      if (taskId === undefined) return undefined
      blockers.push(taskId)
    }
    return blockers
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
    for (const task of historicalDiorTasks(agent, run)) tasksById.set(task.id, task)
    const existingTasks = [...tasksById.values()]
    const nodesById = new Map(run.graphSpec.nodes.map(node => [node.id, node] as const))
    const tasksByNode = new Map<DiorNodeId, TeamTaskView['id']>()
    for (const node of run.nodes) {
      if (node.taskId !== undefined) tasksByNode.set(node.nodeId, node.taskId)
    }
    let changed = goal !== run.goal
    const recovered: DiorNodeSnapshot[] = []
    for (const entry of run.nodes) {
      const node = nodesById.get(entry.nodeId) as GraphSpecNode
      let taskId = entry.taskId
      if (taskId === undefined) {
        const blockers = this.blockersFor(node, tasksByNode)
        const task = blockers === undefined ? undefined : recoveredTask(existingTasks, run.id, node, blockers)
        if (task !== undefined) {
          taskId = task.id
          tasksByNode.set(node.id, task.id)
          changed = true
          if (task.status === 'deleted') {
            throw new DiorError(`Dior Team task for node ${node.id} is not owned by this run`, 'DIOR_PROVISIONING_FAILED')
          }
        }
      }
      recovered.push({ nodeId: entry.nodeId, ...taskId === undefined ? {} : { taskId } })
    }
    if (!changed) return run
    return {
      ...run,
      revision: run.revision + 1,
      ...goal === undefined ? {} : { goal },
      nodes: recovered,
    }
  }

  /** Provision the missing Goal and node tasks, then finalize with a durable ready snapshot. */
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
      const nodesById = new Map(current.graphSpec.nodes.map(node => [node.id, node] as const))
      const tasksByNode = new Map<DiorNodeId, TeamTaskView['id']>()
      for (const [index, entry] of current.nodes.entries()) {
        assertNotAborted(signal)
        const node = nodesById.get(entry.nodeId) as GraphSpecNode
        const blockers = this.blockersFor(node, tasksByNode)
        /* v8 ignore next -- run.nodes is stored in topological order, so every predecessor is already mapped. */
        if (blockers === undefined) throw new DiorError(`Dior node ${node.id} precedes its dependencies`, 'DIOR_PROVISIONING_FAILED')
        const existingTaskId = current.nodes[index]?.taskId
        if (existingTaskId !== undefined) {
          const recoveredTaskView = dependencies.teams.getTask(agent, existingTaskId)
          if (!isDiorTask(recoveredTaskView, current.id, node, blockers) || recoveredTaskView.status === 'deleted') {
            throw new DiorError(`Dior Team task for node ${node.id} is not owned by this run`, 'DIOR_PROVISIONING_FAILED')
          }
          tasksByNode.set(node.id, existingTaskId)
          continue
        }
        const task = await dependencies.teams.createTask(agent, {
          subject: node.kind,
          description: nodeDescription(node.id, current.id),
          blockedBy: blockers,
        })
        const nodes = current.nodes.map((candidate, candidateIndex) => candidateIndex === index
          ? { nodeId: candidate.nodeId, taskId: task.id }
          : candidate)
        current = { ...current, revision: current.revision + 1, nodes }
        await this.appendAndFlush(agent, current, signal)
        tasksByNode.set(node.id, task.id)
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
