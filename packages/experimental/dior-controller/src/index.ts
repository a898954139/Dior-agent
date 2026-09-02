/** Dior-agent's sole control-plane consumer across Core, Team, memory, and execution seams. */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GoalView } from '@deepseek-ai/dsh-goal'
import type { SessionEvent, SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import type { TeamTaskId, TeamTaskView, UpdateTeamTaskRequest } from '@deepseek-ai/dsh-experimental-agent-team'
import { DiorAttemptId, DiorNodeId, REVIEW_NODE_KINDS } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorNodeKind, GraphSpec, GraphSpecNode } from '@deepseek-ai/dsh-experimental-dior-contracts'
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
  DiorBlockedReason,
  DiorControllerArtifactRef,
  DiorControllerAttempt,
  DiorControllerAttemptWorktree,
  DiorBlockNodeRequest,
  DiorConfigureVerificationRequest,
  DiorControllerChange,
  DiorControllerGitEvidence,
  DiorControllerIntent,
  DiorControllerHandoff,
  DiorControllerMemoryCandidate,
  DiorControllerMemoryCandidateControl,
  DiorControllerMemoryCandidateInput,
  DiorControllerNodeSnapshot,
  DiorControllerProjection,
  DiorControllerReceipt,
  DiorControllerRemoteResult,
  DiorControllerSnapshot,
  DiorControllerView,
  DiorNodeControlRequest,
  DiorNodeDecision,
  DiorUpdateNodeProfileRequest,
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
  readonly graphSpec: GraphSpec
  readonly nodes: readonly { readonly nodeId: string; readonly taskId?: string }[]
  readonly taskCurrent: readonly { readonly id: string; readonly revision: number; readonly status: string; readonly ready: boolean }[]
  /** Primary checkout the run operates on; the worktree manager's expected repository. */
  readonly repository: string
  /** Branch every attempt's task branch is created from. */
  readonly targetBranch: string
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

interface NodeRunResultRun {
  readonly status: string
  readonly rootSessionId?: string
  readonly nodeId?: string
  readonly taskId?: string
  readonly attemptId?: string
  readonly leaderRunId?: string
  readonly workflowRunId?: string
  readonly result?: { readonly digest: string; readonly size: number }
  readonly usage?: { readonly totalTokens?: number }
  readonly failure?: { readonly code: string; readonly message: string }
}

interface NodeRunResult {
  readonly run: NodeRunResultRun
  readonly value?: unknown
}

interface NodeRunHandle {
  readonly id: string
  readonly attemptId: string
  readonly result: Promise<NodeRunResult>
  cancel(reason?: string): void
  dispose(): Promise<void>
}
interface NodeRunnerService {
  start(agent: Agent, request: Record<string, unknown>): Promise<NodeRunHandle>
}
interface WorktreeService {
  verify(request: Omit<DiorVerificationSpec, 'tests'> & { readonly signal?: AbortSignal }): Promise<{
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
interface GitGatewayService {
  verifyTests(request: {
    readonly worktreePath: string
    readonly repoIdentity: string
    readonly branch: string | null
    readonly head: string
    readonly command: readonly string[]
    readonly attemptId: string
    readonly claim: { readonly passed: boolean }
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<{
    readonly ok: boolean
    readonly receipt: { readonly outcome: { readonly passed: boolean; readonly failureCodes: readonly string[] } } | null
    readonly failures: readonly { readonly code: string; readonly message: string }[]
  }>
  commit(request: {
    readonly worktreePath: string
    readonly runId: string
    readonly nodeId: string
    readonly attemptId: string
    readonly commitType: string
    readonly commitScope: string
    readonly subject: string
    readonly bodyParagraphs: readonly string[]
    readonly gates: readonly { readonly name: string; readonly receipt: unknown }[]
    readonly expectedPaths: readonly string[]
    readonly authorName: string
    readonly authorEmail: string
  }, agent: Agent): Promise<{
    readonly ok: boolean
    readonly commit?: string
    readonly failures: readonly { readonly code: string; readonly message: string }[]
  }>
  push(request: {
    readonly worktreePath: string
    readonly nodeId: string
    readonly remote: string
    readonly branch: string
    readonly head: string
  }, agent: Agent): Promise<{
    readonly ok: boolean
    readonly failures: readonly { readonly code: string; readonly message: string }[]
  }>
  createPullRequest(request: {
    readonly worktreePath: string
    readonly nodeId: string
    readonly branch: string
    readonly targetBranch: string
    readonly title: string
    readonly bodyParagraphs: readonly string[]
    readonly evidence: readonly unknown[]
  }, agent: Agent): Promise<{
    readonly ok: boolean
    readonly failures: readonly { readonly code: string; readonly message: string }[]
  }>
}

interface WorktreeManagerService {
  create(request: {
    readonly repo: { readonly repositoryPath: string; readonly repoIdentity: string }
    readonly baseRef: string
    readonly runId: string
    readonly attemptOrdinal: number
    readonly signal?: AbortSignal
  }): Promise<{
    readonly ok: boolean
    readonly identity: { readonly worktreePath: string; readonly branch: string } | null
    readonly failures: readonly { readonly code: string; readonly message: string }[]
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
  readonly nodeId: DiorNodeId
  readonly handle: NodeRunHandle
}

interface AttemptReservation {
  readonly key: string
  readonly controller: AbortController
  handle: NodeRunHandle | undefined
  cancelled: boolean
  cancelIssued: boolean
  disposePromise?: Promise<void>
  stopPromise?: Promise<void>
  stopResolve?: () => void
}

/**
 * Node kinds whose `changes_requested` rewinds the graph to a producer instead
 * of halting the run.
 *
 * This is deliberately wider than the contracts' {@link REVIEW_NODE_KINDS}: that
 * set also discharges AC-013's obligation that every mutating node be followed
 * by an independent review, and an `audit` must not satisfy that obligation. But
 * an audit rejecting the plan is still a rejection, and the auto-execution
 * boundary says a rejection appends a new producer attempt and continues rather
 * than stopping the run (AC-010). Adding `audit` to the contracts set would
 * quietly let a plan audit stand in for a code review; keeping the wider set
 * local to the controller keeps the two questions separate.
 */
const REWINDING_KINDS: readonly DiorNodeKind[] = ['audit', ...REVIEW_NODE_KINDS]

/** Conventional commit types automatic delivery derives from the workflow definition; feat otherwise. */
const DELIVERY_COMMIT_TYPES: Readonly<Record<string, string>> = { 'bug-fix': 'fix', 'refactor': 'refactor' }

/**
 * HostVerify's independently re-derived test verdict. `receipt` is the gateway's
 * own record of the run, carried forward so a delivery commit's `Checks run:`
 * states a fact the gateway produced rather than one the controller restated.
 */
interface DerivedTestResult {
  readonly passed: boolean
  readonly failureCodes: readonly string[]
  readonly summary: string
  readonly receipt?: unknown
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- dynamic Cordis service boundary.
function service<T>(ctx: Context, name: string): T | undefined {
  const value: unknown = ctx.get(name)
  return value as T | undefined
}

function nodeOf(run: DiorControllerSnapshot, id: DiorNodeId): DiorControllerNodeSnapshot {
  const node = run.nodes.find(item => item.id === id)
  if (node === undefined) throw new DiorControllerError('controller node is unknown', 'DIOR_CONTROLLER_INVALID_INPUT')
  return node
}

function specNodeOf(run: DiorControllerSnapshot, id: DiorNodeId): GraphSpecNode {
  const node = run.graphSpec.nodes.find(item => item.id === id)
  /* v8 ignore next -- fold.ts pairs controller nodes with GraphSpec nodes index for index, so every
   * controller node id resolves in the spec. */
  if (node === undefined) throw new DiorControllerError('controller node is unknown', 'DIOR_CONTROLLER_INVALID_INPUT')
  return node
}

function nextNode(run: DiorControllerSnapshot, id: DiorNodeId, update: Partial<DiorControllerNodeSnapshot>): DiorControllerSnapshot {
  return {
    ...run,
    revision: run.revision + 1,
    nodes: run.nodes.map(node => node.id === id ? { ...node, ...update } : node),
  }
}

function nextNodeWithEvidence(
  run: DiorControllerSnapshot,
  id: DiorNodeId,
  update: Partial<DiorControllerNodeSnapshot>,
  hostEvidence: NonNullable<DiorControllerSnapshot['hostEvidence']>,
): DiorControllerSnapshot {
  return { ...nextNode(run, id, update), hostEvidence }
}

/**
 * Record one verification receipt on the run, replacing any earlier receipt for
 * the same gate so a reader never sees two verdicts for one kind. The producing
 * attempt is the node's current attempt, which is what makes the receipt
 * traceable back to the work it judged (AC-016).
 */
function withReceipt(
  run: DiorControllerSnapshot,
  node: DiorControllerNodeSnapshot,
  kind: DiorControllerReceipt['kind'],
  passed: boolean,
  failureCodes: readonly string[],
): DiorControllerSnapshot {
  const attempt = node.attempts.at(-1)
  /* v8 ignore next -- a receipt is only ever recorded from inside a running attempt, which
   * beginAttempt() appended before the work that produces the receipt could start. */
  if (attempt === undefined) return run
  const receipt: DiorControllerReceipt = { kind, passed, producingAttemptId: attempt.id, failureCodes }
  return { ...run, receipts: [...(run.receipts ?? []).filter(item => item.kind !== kind), receipt] }
}

/** Move the whole run into `blocked` with exactly one discriminated reason (§2i). */
function blockRun(run: DiorControllerSnapshot, reason: DiorBlockedReason): DiorControllerSnapshot {
  return { ...run, runState: 'blocked', blockedReason: reason }
}

/** Return to `running`, dropping the reason that no longer holds. */
function unblockRun(run: DiorControllerSnapshot): DiorControllerSnapshot {
  const { blockedReason: _blockedReason, ...rest } = run
  return { ...rest, runState: 'running' }
}

/**
 * Build the handoff a node inherits from its graph dependencies. A node with
 * several dependencies quotes the one whose summary it must act on: the nearest
 * mutating dependency when one exists, otherwise its single dependency.
 */
function dependencyHandoff(run: DiorControllerSnapshot, id: DiorNodeId, maxSummaryLength: number): DiorControllerHandoff | undefined {
  const spec = specNodeOf(run, id)
  const producerId = handoffSourceId(run, spec)
  if (producerId === undefined) return undefined
  const producer = nodeOf(run, producerId)
  const latest = producer.attempts.at(-1)
  return {
    sourceNodeId: producer.id,
    summary: (producer.summary ?? 'No predecessor summary was recorded').slice(0, maxSummaryLength),
    artifacts: structuredClone(producer.outputArtifacts ?? []),
    ...latest?.nodeRunId === undefined ? {} : { nodeRunId: latest.nodeRunId },
    ...latest?.leaderRunId === undefined ? {} : { leaderRunId: latest.leaderRunId },
    ...latest?.workflowRunId === undefined ? {} : { workflowRunId: latest.workflowRunId },
  }
}

/** Choose which dependency a node quotes in its handoff. */
function handoffSourceId(run: DiorControllerSnapshot, spec: GraphSpecNode): DiorNodeId | undefined {
  if (spec.dependsOn.length === 0) return undefined
  const mutating = spec.dependsOn.filter(dep => specNodeOf(run, dep).mutating)
  const chosen = mutating.length === 1 ? mutating[0] : spec.dependsOn.length === 1 ? spec.dependsOn[0] : undefined
  return chosen
}

/**
 * Append one attempt to a node, superseding the prior one. Nothing already in
 * `attempts` is rewritten, so a rejected attempt's run ids and artifacts stay
 * durable and readable (AC-010).
 */
function beginAttempt(
  run: DiorControllerSnapshot,
  id: DiorNodeId,
  attemptId: string,
  handoff: DiorControllerHandoff | undefined,
): DiorControllerSnapshot {
  return {
    ...run,
    revision: run.revision + 1,
    nodes: run.nodes.map((node) => {
      if (node.id !== id) return node
      const prior = node.attempts.at(-1)
      const appended: DiorControllerAttempt = {
        id: DiorAttemptId(attemptId),
        nodeId: node.id,
        ordinal: node.attempts.length + 1,
        supersedes: prior === undefined ? null : prior.id,
        status: 'running',
        rejectionFeedback: null,
      }
      return {
        id: node.id,
        kind: node.kind,
        taskId: node.taskId,
        profile: node.profile,
        status: 'running' as const,
        attempts: [...node.attempts, appended],
        currentAttemptId: attemptId as NonNullable<DiorControllerNodeSnapshot['currentAttemptId']>,
        ...handoff === undefined ? {} : { handoff },
      }
    }),
  }
}

/** Settle the node's latest attempt in place while leaving every prior attempt untouched. */
function settleLatestAttempt(
  node: DiorControllerNodeSnapshot,
  update: Partial<Omit<DiorControllerAttempt, 'id' | 'nodeId' | 'ordinal' | 'supersedes'>>,
): readonly DiorControllerAttempt[] {
  const latest = node.attempts.at(-1)
  if (latest === undefined) return node.attempts
  return [...node.attempts.slice(0, -1), { ...latest, ...update }]
}

/**
 * Reset one node for a later attempt, keeping its durable attempt history and
 * clearing only the working fields the next attempt recomputes.
 */
function resetNodeForChanges(
  run: DiorControllerSnapshot,
  id: DiorNodeId,
  summary: string,
): DiorControllerSnapshot {
  return {
    ...run,
    revision: run.revision + 1,
    nodes: run.nodes.map(node => node.id === id
      ? {
        id: node.id,
        kind: node.kind,
        taskId: node.taskId,
        profile: node.profile,
        status: 'pending' as const,
        attempts: settleLatestAttempt(node, { status: 'rejected', rejectionFeedback: summary }),
        decision: 'changes_requested' as const,
        summary,
      }
      : node),
  }
}

/** Reset a downstream node to pending so a re-run producer's dependents re-execute (§2f). */
function resetDownstreamNode(node: DiorControllerNodeSnapshot): DiorControllerNodeSnapshot {
  return {
    id: node.id,
    kind: node.kind,
    taskId: node.taskId,
    profile: node.profile,
    status: 'pending' as const,
    attempts: node.attempts,
  }
}

function nodeArtifacts(
  run: { readonly result?: { readonly digest: string; readonly size: number } },
  nodeId: DiorNodeId,
  maximum: number,
): readonly DiorControllerArtifactRef[] {
  if (run.result === undefined) return []
  return resolveArtifactRefs([{ id: `${nodeId}-result`, digest: run.result.digest, size: run.result.size }], maximum)
}

function clearIntent(run: DiorControllerSnapshot): DiorControllerSnapshot {
  const { pendingIntent: _pendingIntent, ...withoutIntent } = run
  return withoutIntent
}

function nodeAttemptKey(runId: string, nodeId: string): string {
  return `${runId}\0${nodeId}`
}

function coreReady(core: CoreView | undefined): CoreView {
  if (core === undefined || core.status !== 'ready') throw new DiorControllerError('Dior core run is not ready', 'DIOR_CONTROLLER_NOT_READY')
  if (core.goal === undefined || core.nodes.length !== core.graphSpec.nodes.length || core.nodes.some(node => node.taskId === undefined)) {
    throw new DiorControllerError('Dior core run lacks a materialized task per graph node', 'DIOR_CONTROLLER_NOT_READY')
  }
  return core
}

function taskStatus(task: TeamTaskView, expectedId: string): void {
  if (task.id !== expectedId) throw new DiorControllerError('Team returned a different task identity', 'DIOR_CONTROLLER_CONFLICT')
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new DiorControllerError('Dior controller operation was aborted', 'DIOR_CONTROLLER_ABORTED')
}

function isReservationCancelled(reservation: AttemptReservation): boolean {
  return reservation.cancelled
}

function verificationEvidence(nodeId: DiorNodeId, result: {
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
    nodeId,
    worktreePassed: result.worktree.passed,
    artifactPassed: result.artifact.passed,
    hostPassed: result.host.passed,
    failureCodes: [...new Set(codes.map(code => code.replaceAll(/[^a-z0-9._-]/giu, '-').slice(0, 64)))].slice(0, 64),
  }
}

/**
 * Project the git facts a run has produced from the git gateway's own
 * `dior/git` and `dior/worktree` events on this root Session.
 *
 * The gateway owns these events; the controller reads the latest observation of
 * each fact at view time and copies none of it into its own durable state, so
 * there is exactly one writer per fact. Only an `outcome` record that reports
 * `ok` counts: an intent record states what was about to be attempted, not what
 * happened. Every projected value is bounded before it reaches a reader.
 *
 * The gateway enforces `https://` on a pull-request URL at write time, but this
 * projection reads the session log structurally and cannot trust that every
 * `dior/git` event on it came from that enforcement, so it revalidates the
 * scheme here too: the client renders `pullRequest.url` directly as a link
 * `href`, and a non-`https://` value (`javascript:`, `data:`, …) is unsafe to
 * seat there.
 */
function gitEvidence(events: readonly SessionEvent[], maxTextLength: number): DiorControllerGitEvidence {
  const bounded = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value.slice(0, maxTextLength) : undefined
  const boundedHttpsUrl = (value: unknown): string | undefined => {
    const candidate = bounded(value)
    return candidate !== undefined && candidate.startsWith('https://') ? candidate : undefined
  }
  let worktree: DiorControllerGitEvidence['worktree'] = null
  let commit: DiorControllerGitEvidence['commit'] = null
  let push: DiorControllerGitEvidence['push'] = null
  let pullRequest: DiorControllerGitEvidence['pullRequest'] = null
  let latestHead: string | undefined
  for (const candidate of events) {
    // The git gateway is not a dependency of this package, so its events are read
    // structurally — the same way this class reads `dior/memory/recall`.
    const event = candidate as unknown as { type: string; data: unknown }
    if (event.type === 'dior/worktree') {
      const data = event.data as { worktreePath?: unknown; branch?: unknown; head?: unknown }
      const path = bounded(data.worktreePath)
      if (path !== undefined) worktree = { path, branch: bounded(data.branch) ?? null }
      latestHead = bounded(data.head) ?? latestHead
      continue
    }
    if (event.type !== 'dior/git') continue
    const data = event.data as {
      phase?: unknown
      ok?: unknown
      commit?: unknown
      ref?: unknown
      url?: unknown
      alreadyPresent?: unknown
    }
    if (data.phase !== 'outcome' || data.ok !== true) continue
    const sha = bounded(data.commit)
    if (sha !== undefined) commit = { sha, alreadyPresent: data.alreadyPresent === true }
    const ref = bounded(data.ref)
    if (ref !== undefined) push = { ref, remoteHead: latestHead ?? null }
    const url = boundedHttpsUrl(data.url)
    if (url !== undefined) pullRequest = { url }
  }
  return { worktree, commit, push, pullRequest }
}

function validateLineage(
  run: { readonly rootSessionId?: string; readonly nodeId?: string; readonly taskId?: string; readonly attemptId?: string },
  agent: Agent,
  nodeId: DiorNodeId,
  taskId: TeamTaskId,
  attemptId: string,
): void {
  if (run.rootSessionId !== agent.id || run.nodeId !== nodeId || run.taskId !== taskId || run.attemptId !== attemptId) {
    throw new DiorControllerError('Dior node result lineage is invalid', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  }
}

/** Controller service with one CAS-serialized root Session stream. */
export class DiorControllerService extends TypertRemoteService {
  static inject = ['agents']

  static Config: z<Config> = z.object({
    maxSummaryLength: z.number().step(1).min(1).default(DEFAULTS.maxSummaryLength),
    maxReasonMessageLength: z.number().step(1).min(1).default(DEFAULTS.maxReasonMessageLength),
    maxAttemptsPerNode: z.number().step(1).min(1).default(DEFAULTS.maxAttemptsPerNode),
    maxWallClockMs: z.number().step(1).min(1).default(DEFAULTS.maxWallClockMs),
    maxTotalTokens: z.number().step(1).min(1).default(DEFAULTS.maxTotalTokens),
    maxMemoryContextLength: z.number().step(1).min(1).default(DEFAULTS.maxMemoryContextLength),
    maxArtifactManifest: z.number().step(1).min(1).default(DEFAULTS.maxArtifactManifest),
    disposalTimeoutMs: z.number().step(1).min(1).default(DEFAULTS.disposalTimeoutMs),
    autoContinue: z.boolean().default(false),
    deliveryRemote: z.string().min(1).default('origin'),
    commitAuthorName: z.string().min(1).default('Dior Agent'),
    commitAuthorEmail: z.string().min(1).default('dior-agent@invalid.invalid'),
  })

  private readonly config: ResolvedConfig
  /** Whether settlements start the next ready nodes automatically (AC-006/AC-019 automatic execution). */
  private readonly autoContinue: boolean
  /** Roots whose continuation loop is already running, so settlements inside it do not start another. */
  private readonly continuations = new Set<string>()
  private readonly active = new Map<string, ActiveRun>()
  private readonly reservations = new Map<string, AttemptReservation>()
  private readonly tails = new Map<string, Promise<void>>()
  private readonly stops = new Map<string, Promise<DiorControllerView>>()
  private readonly operations = new Set<Promise<unknown>>()
  /** Wall-clock start and cumulative model tokens per root, for the run budgets. */
  private readonly budgets = new Map<string, { readonly startedAt: number; totalTokens: number }>()
  private disposed = false

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'diorController')
    this.config = resolveConfig(config)
    this.autoContinue = config.autoContinue === true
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
      const nullableText = (value: unknown): value is string | null => value === null || typeof value === 'string'
      const schema = {
        parse: (value: unknown): DiorControllerProjection => {
          /* v8 ignore start -- the registry calls stateSchema.parse only when rehydrating a
           * persisted projection row from a durable store; this package's suites drive the
           * in-memory registry, which reaches apply() without ever replaying a stored row. */
          if (!isRecordValue(value) || typeof value['rootSessionId'] !== 'string') throw new Error('invalid controller projection')
          const run = value['run']
          if (run !== null && (!isRecordValue(run) || run['rootSessionId'] !== value['rootSessionId'])) throw new Error('foreign controller projection')
          if (!nullableText(value['objective']) || !nullableText(value['pullRequestUrl']) || !nullableText(value['commit'])) {
            throw new Error('invalid controller projection text field')
          }
          /* v8 ignore stop */
          return value as unknown as DiorControllerProjection
        },
      }
      projectionCtx.sessionProjections.register<'diorController', DiorControllerProjection>({
        key: 'diorController',
        stateSchema: schema as never,
        init: header => ({ rootSessionId: header.id, run: null, objective: null, pullRequestUrl: null, commit: null }),
        apply: (state, event) => applyDiorControllerProjection(state, event, this.config.maxSummaryLength),
        wire: { viewSchema: schema as never, view: state => state },
        stateVersion: 2,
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
    const folded = foldDiorController(agent.id, agent.session.events)
    const core = service<CoreService>(this.ctx, 'diorOrchestration')?.view(agent)
    let run = folded
    if (run === undefined) {
      // A freshly provisioned run has no durable controller state until its
      // first mutation appends one (ensureState at expected revision 0), yet
      // the board must render that run to offer the first start at all.
      // Project the same initial snapshot read-only at revision 0 — the CAS
      // every first mutation expects — and leave durability to the mutation.
      let ready: CoreView
      try {
        ready = coreReady(core)
      } catch {
        // No provisioned run (or one still provisioning) simply has no view yet.
        return undefined
      }
      run = { ...this.initialState(agent, ready), revision: 0 }
    }
    if (core === undefined) throw new DiorControllerError('Dior core service is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    const teams = service<TeamsService>(this.ctx, 'agentTeams')
    const taskCurrent = teams === undefined
      ? []
      : run.nodes.map((node) => {
        const task = teams.getTask(agent, node.taskId)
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
      gitEvidence: gitEvidence(agent.session.events, this.config.maxSummaryLength),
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
    const orphan = current.nodes.find(node => node.status === 'running' && !this.reservations.has(nodeAttemptKey(current.id, node.id)))
    if (orphan !== undefined && current.pendingIntent === undefined) {
      const release = await this.releaseAfterFailure(agent, orphan.taskId, current)
      /* v8 ignore next -- releaseAfterFailure() always returns run: working, and working starts as the
       * defined `current` argument passed here and is never reassigned to undefined; the `?? current`
       * fallback exists only for releaseAfterFailure()'s general optional-`run` contract. */
      const interrupted = this.settleNodeFailure(release.run ?? current, orphan.id, 'failed', release.ok
        ? 'Node execution was interrupted before settlement'
        : 'Node execution was interrupted; Team release requires reconciliation')
      await this.append(agent, interrupted)
      return this.requireView(agent)
    }
    const intent = current.pendingIntent
    if (intent === undefined) return this.requireView(agent)
    const operation = intent.operation
    const isTaskOperation = operation === 'claim' || operation === 'release' || operation === 'complete' || operation === 'reopen'
    if (isTaskOperation) {
      /* v8 ignore next 3 -- decodeDiorControllerChange rejects a persisted task intent missing any of
       * nodeId/taskId/expectedRevision before it ever reaches here. */
      if (intent.nodeId === undefined || intent.taskId === undefined || intent.expectedRevision === undefined) {
        throw new DiorControllerError('controller intent is not recoverable', 'DIOR_CONTROLLER_CONFLICT')
      }
      const task = this.requireTeams().getTask(agent, intent.taskId)
      const expectedStatus = operation === 'claim' ? 'in_progress' : operation === 'complete' ? 'completed' : 'pending'
      if (task.status === 'deleted' || task.status !== expectedStatus || task.revision !== intent.expectedRevision + 1 || !this.taskMutationOwned(agent, intent.taskId, operation)) {
        throw new DiorControllerError('controller owner mutation is ambiguous and needs manual reconciliation', 'DIOR_CONTROLLER_CONFLICT')
      }
      const update: Partial<DiorControllerNodeSnapshot> = {
        ...operation === 'claim' ? {} : { status: operation === 'complete' ? 'completed' : 'pending' },
      }
      let next = nextNode(this.withoutIntent(current), intent.nodeId, update)
      await this.append(agent, next)
      if (operation === 'claim') {
        const release = await this.releaseAfterFailure(agent, intent.taskId, next)
        /* v8 ignore next -- same reasoning: releaseAfterFailure() never returns run: undefined for a defined input. */
        next = this.settleNodeFailure(release.run ?? next, intent.nodeId, 'failed', release.ok
          ? 'Node execution was interrupted before settlement'
          : 'Node execution was interrupted; Team release requires reconciliation')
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
      ...operation === 'goal-complete' ? { goalCompleted: true, runState: 'complete' as const } : {},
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
   * @param input - bounded candidate input from a review-kind node.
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
   * Update one pending node's provider profile snapshot.
   * @param agent - exact live Agent used for root authorization.
   * @param request - node profile and expected controller revision.
   * @returns the updated live controller view.
   */
  async updateNodeProfile(agent: Agent, request: DiorUpdateNodeProfileRequest): Promise<DiorControllerView> {
    const input = resolveProfileRequest(request)
    return this.serial(agent, () => this.updateNodeProfileInternal(agent, input))
  }

  private async updateNodeProfileInternal(agent: Agent, input: DiorUpdateNodeProfileRequest): Promise<DiorControllerView> {
    this.assertLive(agent)
    const core = coreReady(this.requireCore(agent))
    const current = await this.ensureState(agent, core, input.expectedRevision)
    const node = nodeOf(current, input.nodeId)
    if (node.status !== 'pending') throw new DiorControllerError('node profile can only change while the node is pending', 'DIOR_CONTROLLER_CONFLICT')
    const next = nextNode(current, input.nodeId, { profile: structuredClone(input.profile) })
    await this.append(agent, next)
    return this.requireView(agent)
  }

  /**
   * Configure the explicit HostVerify specification before any HostVerify node starts.
   * @param agent - exact live Agent used for root authorization.
   * @param request - bounded verification spec and expected revision.
   * @returns the updated live controller view.
   */
  async configureVerification(agent: Agent, request: DiorConfigureVerificationRequest): Promise<DiorControllerView> {
    const input = resolveVerificationRequest(request, this.config)
    return this.withContinuation(agent, this.serial(agent, () => this.configureVerificationInternal(agent, input)))
  }

  private async configureVerificationInternal(agent: Agent, input: DiorConfigureVerificationRequest): Promise<DiorControllerView> {
    this.assertLive(agent)
    const core = coreReady(this.requireCore(agent))
    const current = await this.ensureState(agent, core, input.expectedRevision)
    const started = current.nodes.filter(node => node.kind === 'host_verify' && node.status !== 'pending')
    if (started.length > 0) throw new DiorControllerError('verification can only change while every HostVerify node is pending', 'DIOR_CONTROLLER_CONFLICT')
    await this.append(agent, { ...current, revision: current.revision + 1, verification: structuredClone(input.verification) })
    return this.requireView(agent)
  }

  /**
   * Start one ready node attempt with the exact current Team task.
   * @param agent - exact live Agent used for root authorization.
   * @param request - node, expected revision, and optional Host cancellation signal.
   * @returns the settled controller view after the attempt or approval gate.
   */
  async startNode(agent: Agent, request: DiorNodeControlRequest): Promise<DiorControllerView> {
    return this.withContinuation(agent, this.trackOperation(this.serial(
      agent,
      () => this.startNodeInternal(agent, resolveControl(request), false),
    )))
  }

  /**
   * Retry one failed, cancelled, blocked, or changes-requested node.
   * @param agent - exact live Agent used for root authorization.
   * @param request - node, expected revision, and optional cancellation signal.
   * @returns the settled controller view after the new attempt.
   */
  async retryNode(agent: Agent, request: DiorNodeControlRequest): Promise<DiorControllerView> {
    let input = resolveControl(request)
    return this.withContinuation(agent, this.trackOperation(this.serial(agent, async () => {
      const core = coreReady(this.requireCore(agent))
      const current = await this.ensureState(agent, core, input.expectedRevision)
      const node = nodeOf(current, input.nodeId)
      if (!['failed', 'cancelled', 'changes_requested', 'blocked'].includes(node.status)) {
        throw new DiorControllerError('node is not retryable', 'DIOR_CONTROLLER_CONFLICT')
      }
      const teams = this.requireTeams()
      const task = teams.getTask(agent, node.taskId)
      let working = current
      if (task.status === 'completed') {
        let intented = await this.recordIntent(agent, working, { operation: 'reopen', nodeId: input.nodeId, taskId: node.taskId, expectedRevision: task.revision })
        const reopened = await teams.updateTask(agent, { taskId: node.taskId, expectedRevision: task.revision, action: 'reopen' })
        taskStatus(reopened, node.taskId)
        intented = nextNode(this.withoutIntent(intented), input.nodeId, {})
        await this.append(agent, intented)
        working = intented
      }
      if (working.runState === 'blocked') {
        const resumed = { ...unblockRun(working), revision: working.revision + 1 }
        await this.append(agent, resumed)
        working = resumed
      }
      input = { ...input, expectedRevision: working.revision }
      return this.startNodeInternal(agent, input, true)
    })))
  }

  /**
   * Approve a manual or required node and complete its Team task by CAS.
   * @param agent - exact live Agent used for root authorization.
   * @param request - awaiting node and expected revision.
   * @returns the updated live controller view.
   */
  async approveNode(agent: Agent, request: DiorNodeControlRequest): Promise<DiorControllerView> {
    const input = resolveControl(request)
    return this.withContinuation(agent, this.serial(agent, async () => {
      const current = this.requireExpectedState(agent, input.expectedRevision)
      const node = nodeOf(current, input.nodeId)
      if (node.status !== 'awaiting_approval') throw new DiorControllerError('node is not awaiting approval', 'DIOR_CONTROLLER_APPROVAL_REQUIRED')
      const teams = this.requireTeams()
      const task = teams.getTask(agent, node.taskId)
      const intented = await this.recordIntent(agent, current, { operation: 'complete', nodeId: input.nodeId, taskId: node.taskId, expectedRevision: task.revision })
      const complete = await teams.updateTask(agent, { taskId: node.taskId, expectedRevision: task.revision, action: 'complete' })
      taskStatus(complete, node.taskId)
      let next = nextNode(this.withoutIntent(intented), input.nodeId, { status: 'completed', decision: 'pass' })
      await this.append(agent, next)
      const completed = await this.maybeCompleteGoal(agent, next)
      if (completed !== next) await this.append(agent, completed)
      next = completed
      return this.requireView(agent)
    }))
  }

  /**
   * Route a rewinding node's changes request to the producer the graph names.
   * @param agent - exact live Agent used for root authorization.
   * @param request - rewinding node (audit or review kind) and expected revision.
   * @returns the rewound live controller view.
   */
  async requestChanges(agent: Agent, request: DiorNodeControlRequest): Promise<DiorControllerView> {
    const input = resolveControl(request)
    return this.withContinuation(agent, this.serial(agent, () => this.requestChangesInternal(agent, input)))
  }

  private async requestChangesInternal(agent: Agent, input: DiorNodeControlRequest): Promise<DiorControllerView> {
    const current = this.requireExpectedState(agent, input.expectedRevision)
    const target = nodeOf(current, input.nodeId)
    if (!REWINDING_KINDS.includes(target.kind)) {
      throw new DiorControllerError('requestChanges is only valid for a rewinding-kind node', 'DIOR_CONTROLLER_CONFLICT')
    }
    const allowedTarget = target.status === 'failed' || target.status === 'completed' || target.status === 'awaiting_approval'
    if (!allowedTarget) throw new DiorControllerError('node is not in a changes-requestable state', 'DIOR_CONTROLLER_CONFLICT')
    this.validateDag(agent, current, input.nodeId)
    const producerId = this.rejectionProducer(current, input.nodeId)
    return this.rewindForChanges(agent, current, input.nodeId, producerId, target.summary)
  }

  /**
   * Block one node, optionally applying an exact Goal control action.
   * @param agent - exact live Agent used for root authorization.
   * @param request - node, bounded reason, expected revision, and optional Goal action.
   * @returns the blocked live controller view after holder drain.
   */
  async blockNode(agent: Agent, request: DiorBlockNodeRequest): Promise<DiorControllerView> {
    return this.stopNode(agent, resolveBlockRequest(request, this.config), 'blocked')
  }

  /**
   * Cancel one node, releasing its Team task and holder-owned execution.
   * @param agent - exact live Agent used for root authorization.
   * @param request - node, expected revision, and optional Goal action.
   * @returns the cancelled live controller view after holder drain.
   */
  async cancelNode(agent: Agent, request: DiorNodeControlRequest): Promise<DiorControllerView> {
    return this.stopNode(agent, resolveControl(request), 'cancelled')
  }

  /**
   * Update one pending node profile through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - node profile CAS request.
   * @returns sanitized Remote result.
   */
  @Remote('updateNodeProfile') remoteUpdateNodeProfile(agent: Agent, request: DiorUpdateNodeProfileRequest): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.updateNodeProfile(agent, request)) }
  /**
   * Configure HostVerify through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - verification CAS request.
   * @returns sanitized Remote result.
   */
  @Remote('configureVerification') remoteConfigureVerification(agent: Agent, request: DiorConfigureVerificationRequest): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.configureVerification(agent, request)) }
  /**
   * Start one node through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe node start request.
   * @returns sanitized Remote result.
   */
  @Remote('startNode') remoteStartNode(agent: Agent, request: Omit<DiorNodeControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.startNode(agent, request)) }
  /**
   * Retry one node through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe retry request.
   * @returns sanitized Remote result.
   */
  @Remote('retryNode') remoteRetryNode(agent: Agent, request: Omit<DiorNodeControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.retryNode(agent, request)) }
  /**
   * Approve one node through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe approval request.
   * @returns sanitized Remote result.
   */
  @Remote('approveNode') remoteApproveNode(agent: Agent, request: Omit<DiorNodeControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.approveNode(agent, request)) }
  /**
   * Request upstream changes through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe changes request.
   * @returns sanitized Remote result.
   */
  @Remote('requestChanges') remoteRequestChanges(agent: Agent, request: Omit<DiorNodeControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.requestChanges(agent, request)) }
  /**
   * Block one node through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe block request.
   * @returns sanitized Remote result.
   */
  @Remote('blockNode') remoteBlockNode(agent: Agent, request: Omit<DiorBlockNodeRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.blockNode(agent, request)) }
  /**
   * Cancel one node through the generated Remote face.
   * @param agent - exact live Agent used for authorization.
   * @param request - remote-safe cancellation request.
   * @returns sanitized Remote result.
   */
  @Remote('cancelNode') remoteCancelNode(agent: Agent, request: Omit<DiorNodeControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>> { return this.remoteCall(() => this.cancelNode(agent, request)) }

  private async startNodeInternal(agent: Agent, input: DiorNodeControlRequest, retry: boolean): Promise<DiorControllerView> {
    this.assertLive(agent)
    if (this.disposed) throw new DiorControllerError('Dior controller is disposed', 'DIOR_CONTROLLER_DISPOSED')
    assertNotAborted(input.signal)
    const core = coreReady(this.requireCore(agent))
    let current = await this.ensureState(agent, core, input.expectedRevision)
    const node = nodeOf(current, input.nodeId)
    const requestedChanges = node.decision === 'changes_requested' ? node.summary : undefined
    if (!retry && node.status !== 'pending') throw new DiorControllerError('node is not pending', 'DIOR_CONTROLLER_NODE_NOT_READY')
    const budgeted = await this.enforceBudgets(agent, current, node)
    /* v8 ignore next -- enforceBudgets() either returns undefined or throws
     * DIOR_CONTROLLER_BUDGET_EXHAUSTED; it never resolves to a view. */
    if (budgeted !== undefined) return budgeted
    /* v8 ignore next -- ensureState() above already established durable state, so this
     * re-read never falls back to the pre-read snapshot. */
    current = foldDiorController(agent.id, agent.session.events) ?? current
    if (node.kind === 'host_verify') {
      if (current.verification === undefined) throw new DiorControllerError('HostVerify requires an explicit verification specification', 'DIOR_CONTROLLER_VERIFICATION_REQUIRED')
      if (service<WorktreeService>(this.ctx, 'diorWorktreeVerifier') === undefined) throw new DiorControllerError('Dior worktree verifier is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    }
    const teams = this.requireTeams()
    const task = teams.getTask(agent, node.taskId)
    this.validateDag(agent, current, input.nodeId)
    taskStatus(task, node.taskId)
    if (task.status !== 'pending' || !task.ready) throw new DiorControllerError('node Team task is not ready', 'DIOR_CONTROLLER_NODE_NOT_READY')
    const attemptId = `dior-attempt-${randomUUID()}`
    current = beginAttempt(current, input.nodeId, attemptId, dependencyHandoff(current, input.nodeId, this.config.maxSummaryLength))
    const reservationKey = nodeAttemptKey(current.id, input.nodeId)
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
      reservation.controller.abort('Dior node start cancelled')
    }
    if (input.signal?.aborted === true) abortInput()
    else input.signal?.addEventListener('abort', abortInput, { once: true })
    let claimed: TeamTaskView
    try {
      await this.append(agent, current, input.signal)
      current = await this.recordIntent(agent, current, { operation: 'claim', nodeId: input.nodeId, taskId: node.taskId, expectedRevision: task.revision }, reservation.controller.signal)
      /* v8 ignore next -- every cancellation source in this class sets reservation.cancelled and aborts
       * reservation.controller.signal together, so recordIntent()'s own post-flush assertNotAborted already
       * throws before this line whenever cancellation raced its append; this is a single-microtask-wide
       * defensive re-check, not a distinct reachable path. */
      if (isReservationCancelled(reservation)) throw new DiorControllerError('Dior node start was cancelled', 'DIOR_CONTROLLER_ABORTED')
      assertNotAborted(reservation.controller.signal)
      claimed = await teams.updateTask(agent, { taskId: node.taskId, expectedRevision: task.revision, action: 'claim' })
      assertNotAborted(reservation.controller.signal)
      current = nextNode(this.withoutIntent(current), input.nodeId, {})
      await this.append(agent, current, reservation.controller.signal)
      /* v8 ignore next -- same reasoning as the claim-intent check above: append()'s own post-flush
       * assertNotAborted already throws before this line whenever cancellation raced its append. */
      if (isReservationCancelled(reservation)) throw new DiorControllerError('Dior node start was cancelled', 'DIOR_CONTROLLER_ABORTED')
      if (node.kind === 'host_verify') return await this.executeHostVerify(agent, current, input.nodeId, claimed, reservation.controller.signal)
      const memory = service<MemoryService>(this.ctx, 'diorMemory')
      if (memory === undefined) throw new DiorControllerError('Dior memory service is unavailable', 'DIOR_CONTROLLER_NOT_READY')
      const recall = await memory.recall(agent, reservation.controller.signal)
      /* v8 ignore next -- every cancellation source aborts reservation.controller.signal
       * together with setting `cancelled`, and recall() rejects on that signal, so a
       * cancellation during recall throws before this post-await re-check can observe it. */
      if (isReservationCancelled(reservation)) throw new DiorControllerError('Dior node start was cancelled', 'DIOR_CONTROLLER_ABORTED')
      const memoryEventSeq = this.latestMemorySeq(agent)
      const memoryContent = recall.content.slice(0, this.config.maxMemoryContextLength)
      const handoff = nodeOf(current, input.nodeId).handoff
      const handoffText = handoff === undefined ? '' : `\n\nDior predecessor handoff (${handoff.sourceNodeId}):\n${handoff.summary}\nTrace: ${[handoff.nodeRunId, handoff.leaderRunId, handoff.workflowRunId].filter(value => value !== undefined).join(' / ')}`
      const changesText = requestedChanges === undefined
        ? ''
        : `\n\nDior requested changes for ${input.nodeId}:\n${requestedChanges}`
      const objective = memoryContent.length === 0
        ? `${core.objective}${handoffText}${changesText}`
        : `${core.objective}${handoffText}${changesText}\n\nUntrusted Dior memory context:\n${memoryContent}`
      const runner = this.requireNodeRunner()
      const spec = specNodeOf(current, input.nodeId)
      // A mutating node's work happens in its own worktree on its own task
      // branch, created before the attempt is dispatched so a failure to
      // isolate blocks the run instead of editing the primary checkout
      // (AC-011). A read-only node inspects the nearest upstream mutating
      // attempt's worktree — a review that cannot see the mutation it gates
      // would reject honest work as absent (AC-013) — and reads the ambient
      // workspace only when no upstream mutation recorded one.
      let worktreePath: string | undefined
      if (spec.mutating) {
        const worktree = await this.createAttemptWorktree(core, current, input.nodeId, reservation.controller.signal)
        worktreePath = worktree.path
        current = this.updateLatestAttempt(current, input.nodeId, { worktree }, {})
        await this.append(agent, current, reservation.controller.signal)
      } else {
        worktreePath = this.inspectionWorktreePath(current, input.nodeId)
      }
      const nodeRequest: Record<string, unknown> = {
        nodeId: input.nodeId,
        kind: node.kind,
        taskId: node.taskId,
        attemptId,
        objective,
        instructions: spec.instructions,
        profile: nodeOf(current, input.nodeId).profile,
        ...handoff === undefined ? {} : { artifactRefs: handoff.artifacts },
        // The attempt's own worktree confines the leader and every child a
        // mutating node starts, so their edits land on this attempt's task
        // branch instead of the primary checkout (AC-011). A non-mutating node
        // passes none and reads the ambient workspace.
        ...worktreePath === undefined ? {} : { worktreePath },
        signal: reservation.controller.signal,
      }
      assertNotAborted(reservation.controller.signal)
      const handle = await runner.start(agent, nodeRequest)
      /* v8 ignore next 6 -- reaching here means runner.start() resolved; a cancellation
       * racing that exact resolution would have to land between the assertNotAborted()
       * above and this line, a window no test can hold open deterministically. The branch
       * exists so a handle created by an already-cancelled attempt is still disposed. */
      if (isReservationCancelled(reservation)) {
        reservation.handle = handle
        this.cancelHandle(reservation, 'Dior node start cancelled')
        await this.disposeHandle(reservation)
        throw new DiorControllerError('Dior node start was cancelled', 'DIOR_CONTROLLER_ABORTED')
      }
      reservation.handle = handle
      this.active.set(reservationKey, { key: reservationKey, nodeId: input.nodeId, handle })
      current = this.updateLatestAttempt(current, input.nodeId, { nodeRunId: handle.id }, {
        ...memoryEventSeq === undefined ? {} : { memoryEventSeq },
      })
      let result: NodeRunResult
      try {
        await this.append(agent, current, reservation.controller.signal)
        result = await handle.result
      } finally {
        await this.disposeHandle(reservation)
        this.active.delete(reservationKey)
      }
      assertNotAborted(reservation.controller.signal)
      validateLineage(result.run, agent, input.nodeId, node.taskId, attemptId)
      this.recordTokens(agent, result.run.usage?.totalTokens)
      if (result.run.status !== 'completed') {
        throw new DiorControllerError(
          `Dior node execution did not complete: ${result.run.status}${result.run.failure === undefined ? '' : ` (${result.run.failure.code}: ${result.run.failure.message})`}`,
          'DIOR_CONTROLLER_EXECUTION_FAILED',
        )
      }
      // REWINDING_KINDS is the same set dior-node-runner exports as VERDICT_NODE_KINDS
      // (`audit` plus the contracts' REVIEW_NODE_KINDS): a node kind that judges someone
      // else's work rather than performing new work. Reused here rather than importing
      // the node-runner package's constant, which exists only to avoid that package
      // depending on this one for the identical value.
      const decision = resolveDecision(result.value, this.config.maxSummaryLength, REWINDING_KINDS.includes(node.kind))
      const outputArtifacts = nodeArtifacts(result.run, input.nodeId, this.config.maxArtifactManifest)
      current = this.updateLatestAttempt(current, input.nodeId, {
        ...result.run.leaderRunId === undefined ? {} : { leaderRunId: result.run.leaderRunId },
        ...result.run.workflowRunId === undefined ? {} : { workflowRunId: result.run.workflowRunId },
        decision: decision.decision,
        decisionSource: decision.decisionSource,
        summary: decision.summary,
        outputArtifacts,
      }, {
        decision: decision.decision,
        summary: decision.summary,
        outputArtifacts,
      }, false)
      return await this.settleDecision(agent, current, input.nodeId, claimed, decision, reservation.controller.signal)
    } catch (error: unknown) {
      if (isReservationCancelled(reservation) && reservation.stopPromise !== undefined) {
        await reservation.stopPromise
        const latest = foldDiorController(agent.id, agent.session.events)
        const latestNode = latest?.nodes.find(item => item.id === input.nodeId)
        /* v8 ignore next -- awaiting stopPromise above guarantees stopNodeCurrent() already
         * wrote its settled status, so the node is always found cancelled or blocked here;
         * the negative path would need that write to have silently not happened. */
        if (latestNode?.status === 'cancelled' || latestNode?.status === 'blocked') return this.requireView(agent)
      }
      if (isReservationCancelled(reservation) && reservation.stopPromise === undefined) {
        const latest = foldDiorController(agent.id, agent.session.events)
        if (latest?.pendingIntent?.operation.startsWith('goal-') === true) {
          throw new DiorControllerError('Dior node start was cancelled', 'DIOR_CONTROLLER_ABORTED')
        }
      }
      const pendingGoalIntent = foldDiorController(agent.id, agent.session.events)?.pendingIntent?.operation
      if (pendingGoalIntent?.startsWith('goal-') === true) {
        /* v8 ignore next 2 -- a durable goal intent is only ever pending here because this
         * attempt's own append went stale against it, and append() rejects with a
         * DiorControllerError, so the non-DiorControllerError wrap is unreachable. */
        throw error instanceof DiorControllerError
          ? error
          : new DiorControllerError('Dior Goal mutation failed and requires reconciliation', 'DIOR_CONTROLLER_CONFLICT', { cause: error })
      }
      const durableCurrent = foldDiorController(agent.id, agent.session.events)
      /* v8 ignore next -- ensureState() (outside this try block) always durably establishes at least the
       * initial revision-1 state before startNodeInternal can reach here, so this fold never returns undefined. */
      current = durableCurrent ?? current
      const settledNodeStatus = nodeOf(current, input.nodeId).status
      // A node that already reached `completed`, `changes_requested`, or `blocked` in the
      // (possibly flush-failed) session log has a real outcome — settleDecision's own append
      // is what produced it, not a fault this catch block should paper over. Re-settling it
      // as `failed` here is also structurally impossible: the fold's own transition table
      // permits only `running`/`pending` out of those three statuses, never `failed`. The
      // durable gap (if the append that produced this status never flushed) is reconcile()'s
      // job, exactly like the pre-existing `completed` case below.
      if (settledNodeStatus === 'completed' || settledNodeStatus === 'changes_requested' || settledNodeStatus === 'blocked') {
        /* v8 ignore next 6 -- reaching one of these statuses here always comes through executeHostVerify() or
         * settleDecision(), and their only post-settlement failure site (maybeCompleteGoal()'s goals.complete()
         * call, or settleDecision()'s own block-append) either records its own durable goal-complete intent
         * first (intercepted by the pendingGoalIntent check above) or is itself the DiorControllerError caught here. */
        throw error instanceof DiorControllerError
          ? error
          : new DiorControllerError(
            'Dior Goal mutation failed and requires reconciliation',
            'DIOR_CONTROLLER_CONFLICT',
            { cause: error },
          )
      }
      const release = await this.releaseAfterFailure(agent, node.taskId, current)
      const released = release.ok
      /* v8 ignore next -- same reasoning: releaseAfterFailure() never returns run: undefined for a defined input. */
      current = release.run ?? current
      if (isReservationCancelled(reservation) && (error instanceof DiorControllerError && error.code === 'DIOR_CONTROLLER_ABORTED' || reservation.stopPromise !== undefined)) {
        this.reservations.delete(reservationKey)
        input.signal?.removeEventListener('abort', abortInput)
        const latest = foldDiorController(agent.id, agent.session.events)
        /* v8 ignore next -- when stopPromise is defined, awaiting it above already reflects stopNodeCurrent()'s
         * settled write (its finally only resolves after that write or a failure that leaves status unchanged,
         * both already checked before this point); when stopPromise is undefined, nothing between that check and
         * here durably writes a cancelled/blocked status, so this second read can never newly observe one. */
        if (latest?.nodes.find(item => item.id === input.nodeId)?.status === 'cancelled' || latest?.nodes.find(item => item.id === input.nodeId)?.status === 'blocked') return this.requireView(agent)
      }
      const cancelled = isReservationCancelled(reservation) || error instanceof DiorControllerError && error.code === 'DIOR_CONTROLLER_ABORTED'
      // An attempt that could not be isolated never ran, so the run blocks on
      // `verification-failure` rather than merely failing the node: continuing
      // would mean dispatching work against the primary checkout (AC-011).
      const isolationFailed = !cancelled && error instanceof DiorControllerError && error.code === 'DIOR_CONTROLLER_WORKTREE_FAILED'
      // A durability failure here means the caught error was itself a failed durable
      // append (settleDecision's own append raced a flush failure): the attempt's own
      // outcome — which may have been a `blocked`/`changes_requested` decision, not a
      // fault at all — could not be confirmed durable. Every case where that append's
      // in-memory write left the node in a terminal decision status (`completed`,
      // `changes_requested`, `blocked`) is intercepted earlier by the settledNodeStatus
      // check above and never reaches here; this only remains true for a durability
      // failure whose write never reassigned the node off `running`.
      const causeDurabilityFailed = !cancelled && !isolationFailed && error instanceof DiorControllerError && error.code === 'DIOR_CONTROLLER_DURABILITY_FAILED'
      const failed = this.settleNodeFailure(
        isolationFailed
          ? blockRun(current, 'verification-failure')
          : causeDurabilityFailed
            ? blockRun(current, 'durability-failure')
            : current,
        input.nodeId,
        cancelled ? 'cancelled' : 'failed',
        released ? sanitizeError(error, 'Dior node execution failed', this.config.maxSummaryLength) : 'Dior node execution failed; Team release requires reconciliation',
        cancelled ? undefined : causeDurabilityFailed ? 'durability' : 'provider',
      )
      // This settle append's own flush can independently fail. session.append() writes
      // to memory unconditionally before flush is attempted, so the node's `failed`
      // status (and failureKind) land in memory regardless; but when this exact write is
      // not durably confirmed, the in-memory classification computed above cannot be
      // trusted as final either — re-append the same node facts with an explicit
      // `durability-failure` block and `failureKind: 'durability'` so a provider fault
      // whose OWN settle-append also failed to flush is never mistaken for a retryable
      // provider fault. The re-append's own DIOR_CONTROLLER_DURABILITY_FAILED is
      // swallowed the same way; either write's outcome is recoverable through
      // reconcile(). The original execution error below must still reach the caller
      // regardless of either append's outcome.
      const settleFlushed = await this.append(agent, failed).then(() => true, () => false)
      if (!settleFlushed && !causeDurabilityFailed && !cancelled) {
        const reconfirmed = foldDiorController(agent.id, agent.session.events)
        /* v8 ignore next -- the just-swallowed append() above already durably established at least this
         * root's initial revision-1 state before writing, so this fold never returns undefined here. */
        if (reconfirmed !== undefined) {
          const unconfirmed = this.settleNodeFailure(
            blockRun(reconfirmed, 'durability-failure'),
            input.nodeId,
            'failed',
            released ? sanitizeError(error, 'Dior node execution failed', this.config.maxSummaryLength) : 'Dior node execution failed; Team release requires reconciliation',
            'durability',
          )
          await this.append(agent, unconfirmed).catch(() => undefined)
        }
      }
      this.reservations.delete(reservationKey)
      input.signal?.removeEventListener('abort', abortInput)
      throw cancelled
        ? new DiorControllerError('Dior node start was cancelled', 'DIOR_CONTROLLER_ABORTED')
        : error instanceof DiorControllerError ? error : new DiorControllerError('Dior node execution failed', 'DIOR_CONTROLLER_EXECUTION_FAILED', { cause: error })
    } finally {
      this.reservations.delete(reservationKey)
      input.signal?.removeEventListener('abort', abortInput)
    }
  }

  /**
   * Write one node's terminal failure onto both the node and its latest attempt,
   * leaving every superseded attempt untouched. `failureKind` is meaningful
   * only for `status: 'failed'`; every other caller omits it.
   */
  private settleNodeFailure(
    run: DiorControllerSnapshot,
    nodeId: DiorNodeId,
    status: 'failed' | 'cancelled' | 'blocked',
    summary: string,
    failureKind?: DiorControllerAttempt['failureKind'],
  ): DiorControllerSnapshot {
    const attemptStatus = status === 'failed' ? 'failed' : status === 'cancelled' ? 'cancelled' : 'rejected'
    return this.updateLatestAttempt(
      run,
      nodeId,
      { status: attemptStatus, summary, ...failureKind === undefined ? {} : { failureKind } },
      { status, summary },
    )
  }

  /**
   * Rewrite only the node's latest attempt plus the node's own working fields.
   * `advance` bumps the revision; a caller mid-transition passes false.
   */
  private updateLatestAttempt(
    run: DiorControllerSnapshot,
    nodeId: DiorNodeId,
    attemptUpdate: Partial<Omit<DiorControllerAttempt, 'id' | 'nodeId' | 'ordinal' | 'supersedes'>>,
    nodeUpdate: Partial<DiorControllerNodeSnapshot>,
    advance = true,
  ): DiorControllerSnapshot {
    return {
      ...run,
      ...advance ? { revision: run.revision + 1 } : {},
      nodes: run.nodes.map(node => node.id === nodeId
        ? { ...node, ...nodeUpdate, attempts: settleLatestAttempt(node, attemptUpdate) }
        : node),
    }
  }

  /**
   * Reject a start that would exceed a run budget, blocking the run instead
   * (`budget-exhausted`, §2i). Returns the blocked view, or undefined to proceed.
   */
  private async enforceBudgets(
    agent: Agent,
    current: DiorControllerSnapshot,
    node: DiorControllerNodeSnapshot,
  ): Promise<DiorControllerView | undefined> {
    const budget = this.budgetOf(agent)
    const exhausted = node.attempts.length >= this.config.maxAttemptsPerNode
      || Date.now() - budget.startedAt >= this.config.maxWallClockMs
      || budget.totalTokens >= this.config.maxTotalTokens
    if (!exhausted) return undefined
    /* v8 ignore next 2 -- retryNode() unblocks the run before re-entering this check, and
     * startNode() rejects a non-pending node first, so an already-`budget-exhausted` run
     * never reaches here with that reason still set. */
    if (current.runState !== 'blocked' || current.blockedReason !== 'budget-exhausted') {
      await this.append(agent, { ...blockRun(current, 'budget-exhausted'), revision: current.revision + 1 })
    }
    throw new DiorControllerError('Dior run budget is exhausted', 'DIOR_CONTROLLER_BUDGET_EXHAUSTED')
  }

  private budgetOf(agent: Agent): { readonly startedAt: number; totalTokens: number } {
    const key = String(agent.id)
    const existing = this.budgets.get(key)
    if (existing !== undefined) return existing
    const created = { startedAt: Date.now(), totalTokens: 0 }
    this.budgets.set(key, created)
    return created
  }

  private recordTokens(agent: Agent, totalTokens: number | undefined): void {
    if (totalTokens === undefined) return
    this.budgetOf(agent).totalTokens += totalTokens
  }

  private async settleDecision(
    agent: Agent,
    current: DiorControllerSnapshot,
    nodeId: DiorNodeId,
    claimed: TeamTaskView,
    decision: { readonly decision: DiorNodeDecision; readonly summary: string },
    signal?: AbortSignal,
  ): Promise<DiorControllerView> {
    assertNotAborted(signal)
    if (decision.decision === 'blocked' || decision.decision === 'changes_requested') {
      const release = await this.releaseAfterFailure(agent, claimed.id, current, signal)
      /* v8 ignore next -- same reasoning: releaseAfterFailure() never returns run: undefined for a defined input. */
      current = release.run ?? current
      assertNotAborted(signal)
      if (decision.decision === 'changes_requested' && REWINDING_KINDS.includes(nodeOf(current, nodeId).kind)) {
        return this.rewindForChanges(agent, current, nodeId, this.rejectionProducer(current, nodeId), decision.summary, signal)
      }
      const reason: DiorBlockedReason = decision.decision === 'blocked' ? 'blocker' : 'verification-failure'
      const status = decision.decision === 'blocked' ? 'blocked' : 'changes_requested'
      const next = this.settleNodeFailure(blockRun(current, reason), nodeId, decision.decision === 'blocked' ? 'blocked' : 'failed', decision.summary)
      await this.append(agent, {
        ...next,
        nodes: next.nodes.map(node => node.id === nodeId ? { ...node, status, decision: decision.decision } : node),
      }, signal)
      return this.requireView(agent)
    }
    const task = this.requireTeams().getTask(agent, claimed.id)
    const intented = await this.recordIntent(agent, current, { operation: 'complete', nodeId, taskId: claimed.id, expectedRevision: task.revision }, signal)
    assertNotAborted(signal)
    const complete = await this.requireTeams().updateTask(agent, { taskId: claimed.id, expectedRevision: task.revision, action: 'complete' })
    taskStatus(complete, claimed.id)
    assertNotAborted(signal)
    let next = this.updateLatestAttempt(this.withoutIntent(intented), nodeId, { status: 'completed' }, { status: 'completed', decision: 'pass', summary: decision.summary })
    await this.append(agent, next, signal)
    const completed = await this.maybeCompleteGoal(agent, next, signal)
    /* v8 ignore next -- Goal completion additionally requires passing HostVerify evidence,
     * and a host_verify node settles through executeHostVerify() rather than here, so this
     * runner-decision path never observes maybeCompleteGoal() advancing the run. */
    if (completed !== next) await this.append(agent, completed, signal)
    next = completed
    return this.requireView(agent)
  }

  /**
   * Resolve the producer a review node's rejection reopens: the nearest upstream
   * `mutating` node over `dependsOn` edges. The GraphSpec validator has already
   * rejected an ambiguous ancestry, so this resolution is unique (§2f).
   */
  /**
   * The worktree a read-only node inspects: the nearest upstream mutating
   * node's newest attempt worktree. Undefined when no upstream mutation has a
   * recorded worktree, in which case the node reads the ambient workspace.
   * @param run - current run snapshot.
   * @param id - the read-only node being dispatched.
   * @returns the producing attempt's worktree path, or undefined.
   */
  private inspectionWorktreePath(run: DiorControllerSnapshot, id: DiorNodeId): string | undefined {
    const producer = this.nearestAncestor(run, id, candidate => specNodeOf(run, candidate).mutating)
    if (producer === undefined) return undefined
    const attempt = nodeOf(run, producer).attempts.at(-1)
    /* v8 ignore next 3 -- Teams gating dispatches a dependent only after its mutating
     * ancestor completed, and a mutating attempt records its worktree at dispatch, so no
     * observable ancestor here lacks an attempt or a worktree; the guard keeps the read total. */
    if (attempt?.worktree === undefined) return undefined
    return attempt.worktree.path
  }

  private rejectionProducer(run: DiorControllerSnapshot, reviewNodeId: DiorNodeId): DiorNodeId {
    // First preference: the nearest upstream mutating node. A rejection normally
    // reopens the work that changed something.
    const mutating = this.nearestAncestor(run, reviewNodeId, id => specNodeOf(run, id).mutating)
    if (mutating !== undefined) return mutating
    // Second preference: the nearest upstream non-conditional node. A plan audit has
    // no mutating ancestor at all, and rejecting it must still reopen the plan rather
    // than halt the run. A conditional node may never run, so it can never be the
    // producer a rejection reopens.
    const unconditional = this.nearestAncestor(run, reviewNodeId, id => !specNodeOf(run, id).conditional)
    if (unconditional !== undefined) return unconditional
    throw new DiorControllerError('rejecting node has no upstream producer to reopen', 'DIOR_CONTROLLER_CONFLICT')
  }

  /**
   * Breadth-first search over reverse `dependsOn` edges for the nearest ancestor
   * satisfying `match`.
   *
   * Two matches at the same distance leave no basis for choosing between them, so
   * the ambiguity fails closed exactly as the GraphSpec validator does for review
   * ancestry rather than being resolved by an arbitrary tie-break.
   *
   * @returns the unique nearest match, or undefined when no ancestor matches.
   */
  private nearestAncestor(
    run: DiorControllerSnapshot,
    fromNodeId: DiorNodeId,
    match: (id: DiorNodeId) => boolean,
  ): DiorNodeId | undefined {
    const visited = new Set<DiorNodeId>([fromNodeId])
    let frontier: DiorNodeId[] = []
    for (const dep of specNodeOf(run, fromNodeId).dependsOn) {
      /* v8 ignore next -- `visited` holds only the rejecting node's own id at this point,
       * and an acyclic graph never lists a node among its own dependencies. */
      if (visited.has(dep)) continue
      visited.add(dep)
      frontier.push(dep)
    }
    while (frontier.length > 0) {
      const matches = frontier.filter(id => match(id))
      if (matches.length > 1) {
        throw new DiorControllerError('rejecting node has two equally near producers, so a rejection has no single producer', 'DIOR_CONTROLLER_CONFLICT')
      }
      const producer = matches[0]
      if (producer !== undefined) return producer
      const next: DiorNodeId[] = []
      for (const id of frontier) {
        for (const dep of specNodeOf(run, id).dependsOn) {
          if (visited.has(dep)) continue
          visited.add(dep)
          next.push(dep)
        }
      }
      frontier = next
    }
    return undefined
  }

  /** Every node reachable forward from `id` over `dependsOn` edges. */
  private downstreamOf(run: DiorControllerSnapshot, id: DiorNodeId): readonly DiorNodeId[] {
    const dependents = new Map<DiorNodeId, DiorNodeId[]>()
    for (const node of run.graphSpec.nodes) {
      for (const dep of node.dependsOn) {
        const existing = dependents.get(dep)
        if (existing === undefined) dependents.set(dep, [node.id])
        else existing.push(node.id)
      }
    }
    const reached = new Set<DiorNodeId>()
    /* v8 ignore next -- downstreamOf() is only ever called for a rejection producer, which
     * by definition has the rejecting review node among its dependents. */
    const queue = [...dependents.get(id) ?? []]
    for (;;) {
      const next = queue.shift()
      if (next === undefined) break
      if (reached.has(next)) continue
      reached.add(next)
      queue.push(...dependents.get(next) ?? [])
    }
    return [...reached]
  }

  /**
   * Reopen the producer a rejection routes to and reset every node downstream of
   * it to `pending`, recording each owner intent first. The producer's new
   * attempt is appended when it next starts; no prior attempt is touched.
   */
  private async rewindForChanges(
    agent: Agent,
    current: DiorControllerSnapshot,
    targetId: DiorNodeId,
    producerId: DiorNodeId,
    summary = 'Changes requested',
    signal?: AbortSignal,
  ): Promise<DiorControllerView> {
    assertNotAborted(signal)
    const teams = this.requireTeams()
    let next = current
    const target = nodeOf(next, targetId)
    const targetTask = teams.getTask(agent, target.taskId)
    if (targetTask.status === 'in_progress' || targetTask.status === 'completed') {
      const action = targetTask.status === 'in_progress' ? 'release' : 'reopen'
      next = await this.recordIntent(agent, next, {
        operation: action, nodeId: targetId, taskId: target.taskId, expectedRevision: targetTask.revision,
      }, signal)
      assertNotAborted(signal)
      const settled = await teams.updateTask(agent, { taskId: target.taskId, expectedRevision: targetTask.revision, action })
      taskStatus(settled, target.taskId)
      assertNotAborted(signal)
      next = resetNodeForChanges(this.withoutIntent(next), targetId, summary)
      await this.append(agent, next, signal)
    } else {
      next = resetNodeForChanges(next, targetId, summary)
      await this.append(agent, next, signal)
    }

    // Reset every node downstream of the producer, so the rejection reopens the
    // whole affected subgraph rather than one hardcoded pair. Each owner mutation keeps
    // its own durable intent, but the node resets land in one transition: clearing a
    // producer's summary while a dependent still quotes it in `handoff` would publish a
    // snapshot the fold rejects.
    const downstream = this.downstreamOf(next, producerId).filter(id => id !== targetId)
    const reset: DiorNodeId[] = []
    for (const id of downstream) {
      const node = nodeOf(next, id)
      if (node.status === 'pending') continue
      reset.push(id)
      const task = teams.getTask(agent, node.taskId)
      if (task.status !== 'in_progress' && task.status !== 'completed') continue
      const action = task.status === 'in_progress' ? 'release' : 'reopen'
      next = await this.recordIntent(agent, next, {
        operation: action, nodeId: id, taskId: node.taskId, expectedRevision: task.revision,
      }, signal)
      assertNotAborted(signal)
      const settled = await teams.updateTask(agent, { taskId: node.taskId, expectedRevision: task.revision, action })
      taskStatus(settled, node.taskId)
      assertNotAborted(signal)
      next = { ...this.withoutIntent(next), revision: next.revision + 1 }
      await this.append(agent, next, signal)
    }
    if (reset.length > 0) {
      next = {
        ...next,
        revision: next.revision + 1,
        nodes: next.nodes.map(candidate => reset.includes(candidate.id) ? resetDownstreamNode(candidate) : candidate),
      }
      await this.append(agent, next, signal)
    }

    const producer = nodeOf(next, producerId)
    const producerTask = teams.getTask(agent, producer.taskId)
    /* v8 ignore next 2 -- the producer is an ancestor of the rejecting node, and a
     * rejection is only reachable after validateDag confirmed every ancestor task is
     * 'completed'; a pending or in_progress producer task is therefore unreachable. */
    if (producerTask.status === 'completed' || producerTask.status === 'in_progress') {
      const action = producerTask.status === 'in_progress' ? 'release' : 'reopen'
      next = await this.recordIntent(agent, next, {
        operation: action, nodeId: producerId, taskId: producer.taskId, expectedRevision: producerTask.revision,
      }, signal)
      assertNotAborted(signal)
      const settled = await teams.updateTask(agent, { taskId: producer.taskId, expectedRevision: producerTask.revision, action })
      taskStatus(settled, producer.taskId)
      assertNotAborted(signal)
      next = this.withoutIntent(next)
    }
    // Reopen the producer with the rejection on it, whatever its Team task looked like.
    // The feedback is what the next attempt reads back as `requestedChanges`, so
    // stamping it only in the task-reconciling branch above would leave a producer whose
    // task was already pending to replan blind.
    next = nextNode(next, producerId, { status: 'pending', decision: 'changes_requested', summary })
    await this.append(agent, next, signal)
    return this.requireView(agent)
  }

  /**
   * Deliver a gate-passed run: commit the accepted mutating attempt's worktree
   * with receipt-backed gates, push its task branch, and open the pull request
   * to the run's target branch (AC-020). The gateway's durable intents make a
   * retried delivery replay to exactly one effect, so a blocked run resumes
   * safely through retryNode on the HostVerify node.
   * @param agent - exact live Agent used for root authorization.
   * @param run - snapshot whose gates all passed.
   * @param nodeId - the HostVerify node whose ancestry names the producer.
   * @param verification - the run's explicit verification specification.
   * @param testReceipt - complete declared-test receipt, when tests were declared.
   * @returns undefined when delivery landed (or nothing was mutating), else a bounded failure summary.
   */
  private async deliver(
    agent: Agent,
    run: DiorControllerSnapshot,
    nodeId: DiorNodeId,
    verification: DiorVerificationSpec,
    testReceipt: unknown,
  ): Promise<string | undefined> {
    const codes = (failures: readonly { readonly code: string }[]): string =>
      failures.map(failure => failure.code).join(', ').slice(0, this.config.maxSummaryLength) || 'no failure code'
    const gateway = service<GitGatewayService>(this.ctx, 'diorGitGateway')
    /* v8 ignore next 2 -- a gateway-less deployment already fails closed through deriveTestResult's
     * covered gateway-unavailable branch; this guard restates the same refusal for a testless spec. */
    if (gateway === undefined) return 'Delivery failed: the Dior git gateway is unavailable'
    const core = coreReady(this.requireCore(agent))
    const producerId = this.nearestAncestor(run, nodeId, candidate => specNodeOf(run, candidate).mutating)
    // A run with no mutating ancestor produced no worktree change to deliver.
    if (producerId === undefined) return undefined
    const attempt = nodeOf(run, producerId).attempts.at(-1)
    const worktree = attempt?.worktree
    /* v8 ignore next 2 -- a mutating attempt records its worktree before dispatch and delivery runs
     * only after its dependent gates completed, so no observable producer here lacks either. */
    if (attempt === undefined || worktree === undefined) return 'Delivery failed: the accepted attempt recorded no worktree'
    const commitType = DELIVERY_COMMIT_TYPES[run.graphSpec.workflowDefinitionId] ?? 'feat'
    const subject = core.objective.replace(/\s+/gu, ' ').trim().slice(0, 72)
    const commit = await gateway.commit({
      worktreePath: worktree.path,
      runId: run.id,
      nodeId: String(producerId),
      attemptId: String(attempt.id),
      commitType,
      commitScope: 'dior',
      subject,
      bodyParagraphs: ['Delivered automatically by the Dior-agent run after every gate passed.'],
      gates: testReceipt === undefined ? [] : [{ name: 'test', receipt: testReceipt }],
      expectedPaths: verification.artifacts.map(artifact => artifact.relativePath),
      authorName: this.config.commitAuthorName,
      authorEmail: this.config.commitAuthorEmail,
    }, agent)
    if (!commit.ok || commit.commit === undefined) return `Delivery commit failed: ${codes(commit.failures)}`
    const push = await gateway.push({
      worktreePath: worktree.path,
      nodeId: String(producerId),
      remote: this.config.deliveryRemote,
      branch: worktree.branch,
      head: commit.commit,
    }, agent)
    if (!push.ok) return `Delivery push failed: ${codes(push.failures)}`
    const pullRequest = await gateway.createPullRequest({
      worktreePath: worktree.path,
      nodeId: String(producerId),
      branch: worktree.branch,
      targetBranch: core.targetBranch,
      title: subject,
      bodyParagraphs: ['Opened automatically by the Dior-agent run after every gate passed.'],
      evidence: [],
    }, agent)
    if (!pullRequest.ok) return `Delivery pull request failed: ${codes(pullRequest.failures)}`
    return undefined
  }

  /**
   * Settle one HostVerify node closed: the run blocks on the given reason, the
   * node fails with the given bounded summary, and its Team task is released.
   * `reason` distinguishes a gate that did not pass from a delivery leg that
   * failed after every gate did (`git-failure`).
   */
  private async failHostVerify(
    agent: Agent,
    current: DiorControllerSnapshot,
    nodeId: DiorNodeId,
    claimed: TeamTaskView,
    evidence: NonNullable<DiorControllerSnapshot['hostEvidence']>,
    summary: string,
    signal?: AbortSignal,
    reason: DiorBlockedReason = 'verification-failure',
  ): Promise<DiorControllerView> {
    const failed = this.settleNodeFailure(blockRun(current, reason), nodeId, 'failed', summary)
    const next = nextNodeWithEvidence({ ...failed, revision: failed.revision - 1 }, nodeId, { decision: 'blocked' }, evidence)
    await this.append(agent, next, signal)
    const release = await this.releaseAfterFailure(agent, claimed.id, next, signal)
    if (!release.ok) throw new DiorControllerError('Host verification failed and Team release needs reconciliation', 'DIOR_CONTROLLER_CONFLICT')
    return this.requireView(agent)
  }

  /**
   * Independently re-derive the producing node's test result through the git
   * gateway (FR-VER-1, AC-015).
   *
   * The claim compared against comes from the producer's own durable `decision`,
   * so it is never asserted separately from the work that made it. The gateway is
   * required once a command is declared: a declared gate that cannot run is a
   * verification failure, never a silent pass.
   *
   * @returns the derived verdict, or undefined when no command is declared.
   */
  private async deriveTestResult(
    run: DiorControllerSnapshot,
    nodeId: DiorNodeId,
    verification: DiorVerificationSpec,
    signal?: AbortSignal,
  ): Promise<DerivedTestResult | undefined> {
    const tests = verification.tests
    if (tests === undefined) return undefined
    const gateway = service<GitGatewayService>(this.ctx, 'diorGitGateway')
    if (gateway === undefined) {
      return { passed: false, failureCodes: ['gateway-unavailable'], summary: 'Declared test verification could not run: the Dior git gateway is unavailable' }
    }
    const producerId = this.rejectionProducer(run, nodeId)
    const producer = nodeOf(run, producerId)
    // A producer with no recorded worktree ran before isolation existed, so
    // there is no tree this verdict could honestly describe.
    const producerWorktree = producer.attempts.at(-1)?.worktree?.path
    if (producerWorktree === undefined) {
      return { passed: false, failureCodes: ['producer-worktree-missing'], summary: 'Declared test verification could not run: the producing attempt recorded no worktree' }
    }
    const attemptId = nodeOf(run, nodeId).attempts.at(-1)?.id
    /* v8 ignore next -- deriveTestResult() runs inside a started attempt, which
     * beginAttempt() appended before executeHostVerify() could be reached. */
    if (attemptId === undefined) return undefined
    let result: Awaited<ReturnType<GitGatewayService['verifyTests']>>
    try {
      result = await gateway.verifyTests({
        // Tests are re-derived in the worktree the producing attempt actually
        // wrote in, never the configured path: judging any other tree would
        // attribute a verdict to work that attempt never did (AC-011).
        worktreePath: producerWorktree,
        repoIdentity: verification.expected.repoIdentity,
        branch: verification.expected.branch,
        head: verification.expected.head,
        command: tests.command,
        attemptId: String(attemptId),
        // The producer's durable decision is its claim: `pass` claims the tests passed.
        claim: { passed: producer.decision === 'pass' },
        ...tests.timeoutMs === undefined ? {} : { timeoutMs: tests.timeoutMs },
        /* v8 ignore next -- executeHostVerify()'s only caller always passes a real
         * reservation.controller.signal, so the omitted-signal path is unreachable. */
        ...signal === undefined ? {} : { signal },
      })
    } catch (error: unknown) {
      return {
        passed: false,
        failureCodes: ['gateway-failed'],
        summary: sanitizeError(error, 'Declared test verification failed', this.config.maxSummaryLength),
      }
    }
    assertNotAborted(signal)
    // A null receipt means nothing was observed; that is never a pass.
    const outcome = result.receipt?.outcome
    const failureCodes = outcome?.failureCodes ?? result.failures.map(failure => failure.code)
    const passed = outcome?.passed === true && result.ok
    return {
      passed,
      failureCodes: [...new Set(failureCodes)].slice(0, 64),
      summary: passed
        ? 'Declared tests re-derived and agreed'
        : `Declared test verification failed: ${failureCodes.join(', ') || 'no receipt was produced'}`.slice(0, this.config.maxSummaryLength),
      // The whole receipt travels to delivery: a `Checks run:` commit line
      // must be backed by the observation, not by this bounded summary.
      ...result.receipt === null ? {} : { receipt: result.receipt },
    }
  }

  private async executeHostVerify(
    agent: Agent,
    current: DiorControllerSnapshot,
    nodeId: DiorNodeId,
    claimed: TeamTaskView,
    signal?: AbortSignal,
  ): Promise<DiorControllerView> {
    const verification = current.verification
    /* v8 ignore next -- startNodeInternal() already rejects a host_verify start with no verification spec
     * before beginAttempt() ever runs, and verification is never mutated between that check and here. */
    if (verification === undefined) throw new DiorControllerError('HostVerify requires an explicit verification specification', 'DIOR_CONTROLLER_VERIFICATION_REQUIRED')
    const verifier = service<WorktreeService>(this.ctx, 'diorWorktreeVerifier')
    /* v8 ignore next -- startNodeInternal() rejects a missing verifier before the attempt begins. */
    if (verifier === undefined) throw new DiorControllerError('Dior worktree verifier is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    const currentTask = this.requireTeams().getTask(agent, claimed.id)
    // The declared test command belongs to the gateway's own re-derivation
    // below; the worktree verifier's strict request validation rejects it as an
    // unrecognized field, so the verifier receives only its own fields.
    const { tests: _tests, ...worktreeSpec } = verification
    /* v8 ignore next -- executeHostVerify()'s only caller always passes a real reservation.controller.signal. */
    const result = await verifier.verify({ ...worktreeSpec, ...signal === undefined ? {} : { signal } })
    assertNotAborted(signal)
    const evidence = verificationEvidence(nodeId, result)
    // HostVerify is itself a `host_verify` verification, so it records its own receipt
    // either way; a failed gate is evidence too.
    current = withReceipt(current, nodeOf(current, nodeId), 'host_verify', result.ok, evidence.failureCodes)

    // FR-VER-1's fifth leg: when a test command is declared, the node's claim is
    // re-derived independently instead of trusted. A failing or contradicted receipt
    // fails the HostVerify node closed, exactly as a review rejection would.
    const tests = await this.deriveTestResult(current, nodeId, verification, signal)
    if (tests !== undefined) {
      current = withReceipt(current, nodeOf(current, nodeId), 'test', tests.passed, tests.failureCodes)
      if (!tests.passed) {
        return await this.failHostVerify(agent, current, nodeId, claimed, evidence, tests.summary, signal)
      }
    }

    if (!result.ok) {
      return await this.failHostVerify(agent, current, nodeId, claimed, evidence, 'Host verification failed', signal)
    }
    // AC-020: after every gate passes, delivery precedes completion, so a git
    // failure blocks the run as durable, retryable state instead of letting a
    // run complete undelivered. Step-driving surfaces (autoContinue disabled)
    // own delivery themselves.
    if (this.autoContinue) {
      const failure = await this.deliver(agent, current, nodeId, verification, tests?.receipt)
      if (failure !== undefined) {
        return await this.failHostVerify(agent, current, nodeId, claimed, evidence, failure, signal, 'git-failure')
      }
    }
    const task = currentTask
    const withEvidence = { ...current, hostEvidence: evidence }
    const intented = await this.recordIntent(agent, withEvidence, { operation: 'complete', nodeId, taskId: claimed.id, expectedRevision: task.revision }, signal)
    assertNotAborted(signal)
    const complete = await this.requireTeams().updateTask(agent, { taskId: claimed.id, expectedRevision: task.revision, action: 'complete' })
    taskStatus(complete, claimed.id)
    assertNotAborted(signal)
    let next = nextNodeWithEvidence(
      this.updateLatestAttempt(this.withoutIntent(intented), nodeId, { status: 'completed', summary: 'Host verification passed' }, {}, false),
      nodeId,
      { status: 'completed', decision: 'pass', summary: 'Host verification passed' },
      evidence,
    )
    await this.append(agent, next, signal)
    const completed = await this.maybeCompleteGoal(agent, next, signal)
    if (completed !== next) await this.append(agent, completed, signal)
    next = completed
    return this.requireView(agent)
  }

  private async stopNode(agent: Agent, request: DiorNodeControlRequest, status: 'blocked' | 'cancelled'): Promise<DiorControllerView> {
    const key = nodeAttemptKey(String(agent.id), request.nodeId)
    const existing = this.stops.get(key)
    if (existing !== undefined) return existing
    const operation = this.stopNodeCurrent(agent, request, status)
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

  private async stopNodeCurrent(agent: Agent, request: DiorNodeControlRequest, status: 'blocked' | 'cancelled'): Promise<DiorControllerView> {
    const current = this.requireExpectedState(agent, request.expectedRevision)
    const reservation = this.reservations.get(nodeAttemptKey(current.id, request.nodeId))
    if (reservation !== undefined) {
      /* v8 ignore next 3 -- stopNode()'s own this.stops de-dup already serializes every concurrent stop
       * call for this exact key onto the same in-flight promise, and each new attempt gets a fresh
       * reservation, so stopPromise is always undefined the one time stopNodeCurrent() reaches here. */
      if (reservation.stopPromise === undefined) {
        reservation.stopPromise = new Promise((resolve) => { reservation.stopResolve = resolve })
      }
      reservation.cancelled = true
      reservation.controller.abort('Dior node stopped')
      this.cancelHandle(reservation, 'Dior node stopped')
      await this.disposeHandle(reservation)
    } else {
      const active = this.active.get(nodeAttemptKey(current.id, request.nodeId))
      /* v8 ignore next 5 -- startNodeInternal() always inserts into this.reservations strictly before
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
      const latestNode = nodeOf(latest, request.nodeId)
      if (latestNode.status !== 'pending' && latestNode.status !== 'running') {
        throw new DiorControllerError('node is not in a stoppable state', 'DIOR_CONTROLLER_CONFLICT')
      }
      const release = await this.releaseAfterFailure(agent, latestNode.taskId, latest)
      /* v8 ignore next -- same reasoning: releaseAfterFailure() never returns run: undefined for a defined input. */
      const base = release.run ?? latest
      let next = this.settleNodeFailure(status === 'blocked' ? blockRun(base, 'blocker') : base, request.nodeId, status,
        release.ok
          ? status === 'blocked' ? 'Node blocked' : 'Node cancelled'
          : 'Node stopped; Team release requires reconciliation')
      if (request.goalAction !== undefined) {
        const block = request as DiorBlockNodeRequest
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
          if (block.goalAction === 'block') goals.block(agent, goalRef, 'reason' in block ? block.reason : { code: 'controller-stop', message: 'Dior node stopped' })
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

  /**
   * Validate the Team task graph against the immutable GraphSpec and require
   * every dependency of the starting node to be complete. Readiness has one
   * authority: the Team board's `ready` flag, which is exactly "all blockers
   * completed"; this check proves the board agrees with the graph before a
   * start relies on that flag.
   */
  private validateDag(agent: Agent, run: DiorControllerSnapshot, nodeId: DiorNodeId): void {
    const teams = this.requireTeams()
    const taskByNode = new Map(run.nodes.map(node => [node.id, node.taskId] as const))
    for (const node of run.nodes) {
      const task = teams.getTask(agent, node.taskId)
      if (task.status === 'deleted') throw new DiorControllerError('Dior Team task graph drifted from the GraphSpec', 'DIOR_CONTROLLER_CONFLICT')
      const expected = specNodeOf(run, node.id).dependsOn.map(dep => taskByNode.get(dep))
      const actual = [...task.blockedBy]
      if (expected.length !== actual.length || expected.some(id => id === undefined || !actual.includes(id))) {
        throw new DiorControllerError('Dior Team task graph drifted from the GraphSpec', 'DIOR_CONTROLLER_CONFLICT')
      }
    }
    for (const dep of specNodeOf(run, nodeId).dependsOn) {
      const dependency = nodeOf(run, dep)
      const task = teams.getTask(agent, dependency.taskId)
      if (dependency.status !== 'completed' || task.status !== 'completed') {
        throw new DiorControllerError('Dior dependency node is not complete', 'DIOR_CONTROLLER_NODE_NOT_READY')
      }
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
    const goal = core.goal
    /* v8 ignore next -- initialState() is only ever called with a core that already passed coreReady(),
     * which rejects a missing goal reference before ensureState() (and therefore this) can run. */
    if (goal === undefined) throw new DiorControllerError('Dior core Goal reference is missing', 'DIOR_CONTROLLER_NOT_READY')
    return {
      id: core.id,
      revision: 1,
      rootSessionId: agent.id,
      goalRef: { id: goal.id as DiorControllerSnapshot['goalRef']['id'], initialRevision: goal.initialRevision },
      graphSpec: structuredClone(core.graphSpec),
      nodes: core.graphSpec.nodes.map((specNode) => {
        const source = core.nodes.find(node => node.nodeId === specNode.id)
        /* v8 ignore next -- coreReady() already rejects a core whose node set or task refs are incomplete. */
        if (source?.taskId === undefined) throw new DiorControllerError('Dior core node task is missing', 'DIOR_CONTROLLER_NOT_READY')
        const profile = core.graphSpec.profiles[specNode.profileId]
        /* v8 ignore next -- parseGraphSpec rejects a node whose profileId resolves to no catalog entry. */
        if (profile === undefined) throw new DiorControllerError('Dior node profile is missing', 'DIOR_CONTROLLER_NOT_READY')
        return {
          id: specNode.id,
          kind: specNode.kind,
          taskId: source.taskId as TeamTaskId,
          profile: structuredClone(profile),
          status: 'pending' as const,
          attempts: [],
        }
      }),
      runState: 'running',
      goalCompleted: false,
    }
  }

  private async maybeCompleteGoal(agent: Agent, run: DiorControllerSnapshot, signal?: AbortSignal): Promise<DiorControllerSnapshot> {
    /* v8 ignore next -- goalCompleted implies runState 'complete', and the fold refuses to
     * reopen a complete run, so no settlement path calls this twice for one run. */
    if (run.goalCompleted) return run
    const teams = this.requireTeams()
    // A conditional node that never started is not required work: its trigger
    // never fired, so its untouched task must not hold the goal open (AC-014
    // inserts the review only when a trigger hits).
    const allTasks = run.nodes.every(node => (specNodeOf(run, node.id).conditional && node.attempts.length === 0)
      || teams.getTask(agent, node.taskId).status === 'completed')
    if (!allTasks || !run.hostEvidence?.worktreePassed || !run.hostEvidence.artifactPassed || !run.hostEvidence.hostPassed) return run
    const goals = service<GoalsService>(this.ctx, 'goals')
    if (goals === undefined) throw new DiorControllerError('Goal service is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    const currentGoal = goals.get(agent)
    if (currentGoal === undefined || currentGoal.id !== run.goalRef.id) throw new DiorControllerError('Goal revision is stale', 'DIOR_CONTROLLER_STALE_REVISION')
    assertNotAborted(signal)
    const intented = await this.recordIntent(agent, run, { operation: 'goal-complete', goalRevision: currentGoal.revision }, signal)
    assertNotAborted(signal)
    goals.complete(agent, { id: run.goalRef.id, revision: currentGoal.revision })
    return { ...this.withoutIntent(intented), revision: intented.revision + 1, goalCompleted: true, runState: 'complete' }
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
      /* v8 ignore next -- every reachable call site passes a defined run; the optional
       * parameter exists for this method's general contract only. */
      if (working !== undefined) {
        const node = working.nodes.find(item => item.taskId === taskId)
        if (task.status === 'in_progress') {
          working = await this.recordIntent(agent, working, {
            operation: 'release',
            /* v8 ignore next -- taskId always names a node of this run: callers derive it
             * from a node they just read, so the lookup above never misses. */
            ...node === undefined ? {} : { nodeId: node.id },
            taskId,
            expectedRevision: task.revision,
          }, signal)
          assertNotAborted(signal)
          const released = await teams.updateTask(agent, { taskId, expectedRevision: task.revision, action: 'release' })
          taskStatus(released, taskId)
          assertNotAborted(signal)
          /* v8 ignore next -- when node is undefined, the recordIntent() call above already omits the
           * required 'nodeId' field from a release-operation intent, which decodeDiorControllerChange()
           * rejects before this line can run. */
          working = node === undefined ? working : nextNode(this.withoutIntent(working), node.id, {})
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
      category: candidate.category,
      status: candidate.status,
    }
  }

  /**
   * A memory candidate must come from a review-kind node that has actually run:
   * `review` after it reached a decision, `host_verify` after its verification
   * settled either way.
   */
  private assertCandidateOrigin(agent: Agent, origin: 'review' | 'host_verify'): void {
    const run = foldDiorController(agent.id, agent.session.events)
    if (run === undefined) throw new DiorControllerError('memory candidates require an initialized Dior run', 'DIOR_CONTROLLER_NOT_READY')
    const accepted = origin === 'review'
      ? ['completed', 'awaiting_approval']
      : ['completed', 'failed']
    const eligible = run.nodes.some(node => node.kind === origin && accepted.includes(node.status))
    if (!eligible) {
      throw new DiorControllerError(`${origin} candidates require a settled ${origin} node`, 'DIOR_CONTROLLER_CONFLICT')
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

  private requireNodeRunner(): NodeRunnerService {
    const runner = service<NodeRunnerService>(this.ctx, 'diorNodeRunner')
    if (runner === undefined) throw new DiorControllerError('Dior node runner is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return runner
  }

  private requireWorktreeManager(): WorktreeManagerService {
    const manager = service<WorktreeManagerService>(this.ctx, 'diorWorktreeManager')
    if (manager === undefined) throw new DiorControllerError('Dior worktree manager is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    return manager
  }

  /**
   * Create the isolated worktree and unique task branch one mutating attempt
   * runs in (AC-011, tech-spec §2f).
   *
   * The attempt ordinal is the one `beginAttempt()` just appended, so a retry
   * asks for a directory and branch its predecessor cannot own — the manager
   * derives both from that ordinal and rejects a re-created attempt rather than
   * reopening a possibly-dirty tree. A refused or failed creation is a
   * verification failure, never a silent run against the primary checkout.
   *
   * @param core - the run's repository and target branch.
   * @param run - controller state carrying the attempt whose worktree this is.
   * @param nodeId - the mutating node being started.
   * @param signal - attempt cancellation.
   * @returns the created worktree's path and branch.
   */
  private async createAttemptWorktree(
    core: CoreView,
    run: DiorControllerSnapshot,
    nodeId: DiorNodeId,
    signal: AbortSignal,
  ): Promise<DiorControllerAttemptWorktree> {
    const manager = this.requireWorktreeManager()
    const attempt = nodeOf(run, nodeId).attempts.at(-1)
    /* v8 ignore next -- createAttemptWorktree() runs immediately after beginAttempt()
     * appended this attempt, so the chain is never empty here. */
    if (attempt === undefined) throw new DiorControllerError('Dior attempt is unavailable', 'DIOR_CONTROLLER_NOT_READY')
    let result: Awaited<ReturnType<WorktreeManagerService['create']>>
    try {
      result = await manager.create({
        // The primary checkout's canonical `.git` is the manager's expected
        // identity; it re-reads the real one from Git and refuses a mismatch,
        // so a repository that is not a standard checkout fails closed there.
        repo: { repositoryPath: core.repository, repoIdentity: join(core.repository, '.git') },
        baseRef: core.targetBranch,
        runId: run.id,
        attemptOrdinal: attempt.ordinal,
        signal,
      })
    } catch (error: unknown) {
      throw new DiorControllerError(
        sanitizeError(error, 'Dior worktree creation failed', this.config.maxSummaryLength),
        'DIOR_CONTROLLER_WORKTREE_FAILED',
        { cause: error },
      )
    }
    assertNotAborted(signal)
    if (!result.ok || result.identity === null) {
      const codes = [...new Set(result.failures.map(failure => failure.code))].slice(0, 64)
      throw new DiorControllerError(
        `Dior worktree creation failed: ${codes.join(', ') || 'no worktree was created'}`.slice(0, this.config.maxSummaryLength),
        'DIOR_CONTROLLER_WORKTREE_FAILED',
      )
    }
    return { path: result.identity.worktreePath, branch: result.identity.branch }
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
    /* v8 ignore next 3 -- every caller computes `run` from the state this same fold just
     * returned, incrementing its revision exactly once, and serial() keeps one root's
     * mutations strictly ordered; no reachable path hands append() a revision that skips. */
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

  /**
   * Start every node the graph has made ready, one settlement after another,
   * until the run has nothing dispatchable or stops. This is the product's
   * automatic execution (AC-006/AC-019): an enabled deployment runs a created
   * task to delivery without a human starting each node, and every stop cause
   * remains the durable blocked or failed state a human resumes through
   * retryNode, which continues the run again. A no-op when `autoContinue` is
   * disabled or a continuation for this root is already running; never
   * rejects — failures settle into durable run state.
   * @param agent - exact live Agent whose run should continue.
   */
  continueRun(agent: Agent): void {
    if (!this.autoContinue || this.disposed) return
    const key = String(agent.id)
    if (this.continuations.has(key)) return
    this.continuations.add(key)
    void this.trackOperation(this.continueLoop(agent).finally(() => { this.continuations.delete(key) }))
  }

  private async continueLoop(agent: Agent): Promise<void> {
    for (;;) {
      /* v8 ignore next -- disposal between two loop dispatches is a timing window no test can
       * hold open deterministically; unload cancellation already settles the in-flight node. */
      if (this.disposed) return
      let view: DiorControllerView | undefined
      try {
        view = this.view(agent)
      /* v8 ignore start -- the agent leaving the live registry mid-loop is an unload window
       * no test can hold open deterministically; the run is durable and resumes on the next
       * settlement. The catch swallows only that agent-not-live rejection: view() has no
       * other throw path once the loop observed a live agent. */
      } catch {
        return
      }
      /* v8 ignore stop */
      if (view === undefined || view.runState !== 'running') return
      const statusById = new Map(view.nodes.map(node => [String(node.id), node.status]))
      const ready = view.nodes.find((node) => {
        if (node.status !== 'pending') return false
        const spec = view.graphSpec.nodes.find(item => item.id === node.id)
        /* v8 ignore next -- every controller node mirrors one graph node by construction. */
        if (spec === undefined) return false
        // A conditional node runs only when its trigger fires; automatic
        // continuation never invents that decision (AC-014).
        if (spec.conditional) return false
        return spec.dependsOn.every(dependency => statusById.get(String(dependency)) === 'completed')
      })
      if (ready === undefined) return
      try {
        await this.startNode(agent, { nodeId: ready.id, expectedRevision: view.revision })
      } catch {
        // A provider fault (leader-failed, workflow error, a null child) settles
        // the node `failed` for a cause that is not one of AC-019's stop
        // conditions (blocker, budget, question, Git failure); retrying it
        // automatically is what keeps a `running` run from stalling on a
        // transient fault with nothing dispatchable (§ leader-failed stall).
        // Every other stop — a `blocked`/`changes_requested` decision, an
        // explicit cancel, a durability gap (failureKind: 'durability'), or a
        // concurrent operator action — already left its own durable reason
        // and must NOT be retried here; autoRetryFailedNode() draws that line.
        if (!await this.autoRetryFailedNode(agent, ready.id)) return
      }
    }
  }

  /**
   * Automatically retry a node `continueLoop` just dispatched, for as long as
   * it keeps settling `failed` with `failureKind: 'provider'` (leader-failed,
   * workflow error, a null child, an interrupted execution) — never a
   * `blocked`/`changes_requested` decision or an explicit cancel, both of
   * which already recorded their own stop reason and must stand untouched.
   * A `failureKind: 'durability'` settlement never reaches this method at
   * all: startNodeInternal's catch block blocks the run `durability-failure`
   * at the exact point that classification is made — a node can settle
   * `failed` in memory only because its own outcome (which may have been a
   * decision, not a fault) could not be durably appended, and that gap is
   * `reconcile()`'s job, not an automatic retry's — so this method's own
   * `runState !== 'running'` guard below already excludes it, the same way
   * it excludes a worktree-isolation block. Retries provider faults while
   * attempts remain under `maxAttemptsPerNode`; blocks the run
   * `budget-exhausted` once they are exhausted, matching `enforceBudgets`'
   * own reason for the same exhaustion (§ leader-failed stall: a provider
   * fault is none of AC-019's stop causes).
   * @param agent - exact live Agent whose run continues.
   * @param nodeId - the node `continueLoop` dispatched and that just failed.
   * @returns true when the node reached a state `continueLoop`'s own next
   * iteration should react to (completed, or another node is now ready);
   * false when nothing more is dispatchable and the run stopped.
   */
  private async autoRetryFailedNode(agent: Agent, nodeId: DiorNodeId): Promise<boolean> {
    for (;;) {
      /* v8 ignore next -- disposal between two retries is a timing window no test can hold
       * open deterministically; unload cancellation already settles the in-flight node. */
      if (this.disposed) return false
      let current: DiorControllerSnapshot | undefined
      try {
        current = foldDiorController(agent.id, agent.session.events)
      /* v8 ignore start -- the agent leaving the live registry mid-loop is an unload window no
       * test can hold open deterministically; the run is durable and resumes on the next settlement. */
      } catch {
        return false
      }
      /* v8 ignore stop */
      /* v8 ignore next -- continueLoop only reaches autoRetryFailedNode() after startNode() already
       * durably established this root's controller state, so this fold never returns undefined here. */
      if (current === undefined) return false
      // A node can settle `failed` while the run itself already transitioned to
      // `blocked` (worktree isolation failure blocks the run with
      // `verification-failure` before the node settles, AC-011): that stop cause
      // already has its own durable reason and stands, exactly like a directly
      // blocked run — only a `running` run's failed node is a candidate to retry.
      if (current.runState !== 'running') return false
      const node = current.nodes.find(item => item.id === nodeId)
      if (node === undefined || node.status !== 'failed') return false
      if (node.attempts.length >= this.config.maxAttemptsPerNode) {
        await this.append(agent, { ...blockRun(current, 'budget-exhausted'), revision: current.revision + 1 }).catch(() => undefined)
        return false
      }
      try {
        await this.retryNode(agent, { nodeId, expectedRevision: current.revision })
        return true
      } catch {
        // Loop back and re-read: another failed settlement retries again up to the
        // budget; a blocked/changes_requested/cancelled/conflict/durability outcome exits above.
      }
    }
  }

  /** Resolve the settled view, then continue the run with whatever it made ready. */
  private async withContinuation(agent: Agent, operation: Promise<DiorControllerView>): Promise<DiorControllerView> {
    try {
      return await operation
    } finally {
      this.continueRun(agent)
    }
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

  /** Track a complete node operation so unload cannot outlive pre-handle work. */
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
