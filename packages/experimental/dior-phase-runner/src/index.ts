/** Durable, holder-owned execution of one Dior-agent graph node. */

import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import type { WorkflowEngine, WorkflowResult, WorkflowRun } from '@deepseek-ai/dsh-workflow'
import { DiorPhaseRunError } from './error.ts'
import {
  applyDiorPhaseRunProjection,
  foldDiorPhaseRuns,
} from './fold.ts'
import { NODE_CONTRACTS } from './contracts.ts'
import {
  boundWorkflowResult,
  DEFAULT_LIMITS,
  failureFor,
  leaderText,
  parseDshWorkflow,
  resolveRequest,
} from './validation.ts'
import { digestJson, digestText } from './json.ts'
import type { ResolvedConfig, ResolvedPhaseRunRequest } from './validation.ts'
import type {
  Config,
  DiorPhaseRunChange,
  DiorPhaseRunHandle,
  DiorPhaseRunProjection,
  DiorPhaseRunRemoteResult,
  DiorPhaseRunRequest,
  DiorPhaseRunResult,
  DiorPhaseRunSnapshot,
} from './types.ts'
import { DiorPhaseAttemptId, DiorPhaseRunId } from './runtime.ts'

// Type-only imports install the Host service declarations without importing optional runtime packages.
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-workflow'

export type * from './types.ts'
export { DiorPhaseAttemptId, DiorPhaseRunId } from './runtime.ts'
export { DiorPhaseRunError } from './error.ts'
export {
  applyDiorPhaseRunEvent,
  applyDiorPhaseRunProjection,
  decodeDiorPhaseRunChange,
  emptyDiorPhaseRunFoldState,
  foldDiorPhaseRuns,
  isDiorPhaseRunEvent,
} from './fold.ts'
export { FORBIDDEN_AGENT_OPTIONS } from './validation.ts'
export { NODE_CONTRACTS, isMutatingKind, nodeKinds } from './contracts.ts'
export type { DiorNodeContract, DiorNodeDuty } from './contracts.ts'
export {
  boundWorkflowResult,
  leaderText,
  parseDshWorkflow,
  resolveBounds,
  resolveConfig,
  resolveProfile,
  resolveRequest,
} from './validation.ts'
export { boundedJsonSnapshot, digestJson, digestText } from './json.ts'
export type { DshWorkflow, ResolvedConfig, ResolvedPhaseRunRequest } from './validation.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    diorPhaseRunner: DiorPhaseRunnerService
  }
}

/** Active run implementation; only this holder can cancel or dispose its children. */
interface ActivePhaseRun extends DiorPhaseRunHandle {
  readonly initial: DiorPhaseRunSnapshot
  readonly request: ResolvedPhaseRunRequest
  readonly agent: Agent
  readonly controller: AbortController
  leader: SubagentRun | undefined
  workflow: WorkflowRun | undefined
  disposeLeader(): Promise<void>
  disposeWorkflow(): Promise<void>
  launched: boolean
  setupFailure?: DiorPhaseRunResult
  settle(value: DiorPhaseRunResult): void
}

/** The stable fixed task identity is carried by the request, not mutated by this service. */
function initialSnapshot(agent: Agent, request: ResolvedPhaseRunRequest): DiorPhaseRunSnapshot {
  const runId = DiorPhaseRunId(`dior-node-run-${randomUUID()}`)
  /* v8 ignore next -- resolveRequest always supplies a non-empty attempt id. */
  const attemptId = request.attemptId || DiorPhaseAttemptId(`attempt-${randomUUID()}`)
  return {
    id: runId,
    revision: 1,
    rootSessionId: agent.id,
    nodeId: request.nodeId,
    kind: request.kind,
    taskId: request.taskId as DiorPhaseRunSnapshot['taskId'],
    attemptId,
    profile: structuredClone(request.profile),
    bounds: { ...request.bounds },
    objectiveText: request.objective,
    objective: digestText(request.objective),
    artifactRefs: structuredClone(request.artifactRefs),
    status: 'running',
  }
}

/** Return a fixed stop reason string for a non-completed child result. */
function resultStopReason(result: SubagentResult | WorkflowResult): string {
  return result.stopReason
}

/** Determine whether a cause is an operation cancellation. */
function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || error instanceof DiorPhaseRunError && error.code === 'DIOR_PHASE_ABORTED'
}

/** Construct a terminal immutable snapshot without copying unbounded model content. */
function terminalSnapshot(
  initial: DiorPhaseRunSnapshot,
  status: DiorPhaseRunSnapshot['status'],
  values: {
    leaderRunId?: string | undefined
    workflowRunId?: string | undefined
    stopReason?: string | undefined
    result?: { readonly digest: string; readonly size: number } | undefined
    failure?: { readonly code: string; readonly message: string } | undefined
  },
): DiorPhaseRunSnapshot {
  return {
    ...initial,
    revision: initial.revision + 1,
    status,
    ...values.leaderRunId === undefined ? {} : { leaderRunId: values.leaderRunId as NonNullable<DiorPhaseRunSnapshot['leaderRunId']> },
    ...values.workflowRunId === undefined ? {} : { workflowRunId: values.workflowRunId },
    ...values.stopReason === undefined ? {} : { stopReason: values.stopReason.slice(0, 64) },
    ...values.result === undefined ? {} : { result: values.result },
    ...values.failure === undefined ? {} : { failure: values.failure },
  }
}

/** Build the exact leader prompt from detached request values. */
function leaderPrompt(request: ResolvedPhaseRunRequest): string {
  const artifacts = JSON.stringify(request.artifactRefs)
  return [
    `You are the Dior-agent ${request.kind} node leader.`,
    `Current node contract: ${NODE_CONTRACTS[request.kind].leaderContract}`,
    `The workflow and every child it starts must perform only this ${request.kind} node's duties; never perform another node's duties.`,
    ...request.instructions === undefined ? [] : [`Node instructions: ${request.instructions}`],
    'Return exactly one JSON object with keys meta, script, and args.',
    'The script must be a DSH workflow body. Prefer raw JSON with { as the first character and } as the last; a single json fence is tolerated, but no prose is allowed.',
    'Do not use tools or inspect the filesystem; generate the workflow directly from this complete contract.',
    'The script runs inside an async function with globals agent(prompt, opts?), parallel(thunks), pipeline(items, ...stages), phase(title), log(message), and args.',
    'The script may start several children and synthesize their outputs; every child inherits this node\'s provider, model, and reasoning effort.',
    'Never write provider, model, or reasoningEffort anywhere in the script; a script naming one of them is rejected and no workflow runs.',
    'agent() resolves to child text or null on child failure. The workflow must return exactly { decision, summary }, where decision is pass, changes_requested, or blocked.',
    'Never copy unbounded child output into summary; retain at most 512 characters of actionable child feedback.',
    'A minimal valid script is:',
    `const child = await agent('Perform this ${request.kind} node for the supplied objective.', { label: '${request.kind}' })`,
    `if (child === null) return { decision: 'blocked', summary: '${request.kind} child failed' }`,
    `return { decision: 'pass', summary: '${request.kind} child completed' }`,
    'Put that body (adapted to the objective) in the JSON script string; meta needs non-empty name and description, and args must be plain JSON.',
    `Objective: ${request.objective}`,
    `Input artifact references: ${artifacts}`,
  ].join('\n')
}

/** Service dependencies are looked up at each operation so stale service handles cannot survive HMR. */
interface Dependencies {
  readonly subagents: SubagentRuntime
  readonly workflows: WorkflowEngine
  readonly sessions: SessionStore
}

/** Holder-owned node execution service. */
export class DiorPhaseRunnerService extends TypertRemoteService {
  static inject = ['agents']

  static Config: z<Config> = z.object({
    maxObjectiveLength: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxObjectiveLength),
    maxTextLength: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxTextLength),
    maxArtifactRefs: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxArtifactRefs),
    maxArtifactIdLength: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxArtifactIdLength),
    maxArtifactDigestLength: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxArtifactDigestLength),
    maxFailureMessageLength: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxFailureMessageLength),
    maxLeaderOutputBytes: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxLeaderOutputBytes),
    maxWorkflowScriptBytes: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxWorkflowScriptBytes),
    maxWorkflowArgsBytes: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxWorkflowArgsBytes),
    maxWorkflowResultBytes: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxWorkflowResultBytes),
    maxWorkflowItems: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxWorkflowItems),
    maxTotalAgents: z.number().step(1).min(1).default(DEFAULT_LIMITS.maxTotalAgents),
    disposalTimeoutMs: z.number().step(1).min(1).default(DEFAULT_LIMITS.disposalTimeoutMs),
  })

  private readonly config: ResolvedConfig
  private readonly active = new Set<ActivePhaseRun>()
  private readonly reservations = new Set<string>()
  private disposed = false

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'diorPhaseRunner')
    this.config = this.resolveConfig(config)
    ctx.effect(() => async () => {
      this.disposed = true
      for (const run of this.active) run.cancel('Dior node runner is unloading')
      const pending = [...this.active].map(run => run.dispose())
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.config.disposalTimeoutMs)
          timer.unref()
        }),
      ])
    }, 'diorPhaseRunner.lifecycle()')
    ctx.inject(['sessionProjections'], (projectionCtx: Context & { sessionProjections: SessionProjectionRegistry }) => {
      const stateSchema = {
        parse(value: unknown): DiorPhaseRunProjection {
          if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid projection state')
          const record = value as Record<string, unknown>
          if (typeof record['rootSessionId'] !== 'string' || !Array.isArray(record['runs'])) throw new Error('invalid projection state')
          return value as DiorPhaseRunProjection
        },
      }
      projectionCtx.sessionProjections.register<'diorPhaseRuns', DiorPhaseRunProjection>({
        key: 'diorPhaseRuns',
        stateSchema: stateSchema as never,
        init: header => ({ rootSessionId: header.id, runs: [] }),
        apply: applyDiorPhaseRunProjection,
        wire: { viewSchema: stateSchema as never, view: state => state },
        stateVersion: 1,
      })
    })
  }

  /**
   * Reconstruct current node attempts from the exact live Agent's root Session.
   * @param agent - Exact live root Agent whose attempts are requested.
   * @returns Detached attempts in durable event order.
   */
  view(agent: Agent): readonly DiorPhaseRunSnapshot[] {
    this.assertLive(agent)
    return foldDiorPhaseRuns(agent.id, agent.session.events)
  }

  /**
   * Return the Remote-safe current attempt view.
   * @param agent - Exact live root Agent resolved by the Typert authority boundary.
   * @returns Detached attempts or a sanitized Remote rejection.
   */
  @Remote('view')
  remoteView(agent: Agent): DiorPhaseRunRemoteResult<readonly DiorPhaseRunSnapshot[]> {
    try {
      return { ok: true, value: this.view(agent) }
    } catch (_error) {
      return {
        ok: false,
        error: { code: 'dior-phase-rejected', message: 'Dior node view is unavailable' },
      }
    }
  }

  /**
   * Validate, durably mark, and launch one node attempt.
   * @param agent - exact live Agent authority.
   * @param request - node identity and kind, task, profile, objective, input refs, and bounds.
   * @returns holder-owned handle whose result never rejects.
   */
  async start(agent: Agent, request: DiorPhaseRunRequest): Promise<DiorPhaseRunHandle> {
    const spec = resolveRequest(request, this.config)
    this.assertLive(agent)
    if (this.disposed) throw new DiorPhaseRunError('Dior node runner is disposed', 'DIOR_PHASE_DISPOSED')
    const dependencies = this.dependencies()
    this.assertNotAborted(spec.signal)
    const attemptKey = `${agent.id}\u0000${spec.nodeId}\u0000${spec.taskId}\u0000${spec.attemptId}`
    if (foldDiorPhaseRuns(agent.id, agent.session.events).some(run => (
      `${run.rootSessionId}\u0000${run.nodeId}\u0000${run.taskId}\u0000${run.attemptId}` === attemptKey
    )) || this.reservations.has(attemptKey)) {
      throw new DiorPhaseRunError('Dior node attempt already exists', 'DIOR_PHASE_DUPLICATE_ATTEMPT')
    }
    this.reservations.add(attemptKey)
    const initial = initialSnapshot(agent, spec)
    const run = this.createHandle(agent, spec, initial, dependencies)
    this.active.add(run)
    try {
      await this.appendAndFlush(agent, { version: 1, kind: 'start', run: initial }, spec.signal)
      this.reservations.delete(attemptKey)
      if (run.controller.signal.aborted) {
        throw new DiorPhaseRunError('Dior node runner is disposed', 'DIOR_PHASE_DISPOSED')
      }
      run.launched = true
      void this.execute(run, dependencies)
      return run
    } catch (error: unknown) {
      this.reservations.delete(attemptKey)
      this.active.delete(run)
      run.setupFailure = { run: terminalSnapshot(initial, 'failed', { failure: failureFor(error, 'durability', this.config.maxFailureMessageLength) }) }
      run.settle(run.setupFailure)
      await run.dispose()
      throw error
    }
  }

  /** Validate direct config independently from Loader defaults. */
  private resolveConfig(config: Config): ResolvedConfig {
    const merged = { ...DEFAULT_LIMITS, ...config }
    const keys = Object.keys(config)
    if (keys.some(key => !(key in DEFAULT_LIMITS))) {
      throw new DiorPhaseRunError('Dior node runner config contains an unknown field', 'DIOR_PHASE_INVALID_CONFIG')
    }
    const values = {} as ResolvedConfig
    for (const key of Object.keys(DEFAULT_LIMITS) as (keyof typeof DEFAULT_LIMITS)[]) {
      const value = merged[key]
      if (!Number.isSafeInteger(value) || value < 1 || value > HARD_LIMITS[key]) {
        throw new DiorPhaseRunError('Dior node runner config contains an invalid limit', 'DIOR_PHASE_INVALID_CONFIG')
      }
      values[key] = value
    }
    return values
  }

  /** Resolve optional runtime services, preserving a typed NOT_READY denial. */
  private dependencies(): Dependencies {
    const subagents = this.ctx.get('subagents')
    const workflows = this.ctx.get('workflowEngine')
    const sessions = this.ctx.get('sessions')
    if (subagents === undefined || workflows === undefined || sessions === undefined) {
      throw new DiorPhaseRunError('Dior node runner dependencies are unavailable', 'DIOR_PHASE_NOT_READY')
    }
    return { subagents, workflows, sessions }
  }

  /** Create one holder-owned operation with cancellation wired before admission. */
  private createHandle(
    agent: Agent,
    request: ResolvedPhaseRunRequest,
    initial: DiorPhaseRunSnapshot,
    dependencies: Dependencies,
  ): ActivePhaseRun {
    const controller = new AbortController()
    let resolveResult!: (value: DiorPhaseRunResult) => void
    const result = new Promise<DiorPhaseRunResult>((resolve) => { resolveResult = resolve })
    let settled = false
    let disposed: Promise<void> | undefined
    let leaderDisposal: Promise<void> | undefined
    let workflowDisposal: Promise<void> | undefined
    const run = {
      id: initial.id,
      attemptId: initial.attemptId,
      initial,
      request,
      agent,
      controller,
      leader: undefined,
      workflow: undefined,
      disposeLeader: (): Promise<void> => {
        if (leaderDisposal !== undefined) return leaderDisposal
        const leader = run.leader
        if (leader === undefined) return Promise.resolve()
        leaderDisposal = Promise.resolve().then(() => leader.dispose())
        return leaderDisposal
      },
      disposeWorkflow: (): Promise<void> => {
        if (workflowDisposal !== undefined) return workflowDisposal
        const workflow = run.workflow
        if (workflow === undefined) return Promise.resolve()
        workflowDisposal = Promise.resolve().then(() => workflow.dispose())
        return workflowDisposal
      },
      launched: false,
      result,
      cancel: (reason?: string): void => {
        if (settled) return
        if (!controller.signal.aborted) controller.abort(reason ?? 'Dior node run cancelled')
        run.workflow?.cancel('Dior node run cancelled')
        void run.disposeLeader().catch(() => undefined)
      },
      dispose: (): Promise<void> => {
        if (disposed !== undefined) return disposed
        run.cancel('Dior node run disposed')
        disposed = (async () => {
          if (!run.launched && run.setupFailure === undefined) {
            run.setupFailure = {
              run: terminalSnapshot(initial, 'cancelled', { stopReason: 'cancelled' }),
            }
            run.settle(run.setupFailure)
          }
          await result
          await Promise.allSettled([
            run.disposeLeader(),
            run.disposeWorkflow(),
          ])
        })()
        return disposed
      },
      settle: (value: DiorPhaseRunResult): void => {
        if (settled) return
        settled = true
        resolveResult(value)
        this.active.delete(run)
      },
    } as ActivePhaseRun
    const onAbort = (): void => { run.cancel('Dior node run cancelled') }
    /* v8 ignore next -- start() checks a pre-aborted signal before creating this handle. */
    if (request.signal?.aborted === true) controller.abort('Dior node run cancelled')
    else request.signal?.addEventListener('abort', onAbort, { once: true })
    void result.finally(() => { request.signal?.removeEventListener('abort', onAbort) })
    void dependencies
    return run
  }

  /** Execute leader → strict workflow parse → workflow engine with one settlement owner. */
  private async execute(run: ActivePhaseRun, dependencies: Dependencies): Promise<void> {
    let terminal = terminalSnapshot(run.initial, 'failed', {
      failure: failureFor(undefined, 'leader', this.config.maxFailureMessageLength),
    })
    let value: unknown
    let leaderRunId: string | undefined
    let workflowRunId: string | undefined
    let stopReason: string | undefined
    let cleanupFailure: unknown
    try {
      this.assertNotAborted(run.controller.signal)
      const leader = await dependencies.subagents.start(run.request.profile.providerName, {
        label: `dior-${run.request.kind}-leader`,
        prompt: [{ type: 'text', text: leaderPrompt(run.request) }],
        parent: run.agent,
        signal: run.controller.signal,
        agentOptions: {
          model: run.request.profile.model,
          reasoningEffort: ReasoningEffortId(run.request.profile.reasoningEffort),
        },
      })
      run.leader = leader
      leaderRunId = String(leader.id)
      const leaderResult = await leader.result
      stopReason = resultStopReason(leaderResult)
      if (leaderResult.stopReason !== 'completed') {
        throw new DiorPhaseRunError('Dior leader did not complete', 'DIOR_PHASE_LEADER_FAILED')
      }
      const leaderOutput = leaderText(leaderResult.output, run.request.bounds.maxLeaderOutputBytes)
      const workflow = parseDshWorkflow(leaderOutput, run.request.bounds, this.config)
      await run.disposeLeader()
      run.leader = undefined
      this.assertNotAborted(run.controller.signal)
      const workflowRun = dependencies.workflows.start({
        meta: workflow.meta,
        script: workflow.script,
        args: workflow.args,
        subagentProvider: run.request.profile.providerName,
        subagentModel: run.request.profile.model,
        subagentReasoningEffort: ReasoningEffortId(run.request.profile.reasoningEffort),
        maxTotalAgents: run.request.bounds.maxTotalAgents,
        parent: run.agent,
        signal: run.controller.signal,
      })
      run.workflow = workflowRun
      workflowRunId = String(workflowRun.id)
      const workflowResult = await workflowRun.result
      stopReason = resultStopReason(workflowResult)
      if (workflowResult.stopReason !== 'completed') {
        throw new DiorPhaseRunError('Dior workflow did not complete', 'DIOR_PHASE_WORKFLOW_FAILED')
      }
      value = boundWorkflowResult(workflowResult.value, run.request.bounds)
      terminal = terminalSnapshot(run.initial, 'completed', {
        leaderRunId,
        workflowRunId,
        stopReason,
        result: digestJson(value),
      })
    } catch (error: unknown) {
      const cancelled = isAbort(error, run.controller.signal)
      const fallback = cancelled
        ? 'cancelled'
        : error instanceof DiorPhaseRunError && error.code === 'DIOR_PHASE_ROUTE_OVERRIDE'
          ? 'route-override'
          : error instanceof DiorPhaseRunError && error.code === 'DIOR_PHASE_OUTPUT_INVALID'
            ? 'output'
            : error instanceof DiorPhaseRunError && error.code === 'DIOR_PHASE_WORKFLOW_FAILED'
              ? 'workflow'
              : 'leader'
      terminal = terminalSnapshot(run.initial, cancelled ? 'cancelled' : 'failed', {
        leaderRunId,
        workflowRunId,
        stopReason: cancelled ? 'cancelled' : stopReason,
        failure: failureFor(error, fallback, this.config.maxFailureMessageLength),
      })
    } finally {
      const cleanup = await Promise.allSettled([run.disposeLeader(), run.disposeWorkflow()])
      cleanupFailure = cleanup.find(item => item.status === 'rejected')
      run.leader = undefined
      run.workflow = undefined
    }
    if (cleanupFailure !== undefined && terminal.status === 'completed') {
      terminal = terminalSnapshot(run.initial, 'failed', {
        leaderRunId,
        workflowRunId,
        stopReason,
        failure: failureFor(cleanupFailure, 'workflow', this.config.maxFailureMessageLength),
      })
      value = undefined
    }
    const settled = await this.publishTerminal(run.agent, terminal, value, dependencies.sessions)
    run.settle(settled)
  }

  /** Publish a terminal event, degrading a false/failed flush to durable failure. */
  private async publishTerminal(
    agent: Agent,
    terminal: DiorPhaseRunSnapshot,
    value: unknown,
    sessions: SessionStore,
  ): Promise<DiorPhaseRunResult> {
    try {
      const kind: DiorPhaseRunChange['kind'] = terminal.status === 'failed' ? 'failure' : 'end'
      await this.appendAndFlushWith(sessions, agent, { version: 1, kind, run: terminal })
      return {
        run: terminal,
        ...terminal.status === 'completed' ? { value: structuredClone(value) } : {},
      }
    } catch (error: unknown) {
      if (terminal.status === 'failed') return { run: terminal }
      const failed = terminalSnapshot(terminal, 'failed', {
        leaderRunId: terminal.leaderRunId,
        workflowRunId: terminal.workflowRunId,
        failure: failureFor(error, 'durability', this.config.maxFailureMessageLength),
      })
      try {
        await this.appendAndFlushWith(sessions, agent, { version: 1, kind: 'failure', run: failed })
      } catch {
        // The result remains failed: a false/failed flush is never reported as success.
      }
      return { run: failed }
    }
  }

  /** Append one log-only event and require at least one successful flush listener. */
  private async appendAndFlush(agent: Agent, change: DiorPhaseRunChange, signal?: AbortSignal): Promise<void> {
    this.assertNotAborted(signal)
    const sessions = this.ctx.get('sessions')
    /* v8 ignore next -- dependencies() admits this helper only with a live SessionStore. */
    if (sessions === undefined) throw new DiorPhaseRunError('Dior node Session service is unavailable', 'DIOR_PHASE_NOT_READY')
    try {
      await this.appendAndFlushWith(sessions, agent, change)
    } catch (error: unknown) {
      if (error instanceof DiorPhaseRunError) throw error
      throw new DiorPhaseRunError('Dior node Session durability is unavailable', 'DIOR_PHASE_DURABILITY_UNAVAILABLE')
    }
  }

  /** SessionStore-aware append helper used by both start and terminal settlement. */
  private async appendAndFlushWith(sessions: SessionStore, agent: Agent, change: DiorPhaseRunChange): Promise<void> {
    agent.session.append('dior/node-run', change)
    const flushed = await sessions.flush(agent.session)
    if (!flushed) throw new DiorPhaseRunError('Dior node Session durability is unavailable', 'DIOR_PHASE_DURABILITY_UNAVAILABLE')
  }

  /** Require an exact live Agent object, not merely a matching session id. */
  private assertLive(agent: Agent): void {
    const agents = this.ctx.get('agents') as { get(id: Agent['id']): Agent | undefined } | undefined
    if (agents?.get(agent.id) !== agent) {
      throw new DiorPhaseRunError('Dior node Agent is not live', 'DIOR_PHASE_AGENT_NOT_LIVE')
    }
  }

  /** Cancel before every externally visible effect. */
  private assertNotAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted === true) throw new DiorPhaseRunError('Dior node run was cancelled', 'DIOR_PHASE_ABORTED')
  }
}

const HARD_LIMITS: Record<keyof typeof DEFAULT_LIMITS, number> = {
  maxObjectiveLength: 16_384,
  maxTextLength: 256,
  maxArtifactRefs: 64,
  maxArtifactIdLength: 256,
  maxArtifactDigestLength: 256,
  maxFailureMessageLength: 512,
  maxLeaderOutputBytes: 1_048_576,
  maxWorkflowScriptBytes: 1_048_576,
  maxWorkflowArgsBytes: 1_048_576,
  maxWorkflowResultBytes: 1_048_576,
  maxWorkflowItems: 4_096,
  maxTotalAgents: 1_000,
  disposalTimeoutMs: 60_000,
}

export default DiorPhaseRunnerService
