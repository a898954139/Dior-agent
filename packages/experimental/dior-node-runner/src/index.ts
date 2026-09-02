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
import { DiorNodeRunError } from './error.ts'
import {
  applyDiorNodeRunProjection,
  foldDiorNodeRuns,
} from './fold.ts'
import { NODE_CONTRACTS, VERDICT_NODE_KINDS } from './contracts.ts'
import {
  boundWorkflowResult,
  DEFAULT_LIMITS,
  failureFor,
  leaderText,
  parseDshWorkflow,
  resolveDispatchProvider,
  resolveProviderDispatch,
  resolveRequest,
} from './validation.ts'
import { digestJson, digestText } from './json.ts'
import type { ResolvedConfig, ResolvedNodeRunRequest } from './validation.ts'
import type {
  Config,
  DiorProviderDispatchRule,
  DiorNodeLeaderOutputArgs,
  DiorNodeRunChange,
  DiorNodeRunHandle,
  DiorNodeRunProjection,
  DiorNodeRunRemoteResult,
  DiorNodeRunRequest,
  DiorNodeRunResult,
  DiorNodeRunSnapshot,
} from './types.ts'
import { DiorNodeAttemptId, DiorNodeRunId } from './runtime.ts'

// Type-only imports install the Host service declarations without importing optional runtime packages.
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-workflow'

export type * from './types.ts'
export { DiorNodeAttemptId, DiorNodeRunId } from './runtime.ts'
export { DiorNodeRunError } from './error.ts'
export {
  applyDiorNodeRunEvent,
  applyDiorNodeRunProjection,
  decodeDiorNodeRunChange,
  emptyDiorNodeRunFoldState,
  foldDiorNodeRuns,
  isDiorNodeRunEvent,
} from './fold.ts'
export { FORBIDDEN_AGENT_OPTIONS } from './validation.ts'
export { NODE_CONTRACTS, VERDICT_NODE_KINDS, isMutatingKind, nodeKinds } from './contracts.ts'
export type { DiorNodeContract, DiorNodeDuty } from './contracts.ts'
export {
  boundWorkflowResult,
  leaderText,
  parseDshWorkflow,
  resolveBounds,
  resolveConfig,
  resolveDispatchProvider,
  resolveProfile,
  resolveProviderDispatch,
  resolveRequest,
  resolveWorktreePath,
} from './validation.ts'
export { boundedJsonSnapshot, digestJson, digestText } from './json.ts'
export type {
  DshWorkflow,
  ResolvedConfig,
  ResolvedNodeRunRequest,
  ResolvedProviderDispatch,
  ResolvedProviderDispatchEntry,
} from './validation.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    diorNodeRunner: DiorNodeRunnerService
  }
}

/** Active run implementation; only this holder can cancel or dispose its children. */
interface ActiveNodeRun extends DiorNodeRunHandle {
  readonly initial: DiorNodeRunSnapshot
  readonly request: ResolvedNodeRunRequest
  readonly agent: Agent
  readonly controller: AbortController
  leader: SubagentRun | undefined
  workflow: WorkflowRun | undefined
  disposeLeader(): Promise<void>
  disposeWorkflow(): Promise<void>
  launched: boolean
  setupFailure?: DiorNodeRunResult
  settle(value: DiorNodeRunResult): void
}

/** The stable fixed task identity is carried by the request, not mutated by this service. */
function initialSnapshot(agent: Agent, request: ResolvedNodeRunRequest): DiorNodeRunSnapshot {
  const runId = DiorNodeRunId(`dior-node-run-${randomUUID()}`)
  /* v8 ignore next -- resolveRequest always supplies a non-empty attempt id. */
  const attemptId = request.attemptId || DiorNodeAttemptId(`attempt-${randomUUID()}`)
  return {
    id: runId,
    revision: 1,
    rootSessionId: agent.id,
    nodeId: request.nodeId,
    kind: request.kind,
    taskId: request.taskId as DiorNodeRunSnapshot['taskId'],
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
  return signal.aborted || error instanceof DiorNodeRunError && error.code === 'DIOR_PHASE_ABORTED'
}

/**
 * Construct a terminal immutable snapshot. Every value stays bounded by the
 * run's own limits; `leaderOutput` is the one field that copies bounded
 * model-produced content verbatim (the workflow that actually ran) rather
 * than a digest alone, because it is otherwise unreconstructable.
 */
function terminalSnapshot(
  initial: DiorNodeRunSnapshot,
  status: DiorNodeRunSnapshot['status'],
  values: {
    leaderRunId?: string | undefined
    workflowRunId?: string | undefined
    stopReason?: string | undefined
    leaderOutput?: DiorNodeRunSnapshot['leaderOutput']
    result?: { readonly digest: string; readonly size: number } | undefined
    failure?: { readonly code: string; readonly message: string } | undefined
  },
): DiorNodeRunSnapshot {
  return {
    ...initial,
    revision: initial.revision + 1,
    status,
    ...values.leaderRunId === undefined ? {} : { leaderRunId: values.leaderRunId as NonNullable<DiorNodeRunSnapshot['leaderRunId']> },
    ...values.workflowRunId === undefined ? {} : { workflowRunId: values.workflowRunId },
    ...values.stopReason === undefined ? {} : { stopReason: values.stopReason.slice(0, 64) },
    ...values.leaderOutput === undefined ? {} : { leaderOutput: values.leaderOutput },
    ...values.result === undefined ? {} : { result: values.result },
    ...values.failure === undefined ? {} : { failure: values.failure },
  }
}

/** Build the exact leader prompt from detached request values. */
function leaderPrompt(request: ResolvedNodeRunRequest): string {
  const artifacts = JSON.stringify(request.artifactRefs)
  const verdictKind = VERDICT_NODE_KINDS.includes(request.kind)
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
    'Never set provider, model, or reasoningEffort on agent(); the run rejects any child that is given one, however the option is written, and the workflow then fails.',
    'agent() resolves to child text or null on child failure. The workflow must return exactly { decision, summary }, where decision is pass, changes_requested, or blocked.',
    // The child's own verdict is authoritative: the workflow only carries it forward, never
    // reinterprets or downgrades it (dior-controller trusts the returned decision as the fact,
    // falling back to a `decision:` line parsed from the summary only on a mismatch — it checks
    // the LAST non-empty line first, exactly the line this prompt tells a child to end with).
    ...verdictKind
      ? [
        'This is a verdict-kind node: every child that judges the work under review must END its reply with exactly one line `decision: pass`, `decision: changes_requested`, or `decision: blocked`, stating that child\'s own verdict — that trailing line is what is checked, never a `decision:`-shaped line earlier in the reply.',
        'The workflow\'s returned decision must be exactly the verdict the judging child stated, never a different one: never downgrade changes_requested to blocked, and never return blocked unless the child itself said blocked, returned null, or the workflow could not run the review at all.',
        'The workflow\'s returned summary must be the judging child\'s full reply text unchanged, apart from the 1800-character condensation described below — never a sentence the workflow writes itself describing what the child said.',
        'Never invent a verdict when the child\'s reply carries no `decision:` line or an unparseable one: that is not a pass, not a changes_requested, and not a blocked — it is this node\'s own fault, not a verdict on the work under review. Throw an Error in that case (a plain `throw new Error(...)`, not a returned decision) so the run records it as a provider fault and retries the node; never guess a decision to keep the workflow returning normally.',
      ]
      : [],
    'Examples of each decision, adapted to the objective:',
    `const child = await agent('Perform this ${request.kind} node for the supplied objective.', { label: '${request.kind}' })`,
    `if (child === null) return { decision: 'blocked', summary: '${request.kind} child failed' }`,
    ...verdictKind
      ? [
        "// The child's own reply ends with one of: decision: pass | decision: changes_requested | decision: blocked — read the LAST such line, never the first.",
        "const verdictLine = child.trim().split('\\n').map(line => line.trim()).filter(Boolean).at(-1) ?? ''",
        'const verdict = /^decision:\\s*(pass|changes_requested|blocked)\\b/i.exec(verdictLine)?.[1]?.toLowerCase()',
        "if (verdict === undefined) throw new Error('no verdict line')",
        'return { decision: verdict, summary: child }',
      ]
      : [`return { decision: 'pass', summary: '${request.kind} child completed' }`],
    // 1800 keeps compliant summaries under the controller's 4096-character retention default so the deliverable is never cut mid-sentence.
    'The summary is this node\'s entire deliverable to downstream nodes: make it self-contained within 1800 characters, synthesizing child output rather than pasting it raw; anything longer is cut off mid-sentence before downstream nodes read it.',
    'The summary text is composed at run time, so place the budget where the text is written: instruct the child that drafts the deliverable to stay within 1800 characters.',
    'Enforce the budget in the script: when the drafted text exceeds 1800 characters, start one more child to condense it below the budget and return the condensed deliverable; never return longer text.',
    'Put a script body like the examples above (adapted to the objective) in the JSON script string; meta needs non-empty name and description, and args must be plain JSON.',
    `Objective: ${request.objective}`,
    `Input artifact references: ${artifacts}`,
  ].join('\n')
}

/**
 * One (provider kind, duty) pair and the registered provider serving it. A
 * deployment lists only the pairs its graphs reach; a pair a run does need but
 * no rule names fails closed at dispatch.
 */
const PROVIDER_DISPATCH_RULE: z<DiorProviderDispatchRule> = z.object({
  kind: z.union(['claude-code', 'codex', 'deepseek'] as const).required(),
  duty: z.union(['read-only', 'write'] as const).required(),
  provider: z.string().min(1).required(),
})

/** Service dependencies are looked up at each operation so stale service handles cannot survive HMR. */
interface Dependencies {
  readonly subagents: SubagentRuntime
  readonly workflows: WorkflowEngine
  readonly sessions: SessionStore
}

/** Holder-owned node execution service. */
export class DiorNodeRunnerService extends TypertRemoteService {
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
    providerDispatch: z.array(PROVIDER_DISPATCH_RULE),
  })

  private readonly config: ResolvedConfig
  private readonly active = new Set<ActiveNodeRun>()
  private readonly reservations = new Set<string>()
  private disposed = false

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'diorNodeRunner')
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
    }, 'diorNodeRunner.lifecycle()')
    ctx.inject(['sessionProjections'], (projectionCtx: Context & { sessionProjections: SessionProjectionRegistry }) => {
      const stateSchema = {
        parse(value: unknown): DiorNodeRunProjection {
          if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid projection state')
          const record = value as Record<string, unknown>
          if (typeof record['rootSessionId'] !== 'string' || !Array.isArray(record['runs'])) throw new Error('invalid projection state')
          return value as DiorNodeRunProjection
        },
      }
      projectionCtx.sessionProjections.register<'diorNodeRuns', DiorNodeRunProjection>({
        key: 'diorNodeRuns',
        stateSchema: stateSchema as never,
        init: header => ({ rootSessionId: header.id, runs: [] }),
        apply: applyDiorNodeRunProjection,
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
  view(agent: Agent): readonly DiorNodeRunSnapshot[] {
    this.assertLive(agent)
    return foldDiorNodeRuns(agent.id, agent.session.events)
  }

  /**
   * Return the Remote-safe current attempt view.
   * @param agent - Exact live root Agent resolved by the Typert authority boundary.
   * @returns Detached attempts or a sanitized Remote rejection.
   */
  @Remote('view')
  remoteView(agent: Agent): DiorNodeRunRemoteResult<readonly DiorNodeRunSnapshot[]> {
    try {
      return { ok: true, value: this.view(agent) }
    } catch (_error) {
      return {
        ok: false,
        error: { code: 'dior-node-rejected', message: 'Dior node view is unavailable' },
      }
    }
  }

  /**
   * Validate, durably mark, and launch one node attempt.
   * @param agent - exact live Agent authority.
   * @param request - node identity and kind, task, profile, objective, input refs, and bounds.
   * @returns holder-owned handle whose result never rejects.
   */
  async start(agent: Agent, request: DiorNodeRunRequest): Promise<DiorNodeRunHandle> {
    const spec = resolveRequest(request, this.config)
    this.assertLive(agent)
    if (this.disposed) throw new DiorNodeRunError('Dior node runner is disposed', 'DIOR_PHASE_DISPOSED')
    const dependencies = this.dependencies()
    this.assertNotAborted(spec.signal)
    const attemptKey = `${agent.id}\u0000${spec.nodeId}\u0000${spec.taskId}\u0000${spec.attemptId}`
    if (foldDiorNodeRuns(agent.id, agent.session.events).some(run => (
      `${run.rootSessionId}\u0000${run.nodeId}\u0000${run.taskId}\u0000${run.attemptId}` === attemptKey
    )) || this.reservations.has(attemptKey)) {
      throw new DiorNodeRunError('Dior node attempt already exists', 'DIOR_PHASE_DUPLICATE_ATTEMPT')
    }
    this.reservations.add(attemptKey)
    const initial = initialSnapshot(agent, spec)
    const run = this.createHandle(agent, spec, initial, dependencies)
    this.active.add(run)
    try {
      await this.appendAndFlush(agent, { version: 1, kind: 'start', run: initial }, spec.signal)
      this.reservations.delete(attemptKey)
      if (run.controller.signal.aborted) {
        throw new DiorNodeRunError('Dior node runner is disposed', 'DIOR_PHASE_DISPOSED')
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
    if (keys.some(key => !(key in DEFAULT_LIMITS) && key !== 'providerDispatch')) {
      throw new DiorNodeRunError('Dior node runner config contains an unknown field', 'DIOR_PHASE_INVALID_CONFIG')
    }
    const values = {} as Record<keyof typeof DEFAULT_LIMITS, number>
    for (const key of Object.keys(DEFAULT_LIMITS) as (keyof typeof DEFAULT_LIMITS)[]) {
      const value = merged[key]
      if (!Number.isSafeInteger(value) || value < 1 || value > HARD_LIMITS[key]) {
        throw new DiorNodeRunError('Dior node runner config contains an invalid limit', 'DIOR_PHASE_INVALID_CONFIG')
      }
      values[key] = value
    }
    return { ...values, providerDispatch: resolveProviderDispatch(config.providerDispatch) }
  }

  /** Resolve optional runtime services, preserving a typed NOT_READY denial. */
  private dependencies(): Dependencies {
    const subagents = this.ctx.get('subagents')
    const workflows = this.ctx.get('workflowEngine')
    const sessions = this.ctx.get('sessions')
    if (subagents === undefined || workflows === undefined || sessions === undefined) {
      throw new DiorNodeRunError('Dior node runner dependencies are unavailable', 'DIOR_PHASE_NOT_READY')
    }
    return { subagents, workflows, sessions }
  }

  /** Create one holder-owned operation with cancellation wired before admission. */
  private createHandle(
    agent: Agent,
    request: ResolvedNodeRunRequest,
    initial: DiorNodeRunSnapshot,
    dependencies: Dependencies,
  ): ActiveNodeRun {
    const controller = new AbortController()
    let resolveResult!: (value: DiorNodeRunResult) => void
    const result = new Promise<DiorNodeRunResult>((resolve) => { resolveResult = resolve })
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
      settle: (value: DiorNodeRunResult): void => {
        if (settled) return
        settled = true
        resolveResult(value)
        this.active.delete(run)
      },
    } as ActiveNodeRun
    const onAbort = (): void => { run.cancel('Dior node run cancelled') }
    /* v8 ignore next -- start() checks a pre-aborted signal before creating this handle. */
    if (request.signal?.aborted === true) controller.abort('Dior node run cancelled')
    else request.signal?.addEventListener('abort', onAbort, { once: true })
    void result.finally(() => { request.signal?.removeEventListener('abort', onAbort) })
    void dependencies
    return run
  }

  /** Execute leader → strict workflow parse → workflow engine with one settlement owner. */
  private async execute(run: ActiveNodeRun, dependencies: Dependencies): Promise<void> {
    let terminal = terminalSnapshot(run.initial, 'failed', {
      failure: failureFor(undefined, 'leader', this.config.maxFailureMessageLength),
    })
    let value: unknown
    let leaderRunId: string | undefined
    let workflowRunId: string | undefined
    let stopReason: string | undefined
    let leaderOutput: DiorNodeRunSnapshot['leaderOutput']
    let cleanupFailure: unknown
    try {
      this.assertNotAborted(run.controller.signal)
      // The profile names a provider KIND; the deployment map names which
      // registered provider serves that kind under this node's duty, so an
      // audit and an implementation on the same kind can carry different
      // permissions. The leader and every workflow child resolve the same one.
      const provider = resolveDispatchProvider(
        this.config.providerDispatch,
        run.request.profile.provider,
        NODE_CONTRACTS[run.request.kind].duty,
      )
      const leader = await dependencies.subagents.start(provider, {
        label: `dior-${run.request.kind}-leader`,
        prompt: [{ type: 'text', text: leaderPrompt(run.request) }],
        parent: run.agent,
        signal: run.controller.signal,
        ...run.request.worktreePath === undefined ? {} : { cwd: run.request.worktreePath },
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
        throw new DiorNodeRunError('Dior leader did not complete', 'DIOR_PHASE_LEADER_FAILED')
      }
      const leaderResponseText = leaderText(leaderResult.output, run.request.bounds.maxLeaderOutputBytes)
      const workflow = parseDshWorkflow(leaderResponseText, run.request.bounds, this.config)
      // workflow.args is DshWorkflow's `unknown` (the workflow engine's own start
      // request shape); parseDshWorkflow already validated it as acyclic plain JSON
      // via boundedJsonSnapshot, which is exactly what DiorNodeLeaderOutputArgs states.
      leaderOutput = { ...workflow, args: workflow.args as DiorNodeLeaderOutputArgs, ...digestJson(workflow) }
      await run.disposeLeader()
      run.leader = undefined
      this.assertNotAborted(run.controller.signal)
      const workflowRun = dependencies.workflows.start({
        meta: workflow.meta,
        script: workflow.script,
        args: workflow.args,
        subagentProvider: provider,
        subagentModel: run.request.profile.model,
        subagentReasoningEffort: ReasoningEffortId(run.request.profile.reasoningEffort),
        ...run.request.worktreePath === undefined ? {} : { subagentCwd: run.request.worktreePath },
        // The node profile is the single route for this node and every child
        // under it. The engine enforces that against each resolved `agent()`
        // options object, which is the only place a computed or spread route
        // key is visible.
        childRouteLocked: true,
        maxTotalAgents: run.request.bounds.maxTotalAgents,
        parent: run.agent,
        signal: run.controller.signal,
      })
      run.workflow = workflowRun
      workflowRunId = String(workflowRun.id)
      const workflowResult = await workflowRun.result
      stopReason = resultStopReason(workflowResult)
      if (workflowResult.stopReason !== 'completed') {
        throw new DiorNodeRunError('Dior workflow did not complete', 'DIOR_PHASE_WORKFLOW_FAILED')
      }
      value = boundWorkflowResult(workflowResult.value, run.request.bounds)
      terminal = terminalSnapshot(run.initial, 'completed', {
        leaderRunId,
        workflowRunId,
        stopReason,
        leaderOutput,
        result: digestJson(value),
      })
    } catch (error: unknown) {
      const cancelled = isAbort(error, run.controller.signal)
      const fallback = cancelled
        ? 'cancelled'
        : error instanceof DiorNodeRunError && error.code === 'DIOR_PHASE_ROUTE_OVERRIDE'
          ? 'route-override'
          : error instanceof DiorNodeRunError && error.code === 'DIOR_PHASE_OUTPUT_INVALID'
            ? 'output'
            : error instanceof DiorNodeRunError && error.code === 'DIOR_PHASE_WORKFLOW_FAILED'
              ? 'workflow'
              : 'leader'
      terminal = terminalSnapshot(run.initial, cancelled ? 'cancelled' : 'failed', {
        leaderRunId,
        workflowRunId,
        stopReason: cancelled ? 'cancelled' : stopReason,
        leaderOutput,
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
        leaderOutput,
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
    terminal: DiorNodeRunSnapshot,
    value: unknown,
    sessions: SessionStore,
  ): Promise<DiorNodeRunResult> {
    try {
      const kind: DiorNodeRunChange['kind'] = terminal.status === 'failed' ? 'failure' : 'end'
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
  private async appendAndFlush(agent: Agent, change: DiorNodeRunChange, signal?: AbortSignal): Promise<void> {
    this.assertNotAborted(signal)
    const sessions = this.ctx.get('sessions')
    /* v8 ignore next -- dependencies() admits this helper only with a live SessionStore. */
    if (sessions === undefined) throw new DiorNodeRunError('Dior node Session service is unavailable', 'DIOR_PHASE_NOT_READY')
    try {
      await this.appendAndFlushWith(sessions, agent, change)
    } catch (error: unknown) {
      if (error instanceof DiorNodeRunError) throw error
      throw new DiorNodeRunError('Dior node Session durability is unavailable', 'DIOR_PHASE_DURABILITY_UNAVAILABLE')
    }
  }

  /** SessionStore-aware append helper used by both start and terminal settlement. */
  private async appendAndFlushWith(sessions: SessionStore, agent: Agent, change: DiorNodeRunChange): Promise<void> {
    agent.session.append('dior/node-run', change)
    const flushed = await sessions.flush(agent.session)
    if (!flushed) throw new DiorNodeRunError('Dior node Session durability is unavailable', 'DIOR_PHASE_DURABILITY_UNAVAILABLE')
  }

  /** Require an exact live Agent object, not merely a matching session id. */
  private assertLive(agent: Agent): void {
    const agents = this.ctx.get('agents') as { get(id: Agent['id']): Agent | undefined } | undefined
    if (agents?.get(agent.id) !== agent) {
      throw new DiorNodeRunError('Dior node Agent is not live', 'DIOR_PHASE_AGENT_NOT_LIVE')
    }
  }

  /** Cancel before every externally visible effect. */
  private assertNotAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted === true) throw new DiorNodeRunError('Dior node run was cancelled', 'DIOR_PHASE_ABORTED')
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

export default DiorNodeRunnerService
