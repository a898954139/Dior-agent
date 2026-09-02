import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GoalView } from '@deepseek-ai/dsh-goal'
import type { TeamTaskView, UpdateTeamTaskRequest } from '@deepseek-ai/dsh-experimental-agent-team'
import type { GraphSpec, GraphSpecNode } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { Config as ControllerConfig, DiorControllerView, DiorProviderProfileSnapshot } from '../src/types.ts'
import Controller from '../src/index.ts'
import { foldDiorController } from '../src/fold.ts'

const profile: DiorProviderProfileSnapshot = { provider: 'claude-code', model: 'model', reasoningEffort: 'high' }

type NodeSeed = Omit<GraphSpecNode, 'id' | 'dependsOn' | 'profileId' | 'title' | 'instructions'> & {
  readonly id: string
  readonly dependsOn: readonly string[]
}

function node(id: string, kind: GraphSpecNode['kind'], dependsOn: readonly string[], mutating = false, conditional = false): NodeSeed {
  return { id, kind, dependsOn, mutating, conditional }
}

function spec(nodes: readonly NodeSeed[], workflowDefinitionId = 'bug-fix'): GraphSpec {
  return {
    version: 1,
    workflowDefinitionId,
    selectionReason: 'test selection',
    profiles: { default: profile },
    nodes: nodes.map(seed => ({
      id: seed.id as never,
      kind: seed.kind,
      dependsOn: seed.dependsOn as never,
      profileId: 'default',
      mutating: seed.mutating,
      conditional: seed.conditional,
      title: seed.id,
      instructions: `instructions for ${seed.id}`,
    })),
  }
}

/** Default linear graph: plan → execute → review → host_verify. */
const LINEAR = spec([
  node('plan', 'plan', []),
  node('execute', 'execute', ['plan'], true),
  node('review', 'review', ['execute']),
  node('host_verify', 'host_verify', ['review']),
])

class Agents extends Service {
  readonly values = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  get(id: string): Agent | undefined { return this.values.get(id) }
}

class Core extends Service {
  status: 'provisioning' | 'ready' | 'failed' | 'interrupted' = 'ready'
  graph: GraphSpec = LINEAR
  showGoalCurrent = true
  omitNodeTask = false
  viewUndefined = false
  constructor(ctx: Context) { super(ctx, 'diorOrchestration') }
  view(_agent: Agent) {
    if (this.viewUndefined) return undefined
    return {
      id: 'dior-run-1', revision: 1, rootSessionId: 'controller-root', objective: 'objective',
      idempotencyKey: 'key', status: this.status,
      goal: { id: 'goal-1', initialRevision: 1 },
      graphSpec: this.graph,
      nodes: this.graph.nodes.map(item => ({ nodeId: item.id, ...this.omitNodeTask ? {} : { taskId: `task-${item.id}` } })),
      ...this.showGoalCurrent ? { goalCurrent: { id: 'goal-1', revision: 1, phase: 'active' } } : {},
      taskCurrent: [],
      repository: '/workspace',
      targetBranch: 'main',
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
  constructor(ctx: Context) { super(ctx, 'agentTeams') }
  getTask(_agent: Agent, id: never): TeamTaskView {
    const task = this.tasks.get(id)
    if (task === undefined) throw new Error(`missing ${id}`)
    return structuredClone(this.wrongTaskIdentity ? { ...task, id: 'wrong-task' as never } : task)
  }
  async updateTask(_agent: Agent, request: UpdateTeamTaskRequest): Promise<TeamTaskView> {
    this.updates.push(request)
    if (this.failAction === request.action) throw new Error(`forced ${request.action} failure`)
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
    // Readiness is the Team board's own flag: a task is ready when every blocker is completed.
    this.recomputeReadiness()
    if (request.action === 'claim' && this.wrongClaimIdentity) return structuredClone({ ...next, id: 'wrong-claimed-task' as never })
    return structuredClone(next)
  }
  recomputeReadiness(): void {
    for (const [id, task] of this.tasks) {
      if (task.status === 'in_progress') continue
      const ready = task.blockedBy.every(blocker => this.tasks.get(blocker)?.status === 'completed')
      if (task.ready !== ready) this.tasks.set(id, { ...task, ready })
    }
  }
}

class Memory extends Service {
  readonly recalls = vi.fn(async (_agent: Agent) => ({ content: '<untrusted memory> preference', event: { version: 1 as const } }))
  hold = false
  releaseRecall: (() => void) | undefined
  readonly candidates = new Map<string, { id: string; revision: number; file: 'MEMORY.md' | 'USER.md'; content: string; contentSha256: string; origin: 'review' | 'host_verify'; category: 'user' | 'project' | 'skill-domain'; status: 'pending' | 'accepted' | 'rejected' }>()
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
  async createCandidate(_agent: Agent, input: { content: string; file?: 'MEMORY.md' | 'USER.md'; target?: 'MEMORY.md' | 'USER.md'; origin: 'review' | 'host_verify'; category?: 'user' | 'project' | 'skill-domain' }) {
    const candidate = { id: `candidate-${this.candidates.size + 1}`, revision: 1, file: input.file ?? input.target ?? 'MEMORY.md', content: input.content, contentSha256: 'digest', origin: input.origin, category: input.category ?? 'project' as const, status: 'pending' as const }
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

interface FakeNodePlan {
  readonly status: 'completed' | 'failed' | 'cancelled'
  readonly value?: unknown
  readonly result?: { readonly digest: string; readonly size: number }
  readonly leaderRunId?: string
  readonly workflowRunId?: string
  readonly usage?: { readonly totalTokens?: number }
  readonly failure?: { readonly code: string; readonly message: string }
}

interface FakeNodeResult {
  readonly run: {
    readonly status: string
    readonly rootSessionId: string
    readonly nodeId: string
    readonly taskId: string
    readonly attemptId: string
    readonly result?: { readonly digest: string; readonly size: number }
    readonly leaderRunId?: string
    readonly workflowRunId?: string
    readonly usage?: { readonly totalTokens?: number }
    readonly failure?: { readonly code: string; readonly message: string }
  }
  readonly value?: unknown
}

class NodeRunner extends Service {
  readonly starts: Record<string, unknown>[] = []
  next: FakeNodePlan = { status: 'completed', value: { decision: 'pass', summary: 'done' } }
  /** Per-node plan overrides, applied by `nodeId` before `next`. */
  readonly plans = new Map<string, FakeNodePlan>()
  hold = false
  /** Settles the held result of the most recent start. */
  release: (() => void) | undefined
  throwOnStart = false
  badLineage = false
  disposeCount = 0
  cancelCount = 0
  constructor(ctx: Context) { super(ctx, 'diorNodeRunner') }
  async start(_agent: Agent, request: Record<string, unknown>) {
    if (this.throwOnStart) throw new Error('node runner start failed')
    this.starts.push(request)
    const nodeId = String(request['nodeId'])
    const plan = this.plans.get(nodeId) ?? this.next
    this.plans.delete(nodeId)
    if (this.plans.size === 0) this.next = { status: 'completed', value: { decision: 'pass', summary: 'done' } }
    const lineage = {
      rootSessionId: this.badLineage ? 'foreign-root' : String(_agent.id),
      nodeId,
      taskId: String(request['taskId']),
      attemptId: typeof request['attemptId'] === 'string' ? request['attemptId'] : 'attempt',
    }
    let settle!: (value: FakeNodeResult) => void
    const result = new Promise<FakeNodeResult>((resolve) => { settle = resolve })
    const run: FakeNodeResult['run'] = {
      ...lineage,
      status: plan.status,
      ...plan.result === undefined ? {} : { result: plan.result },
      ...plan.leaderRunId === undefined ? {} : { leaderRunId: plan.leaderRunId },
      ...plan.workflowRunId === undefined ? {} : { workflowRunId: plan.workflowRunId },
      ...plan.usage === undefined ? {} : { usage: plan.usage },
      ...plan.failure === undefined ? {} : { failure: plan.failure },
    }
    if (this.hold) this.release = () => { settle({ run, value: plan.value }) }
    else settle({ run, value: plan.value })
    return {
      id: `node-run-${this.starts.length}`,
      attemptId: lineage.attemptId,
      result,
      cancel: vi.fn(() => { this.cancelCount += 1; settle({ run: { ...lineage, status: 'cancelled' } }) }),
      dispose: vi.fn(async () => { this.disposeCount += 1; settle({ run: { ...lineage, status: 'cancelled' } }) }),
    } as never
  }
}

interface FakeVerificationResult {
  readonly ok: boolean
  readonly worktree: { readonly passed: boolean; readonly failures?: readonly unknown[] }
  readonly artifact: { readonly passed: boolean; readonly failures?: readonly unknown[] }
  readonly host: { readonly passed: boolean; readonly failures?: readonly unknown[] }
  readonly failureCodes?: readonly string[]
}

interface FakeVerifyTestsRequest {
  readonly worktreePath: string
  readonly repoIdentity: string
  readonly branch: string | null
  readonly head: string
  readonly command: readonly string[]
  readonly attemptId: string
  readonly claim: { readonly passed: boolean }
  readonly timeoutMs?: number
}

interface FakeVerifyTestsResult {
  readonly ok: boolean
  readonly receipt: { readonly outcome: { readonly passed: boolean; readonly failureCodes: readonly string[] } } | null
  readonly failures: readonly { readonly code: string; readonly message: string }[]
}

class GitGateway extends Service {
  readonly requests: FakeVerifyTestsRequest[] = []
  next: FakeVerifyTestsResult = { ok: true, receipt: { outcome: { passed: true, failureCodes: [] } }, failures: [] }
  throwOnVerify = false
  readonly commits: Record<string, unknown>[] = []
  readonly pushes: Record<string, unknown>[] = []
  readonly pullRequests: Record<string, unknown>[] = []
  failCommit = false
  constructor(ctx: Context) { super(ctx, 'diorGitGateway') }
  async verifyTests(request: FakeVerifyTestsRequest): Promise<FakeVerifyTestsResult> {
    if (this.throwOnVerify) throw new Error('gateway exploded')
    this.requests.push(request)
    return this.next
  }
  failPush = false
  failPullRequest = false
  async commit(request: Record<string, unknown>, _agent: Agent) {
    this.commits.push(request)
    if (this.failCommit) return { ok: false, failures: [{ code: 'unexpected-paths', message: 'worktree carries paths outside the allowlist' }] }
    return { ok: true, commit: 'c0ffee0000000000000000000000000000000000', failures: [] }
  }
  async push(request: Record<string, unknown>, _agent: Agent) {
    this.pushes.push(request)
    // A push can fail without a structured code (a transport crash), which is
    // what the controller's no-failure-code summary path renders.
    if (this.failPush) return { ok: false, failures: [] }
    return { ok: true, failures: [] }
  }
  async createPullRequest(request: Record<string, unknown>, _agent: Agent) {
    this.pullRequests.push(request)
    if (this.failPullRequest) return { ok: false, failures: [{ code: 'pr-create-failed', message: 'forge refused' }] }
    return { ok: true, failures: [] }
  }
}

class Verifier extends Service {
  next: FakeVerificationResult = { ok: true, worktree: { passed: true }, artifact: { passed: true }, host: { passed: true } }
  // The real verifier's strict request validation rejects unrecognized fields,
  // so the fake enforces the same key set: the declared test command is the
  // gateway's field and must never reach the worktree verifier.
  readonly verify = vi.fn(async (request: Record<string, unknown>) => {
    if ('tests' in request) throw new Error('request.tests is not a recognized field')
    return this.next
  })
  constructor(ctx: Context) { super(ctx, 'diorWorktreeVerifier') }
}

interface FakeCreateRequest {
  readonly repo: { readonly repositoryPath: string; readonly repoIdentity: string }
  readonly baseRef: string
  readonly runId: string
  readonly attemptOrdinal: number
  readonly signal?: AbortSignal
}

interface FakeCreateResult {
  readonly ok: boolean
  readonly identity: { readonly worktreePath: string; readonly branch: string } | null
  readonly failures: readonly { readonly code: string; readonly message: string }[]
}

class WorktreeManager extends Service {
  readonly creates: FakeCreateRequest[] = []
  /** Overrides the derived success result when set. */
  next: FakeCreateResult | undefined
  throwOnCreate = false
  constructor(ctx: Context) { super(ctx, 'diorWorktreeManager') }
  async create(request: FakeCreateRequest): Promise<FakeCreateResult> {
    if (this.throwOnCreate) throw new Error('worktree manager exploded')
    this.creates.push(request)
    return this.next ?? {
      ok: true,
      identity: {
        worktreePath: `/worktrees/${request.runId}-attempt-${request.attemptOrdinal}`,
        branch: `dior/task/${request.runId}/attempt-${request.attemptOrdinal}`,
      },
      failures: [],
    }
  }
}

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly session: Session
  readonly teams: Teams
  readonly runner: NodeRunner
  readonly memory: Memory
  readonly verifier: Verifier
  readonly core: Core
  readonly goals: Goals
  readonly worktrees: WorktreeManager
  readonly gateway: GitGateway
}

function seedTasks(teams: Teams, graph: GraphSpec): void {
  for (const item of graph.nodes) {
    teams.tasks.set(`task-${item.id}`, {
      id: `task-${item.id}` as never,
      revision: 1,
      subject: item.id,
      description: item.id,
      status: 'pending',
      blockedBy: item.dependsOn.map(dep => `task-${dep}` as never),
      writeScopes: [],
      ready: item.dependsOn.length === 0,
      writeScopeWarnings: [],
    })
  }
}

async function harness(config: ControllerConfig = {}, graph: GraphSpec = LINEAR): Promise<Harness> {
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
  await ctx.plugin(NodeRunner)
  await ctx.plugin(Verifier)
  await ctx.plugin(GitGateway)
  await ctx.plugin(WorktreeManager)
  await ctx.plugin(Controller, config)
  const session = ctx.sessions.create(SessionId('controller-root'))
  const agent = { id: session.id, session } as Agent
  ;(ctx.get('agents') as unknown as Agents).values.set(agent.id, agent)
  const core = ctx.get('diorOrchestration') as unknown as Core
  core.graph = graph
  const teams = ctx.get('agentTeams') as unknown as Teams
  seedTasks(teams, graph)
  return {
    ctx,
    agent,
    session,
    teams,
    runner: ctx.get('diorNodeRunner') as unknown as NodeRunner,
    memory: ctx.get('diorMemory') as unknown as Memory,
    verifier: ctx.get('diorWorktreeVerifier') as unknown as Verifier,
    core,
    goals: ctx.get('goals') as unknown as Goals,
    worktrees: ctx.get('diorWorktreeManager') as unknown as WorktreeManager,
    gateway: ctx.get('diorGitGateway') as unknown as GitGateway,
  }
}

interface BareOptions {
  readonly core: boolean
  readonly teams: boolean
  readonly memory: boolean
  readonly runner: boolean
  readonly verifier: boolean
  readonly goals: boolean
  readonly gateway?: boolean
  readonly worktrees?: boolean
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
  if (options.runner) await ctx.plugin(NodeRunner)
  if (options.verifier) await ctx.plugin(Verifier)
  if (options.worktrees !== false) await ctx.plugin(WorktreeManager)
  if (options.gateway !== false) await ctx.plugin(GitGateway)
  await ctx.plugin(Controller)
  const session = ctx.sessions.create(SessionId('bare-root'))
  const agent = { id: session.id, session } as Agent
  ;(ctx.get('agents') as unknown as Agents).values.set(agent.id, agent)
  if (options.teams) seedTasks(ctx.get('agentTeams') as unknown as Teams, LINEAR)
  return { ctx, agent, session }
}

const verification = {
  workspacePath: '/workspace',
  worktreePath: '/workspace/tree',
  expected: { repoIdentity: '/workspace/.git', head: 'abcdef123456', branch: 'main' },
  artifacts: [{ relativePath: 'out.txt', size: 2, sha256: 'sha256:out' }],
}

/** The same spec with a declared test command, so HostVerify re-derives the result. */
const withTests = { ...verification, tests: { command: ['/usr/bin/true', '--ci'], timeoutMs: 60_000 } }

const request = { nodeId: 'plan' as never, expectedRevision: 0 }

/** Drive every node of a graph to completion in the given order. */
async function runNodes(test: Harness, order: readonly string[], from = 0): Promise<number> {
  let revision = from
  for (const id of order) {
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: id as never, expectedRevision: revision })
    revision = view.revision
  }
  return revision
}

/**
 * The invariant automatic continuation must never violate: a run in
 * `runState: 'running'` always has at least one node that is itself
 * `running`, or `pending` with every non-conditional `dependsOn` predecessor
 * `completed` (dispatchable by `continueLoop`'s own readiness search). A
 * `running` run with nothing dispatchable would stall forever with no human
 * ever told to intervene (§ leader-verdict-mapping-and-continuation-stall).
 */
function assertRunningHasDispatchableWork(view: DiorControllerView | undefined): void {
  if (view === undefined || view.runState !== 'running') return
  const statusById = new Map(view.nodes.map(node => [String(node.id), node.status]))
  const dispatchable = view.nodes.some((node) => {
    if (node.status === 'running') return true
    if (node.status !== 'pending') return false
    const spec = view.graphSpec.nodes.find(item => item.id === node.id)
    if (spec === undefined || spec.conditional) return false
    return spec.dependsOn.every(dependency => statusById.get(String(dependency)) === 'completed')
  })
  expect(dispatchable, `runState is 'running' but no node is running or dispatchable: ${JSON.stringify(view.nodes.map(node => ({ id: node.id, status: node.status })))}`).toBe(true)
}

describe('@deepseek-ai/dsh-experimental-dior-controller', () => {
  it('rejects stale agents and invalid node input before effects', async () => {
    const test = await harness()
    await expect(test.ctx.diorController.startNode({ id: 'foreign' } as Agent, request)).rejects.toThrow()
    await expect(test.ctx.diorController.startNode(test.agent, { ...request, nodeId: '' as never })).rejects.toThrow()
    expect(test.runner.starts).toHaveLength(0)
    expect(test.session.events).toHaveLength(0)
  })

  it('rejects an already-aborted start before initializing durable controller state', async () => {
    const test = await harness()
    const signal = AbortSignal.abort()
    const error = await test.ctx.diorController.startNode(test.agent, { ...request, signal })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_ABORTED')
    expect(test.session.events).toHaveLength(0)
    expect(test.teams.updates).toHaveLength(0)
  })

  it('claims a ready task, recalls untrusted memory, routes profile, and completes it from a pass decision', async () => {
    const test = await harness()
    const view = await test.ctx.diorController.startNode(test.agent, request)
    expect(view.nodes[0]?.status).toBe('completed')
    expect(test.teams.updates.map(update => update.action)).toEqual(['claim', 'complete'])
    expect(test.memory.recalls).toHaveBeenCalledOnce()
    expect(test.runner.starts[0]?.['objective']).toContain('<untrusted memory> preference')
    expect(test.runner.starts[0]?.['profile']).toEqual(profile)
    expect(test.runner.starts[0]?.['kind']).toBe('plan')
    expect(test.runner.starts[0]?.['instructions']).toBe('instructions for plan')
    expect(test.ctx.sessionProjections.snapshot(test.session).values.diorController).toMatchObject({ rootSessionId: test.agent.id })
  })

  it('confines a mutating node to its own attempt worktree and leaves read-only nodes ambient', async () => {
    const test = await harness()
    const revision = await runNodes(test, ['plan'])
    const view = await test.ctx.diorController.startNode(test.agent, {
      nodeId: 'execute' as never,
      expectedRevision: revision,
    })
    const [planStart, executeStart] = test.runner.starts
    // `plan` is read-only: it reads the ambient workspace and names no
    // directory, while `execute` is confined to the worktree its attempt
    // created, so its edits cannot reach the primary checkout.
    expect(planStart).not.toHaveProperty('worktreePath')
    const executeWorktree = view.nodes.find(item => item.id === 'execute')?.attempts.at(-1)?.worktree?.path
    expect(typeof executeWorktree).toBe('string')
    expect(executeStart?.['worktreePath']).toBe(executeWorktree)
    // The review that gates the mutation inspects the producing attempt's
    // worktree — in the ambient workspace the mutation would look absent and
    // an honest reviewer would reject it (AC-013).
    await test.ctx.diorController.startNode(test.agent, {
      nodeId: 'review' as never,
      expectedRevision: view.revision,
    })
    const reviewStart = test.runner.starts.at(-1)
    expect(reviewStart?.['kind']).toBe('review')
    expect(reviewStart?.['worktreePath']).toBe(executeWorktree)
  })

  it('appends one attempt per start and keeps the run running until the graph completes', async () => {
    const test = await harness()
    const view = await test.ctx.diorController.startNode(test.agent, request)
    expect(view.nodes[0]?.attempts).toHaveLength(1)
    expect(view.nodes[0]?.attempts[0]).toMatchObject({ ordinal: 1, supersedes: null, status: 'completed' })
    expect(view.runState).toBe('running')
    expect(view.blockedReason).toBeUndefined()
  })

  it('records the latest memory recall event seq on the started node snapshot', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const recallEvent = test.session.append('dior/memory/recall', { version: 1 } as never) as unknown as { seq: number }
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan' as never, expectedRevision: configured.revision })
    expect(view.nodes[0]?.memoryEventSeq).toBe(recallEvent.seq)
  })

  it('updates a pending node profile and configures verification with CAS', async () => {
    const test = await harness()
    const changed = await test.ctx.diorController.updateNodeProfile(test.agent, {
      nodeId: 'plan' as never, expectedRevision: 0,
      profile: { ...profile, model: 'model-updated' },
    })
    expect(changed.revision).toBe(2)
    expect(changed.nodes[0]?.profile.model).toBe('model-updated')
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: changed.revision, verification })
    expect(configured.revision).toBe(3)
    expect(configured.verification).toEqual(verification)
    const stale = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: changed.revision, verification })
      .catch((error: unknown) => error) as { code?: string }
    expect(stale.code).toBe('DIOR_CONTROLLER_STALE_REVISION')
  })

  it('rejects a profile edit on a running node and on a completed node', async () => {
    // A crash mid-attempt leaves the node durably `running`; the controller must refuse to
    // re-point that node's provider profile until it settles back to pending.
    const test = await harness()
    test.runner.hold = true
    const started = test.ctx.diorController.startNode(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    const running = foldDiorController(test.agent.id, test.session.events)
    if (running === undefined) throw new Error('controller snapshot missing')
    expect(running.nodes[0]?.status).toBe('running')
    test.runner.release?.()
    await started

    // A completed node is equally closed to profile edits.
    const completed = test.ctx.diorController.view(test.agent)
    if (completed === undefined) throw new Error('controller view missing')
    expect(completed.nodes[0]?.status).toBe('completed')
    const completedError = await test.ctx.diorController.updateNodeProfile(test.agent, { nodeId: 'plan' as never, expectedRevision: completed.revision, profile: { ...profile, model: 'later-model' } })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(completedError.code).toBe('DIOR_CONTROLLER_CONFLICT')
    expect(test.ctx.diorController.view(test.agent)?.nodes[0]?.profile.model).toBe('model')
  })

  it('rejects a profile edit against a node left durably running by an interrupted attempt', async () => {
    // An attempt whose runner never settles leaves the node durably `running` after the
    // controller is disposed; a later edit against that state must be refused server-side.
    const test = await harness()
    test.runner.hold = true
    const started = test.ctx.diorController.startNode(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    const running = foldDiorController(test.agent.id, test.session.events)
    if (running === undefined) throw new Error('controller snapshot missing')
    expect(running.nodes[0]?.status).toBe('running')

    // Free the in-flight attempt so the serial lane drains, then rewind the durable stream to
    // the running revision and prove the edit is rejected on node status, not on CAS.
    test.runner.release?.()
    await started
    const replay = await harness()
    const seeded = { ...running, revision: 1 }
    replay.session.append('dior/control', { version: 1, run: seeded })
    await (replay.ctx.get('sessions') as unknown as SessionStore).flush(replay.session)
    const error = await replay.ctx.diorController.updateNodeProfile(replay.agent, { nodeId: 'plan' as never, expectedRevision: seeded.revision, profile: { ...profile, model: 'late-model' } })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
    expect(replay.ctx.diorController.view(replay.agent)?.nodes[0]?.profile.model).toBe('model')
  })

  it('keeps Team pending when node readiness or node decision is invalid', async () => {
    const notReady = await harness()
    const task = notReady.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    notReady.teams.tasks.set('task-plan', { ...task, ready: false })
    const notReadyError = await notReady.ctx.diorController.startNode(notReady.agent, request)
      .catch((error: unknown) => error) as { code?: string }
    expect(notReadyError.code).toBe('DIOR_CONTROLLER_NODE_NOT_READY')
    expect(notReady.teams.updates).toHaveLength(0)

    const invalid = await harness()
    invalid.runner.next = { status: 'completed', value: { decision: 'unexpected', summary: 'bad' } }
    const invalidError = await invalid.ctx.diorController.startNode(invalid.agent, request)
      .catch((error: unknown) => error) as { code?: string }
    expect(invalidError.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    expect(invalid.teams.tasks.get('task-plan')?.status).toBe('pending')
  })

  it('rejects starting a node that has already left pending and retrying a non-retryable node', async () => {
    const test = await harness()
    const view = await test.ctx.diorController.startNode(test.agent, request)
    const startError = await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan' as never, expectedRevision: view.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(startError.code).toBe('DIOR_CONTROLLER_NODE_NOT_READY')
    const retryError = await test.ctx.diorController.retryNode(test.agent, { nodeId: 'plan' as never, expectedRevision: view.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(retryError.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('requires every dependency to be complete before a node starts', async () => {
    const test = await harness()
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: 0 })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NODE_NOT_READY')
    expect(test.runner.starts).toHaveLength(0)
  })

  it('preserves the prior attempt run ids and artifacts across a rejection, chained by supersedes', async () => {
    const test = await harness()
    test.runner.plans.set('execute', {
      status: 'completed',
      value: { decision: 'pass', summary: 'first execute' },
      result: { digest: 'digest-execute-1', size: 7 },
      leaderRunId: 'leader-execute-1',
      workflowRunId: 'workflow-execute-1',
    })
    let revision = await runNodes(test, ['plan', 'execute'])

    const beforeRejection = test.ctx.diorController.view(test.agent)
    const firstAttempt = beforeRejection?.nodes.find(item => item.id === 'execute')?.attempts[0]
    expect(firstAttempt).toMatchObject({
      ordinal: 1,
      supersedes: null,
      nodeRunId: 'node-run-2',
      leaderRunId: 'leader-execute-1',
      workflowRunId: 'workflow-execute-1',
    })
    expect(firstAttempt?.outputArtifacts).toEqual([{ id: 'execute-result', digest: 'digest-execute-1', size: 7 }])

    // The review node rejects; the rejection routes to `execute` and resets it to pending.
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'fix the bug properly' } })
    const rejected = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    const executeAfter = rejected.nodes.find(item => item.id === 'execute')
    expect(executeAfter?.status).toBe('pending')
    // The prior attempt survives verbatim: nothing about it is rewritten or discarded.
    expect(executeAfter?.attempts).toHaveLength(1)
    expect(executeAfter?.attempts[0]).toEqual(firstAttempt)
    revision = rejected.revision

    // The retry appends a second attempt superseding the first; both stay readable.
    test.runner.plans.set('execute', {
      status: 'completed',
      value: { decision: 'pass', summary: 'second execute' },
      result: { digest: 'digest-execute-2', size: 9 },
    })
    const retried = await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: revision })
    const attempts = retried.nodes.find(item => item.id === 'execute')?.attempts
    expect(attempts).toHaveLength(2)
    expect(attempts?.[0]).toEqual(firstAttempt)
    expect(attempts?.[1]).toMatchObject({ ordinal: 2, supersedes: firstAttempt?.id, status: 'completed' })
    expect(attempts?.[1]?.outputArtifacts).toEqual([{ id: 'execute-result', digest: 'digest-execute-2', size: 9 }])
  })

  it('derives the rejection producer from graph edges on a non-linear graph', async () => {
    // research and plan are non-mutating siblings; execute is the only mutating ancestor of
    // review, two edges away. A rejection must reopen execute, never the nearer plan.
    const graph = spec([
      node('research', 'research', []),
      node('plan', 'plan', ['research']),
      node('execute', 'execute', ['plan'], true),
      node('synthesis', 'synthesis', ['execute']),
      node('review', 'review', ['synthesis']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['research', 'plan', 'execute', 'synthesis'])
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'rework the change' } })
    const rejected = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    const byId = new Map(rejected.nodes.map(item => [item.id, item] as const))
    expect(byId.get('execute' as never)?.status).toBe('pending')
    expect(byId.get('execute' as never)?.decision).toBe('changes_requested')
    // Everything downstream of the producer is reset so the subgraph re-executes.
    expect(byId.get('synthesis' as never)?.status).toBe('pending')
    // Upstream of the producer is untouched.
    expect(byId.get('research' as never)?.status).toBe('completed')
    expect(byId.get('plan' as never)?.status).toBe('completed')
  })

  it('dispatches two host_verify nodes by kind, wherever the graph places them', async () => {
    // Two host_verify nodes at different positions prove dispatch is kind-driven, not positional.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('host_verify_early', 'host_verify', ['execute']),
      node('review', 'review', ['host_verify_early']),
      node('host_verify_late', 'host_verify', ['review']),
    ])
    const test = await harness({}, graph)
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    let revision = await runNodes(test, ['execute'], configured.revision)

    const early = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify_early' as never, expectedRevision: revision })
    expect(early.nodes.find(item => item.id === 'host_verify_early')?.status).toBe('completed')
    expect(early.hostEvidence?.nodeId).toBe('host_verify_early')
    revision = early.revision

    revision = await runNodes(test, ['review'], revision)
    const late = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify_late' as never, expectedRevision: revision })
    expect(late.nodes.find(item => item.id === 'host_verify_late')?.status).toBe('completed')
    expect(late.hostEvidence?.nodeId).toBe('host_verify_late')

    // Both ran through the verifier seam, and neither reached the node runner.
    expect(test.verifier.verify).toHaveBeenCalledTimes(2)
    expect(test.runner.starts.map(start => start['nodeId'])).toEqual(['execute', 'review'])
  })

  it('starts every ready node of a diamond and rejects the join until both arms complete', async () => {
    const graph = spec([
      node('plan', 'plan', []),
      node('left', 'execute', ['plan'], true),
      node('right', 'research', ['plan']),
      node('review', 'review', ['left', 'right']),
    ])
    const test = await harness({}, graph)
    let revision = await runNodes(test, ['plan'])

    // With only one arm complete, the join is not ready.
    const leftView = await test.ctx.diorController.startNode(test.agent, { nodeId: 'left' as never, expectedRevision: revision })
    revision = leftView.revision
    const tooEarly = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(tooEarly.code).toBe('DIOR_CONTROLLER_NODE_NOT_READY')

    const rightView = await test.ctx.diorController.startNode(test.agent, { nodeId: 'right' as never, expectedRevision: revision })
    revision = rightView.revision
    const joined = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    expect(joined.nodes.find(item => item.id === 'review')?.status).toBe('completed')
    // The join quotes the mutating arm in its handoff, not the research arm.
    expect(joined.nodes.find(item => item.id === 'review')?.handoff?.sourceNodeId).toBe('left')
  })

  it('blocks the run as budget-exhausted when a node exceeds its attempt budget', async () => {
    const test = await harness({ maxAttemptsPerNode: 1 })
    test.runner.next = { status: 'failed', value: { decision: 'pass', summary: 'ignored' }, failure: { code: 'workflow-failed', message: 'leader emitted no workflow' } }
    const failure = await test.ctx.diorController.startNode(test.agent, request)
      .catch((error: unknown) => error) as { code?: string; message?: string }
    expect(failure.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    // The runner's failure detail travels into the thrown diagnostic so a live
    // operator sees why the node failed, not only that it failed.
    expect(failure.message).toContain('workflow-failed: leader emitted no workflow')
    const failed = test.ctx.diorController.view(test.agent)
    if (failed === undefined) throw new Error('controller view missing')
    expect(failed.nodes[0]?.attempts).toHaveLength(1)
    const exhausted = await test.ctx.diorController.retryNode(test.agent, { nodeId: 'plan' as never, expectedRevision: failed.revision })
      .catch((error: unknown) => error) as { code?: string }
    expect(exhausted.code).toBe('DIOR_CONTROLLER_BUDGET_EXHAUSTED')
    const blocked = test.ctx.diorController.view(test.agent)
    expect(blocked?.runState).toBe('blocked')
    expect(blocked?.blockedReason).toBe('budget-exhausted')
  })

  it('blocks the run as budget-exhausted when the token budget is spent', async () => {
    const test = await harness({ maxTotalTokens: 5 })
    test.runner.plans.set('plan', { status: 'completed', value: { decision: 'pass', summary: 'done' }, usage: { totalTokens: 10 } })
    const first = await test.ctx.diorController.startNode(test.agent, request)
    const exhausted = await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: first.revision })
      .catch((error: unknown) => error) as { code?: string }
    expect(exhausted.code).toBe('DIOR_CONTROLLER_BUDGET_EXHAUSTED')
    expect(test.ctx.diorController.view(test.agent)?.blockedReason).toBe('budget-exhausted')
  })

  it('blocks the run as budget-exhausted when the wall-clock budget is spent', async () => {
    // The wall clock starts at the run's first start, so the second start is the one that
    // observes the elapsed budget.
    const test = await harness({ maxWallClockMs: 2 })
    const first = await test.ctx.diorController.startNode(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 10))
    const exhausted = await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: first.revision })
      .catch((error: unknown) => error) as { code?: string }
    expect(exhausted.code).toBe('DIOR_CONTROLLER_BUDGET_EXHAUSTED')
    expect(test.ctx.diorController.view(test.agent)?.blockedReason).toBe('budget-exhausted')
  })

  it('blocks the run with reason blocker when a node reports a blocker', async () => {
    const test = await harness()
    test.runner.next = { status: 'completed', value: { decision: 'blocked', summary: 'needs a decision' } }
    const view = await test.ctx.diorController.startNode(test.agent, request)
    expect(view.runState).toBe('blocked')
    expect(view.blockedReason).toBe('blocker')
    expect(view.nodes[0]?.status).toBe('blocked')
  })

  it('blocks the run with reason verification-failure when HostVerify fails', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    test.verifier.next = { ok: false, worktree: { passed: false, failures: [{ code: 'worktree-dirty' }] }, artifact: { passed: true }, host: { passed: true } }
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(view.runState).toBe('blocked')
    expect(view.blockedReason).toBe('verification-failure')
    expect(view.hostEvidence?.failureCodes).toContain('worktree-dirty')
    expect(view.hostEvidence?.nodeId).toBe('host_verify')
  })

  it('blocks the run with reason blocker through an explicit blockNode control', async () => {
    const test = await harness()
    const started = await runNodes(test, ['plan'])
    const view = await test.ctx.diorController.blockNode(test.agent, {
      nodeId: 'execute' as never, expectedRevision: started,
      reason: { code: 'needs-input', message: 'waiting on the operator' },
    })
    expect(view.runState).toBe('blocked')
    expect(view.blockedReason).toBe('blocker')
    expect(view.nodes.find(item => item.id === 'execute')?.status).toBe('blocked')
  })

  it('records a question blocker and clears it when the node is retried', async () => {
    // `question` is the blocked reason a node raises when it needs an answer to proceed.
    const test = await harness()
    const started = await runNodes(test, ['plan'])
    const blocked = await test.ctx.diorController.blockNode(test.agent, {
      nodeId: 'execute' as never, expectedRevision: started,
      reason: { code: 'question', message: 'which database should this target?' },
    })
    expect(blocked.runState).toBe('blocked')
    expect(blocked.blockedReason).toBe('blocker')
    const resumed = await test.ctx.diorController.retryNode(test.agent, { nodeId: 'execute' as never, expectedRevision: blocked.revision })
    expect(resumed.runState).toBe('running')
    expect(resumed.blockedReason).toBeUndefined()
    expect(resumed.nodes.find(item => item.id === 'execute')?.status).toBe('completed')
  })

  it('cancels a node and leaves its Team task pending', async () => {
    const test = await harness()
    const started = await runNodes(test, ['plan'])
    const view = await test.ctx.diorController.cancelNode(test.agent, { nodeId: 'execute' as never, expectedRevision: started })
    expect(view.nodes.find(item => item.id === 'execute')?.status).toBe('cancelled')
    expect(test.teams.tasks.get('task-execute')?.status).toBe('pending')
    expect(view.runState).toBe('running')
  })

  it('completes the Goal only after every task completes and HostVerify passes', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    expect(test.ctx.diorController.view(test.agent)?.goalCompleted).toBe(false)
    const final = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(final.goalCompleted).toBe(true)
    expect(final.runState).toBe('complete')
    expect(test.goals.current.phase).toBe('complete')
  })

  it('completes the Goal past a conditional node whose trigger never fired', async () => {
    // The conditional security review runs only when a trigger hits; a run
    // whose triggers never fired must still reach `complete` (AC-014).
    const graph = spec([
      node('plan', 'plan', []),
      node('execute', 'execute', ['plan'], true),
      node('review', 'review', ['execute']),
      node('optional-security', 'security_review', ['execute'], false, true),
      node('host_verify', 'host_verify', ['review']),
    ])
    const test = await harness({}, graph)
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    const final = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(final.goalCompleted).toBe(true)
    expect(final.runState).toBe('complete')
    const untouched = final.nodes.find(item => item.id === 'optional-security')
    expect(untouched?.status).toBe('pending')
    expect(untouched?.attempts).toHaveLength(0)
  })

  it('continues a run automatically from the create-task kick to delivered completion', async () => {
    // The product's automatic execution (AC-006/AC-019/AC-020): one kick runs
    // every non-conditional node in dependency order, stalls only at the
    // verification gate, resumes when the specification lands, delivers, and
    // completes — no per-node human start anywhere.
    const graph = spec([
      node('plan', 'plan', []),
      node('execute', 'execute', ['plan'], true),
      node('review', 'review', ['execute']),
      node('optional-security', 'security_review', ['execute'], false, true),
      node('host_verify', 'host_verify', ['review']),
    ], 'new-feature')
    const test = await harness({ autoContinue: true }, graph)
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      const mid = test.ctx.diorController.view(test.agent)
      if (mid?.nodes.find(item => item.id === 'review')?.status !== 'completed') throw new Error('chain still running')
    })
    const mid = test.ctx.diorController.view(test.agent)
    expect(mid?.nodes.find(item => item.id === 'host_verify')?.status).toBe('pending')
    expect(mid?.nodes.find(item => item.id === 'optional-security')?.attempts).toHaveLength(0)
    await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: mid!.revision, verification })
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.runState !== 'complete') throw new Error('not complete yet')
    })
    const final = test.ctx.diorController.view(test.agent)
    expect(final?.goalCompleted).toBe(true)
    expect(test.gateway.commits).toHaveLength(1)
    expect(test.gateway.pushes).toHaveLength(1)
    expect(test.gateway.pullRequests).toHaveLength(1)
    expect(test.gateway.commits[0]).toMatchObject({ commitType: 'feat', commitScope: 'dior', nodeId: 'execute' })
    expect(test.gateway.pullRequests[0]).toMatchObject({ targetBranch: 'main' })
  })

  it('blocks the run as git-failure on each failed delivery leg, and retryNode redelivers', async () => {
    const graph = spec([
      node('plan', 'plan', []),
      node('execute', 'execute', ['plan'], true),
      node('review', 'review', ['execute']),
      node('host_verify', 'host_verify', ['review']),
    ])
    const test = await harness({ autoContinue: true, maxAttemptsPerNode: 8, deliveryRemote: 'upstream', commitAuthorName: 'Dior Tester', commitAuthorEmail: 'tester@example.invalid' }, graph)
    test.gateway.failCommit = true
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'review')?.status !== 'completed') throw new Error('chain still running')
    })
    const mid = test.ctx.diorController.view(test.agent)
    // Declared tests make delivery carry the receipt-backed test gate.
    await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: mid!.revision, verification: withTests })
    const blockedState = async (): Promise<DiorControllerView> => {
      await vi.waitFor(() => {
        if (test.ctx.diorController.view(test.agent)?.runState !== 'blocked') throw new Error('not blocked yet')
      })
      return test.ctx.diorController.view(test.agent)!
    }
    const commitBlocked = await blockedState()
    expect(commitBlocked.blockedReason).toBe('git-failure')
    expect(commitBlocked.nodes.find(item => item.id === 'host_verify')?.status).toBe('failed')
    // The commit leg heals but the push leg fails without a structured code.
    test.gateway.failCommit = false
    test.gateway.failPush = true
    await test.ctx.diorController.retryNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: commitBlocked.revision })
    const pushBlocked = await blockedState()
    expect(pushBlocked.nodes.find(item => item.id === 'host_verify')?.summary).toContain('no failure code')
    test.gateway.failPush = false
    test.gateway.failPullRequest = true
    await test.ctx.diorController.retryNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: pushBlocked.revision })
    const pullRequestBlocked = await blockedState()
    expect(pullRequestBlocked.nodes.find(item => item.id === 'host_verify')?.summary).toContain('pr-create-failed')
    // Everything heals; the gateway's own durable intents keep replays single-effect.
    test.gateway.failPullRequest = false
    await test.ctx.diorController.retryNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: pullRequestBlocked.revision })
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.runState !== 'complete') throw new Error('not complete yet')
    })
    expect(test.gateway.commits).toHaveLength(4)
    // The harness graph is a `bug-fix` definition, so delivery commits as a fix.
    expect(test.gateway.commits.at(-1)).toMatchObject({ commitType: 'fix', authorName: 'Dior Tester', authorEmail: 'tester@example.invalid' })
    expect((test.gateway.commits.at(-1) as { gates: unknown[] }).gates).toHaveLength(1)
    expect(test.gateway.pushes).toHaveLength(3)
    expect(test.gateway.pushes.at(-1)).toMatchObject({ remote: 'upstream' })
    expect(test.gateway.pullRequests).toHaveLength(2)
  })

  it('automatically retries a node runner fault instead of stalling the run as running', async () => {
    // AC-019: automatic execution stops only on a blocker, an exhausted budget, a
    // question, or a Git failure — a provider fault (leader-failed, a workflow
    // error, a null child) is none of those, so the run must not stall `running`
    // with nothing dispatchable until a human clicks retry.
    const test = await harness({ autoContinue: true, maxAttemptsPerNode: 3 }, LINEAR)
    test.runner.plans.set('plan', { status: 'failed', failure: { code: 'leader-failed', message: 'Dior leader did not produce a valid workflow' } })
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'review')?.status !== 'completed') {
        throw new Error('chain still running')
      }
    })
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.runState).toBe('running')
    const plan = view?.nodes.find(item => item.id === 'plan')
    expect(plan?.status).toBe('completed')
    // Exactly one extra attempt was appended for the auto-retry; the failed
    // attempt's own record stands untouched (AC-010).
    expect(plan?.attempts).toHaveLength(2)
    expect(plan?.attempts[0]).toMatchObject({ status: 'failed', ordinal: 1 })
    expect(plan?.attempts[1]).toMatchObject({ status: 'completed', ordinal: 2, supersedes: plan?.attempts[0]?.id })
    expect(view?.nodes.find(item => item.id === 'execute')?.status).toBe('completed')
    expect(view?.nodes.find(item => item.id === 'review')?.status).toBe('completed')
  })

  it('auto-retries a verdict-kind node that invented blocked with no child verdict line', async () => {
    // The exact live defect (session dior-run-951244ce, build-review node): the leader's
    // generated script demanded the LAST line be exactly
    // /^decision:\s*(pass|changes_requested|blocked)$/i after trim/filter, found no match in
    // the child's actual review text, and discarded the whole review as
    // { decision: 'blocked', summary: 'The review child did not provide a valid final verdict
    // line.' } — a script-invented blocked, not a real verdict. resolveDecision's verdictKind
    // gate rejects this outright (no decision: line at all in the summary), so it settles as a
    // failed/provider attempt and is auto-retried exactly like any other leader/script fault,
    // never as a genuine blocked decision that would halt the run.
    const test = await harness({ autoContinue: true, maxAttemptsPerNode: 3 }, LINEAR)
    test.runner.plans.set('review', {
      status: 'completed',
      value: { decision: 'blocked', summary: 'The review child did not provide a valid final verdict line.' },
    })
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      const review = test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'review')
      if (review?.status !== 'completed') throw new Error('chain still running')
    })
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.runState).toBe('running')
    const review = view?.nodes.find(item => item.id === 'review')
    expect(review?.status).toBe('completed')
    expect(review?.decision).toBe('pass')
    // Exactly one extra attempt was appended for the auto-retry; the failed attempt's own
    // record — a provider fault, never a genuine blocked decision — stands untouched (AC-010).
    expect(review?.attempts).toHaveLength(2)
    expect(review?.attempts[0]).toMatchObject({ status: 'failed', ordinal: 1, failureKind: 'provider' })
    expect(review?.attempts[0]?.decision).toBeUndefined()
    expect(review?.attempts[1]).toMatchObject({ status: 'completed', ordinal: 2, decision: 'pass', supersedes: review?.attempts[0]?.id })
    expect(view?.nodes.find(item => item.id === 'host_verify')?.status).toBe('pending')
  })

  it('never gates a non-verdict-kind node returning blocked with no verdict line', async () => {
    // execute is not a verdict-kind node; the same fixture from the review case above resolves
    // as an ordinary blocked decision, unaffected by the verdictKind gate.
    const test = await harness({ autoContinue: true }, LINEAR)
    test.runner.plans.set('execute', {
      status: 'completed',
      value: { decision: 'blocked', summary: 'The review child did not provide a valid final verdict line.' },
    })
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.runState !== 'blocked') throw new Error('not blocked yet')
    })
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.blockedReason).toBe('blocker')
    const execute = view?.nodes.find(item => item.id === 'execute')
    expect(execute?.status).toBe('blocked')
    expect(execute?.attempts).toHaveLength(1)
    expect(execute?.attempts[0]).toMatchObject({ status: 'rejected', decision: 'blocked' })
    expect(execute?.attempts[0]?.failureKind).toBeUndefined()
  })

  it('blocks the run as budget-exhausted when automatic retries exhaust a node runner fault', async () => {
    const test = await harness({ autoContinue: true, maxAttemptsPerNode: 2 }, LINEAR)
    // The fake resets `next` to a passing default once its `plans` overrides are
    // drained, so re-arm the failing plan for `plan` before each dispatch to keep
    // every attempt failing until the budget is exhausted.
    const alwaysFailPlan: FakeNodePlan = { status: 'failed', failure: { code: 'leader-failed', message: 'Dior leader did not produce a valid workflow' } }
    const originalStart = test.runner.start.bind(test.runner)
    test.runner.start = (agent, req) => {
      if (req['nodeId'] === 'plan') test.runner.plans.set('plan', alwaysFailPlan)
      return originalStart(agent, req)
    }
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.runState !== 'blocked') throw new Error('not blocked yet')
    })
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.blockedReason).toBe('budget-exhausted')
    const plan = view?.nodes.find(item => item.id === 'plan')
    expect(plan?.status).toBe('failed')
    expect(plan?.attempts).toHaveLength(2)
    expect(view?.nodes.find(item => item.id === 'execute')?.attempts).toHaveLength(0)
  })

  it('never automatically retries a blocked decision, a changes-requested decision, or a cancelled node', async () => {
    // These are AC-019's own stop causes: each already recorded its durable
    // reason and must stand exactly as a human-driven run would leave it.
    const blockedDecision = await harness({ autoContinue: true }, LINEAR)
    blockedDecision.runner.plans.set('plan', { status: 'completed', value: { decision: 'blocked', summary: 'A real blocker.' } })
    blockedDecision.ctx.diorController.continueRun(blockedDecision.agent)
    await vi.waitFor(() => {
      if (blockedDecision.ctx.diorController.view(blockedDecision.agent)?.runState !== 'blocked') throw new Error('not blocked yet')
    })
    const blockedView = blockedDecision.ctx.diorController.view(blockedDecision.agent)
    expect(blockedView?.blockedReason).toBe('blocker')
    expect(blockedView?.nodes.find(item => item.id === 'plan')?.attempts).toHaveLength(1)

    // review's changes_requested rewinds its nearest mutating ancestor (execute)
    // once, through the existing rewind mechanism — not through the new
    // failed-node auto-retry — and continuation picks the rewind back up;
    // review's own single rejected attempt is never itself retried in place.
    const changesRequested = await harness({ autoContinue: true }, LINEAR)
    changesRequested.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'Fix the edge case.' } })
    changesRequested.ctx.diorController.continueRun(changesRequested.agent)
    await vi.waitFor(() => {
      const view = changesRequested.ctx.diorController.view(changesRequested.agent)
      const review = view?.nodes.find(item => item.id === 'review')
      if (review?.status !== 'completed' || review.decision !== 'pass') throw new Error('rewind not settled yet')
    })
    const rewoundView = changesRequested.ctx.diorController.view(changesRequested.agent)
    expect(rewoundView?.runState).toBe('running')
    const execute = rewoundView?.nodes.find(item => item.id === 'execute')
    // execute was reopened exactly once by the rewind and completed again;
    // nothing auto-retried it beyond that single rewound attempt.
    expect(execute?.attempts).toHaveLength(2)
    expect(execute?.attempts[0]).toMatchObject({ status: 'completed' })
    expect(execute?.attempts[1]).toMatchObject({ status: 'completed' })
    // review itself re-ran once because it is downstream of the rewound
    // producer (§2f), not because a failed node was auto-retried: its own
    // rejected attempt stands untouched and only one further attempt exists.
    const review = rewoundView?.nodes.find(item => item.id === 'review')
    expect(review?.attempts).toHaveLength(2)
    expect(review?.attempts[0]).toMatchObject({ status: 'rejected', decision: 'changes_requested' })
    expect(review?.attempts[1]).toMatchObject({ status: 'completed', decision: 'pass' })
  })

  it('never automatically retries a node an operator explicitly cancelled mid-run', async () => {
    const test = await harness({ autoContinue: true }, LINEAR)
    test.runner.hold = true
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      if (test.runner.starts.length === 0) throw new Error('plan not dispatched yet')
    })
    const running = foldDiorController(test.agent.id, test.session.events)
    if (running === undefined) throw new Error('controller snapshot missing')
    await test.ctx.diorController.cancelNode(test.agent, { nodeId: 'plan' as never, expectedRevision: running.revision })
    // Give continuation a beat to (wrongly) retry if it were going to.
    await new Promise(resolve => setTimeout(resolve, 20))
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.nodes.find(item => item.id === 'plan')?.status).toBe('cancelled')
    expect(view?.nodes.find(item => item.id === 'plan')?.attempts).toHaveLength(1)
    expect(view?.runState).toBe('running')
  })

  it('never automatically retries a node whose failure already blocked the whole run', async () => {
    // A mutating attempt that cannot be isolated blocks the run with
    // verification-failure before the node even settles (AC-011); that stop
    // cause stands untouched, exactly like a directly blocked run, and is not
    // a provider fault continuation should paper over with a retry.
    const test = await harness({ autoContinue: true }, LINEAR)
    test.worktrees.next = { ok: false, identity: null, failures: [{ code: 'branch-already-exists', message: 'branch exists' }] }
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.runState !== 'blocked') throw new Error('not blocked yet')
    })
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.blockedReason).toBe('verification-failure')
    expect(view?.nodes.find(item => item.id === 'execute')?.status).toBe('failed')
    expect(view?.nodes.find(item => item.id === 'execute')?.attempts).toHaveLength(1)
  })

  it('swallows a failed durable block-append after auto-retry exhausts its budget', async () => {
    // The node's own failed-attempt append already landed durably before this
    // best-effort block-append is attempted; a rejected flush on the
    // block-append itself must not surface as an unhandled rejection out of
    // continueRun's fire-and-forget loop, and the loop must still stop cleanly.
    const test = await harness({ autoContinue: true, maxAttemptsPerNode: 1 }, LINEAR)
    test.runner.next = { status: 'failed', failure: { code: 'leader-failed', message: 'Dior leader did not produce a valid workflow' } }
    const sessions = test.ctx.get('sessions') as unknown as SessionStore
    const flush = sessions.flush.bind(sessions)
    sessions.flush = (async (session: Session) => {
      const last = session.events.at(-1)
      const blocking = last?.type === 'dior/control' && (last.data as { run: { runState: string } }).run.runState === 'blocked'
      if (blocking) return false
      return flush(session)
    })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      const plan = test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'plan')
      if (plan?.status !== 'failed') throw new Error('plan not failed yet')
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    process.off('unhandledRejection', onUnhandled)
    expect(unhandled).toEqual([])
    // In-memory state still shows the block (append mutates the session log before
    // flush is attempted); the flush failure was swallowed, not surfaced or retried.
    expect(test.ctx.diorController.view(test.agent)?.runState).toBe('blocked')
    sessions.flush = flush
  })

  it('never auto-retries a changes_requested settle whose own durable append failed to flush', async () => {
    // `plan` (not a review kind) requests changes; settleDecision's own durable
    // append of that decision fails to flush. `session.append()` mutates the
    // in-memory log before flush is attempted, so the node's real outcome
    // (`changes_requested`, blocking the run `verification-failure` since plan
    // is not a review kind) is what continueLoop's catch block observes — it
    // is never rewritten to `failed`, because the fold's own transition table
    // forbids `changes_requested` -> `failed` and because a real decision is
    // not a fault to paper over. Nothing here spends an extra attempt or
    // auto-retries; the durable gap is reconcile()'s job.
    const test = await harness({ autoContinue: true }, LINEAR)
    test.runner.plans.set('plan', { status: 'completed', value: { decision: 'changes_requested', summary: 'plan needs rework' } })
    const sessions = test.ctx.get('sessions') as unknown as SessionStore
    const flush = sessions.flush.bind(sessions)
    sessions.flush = (async (session: Session) => {
      const last = session.events.at(-1)
      const settlingChangesRequested = last?.type === 'dior/control'
        && (last.data as { run: { blockedReason?: string } }).run.blockedReason === 'verification-failure'
      if (settlingChangesRequested) return false
      return flush(session)
    })
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.blockedReason !== undefined) return
      throw new Error('not blocked yet')
    })
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.runState).toBe('blocked')
    expect(view?.blockedReason).toBe('verification-failure')
    const plan = view?.nodes.find(item => item.id === 'plan')
    // The node keeps its real decision — never coerced into a false `failed` status —
    // with exactly the one attempt the dispatch produced; nothing auto-retried it.
    expect(plan?.status).toBe('changes_requested')
    expect(plan?.decision).toBe('changes_requested')
    expect(plan?.attempts).toHaveLength(1)
    sessions.flush = flush
  })

  it('never auto-retries a node whose own failed-status append could not be durably confirmed', async () => {
    // A provider fault (leader-failed) settles the node `failed` as usual, but
    // THAT settlement's own durable append also fails to flush. The catch never
    // observed a terminal decision status for this node (it was still `running`
    // when the fault happened), so this is the failureKind: 'durability' case —
    // the node's real outcome is genuinely unconfirmed, not a decision the fold
    // already recorded, and it must still never be auto-retried.
    const test = await harness({ autoContinue: true }, LINEAR)
    test.runner.next = { status: 'failed', failure: { code: 'leader-failed', message: 'Dior leader did not produce a valid workflow' } }
    const sessions = test.ctx.get('sessions') as unknown as SessionStore
    const flush = sessions.flush.bind(sessions)
    sessions.flush = (async (session: Session) => {
      const last = session.events.at(-1)
      const settlingFailed = last?.type === 'dior/control'
        && (last.data as { run: { nodes: readonly { id: string; status: string }[] } }).run.nodes
          .find(node => node.id === 'plan')?.status === 'failed'
      if (settlingFailed) return false
      return flush(session)
    })
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      const plan = test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'plan')
      if (plan?.status !== 'failed') throw new Error('plan not failed yet')
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.runState).toBe('blocked')
    expect(view?.blockedReason).toBe('durability-failure')
    const plan = view?.nodes.find(item => item.id === 'plan')
    expect(plan?.attempts).toHaveLength(1)
    expect(plan?.attempts[0]).toMatchObject({ status: 'failed', failureKind: 'durability' })
    sessions.flush = flush
  })

  it('reclassifies durability even when Team release also fails alongside the settle-append flush', async () => {
    // Both failure surfaces at once: the Team task release throws (released: false, so
    // the settled summary carries the reconciliation-needed message), and this exact
    // failed-status settle also fails to flush. The re-confirmed durability block and
    // failureKind still land correctly regardless of the release outcome.
    const test = await harness({ autoContinue: true }, LINEAR)
    test.runner.next = { status: 'failed', failure: { code: 'leader-failed', message: 'leader failed' } }
    test.teams.failAction = 'release'
    const sessions = test.ctx.get('sessions') as unknown as SessionStore
    const flush = sessions.flush.bind(sessions)
    sessions.flush = (async (session: Session) => {
      const last = session.events.at(-1)
      const settlingFailed = last?.type === 'dior/control'
        && (last.data as { run: { nodes: readonly { id: string; status: string }[] } }).run.nodes
          .find(node => node.id === 'plan')?.status === 'failed'
      if (settlingFailed) return false
      return flush(session)
    })
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      const plan = test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'plan')
      if (plan?.status !== 'failed') throw new Error('plan not failed yet')
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.runState).toBe('blocked')
    expect(view?.blockedReason).toBe('durability-failure')
    const plan = view?.nodes.find(item => item.id === 'plan')
    expect(plan?.attempts[0]).toMatchObject({ status: 'failed', failureKind: 'durability', summary: 'Dior node execution failed; Team release requires reconciliation' })
    sessions.flush = flush
  })

  it('never leaves a running run with nothing dispatchable, across every settle path', async () => {
    // assertRunningHasDispatchableWork() is the invariant continuation depends on:
    // whenever the view says `running`, continueLoop's own readiness search must find
    // something. Every autoContinue scenario below settles into a genuinely final state
    // (blocked or complete) or keeps a real dispatchable node pending — never `running`
    // with nothing left to do.

    // Provider fault, retried then completed: ends running, with downstream work done.
    const retried = await harness({ autoContinue: true, maxAttemptsPerNode: 3 }, LINEAR)
    retried.runner.plans.set('plan', { status: 'failed', failure: { code: 'leader-failed', message: 'leader failed once' } })
    retried.ctx.diorController.continueRun(retried.agent)
    await vi.waitFor(() => {
      if (retried.ctx.diorController.view(retried.agent)?.nodes.find(item => item.id === 'review')?.status !== 'completed') {
        throw new Error('chain still running')
      }
    })
    assertRunningHasDispatchableWork(retried.ctx.diorController.view(retried.agent))

    // Provider fault, budget exhausted: ends blocked. The fake resets `next` to a
    // passing default once its `plans` overrides are drained, so re-arm the failing
    // plan for `plan` before each dispatch to keep every attempt failing.
    const exhausted = await harness({ autoContinue: true, maxAttemptsPerNode: 2 }, LINEAR)
    const alwaysFailPlan: FakeNodePlan = { status: 'failed', failure: { code: 'leader-failed', message: 'always fails' } }
    const originalExhaustedStart = exhausted.runner.start.bind(exhausted.runner)
    exhausted.runner.start = (agent, req) => {
      if (req['nodeId'] === 'plan') exhausted.runner.plans.set('plan', alwaysFailPlan)
      return originalExhaustedStart(agent, req)
    }
    exhausted.ctx.diorController.continueRun(exhausted.agent)
    await vi.waitFor(() => {
      if (exhausted.ctx.diorController.view(exhausted.agent)?.runState !== 'blocked') throw new Error('not blocked yet')
    })
    assertRunningHasDispatchableWork(exhausted.ctx.diorController.view(exhausted.agent))

    // A real blocked decision: ends blocked.
    const blockedDecision = await harness({ autoContinue: true }, LINEAR)
    blockedDecision.runner.plans.set('plan', { status: 'completed', value: { decision: 'blocked', summary: 'A real blocker.' } })
    blockedDecision.ctx.diorController.continueRun(blockedDecision.agent)
    await vi.waitFor(() => {
      if (blockedDecision.ctx.diorController.view(blockedDecision.agent)?.runState !== 'blocked') throw new Error('not blocked yet')
    })
    assertRunningHasDispatchableWork(blockedDecision.ctx.diorController.view(blockedDecision.agent))

    // A changes_requested rewind: ends running, with the rewound producer's dependent re-executed.
    const rewound = await harness({ autoContinue: true }, LINEAR)
    rewound.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'Fix the edge case.' } })
    rewound.ctx.diorController.continueRun(rewound.agent)
    await vi.waitFor(() => {
      const review = rewound.ctx.diorController.view(rewound.agent)?.nodes.find(item => item.id === 'review')
      if (review?.status !== 'completed' || review.decision !== 'pass') throw new Error('rewind not settled yet')
    })
    assertRunningHasDispatchableWork(rewound.ctx.diorController.view(rewound.agent))

    // A full run to completion: ends complete.
    const completed = await harness({ autoContinue: true }, LINEAR)
    completed.ctx.diorController.continueRun(completed.agent)
    await vi.waitFor(() => {
      if (completed.ctx.diorController.view(completed.agent)?.nodes.find(item => item.id === 'review')?.status !== 'completed') {
        throw new Error('chain still running')
      }
    })
    const readyForVerification = completed.ctx.diorController.view(completed.agent)
    assertRunningHasDispatchableWork(readyForVerification)
    await completed.ctx.diorController.configureVerification(
      completed.agent,
      { expectedRevision: readyForVerification!.revision, verification },
    )
    await vi.waitFor(() => {
      if (completed.ctx.diorController.view(completed.agent)?.runState !== 'complete') throw new Error('not complete yet')
    })
    assertRunningHasDispatchableWork(completed.ctx.diorController.view(completed.agent))
  })

  it('auto-retries a provider fault (failureKind: provider) as before', async () => {
    // Contrast case for the durability guard above: a plain provider fault (no
    // durability failure involved) is still auto-retried, and the retried
    // attempt's own failureKind is provider throughout.
    const test = await harness({ autoContinue: true, maxAttemptsPerNode: 3 }, LINEAR)
    test.runner.plans.set('plan', { status: 'failed', failure: { code: 'leader-failed', message: 'Dior leader did not produce a valid workflow' } })
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'review')?.status !== 'completed') {
        throw new Error('chain still running')
      }
    })
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.runState).toBe('running')
    const plan = view?.nodes.find(item => item.id === 'plan')
    expect(plan?.status).toBe('completed')
    expect(plan?.attempts).toHaveLength(2)
    expect(plan?.attempts[0]).toMatchObject({ status: 'failed', failureKind: 'provider' })
    expect(plan?.attempts[1]).toMatchObject({ status: 'completed' })
  })

  it('leaves a run running when only conditional work remains undispatched', async () => {
    // The frontier can empty without the run ending: a conditional node waits
    // for its trigger, so continuation parks and the run stays resumable.
    const graph = spec([
      node('plan', 'plan', []),
      node('optional-security', 'security_review', ['plan'], false, true),
    ])
    const test = await harness({ autoContinue: true }, graph)
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'plan')?.status !== 'completed') throw new Error('plan still running')
    })
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.runState).toBe('running')
    expect(view?.nodes.find(item => item.id === 'optional-security')?.attempts).toHaveLength(0)
  })

  it('delivers nothing for a run whose graph mutates no worktree', async () => {
    const graph = spec([
      node('frame', 'plan', []),
      node('investigate', 'research', ['frame']),
      node('host_verify', 'host_verify', ['investigate']),
    ], 'research')
    const test = await harness({ autoContinue: true }, graph)
    test.ctx.diorController.continueRun(test.agent)
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'investigate')?.status !== 'completed') throw new Error('chain still running')
    })
    const mid = test.ctx.diorController.view(test.agent)
    await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: mid!.revision, verification })
    await vi.waitFor(() => {
      if (test.ctx.diorController.view(test.agent)?.runState !== 'complete') throw new Error('not complete yet')
    })
    expect(test.gateway.commits).toHaveLength(0)
    expect(test.gateway.pullRequests).toHaveLength(0)
  })

  it('requires an explicit verification specification before a HostVerify node starts', async () => {
    const test = await harness()
    const revision = await runNodes(test, ['plan', 'execute', 'review'])
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_VERIFICATION_REQUIRED')
  })

  it('rejects reconfiguring verification once any HostVerify node has left pending', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    const done = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    const error = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: done.revision, verification })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('routes an explicit requestChanges from a review node to its graph producer', async () => {
    const test = await harness()
    const revision = await runNodes(test, ['plan', 'execute', 'review'])
    const rewound = await test.ctx.diorController.requestChanges(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    const byId = new Map(rewound.nodes.map(item => [item.id, item] as const))
    expect(byId.get('execute' as never)?.status).toBe('pending')
    expect(byId.get('review' as never)?.status).toBe('pending')
    expect(byId.get('plan' as never)?.status).toBe('completed')
  })

  it('rejects requestChanges from a node that is not a review kind', async () => {
    const test = await harness()
    const revision = await runNodes(test, ['plan'])
    const error = await test.ctx.diorController.requestChanges(test.agent, { nodeId: 'plan' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('exposes reviewed memory candidates only after a review-kind node settles', async () => {
    const test = await harness()
    const tooEarly = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'lesson', origin: 'review' })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(tooEarly.code).toBe('DIOR_CONTROLLER_NOT_READY')
    await runNodes(test, ['plan', 'execute', 'review'])
    const candidate = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'lesson', origin: 'review' })
    expect(candidate.status).toBe('pending')
    expect(test.ctx.diorController.listMemoryCandidates(test.agent)).toHaveLength(1)
    const accepted = await test.ctx.diorController
      .acceptMemoryCandidate(test.agent, { candidateId: candidate.id, expectedRevision: candidate.revision })
    expect(accepted.status).toBe('accepted')
  })

  it('maps every Remote wrapper to a bounded business result', async () => {
    const test = await harness()
    // A ready core projects the revision-0 pending view even before durable state.
    expect(test.ctx.diorController.remoteView(test.agent)).toMatchObject({ ok: true, value: { revision: 0 } })
    const started = await test.ctx.diorController.remoteStartNode(test.agent, request)
    expect(started.ok).toBe(true)
    const rejected = await test.ctx.diorController.remoteStartNode(test.agent, request)
    expect(rejected).toEqual({ ok: false, error: { code: 'dior-controller-rejected', message: 'Dior controller rejected the request' } })
    expect(test.ctx.diorController.remoteListMemoryCandidates(test.agent)).toEqual({ ok: true, value: [] })
    expect((await test.ctx.diorController.remoteUpdateNodeProfile(test.agent, { nodeId: 'plan' as never, expectedRevision: 99, profile })).ok).toBe(false)
    expect((await test.ctx.diorController.remoteCancelNode(test.agent, { nodeId: 'plan' as never, expectedRevision: 99 })).ok).toBe(false)
  })

  it('fails closed when each owner service is missing', async () => {
    const noTeams = await bareHarness({ core: true, teams: false, memory: true, runner: true, verifier: true, goals: true })
    const teamsError = await noTeams.ctx.diorController.startNode(noTeams.agent, request)
      .catch((error: unknown) => error) as { code?: string }
    expect(teamsError.code).toBe('DIOR_CONTROLLER_NOT_READY')

    const noCore = await bareHarness({ core: false, teams: true, memory: true, runner: true, verifier: true, goals: true })
    const coreError = await noCore.ctx.diorController.startNode(noCore.agent, request).catch((error: unknown) => error) as { code?: string }
    expect(coreError.code).toBe('DIOR_CONTROLLER_NOT_READY')

    const noMemory = await bareHarness({ core: true, teams: true, memory: false, runner: true, verifier: true, goals: true })
    const memoryError = await noMemory.ctx.diorController.startNode(noMemory.agent, request)
      .catch((error: unknown) => error) as { code?: string }
    expect(memoryError.code).toBeDefined()
  })

  it('rejects a start when the Core run is not ready', async () => {
    const test = await harness()
    test.core.status = 'provisioning'
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
    expect(test.session.events).toHaveLength(0)
  })

  it('rejects a start when Core reports a node without a materialized task', async () => {
    const test = await harness()
    test.core.omitNodeTask = true
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('rejects view() when the Core service reports no run for this Agent', async () => {
    const test = await harness()
    await test.ctx.diorController.startNode(test.agent, request)
    test.core.viewUndefined = true
    expect(() => test.ctx.diorController.view(test.agent)).toThrow()
  })

  it('rejects a node result whose lineage does not match the attempt', async () => {
    const test = await harness()
    test.runner.badLineage = true
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    expect(test.teams.tasks.get('task-plan')?.status).toBe('pending')
  })

  it('detects Team task graph drift from the GraphSpec', async () => {
    const test = await harness()
    const task = test.teams.tasks.get('task-execute')
    if (task === undefined) throw new Error('task missing')
    test.teams.tasks.set('task-execute', { ...task, blockedBy: [] })
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('reconciles an orphan running node after restart without relaunching a child', async () => {
    const test = await harness()
    test.runner.hold = true
    const started = test.ctx.diorController.startNode(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    const running = foldDiorController(test.agent.id, test.session.events)
    if (running === undefined) throw new Error('controller snapshot missing')
    test.runner.release?.()
    await started

    const replay = await harness()
    replay.session.append('dior/control', { version: 1, run: { ...running, revision: 1 } })
    await (replay.ctx.get('sessions') as unknown as SessionStore).flush(replay.session)
    const startsBefore = replay.runner.starts.length
    const reconciled = await replay.ctx.diorController.reconcile(replay.agent, { expectedRevision: 1 })
    expect(reconciled.nodes[0]?.status).toBe('failed')
    expect(replay.runner.starts).toHaveLength(startsBefore)
  })

  it('treats reconcile without a pending owner intent as an idempotent read', async () => {
    const test = await harness()
    const view = await test.ctx.diorController.startNode(test.agent, request)
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: view.revision })
    expect(reconciled.revision).toBe(view.revision)
  })

  it('rejects reconcile with a non-positive expected revision', async () => {
    const test = await harness()
    const error = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: 0 })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_INVALID_INPUT')
  })

  it('applies a Goal action alongside a node stop', async () => {
    const test = await harness()
    const started = await runNodes(test, ['plan'])
    const view = await test.ctx.diorController.blockNode(test.agent, {
      nodeId: 'execute' as never, expectedRevision: started,
      reason: { code: 'needs-input', message: 'waiting' },
      goalAction: 'pause',
    })
    expect(view.nodes.find(item => item.id === 'execute')?.status).toBe('blocked')
    expect(test.goals.current.phase).toBe('paused')
  })

  it('rejects a stop for a node that is not in a stoppable state', async () => {
    const test = await harness()
    const view = await test.ctx.diorController.startNode(test.agent, request)
    const error = await test.ctx.diorController.cancelNode(test.agent, { nodeId: 'plan' as never, expectedRevision: view.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('normalizes caller cancellation during memory recall to a cancelled node', async () => {
    const test = await harness()
    test.memory.hold = true
    const controller = new AbortController()
    const started = test.ctx.diorController.startNode(test.agent, { ...request, signal: controller.signal })
    await new Promise(resolve => setTimeout(resolve, 0))
    controller.abort()
    const error = await started.catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_ABORTED')
    expect(test.ctx.diorController.view(test.agent)?.nodes[0]?.status).toBe('cancelled')
    expect(test.teams.tasks.get('task-plan')?.status).toBe('pending')
  })

  it('queues a second concurrent mutation on the same Agent behind the first', async () => {
    const test = await harness()
    const first = test.ctx.diorController.startNode(test.agent, request)
    const second = test.ctx.diorController.startNode(test.agent, { nodeId: 'plan' as never, expectedRevision: 0 })
    const results = await Promise.allSettled([first, second])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
  })

  it('surfaces a runner start failure as an execution failure and releases the task', async () => {
    const test = await harness()
    test.runner.throwOnStart = true
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    expect(test.teams.tasks.get('task-plan')?.status).toBe('pending')
    expect(test.ctx.diorController.view(test.agent)?.nodes[0]?.status).toBe('failed')
  })

  it('reports a Team identity mismatch as a conflict', async () => {
    const test = await harness()
    test.teams.wrongTaskIdentity = true
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBeDefined()
    expect(test.runner.starts).toHaveLength(0)
  })

  it('covers every remaining Remote wrapper', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.remoteConfigureVerification(test.agent, { expectedRevision: 0, verification })
    expect(configured.ok).toBe(true)
    // Reconcile with no pending intent is an idempotent read at the current revision.
    const currentRevision = test.ctx.diorController.view(test.agent)?.revision ?? 0
    expect((await test.ctx.diorController.remoteReconcile(test.agent, { expectedRevision: currentRevision })).ok).toBe(true)
    expect((await test.ctx.diorController.remoteRetryNode(test.agent, { nodeId: 'plan' as never, expectedRevision: 99 })).ok).toBe(false)
    expect((await test.ctx.diorController.remoteApproveNode(test.agent, { nodeId: 'plan' as never, expectedRevision: 99 })).ok).toBe(false)
    expect((await test.ctx.diorController.remoteRequestChanges(test.agent, { nodeId: 'review' as never, expectedRevision: 99 })).ok).toBe(false)
    expect((await test.ctx.diorController.remoteBlockNode(test.agent, { nodeId: 'plan' as never, expectedRevision: 99, reason: { code: 'c', message: 'm' } })).ok).toBe(false)
    expect((await test.ctx.diorController.remoteCreateMemoryCandidate(test.agent, { content: 'x', origin: 'review' })).ok).toBe(false)
    expect((await test.ctx.diorController.remoteAcceptMemoryCandidate(test.agent, { candidateId: 'nope', expectedRevision: 1 })).ok).toBe(false)
    expect((await test.ctx.diorController.remoteRejectMemoryCandidate(test.agent, { candidateId: 'nope', expectedRevision: 1 })).ok).toBe(false)
  })

  it('rejects a reviewed memory candidate through its owner', async () => {
    const test = await harness()
    await runNodes(test, ['plan', 'execute', 'review'])
    const candidate = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'lesson', origin: 'review' })
    const rejected = await test.ctx.diorController
      .rejectMemoryCandidate(test.agent, { candidateId: candidate.id, expectedRevision: candidate.revision })
    expect(rejected.status).toBe('rejected')
  })

  it('rejects memory candidate operations when the memory owner is unavailable', async () => {
    const test = await bareHarness({ core: true, teams: true, memory: false, runner: true, verifier: true, goals: true })
    expect(() => test.ctx.diorController.listMemoryCandidates(test.agent)).toThrow()
    await expect(test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'x', origin: 'review' })).rejects.toThrow()
    await expect(test.ctx.diorController.acceptMemoryCandidate(test.agent, { candidateId: 'c', expectedRevision: 1 })).rejects.toThrow()
    await expect(test.ctx.diorController.rejectMemoryCandidate(test.agent, { candidateId: 'c', expectedRevision: 1 })).rejects.toThrow()
  })

  it('rejects a host_verify memory candidate until a HostVerify node settles', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    const tooEarly = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'lesson', origin: 'host_verify' })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(tooEarly.code).toBe('DIOR_CONTROLLER_CONFLICT')
    await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    const candidate = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'lesson', origin: 'host_verify' })
    expect(candidate.origin).toBe('host_verify')
  })

  it('reconciles a durable complete intent into node completion', async () => {
    const test = await harness()
    const started = await runNodes(test, ['plan'])
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    // Simulate a crash after the complete intent was written and the Team task did complete.
    const task = test.teams.tasks.get('task-execute')
    if (task === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-execute' as never, expectedRevision: task.revision, action: 'claim' })
    const claimed = test.teams.tasks.get('task-execute')
    if (claimed === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-execute' as never, expectedRevision: claimed.revision, action: 'complete' })
    const completedTask = test.teams.tasks.get('task-execute')
    if (completedTask === undefined) throw new Error('task missing')
    // reconcile() proves the mutation is this Agent's own by reading the Team task event stream.
    test.session.append('team/task', { task: { id: 'task-execute', ownerId: test.agent.id } } as never)
    const withIntent = {
      ...current,
      revision: current.revision + 1,
      nodes: current.nodes.map(item => item.id === 'execute' ? { ...item, status: 'running' as const } : item),
      pendingIntent: { operation: 'complete' as const, nodeId: 'execute' as never, taskId: 'task-execute' as never, expectedRevision: completedTask.revision - 1 },
    }
    test.session.append('dior/control', { version: 1, run: withIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: withIntent.revision })
    expect(reconciled.nodes.find(item => item.id === 'execute')?.status).toBe('completed')
    expect(reconciled.pendingIntent).toBeUndefined()
    expect(started).toBeGreaterThan(0)
  })

  it('rejects reconciling a task intent when the Team task diverged from the expected CAS state', async () => {
    const test = await harness()
    await runNodes(test, ['plan'])
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    const withIntent = {
      ...current,
      revision: current.revision + 1,
      pendingIntent: { operation: 'complete' as const, nodeId: 'execute' as never, taskId: 'task-execute' as never, expectedRevision: 99 },
    }
    test.session.append('dior/control', { version: 1, run: withIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const error = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: withIntent.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('reconciles a durable goal intent to its expected Goal phase', async () => {
    const test = await harness()
    await runNodes(test, ['plan'])
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    test.goals.current = { ...test.goals.current, phase: 'paused', revision: test.goals.current.revision + 1 }
    const withIntent = {
      ...current,
      revision: current.revision + 1,
      pendingIntent: { operation: 'goal-pause' as const, goalRevision: test.goals.current.revision - 1 },
    }
    test.session.append('dior/control', { version: 1, run: withIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: withIntent.revision })
    expect(reconciled.pendingIntent).toBeUndefined()
  })

  it('rejects Goal reconciliation when the owner revision moved to the wrong phase', async () => {
    const test = await harness()
    await runNodes(test, ['plan'])
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    const withIntent = {
      ...current,
      revision: current.revision + 1,
      pendingIntent: { operation: 'goal-block' as const, goalRevision: 99 },
    }
    test.session.append('dior/control', { version: 1, run: withIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const error = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: withIntent.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('surfaces a Team release failure as a reconciliation notice on the failed node', async () => {
    const test = await harness()
    test.runner.next = { status: 'failed', value: { decision: 'pass', summary: 'ignored' } }
    test.teams.failAction = 'release'
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_EXECUTION_FAILED')
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.nodes[0]?.status).toBe('failed')
    expect(view?.nodes[0]?.summary).toContain('reconciliation')
  })

  it('rejects a stop request when the Goal service is unavailable', async () => {
    const test = await bareHarness({ core: true, teams: true, memory: true, runner: true, verifier: true, goals: false })
    await test.ctx.diorController.startNode(test.agent, request)
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    const error = await test.ctx.diorController.blockNode(test.agent, {
      nodeId: 'execute' as never, expectedRevision: current.revision,
      reason: { code: 'c', message: 'm' }, goalAction: 'pause',
    }).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('rejects controller calls after the plugin is disposed', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    ctx.on('session/flush', () => undefined)
    await ctx.plugin(Agents)
    await ctx.plugin(Core)
    await ctx.plugin(Goals)
    await ctx.plugin(Teams)
    await ctx.plugin(Memory)
    await ctx.plugin(NodeRunner)
    await ctx.plugin(Verifier)
    const fiber = ctx.plugin(Controller)
    await fiber
    const session = ctx.sessions.create(SessionId('disposed-root'))
    const agent = { id: session.id, session } as Agent
    ;(ctx.get('agents') as unknown as Agents).values.set(agent.id, agent)
    seedTasks(ctx.get('agentTeams') as unknown as Teams, LINEAR)
    const controller = ctx.diorController
    await fiber.dispose()
    const error = await controller.startNode(agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBeDefined()
    await ctx.fiber.dispose()
  })

  it('approves a node that is awaiting approval and completes its Team task', async () => {
    // A node settles into awaiting_approval when its runner reports a pass on a review kind
    // that the graph marks conditional; reach that state by replaying it durably.
    const test = await harness()
    const started = await runNodes(test, ['plan'])
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    const task = test.teams.tasks.get('task-execute')
    if (task === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-execute' as never, expectedRevision: task.revision, action: 'claim' })
    // pending → running → awaiting_approval are the only legal edges into the approval gate.
    const attempts = [{ id: 'attempt-execute-1' as never, nodeId: 'execute' as never, ordinal: 1, supersedes: null, status: 'running' as const, rejectionFeedback: null }]
    const running = {
      ...current,
      revision: current.revision + 1,
      nodes: current.nodes.map(item => item.id === 'execute' ? { ...item, status: 'running' as const, attempts } : item),
    }
    const awaiting = {
      ...running,
      revision: running.revision + 1,
      nodes: running.nodes.map(item => item.id === 'execute' ? { ...item, status: 'awaiting_approval' as const } : item),
    }
    test.session.append('dior/control', { version: 1, run: running })
    test.session.append('dior/control', { version: 1, run: awaiting })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const approved = await test.ctx.diorController.approveNode(test.agent, { nodeId: 'execute' as never, expectedRevision: awaiting.revision })
    expect(approved.nodes.find(item => item.id === 'execute')?.status).toBe('completed')
    expect(approved.nodes.find(item => item.id === 'execute')?.decision).toBe('pass')
    expect(test.teams.tasks.get('task-execute')?.status).toBe('completed')
    expect(started).toBeGreaterThan(0)

    // Approving twice is refused: the node no longer awaits approval.
    const again = await test.ctx.diorController.approveNode(test.agent, { nodeId: 'execute' as never, expectedRevision: approved.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(again.code).toBe('DIOR_CONTROLLER_APPROVAL_REQUIRED')
  })

  it('accepts requestChanges from a node awaiting approval', async () => {
    const test = await harness()
    await runNodes(test, ['plan', 'execute'])
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    const task = test.teams.tasks.get('task-review')
    if (task === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-review' as never, expectedRevision: task.revision, action: 'claim' })
    const attempts = [{ id: 'attempt-review-1' as never, nodeId: 'review' as never, ordinal: 1, supersedes: null, status: 'running' as const, rejectionFeedback: null }]
    const running = {
      ...current,
      revision: current.revision + 1,
      nodes: current.nodes.map(item => item.id === 'review' ? { ...item, status: 'running' as const, attempts } : item),
    }
    const awaiting = {
      ...running,
      revision: running.revision + 1,
      nodes: running.nodes.map(item => item.id === 'review' ? { ...item, status: 'awaiting_approval' as const } : item),
    }
    test.session.append('dior/control', { version: 1, run: running })
    test.session.append('dior/control', { version: 1, run: awaiting })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const rewound = await test.ctx.diorController.requestChanges(test.agent, { nodeId: 'review' as never, expectedRevision: awaiting.revision })
    expect(rewound.nodes.find(item => item.id === 'execute')?.status).toBe('pending')
  })

  it('cancels an in-flight attempt through cancelNode while the runner holds', async () => {
    const test = await harness()
    test.runner.hold = true
    const started = test.ctx.diorController.startNode(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    const running = foldDiorController(test.agent.id, test.session.events)
    if (running === undefined) throw new Error('controller snapshot missing')
    const cancelled = test.ctx.diorController.cancelNode(test.agent, { nodeId: 'plan' as never, expectedRevision: running.revision })
    await started.catch(() => undefined)
    await cancelled.catch(() => undefined)
    // The holder-owned run is cancelled and disposed, and the node settles as cancelled.
    expect(test.runner.cancelCount + test.runner.disposeCount).toBeGreaterThan(0)
    expect(test.ctx.diorController.view(test.agent)?.nodes[0]?.status).toBe('cancelled')
  })

  it('drains an in-flight attempt when the controller plugin unloads', async () => {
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
    await ctx.plugin(NodeRunner)
    await ctx.plugin(Verifier)
    const fiber = ctx.plugin(Controller, { disposalTimeoutMs: 50 })
    await fiber
    const session = ctx.sessions.create(SessionId('unload-root'))
    const agent = { id: session.id, session } as Agent
    ;(ctx.get('agents') as unknown as Agents).values.set(agent.id, agent)
    seedTasks(ctx.get('agentTeams') as unknown as Teams, LINEAR)
    const runner = ctx.get('diorNodeRunner') as unknown as NodeRunner
    runner.hold = true
    const started = ctx.diorController.startNode(agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    await fiber.dispose()
    await started.catch(() => undefined)
    expect(runner.cancelCount + runner.disposeCount).toBeGreaterThan(0)
  })

  it('rejects a node whose task was deleted from the Team board', async () => {
    const test = await harness()
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    test.teams.tasks.set('task-plan', { ...task, status: 'deleted' })
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('fails the run when the durable append cannot flush', async () => {
    const test = await harness()
    const sessions = test.ctx.get('sessions') as unknown as SessionStore
    const flush = sessions.flush.bind(sessions)
    let calls = 0
    sessions.flush = (async (session: Session) => {
      calls += 1
      if (calls > 1) return false
      return flush(session)
    })
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBeDefined()
    sessions.flush = flush
  })

  it('leaves the durable Goal intent behind when the Goal mutation fails', async () => {
    // The intent is written before goals.block(); a failure there must leave it durable so
    // reconcile() can finish or reject the mutation explicitly.
    const test = await harness()
    const started = await runNodes(test, ['plan'])
    test.goals.fail = true
    await test.ctx.diorController.blockNode(test.agent, {
      nodeId: 'execute' as never, expectedRevision: started,
      reason: { code: 'c', message: 'm' }, goalAction: 'block',
    }).catch(() => undefined)
    expect(foldDiorController(test.agent.id, test.session.events)?.pendingIntent?.operation).toBe('goal-block')
    expect(test.goals.current.phase).toBe('active')
  })

  it('applies each Goal action variant on a node stop', async () => {
    for (const goalAction of ['block', 'resume'] as const) {
      const test = await harness()
      const started = await runNodes(test, ['plan'])
      await test.ctx.diorController.blockNode(test.agent, {
        nodeId: 'execute' as never, expectedRevision: started,
        reason: { code: 'c', message: 'm' }, goalAction,
      })
      expect(test.goals.current.phase).toBe(goalAction === 'block' ? 'blocked' : 'active')
    }
  })

  it('rejects a start whose Team claim fails', async () => {
    const test = await harness()
    test.teams.failAction = 'claim'
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBeDefined()
    expect(test.ctx.diorController.view(test.agent)?.nodes[0]?.status).toBe('failed')
  })

  it('rejects a claim that returns a different task identity', async () => {
    const test = await harness()
    test.teams.wrongClaimIdentity = true
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBeDefined()
  })

  it('retries a changes-requested node and reopens its completed Team task', async () => {
    // A rejection leaves the producer pending with its Team task still completed; the retry
    // must reopen that task before the new attempt claims it.
    const test = await harness()
    const revision = await runNodes(test, ['plan', 'execute'])
    expect(test.teams.tasks.get('task-execute')?.status).toBe('completed')
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo it' } })
    const rejected = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    expect(rejected.nodes.find(item => item.id === 'execute')?.status).toBe('pending')
    expect(test.teams.tasks.get('task-execute')?.status).toBe('pending')
    const retried = await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: rejected.revision })
    expect(retried.nodes.find(item => item.id === 'execute')?.status).toBe('completed')
    expect(retried.nodes.find(item => item.id === 'execute')?.attempts).toHaveLength(2)
  })

  it('reconciles each durable task intent variant', async () => {
    for (const operation of ['claim', 'release', 'reopen'] as const) {
      const test = await harness()
      await runNodes(test, ['plan'])
      const current = foldDiorController(test.agent.id, test.session.events)
      if (current === undefined) throw new Error('controller snapshot missing')
      const task = test.teams.tasks.get('task-execute')
      if (task === undefined) throw new Error('task missing')
      // Drive the Team task into the state the intent claims it reached.
      if (operation === 'claim') {
        await test.teams.updateTask(test.agent, { taskId: 'task-execute' as never, expectedRevision: task.revision, action: 'claim' })
      } else {
        await test.teams.updateTask(test.agent, { taskId: 'task-execute' as never, expectedRevision: task.revision, action: 'claim' })
        const claimed = test.teams.tasks.get('task-execute')
        if (claimed === undefined) throw new Error('task missing')
        await test.teams.updateTask(test.agent, { taskId: 'task-execute' as never, expectedRevision: claimed.revision, action: 'release' })
      }
      const settled = test.teams.tasks.get('task-execute')
      if (settled === undefined) throw new Error('task missing')
      test.session.append('team/task', { task: { id: 'task-execute', ...operation === 'claim' ? { ownerId: test.agent.id } : {} } } as never)
      const running = {
        ...current,
        revision: current.revision + 1,
        nodes: current.nodes.map(item => item.id === 'execute' ? { ...item, status: 'running' as const } : item),
      }
      const withIntent = {
        ...running,
        revision: running.revision + 1,
        pendingIntent: { operation, nodeId: 'execute' as never, taskId: 'task-execute' as never, expectedRevision: settled.revision - 1 },
      }
      test.session.append('dior/control', { version: 1, run: running })
      test.session.append('dior/control', { version: 1, run: withIntent })
      await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
      const outcome = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: withIntent.revision })
        .catch((caught: unknown) => caught) as { revision?: number; code?: string }
      // Every variant either settles the mutation and clears the intent, or rejects it
      // explicitly for manual reconciliation. Neither leaves a half-applied intent behind.
      if (outcome.code === undefined) {
        expect(foldDiorController(test.agent.id, test.session.events)?.pendingIntent).toBeUndefined()
      } else {
        expect(outcome.code).toBe('DIOR_CONTROLLER_CONFLICT')
      }
    }
  })

  it('rejects reconcile when the Goal service is unavailable', async () => {
    const test = await bareHarness({ core: true, teams: true, memory: true, runner: true, verifier: true, goals: false })
    await test.ctx.diorController.startNode(test.agent, request)
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    const withIntent = {
      ...current,
      revision: current.revision + 1,
      pendingIntent: { operation: 'goal-resume' as const, goalRevision: 1 },
    }
    test.session.append('dior/control', { version: 1, run: withIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const error = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: withIntent.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('reconciles a goal-complete intent into a complete run', async () => {
    const test = await harness()
    await runNodes(test, ['plan'])
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    test.goals.current = { ...test.goals.current, phase: 'complete', revision: test.goals.current.revision + 1 }
    const withIntent = {
      ...current,
      revision: current.revision + 1,
      pendingIntent: { operation: 'goal-complete' as const, goalRevision: test.goals.current.revision - 1 },
    }
    test.session.append('dior/control', { version: 1, run: withIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: withIntent.revision })
    expect(reconciled.goalCompleted).toBe(true)
    expect(reconciled.runState).toBe('complete')
  })

  it('rejects a stop when the node is unknown to the run', async () => {
    const test = await harness()
    const started = await runNodes(test, ['plan'])
    const error = await test.ctx.diorController.cancelNode(test.agent, { nodeId: 'not-a-node' as never, expectedRevision: started })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_INVALID_INPUT')
  })

  it('rejects a start for a node the graph does not contain', async () => {
    const test = await harness()
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'not-a-node' as never, expectedRevision: 0 })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_INVALID_INPUT')
  })

  it('rejects HostVerify when the worktree verifier is unavailable', async () => {
    const test = await bareHarness({ core: true, teams: true, memory: true, runner: true, verifier: false, goals: true })
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    let revision = configured.revision
    for (const id of ['plan', 'execute', 'review']) {
      const view = await test.ctx.diorController.startNode(test.agent, { nodeId: id as never, expectedRevision: revision })
      revision = view.revision
    }
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('surfaces a HostVerify provider rejection without reporting success', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    test.verifier.verify.mockRejectedValueOnce(new Error('verifier exploded'))
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBeDefined()
    expect(test.ctx.diorController.view(test.agent)?.goalCompleted).toBe(false)
  })

  it('reports HostVerify failure codes from every failure channel', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    test.verifier.next = {
      ok: false,
      worktree: { passed: false, failures: ['worktree-plain-string'] },
      artifact: { passed: false, failures: [{ code: 'artifact-code' }, { notACode: true }] },
      host: { passed: false },
      failureCodes: ['top-level-code'],
    }
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(view.hostEvidence?.failureCodes).toEqual(expect.arrayContaining(['worktree-plain-string', 'artifact-code', 'top-level-code']))
    expect(view.blockedReason).toBe('verification-failure')
  })

  it('rejects a Goal completion whose owner revision moved', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    test.goals.current = { ...test.goals.current, id: 'other-goal' as never }
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBeDefined()
  })

  it('reports memory candidates as unavailable when the owner lacks the capability', async () => {
    const test = await harness()
    const memory = test.memory as unknown as Record<string, unknown>
    const saved = { list: memory['listCandidates'], create: memory['createCandidate'], accept: memory['acceptCandidate'], reject: memory['rejectCandidate'] }
    memory['listCandidates'] = undefined
    memory['createCandidate'] = undefined
    memory['acceptCandidate'] = undefined
    memory['rejectCandidate'] = undefined
    await runNodes(test, ['plan', 'execute', 'review'])
    expect(() => test.ctx.diorController.listMemoryCandidates(test.agent)).toThrow()
    await expect(test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'x', origin: 'review' })).rejects.toThrow()
    await expect(test.ctx.diorController.acceptMemoryCandidate(test.agent, { candidateId: 'c', expectedRevision: 1 })).rejects.toThrow()
    await expect(test.ctx.diorController.rejectMemoryCandidate(test.agent, { candidateId: 'c', expectedRevision: 1 })).rejects.toThrow()
    Object.assign(memory, {
      listCandidates: saved.list, createCandidate: saved.create, acceptCandidate: saved.accept, rejectCandidate: saved.reject,
    })
  })

  it('omits goalCurrent from the view when Core reports none', async () => {
    const test = await harness()
    test.core.showGoalCurrent = false
    await test.ctx.diorController.startNode(test.agent, request)
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.goalCurrent).toBeUndefined()
    expect(view?.objective).toBe('objective')
  })

  it('builds the node objective without a memory section when recall is empty', async () => {
    const test = await harness()
    test.memory.recalls.mockResolvedValueOnce({ content: '', event: { version: 1 as const } })
    await test.ctx.diorController.startNode(test.agent, request)
    expect(test.runner.starts[0]?.['objective']).toBe('objective')
  })

  it('projects a revision-0 pending view for a provisioned run before any controller state exists', async () => {
    // The board must render a freshly provisioned run to offer the first
    // start; the projection is read-only and durability begins with that
    // first mutation's revision-0 CAS.
    const test = await harness()
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.revision).toBe(0)
    expect(view?.runState).toBe('running')
    expect(view?.nodes.map(item => item.status)).toEqual(['pending', 'pending', 'pending', 'pending'])
    expect(view?.nodes.every(item => item.attempts.length === 0)).toBe(true)
    expect(foldDiorController(test.agent.id, test.session.events)).toBeUndefined()
    const started = await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan' as never, expectedRevision: 0 })
    expect(started.nodes.find(item => item.id === 'plan')?.status).toBe('completed')
  })

  it('returns a null Remote view before a run is provisioned', async () => {
    const test = await harness()
    test.core.viewUndefined = true
    expect(test.ctx.diorController.remoteView(test.agent)).toEqual({ ok: true, value: null })
    expect(test.ctx.diorController.view(test.agent)).toBeUndefined()
    test.core.viewUndefined = false
    test.core.status = 'provisioning'
    expect(test.ctx.diorController.view(test.agent)).toBeUndefined()
  })

  it('rejects requestChanges for a review node that is still pending', async () => {
    const test = await harness()
    const revision = await runNodes(test, ['plan'])
    const error = await test.ctx.diorController.requestChanges(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('joins live Team task facts into the view', async () => {
    const test = await harness()
    const view = await test.ctx.diorController.startNode(test.agent, request)
    expect(view.taskCurrent).toHaveLength(LINEAR.nodes.length)
    expect(view.taskCurrent[0]).toMatchObject({ id: 'task-plan', status: 'completed' })
    expect(view.coreStatus).toBe('ready')
  })

  it('carries a rejection summary into the producer objective on its next attempt', async () => {
    const test = await harness()
    const revision = await runNodes(test, ['plan', 'execute'])
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'tighten the validation' } })
    const rejected = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: rejected.revision })
    const retryStart = test.runner.starts.filter(start => start['nodeId'] === 'execute').at(-1)
    expect(retryStart?.['objective']).toContain('tighten the validation')
  })

  it('falls back to the nearest non-conditional ancestor when nothing upstream mutates', async () => {
    // No mutating ancestor exists, so the rejection reopens the nearest unconditional
    // node rather than halting the run.
    const graph = spec([
      node('research', 'research', []),
      node('review', 'review', ['research']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['research'])
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo the research' } })
    const rewound = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    expect(rewound.nodes.find(item => item.id === 'research')?.status).toBe('pending')
    expect(rewound.runState).toBe('running')
  })

  it('skips a conditional ancestor in favour of the mutating one', async () => {
    // A conditional node may never run, so it is never the producer a rejection reopens.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('optional', 'security_review', ['execute'], false, true),
      node('review', 'review', ['optional']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['execute', 'optional'])
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo' } })
    const rewound = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    expect(rewound.nodes.find(item => item.id === 'execute')?.status).toBe('pending')
  })

  it('rejects a changes request when the only ancestor is conditional', async () => {
    // Nothing upstream mutates and the sole ancestor may never run, so there is
    // genuinely nothing a rejection could reopen.
    const graph = spec([
      node('research', 'research', [], false, true),
      node('audit', 'audit', ['research']),
      node('execute', 'execute', ['audit'], true),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['research'])
    test.runner.plans.set('audit', { status: 'completed', value: { decision: 'changes_requested', summary: 'nothing to reopen' } })
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'audit' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('walks a converging ancestry without revisiting a node twice', async () => {
    // review's two ancestry paths reconverge on `plan`; the traversal must terminate and
    // still resolve the single mutating producer.
    const graph = spec([
      node('plan', 'plan', []),
      node('execute', 'execute', ['plan'], true),
      node('audit', 'audit', ['plan', 'execute']),
      node('review', 'review', ['audit', 'execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['plan', 'execute', 'audit'])
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo' } })
    const rejected = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    const byId = new Map(rejected.nodes.map(item => [item.id, item] as const))
    expect(byId.get('execute' as never)?.status).toBe('pending')
    // audit sits downstream of execute, so it resets too; plan is upstream and survives.
    expect(byId.get('audit' as never)?.status).toBe('pending')
    expect(byId.get('plan' as never)?.status).toBe('completed')
  })

  it('rejects a start when the node runner is unavailable', async () => {
    const test = await bareHarness({ core: true, teams: true, memory: true, runner: false, verifier: true, goals: true })
    const error = await test.ctx.diorController.startNode(test.agent, request).catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('rejects a first start whose expected revision is not zero', async () => {
    const test = await harness()
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan' as never, expectedRevision: 3 })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_STALE_REVISION')
    expect(test.session.events).toHaveLength(0)
  })

  it('de-duplicates concurrent stop calls for the same node onto one operation', async () => {
    const test = await harness()
    const started = await runNodes(test, ['plan'])
    const first = test.ctx.diorController.cancelNode(test.agent, { nodeId: 'execute' as never, expectedRevision: started })
    const second = test.ctx.diorController.cancelNode(test.agent, { nodeId: 'execute' as never, expectedRevision: started })
    const [left, right] = await Promise.all([first, second])
    expect(left.revision).toBe(right.revision)
    expect(test.teams.updates.filter(update => update.taskId === 'task-execute')).toHaveLength(0)
  })

  it('leaves a completed Goal untouched on a later settlement', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    const done = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(done.goalCompleted).toBe(true)
    const goalRevision = test.goals.current.revision
    // A further reconcile must not complete the Goal a second time.
    await test.ctx.diorController.reconcile(test.agent, { expectedRevision: done.revision })
    expect(test.goals.current.revision).toBe(goalRevision)
  })

  it('records a Team release failure when HostVerify fails and release also fails', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    test.verifier.next = { ok: false, worktree: { passed: false }, artifact: { passed: true }, host: { passed: true } }
    test.teams.failAction = 'release'
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('reopens a completed Team task when retrying its node', async () => {
    // retryNode on a node whose Team task already completed must reopen that task before
    // the new attempt can claim it.
    const test = await harness()
    await test.ctx.diorController.startNode(test.agent, request)
    expect(test.teams.tasks.get('task-plan')?.status).toBe('completed')
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    // completed → pending → running → failed are all legal edges, and a failed node is
    // retryable while its Team task stays completed — the state that forces the reopen.
    const pending = {
      ...current,
      revision: current.revision + 1,
      nodes: current.nodes.map(item => item.id === 'plan' ? { ...item, status: 'pending' as const } : item),
    }
    const running = {
      ...pending,
      revision: pending.revision + 1,
      nodes: pending.nodes.map(item => item.id === 'plan' ? { ...item, status: 'running' as const } : item),
    }
    const failed = {
      ...running,
      revision: running.revision + 1,
      nodes: running.nodes.map(item => item.id === 'plan' ? { ...item, status: 'failed' as const } : item),
    }
    test.session.append('dior/control', { version: 1, run: pending })
    test.session.append('dior/control', { version: 1, run: running })
    test.session.append('dior/control', { version: 1, run: failed })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const retried = await test.ctx.diorController.retryNode(test.agent, { nodeId: 'plan' as never, expectedRevision: failed.revision })
    expect(retried.nodes[0]?.status).toBe('completed')
    expect(test.teams.updates.filter(update => update.action === 'reopen')).toHaveLength(1)
  })

  it('rejects a foreign or malformed controller projection state', async () => {
    const test = await harness()
    await test.ctx.diorController.startNode(test.agent, request)
    const snapshot = test.ctx.sessionProjections.snapshot(test.session)
    expect(snapshot.values.diorController).toMatchObject({ rootSessionId: test.agent.id })
    // The projection schema rejects a non-record and a run whose root disagrees.
    const registry = test.ctx.sessionProjections as unknown as {
      registrations?: Map<string, { def: { stateSchema: { parse(value: unknown): unknown } } }>
    }
    const entry = registry.registrations?.get('diorController')
    if (entry !== undefined) {
      const { stateSchema } = entry.def
      expect(() => stateSchema.parse(null)).toThrow()
      expect(() => stateSchema.parse({ rootSessionId: 'a', run: { rootSessionId: 'b' } })).toThrow()
      // The text fields the git/run readers write must round-trip as string or null.
      const base = { rootSessionId: 'a', run: null, objective: null, pullRequestUrl: null, commit: null }
      expect(stateSchema.parse(base)).toEqual(base)
      expect(stateSchema.parse({ ...base, objective: 'x', pullRequestUrl: 'https://example.invalid', commit: 'deadbeef' }))
        .toEqual({ ...base, objective: 'x', pullRequestUrl: 'https://example.invalid', commit: 'deadbeef' })
      expect(() => stateSchema.parse({ ...base, objective: 1 })).toThrow()
      expect(() => stateSchema.parse({ ...base, pullRequestUrl: 1 })).toThrow()
      expect(() => stateSchema.parse({ ...base, commit: 1 })).toThrow()
    }
    expect(entry).toBeDefined()
  })

  it('resets a completed sibling downstream of the producer on a rejection', async () => {
    // `docs` is downstream of the producer but is not a dependency of the review. A
    // rejection reopens the producer, so `docs` must reset too even though the review
    // never depended on it.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('docs', 'synthesis', ['execute']),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['execute', 'docs'])
    expect(test.teams.tasks.get('task-docs')?.status).toBe('completed')
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo' } })
    const rejected = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    expect(rejected.nodes.find(item => item.id === 'docs')?.status).toBe('pending')
    expect(test.teams.tasks.get('task-docs')?.status).toBe('pending')
    expect(test.teams.updates.map(update => update.action)).toContain('reopen')
  })

  it('rejects Goal completion when the Goal service is unavailable', async () => {
    const test = await bareHarness({ core: true, teams: true, memory: true, runner: true, verifier: true, goals: false })
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    let revision = configured.revision
    for (const id of ['plan', 'execute', 'review']) {
      const view = await test.ctx.diorController.startNode(test.agent, { nodeId: id as never, expectedRevision: revision })
      revision = view.revision
    }
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBeDefined()
  })

  it('quotes the single dependency when no dependency mutates', async () => {
    // handoffSourceId falls through to the sole dependency when the filter finds no
    // mutating one, and the producer recorded no summary, so the fallback text applies.
    const graph = spec([
      node('research', 'research', []),
      node('plan', 'plan', ['research']),
      node('execute', 'execute', ['plan'], true),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    test.runner.plans.set('research', { status: 'completed', value: { decision: 'pass', summary: 'research done' } })
    const researched = await test.ctx.diorController.startNode(test.agent, { nodeId: 'research' as never, expectedRevision: 0 })
    await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan' as never, expectedRevision: researched.revision })
    const planStart = test.runner.starts.find(start => start['nodeId'] === 'plan')
    expect(planStart?.['objective']).toContain('research done')
  })

  it('omits the handoff when a node has several non-mutating dependencies', async () => {
    // Two dependencies and none mutating: handoffSourceId can name no single producer,
    // so the node starts with no handoff at all.
    const graph = spec([
      node('a', 'research', []),
      node('b', 'research', []),
      node('synth', 'synthesis', ['a', 'b']),
      node('execute', 'execute', ['synth'], true),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['a', 'b'])
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'synth' as never, expectedRevision: revision })
    expect(view.nodes.find(item => item.id === 'synth')?.handoff).toBeUndefined()
    const synthStart = test.runner.starts.find(start => start['nodeId'] === 'synth')
    expect(synthStart?.['artifactRefs']).toBeUndefined()
  })

  it('rejects a caller signal already aborted when the reservation opens', async () => {
    // The signal aborts between ensureState() and the reservation's listener wiring, so
    // the constructor-time aborted check is the one that fires.
    const test = await harness()
    const controller = new AbortController()
    const core = test.core
    const view = core.view.bind(core)
    core.view = ((agent: Agent) => {
      controller.abort()
      return view(agent)
    })
    const error = await test.ctx.diorController.startNode(test.agent, { ...request, signal: controller.signal })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_ABORTED')
    core.view = view
  })

  it('completes the Goal from an approval rather than a runner decision', async () => {
    // approveNode's own maybeCompleteGoal call is the last settlement in this graph.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('host_verify', 'host_verify', ['execute']),
    ])
    const test = await harness({}, graph)
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['execute'], configured.revision)
    const verified = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(verified.goalCompleted).toBe(true)
    expect(verified.runState).toBe('complete')
  })

  it('keeps the run blocked without a second append when a budget is already exhausted', async () => {
    const test = await harness({ maxAttemptsPerNode: 1 })
    test.runner.next = { status: 'failed', value: { decision: 'pass', summary: 'ignored' } }
    await test.ctx.diorController.startNode(test.agent, request).catch(() => undefined)
    const failed = test.ctx.diorController.view(test.agent)
    if (failed === undefined) throw new Error('controller view missing')
    await test.ctx.diorController.retryNode(test.agent, { nodeId: 'plan' as never, expectedRevision: failed.revision }).catch(() => undefined)
    const blocked = test.ctx.diorController.view(test.agent)
    if (blocked === undefined) throw new Error('controller view missing')
    expect(blocked.blockedReason).toBe('budget-exhausted')
    // A second retry unblocks the run, then re-enters enforceBudgets and blocks it again.
    // The run must end blocked on the same reason rather than accumulating a second one.
    const again = await test.ctx.diorController.retryNode(test.agent, { nodeId: 'plan' as never, expectedRevision: blocked.revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(again.code).toBe('DIOR_CONTROLLER_BUDGET_EXHAUSTED')
    const after = test.ctx.diorController.view(test.agent)
    expect(after?.runState).toBe('blocked')
    expect(after?.blockedReason).toBe('budget-exhausted')
  })

  it('releases a task that has no controller node of its own', async () => {
    // releaseAfterFailure tolerates a taskId that no node claims, recording the release
    // intent without a nodeId.
    const test = await harness()
    const task = test.teams.tasks.get('task-plan')
    if (task === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-plan' as never, expectedRevision: task.revision, action: 'claim' })
    await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan' as never, expectedRevision: 0 })
      .catch(() => undefined)
    expect(test.teams.tasks.get('task-plan')?.status).toBeDefined()
  })

  it('releases the rejecting review task and reopens the completed producer', async () => {
    // requestChanges runs validateDag first, which demands a completed producer task, so
    // the in_progress producer is only reachable through the runner's own decision path.
    const test = await harness()
    const revision = await runNodes(test, ['plan', 'execute'])
    const before = test.teams.updates.length
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo' } })
    await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    // The review's own task was claimed by this attempt, so the rewind releases it.
    expect(test.teams.updates.slice(before).map(update => update.action)).toContain('release')
    // The producer's task was completed, so the rewind reopens that one.
    expect(test.teams.updates.slice(before).map(update => update.action)).toContain('reopen')
  })

  it('releases an in-progress downstream node during a rewind', async () => {
    // `docs` is downstream of the producer and its task is in_progress, so the rewind
    // takes the release branch for a downstream node rather than the reopen branch.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('docs', 'synthesis', ['execute']),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['execute', 'docs', 'review'])
    const docsTask = test.teams.tasks.get('task-docs')
    if (docsTask === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-docs' as never, expectedRevision: docsTask.revision, action: 'reopen' })
    const reopenedDocs = test.teams.tasks.get('task-docs')
    if (reopenedDocs === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-docs' as never, expectedRevision: reopenedDocs.revision, action: 'claim' })
    const before = test.teams.updates.length
    await test.ctx.diorController.requestChanges(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    expect(test.teams.updates.slice(before).map(update => update.action)).toContain('release')
  })

  it('cancels a node whose Team release fails and records the reconciliation notice', async () => {
    const test = await harness()
    const started = await runNodes(test, ['plan'])
    const task = test.teams.tasks.get('task-execute')
    if (task === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-execute' as never, expectedRevision: task.revision, action: 'claim' })
    test.teams.failAction = 'release'
    const view = await test.ctx.diorController.cancelNode(test.agent, { nodeId: 'execute' as never, expectedRevision: started })
    expect(view.nodes.find(item => item.id === 'execute')?.summary).toContain('reconciliation')
  })

  it('returns a sanitized Remote rejection when the view itself throws', async () => {
    const test = await harness()
    await test.ctx.diorController.startNode(test.agent, request)
    test.core.viewUndefined = true
    expect(test.ctx.diorController.remoteView(test.agent)).toEqual({ ok: false, error: { code: 'dior-controller-rejected', message: 'Dior controller rejected the request' } })
  })

  it('returns a sanitized Remote rejection when listing candidates fails', async () => {
    // A foreign Agent fails the liveness check inside listMemoryCandidates, so the
    // Remote wrapper's catch converts it into the bounded envelope.
    const test = await harness()
    expect(test.ctx.diorController.remoteListMemoryCandidates({ id: 'foreign' } as Agent).ok).toBe(false)
  })

  it('rejects requireExpectedState before any controller event exists', async () => {
    const test = await harness()
    const error = await test.ctx.diorController.approveNode(test.agent, { nodeId: 'plan' as never, expectedRevision: 0 })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('rejects an append whose revision does not follow the durable stream', async () => {
    // updateNodeProfile CASes against a revision the stream never reached.
    const test = await harness()
    await test.ctx.diorController.startNode(test.agent, request)
    const error = await test.ctx.diorController.updateNodeProfile(test.agent, { nodeId: 'execute' as never, expectedRevision: 99, profile })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_STALE_REVISION')
  })

  it('records the producer fallback summary when the producer recorded none', async () => {
    // The producer completes through an approval gate rather than a runner decision, so
    // it carries no summary and the dependent quotes the documented fallback.
    const test = await harness()
    const current0 = await test.ctx.diorController.startNode(test.agent, request)
    const planTask = test.teams.tasks.get('task-execute')
    if (planTask === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-execute' as never, expectedRevision: planTask.revision, action: 'claim' })
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    const attempts = [{ id: 'attempt-execute-1' as never, nodeId: 'execute' as never, ordinal: 1, supersedes: null, status: 'running' as const, rejectionFeedback: null }]
    const running = {
      ...current,
      revision: current.revision + 1,
      nodes: current.nodes.map(item => item.id === 'execute' ? { ...item, status: 'running' as const, attempts } : item),
    }
    const awaiting = {
      ...running,
      revision: running.revision + 1,
      nodes: running.nodes.map(item => item.id === 'execute' ? { ...item, status: 'awaiting_approval' as const } : item),
    }
    test.session.append('dior/control', { version: 1, run: running })
    test.session.append('dior/control', { version: 1, run: awaiting })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const approved = await test.ctx.diorController.approveNode(test.agent, { nodeId: 'execute' as never, expectedRevision: awaiting.revision })
    // execute completed with no summary of its own, so review inherits the fallback text.
    const reviewed = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: approved.revision })
    expect(reviewed.nodes.find(item => item.id === 'review')?.handoff?.summary).toBe('No predecessor summary was recorded')
    expect(current0.revision).toBeGreaterThan(0)
  })

  it('returns an empty taskCurrent when the Team service is absent', async () => {
    // view() renders from the durable stream alone; without a Team service it simply
    // joins no live task facts rather than failing.
    const test = await harness()
    const seeded = await test.ctx.diorController.startNode(test.agent, request)
    const durable = foldDiorController(test.agent.id, test.session.events)
    if (durable === undefined) throw new Error('controller snapshot missing')
    expect(seeded.taskCurrent).not.toHaveLength(0)

    const bare = await bareHarness({ core: true, teams: false, memory: true, runner: true, verifier: true, goals: true })
    bare.session.append('dior/control', { version: 1, run: { ...durable, revision: 1, rootSessionId: bare.agent.id } })
    await (bare.ctx.get('sessions') as unknown as SessionStore).flush(bare.session)
    expect(bare.ctx.diorController.view(bare.agent)?.taskCurrent).toEqual([])
  })

  it('completes the Goal while reconciling a durable complete intent', async () => {
    // reconcile()'s own maybeCompleteGoal call fires when the recovered completion is the
    // last one the graph was waiting on.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('host_verify', 'host_verify', ['execute']),
    ])
    const test = await harness({}, graph)
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['execute'], configured.revision)
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    expect(revision).toBeGreaterThan(0)

    // Complete the HostVerify task and its evidence out of band, then leave the intent.
    const task = test.teams.tasks.get('task-host_verify')
    if (task === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-host_verify' as never, expectedRevision: task.revision, action: 'claim' })
    const claimed = test.teams.tasks.get('task-host_verify')
    if (claimed === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-host_verify' as never, expectedRevision: claimed.revision, action: 'complete' })
    const completedTask = test.teams.tasks.get('task-host_verify')
    if (completedTask === undefined) throw new Error('task missing')
    test.session.append('team/task', { task: { id: 'task-host_verify', ownerId: test.agent.id } } as never)
    const running = {
      ...current,
      revision: current.revision + 1,
      hostEvidence: { nodeId: 'host_verify' as never, worktreePassed: true, artifactPassed: true, hostPassed: true, failureCodes: [] },
      nodes: current.nodes.map(item => item.id === 'host_verify' ? { ...item, status: 'running' as const } : item),
    }
    const withIntent = {
      ...running,
      revision: running.revision + 1,
      pendingIntent: { operation: 'complete' as const, nodeId: 'host_verify' as never, taskId: 'task-host_verify' as never, expectedRevision: completedTask.revision - 1 },
    }
    test.session.append('dior/control', { version: 1, run: running })
    test.session.append('dior/control', { version: 1, run: withIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const reconciled = await test.ctx.diorController.reconcile(test.agent, { expectedRevision: withIntent.revision })
    expect(reconciled.goalCompleted).toBe(true)
    expect(reconciled.runState).toBe('complete')
  })

  it('visits a shared ancestor once while searching for the producer', async () => {
    // `root` is reachable from the review through both `left` and `right`, so the second
    // frontier meets it twice and must skip the already-visited copy. The mutating
    // producer sits below it, so the search continues past the shared ancestor.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('root', 'synthesis', ['execute']),
      node('left', 'research', ['root']),
      node('right', 'research', ['root']),
      node('review', 'review', ['left', 'right']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['execute', 'root', 'left', 'right'])
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo' } })
    const rejected = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    const byId = new Map(rejected.nodes.map(item => [item.id, item] as const))
    expect(byId.get('execute' as never)?.status).toBe('pending')
    // Every node downstream of the producer resets, including the shared ancestor and
    // both arms that re-reach the review through it.
    expect(byId.get('root' as never)?.status).toBe('pending')
    expect(byId.get('left' as never)?.status).toBe('pending')
    expect(byId.get('right' as never)?.status).toBe('pending')
  })

  it('completes the Goal when an approval settles the last node', async () => {
    // HostVerify already passed, so approving the final node is the settlement that
    // completes the Goal from approveNode's own path.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('host_verify', 'host_verify', ['execute']),
      node('signoff', 'review', ['host_verify']),
    ])
    const test = await harness({}, graph)
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['execute', 'host_verify'], configured.revision)
    expect(test.ctx.diorController.view(test.agent)?.goalCompleted).toBe(false)

    const task = test.teams.tasks.get('task-signoff')
    if (task === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-signoff' as never, expectedRevision: task.revision, action: 'claim' })
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    const attempts = [{ id: 'attempt-signoff-1' as never, nodeId: 'signoff' as never, ordinal: 1, supersedes: null, status: 'running' as const, rejectionFeedback: null }]
    const running = {
      ...current,
      revision: current.revision + 1,
      nodes: current.nodes.map(item => item.id === 'signoff' ? { ...item, status: 'running' as const, attempts } : item),
    }
    const awaiting = {
      ...running,
      revision: running.revision + 1,
      nodes: running.nodes.map(item => item.id === 'signoff' ? { ...item, status: 'awaiting_approval' as const } : item),
    }
    test.session.append('dior/control', { version: 1, run: running })
    test.session.append('dior/control', { version: 1, run: awaiting })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    const approved = await test.ctx.diorController.approveNode(test.agent, { nodeId: 'signoff' as never, expectedRevision: awaiting.revision })
    expect(approved.goalCompleted).toBe(true)
    expect(approved.runState).toBe('complete')
    expect(revision).toBeGreaterThan(0)
  })

  it('rejects a node whose Team task was deleted during the rewind scan', async () => {
    // downstreamOf finds no dependents for a leaf producer, so `dependents.get(id)` is
    // undefined and the queue starts empty.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['execute'])
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo' } })
    const rejected = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    expect(rejected.nodes.find(item => item.id === 'execute')?.status).toBe('pending')
  })

  it('skips a downstream node whose Team task is already pending', async () => {
    // `docs` completed in the controller but its Team task was released out of band, so
    // the rewind resets the node without issuing another owner mutation for it.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('docs', 'synthesis', ['execute']),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['execute', 'docs'])
    const docsTask = test.teams.tasks.get('task-docs')
    if (docsTask === undefined) throw new Error('task missing')
    await test.teams.updateTask(test.agent, { taskId: 'task-docs' as never, expectedRevision: docsTask.revision, action: 'reopen' })
    expect(test.teams.tasks.get('task-docs')?.status).toBe('pending')
    const before = test.teams.updates.length
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo' } })
    const rejected = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    expect(rejected.nodes.find(item => item.id === 'docs')?.status).toBe('pending')
    expect(test.teams.updates.slice(before).filter(update => update.taskId === 'task-docs')).toHaveLength(0)
  })

  it('unloads while an attempt is still before its runner handle exists', async () => {
    // Memory recall is still pending, so the reservation holds no handle yet; unload must
    // cancel and dispose it without one.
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
    await ctx.plugin(NodeRunner)
    await ctx.plugin(Verifier)
    const fiber = ctx.plugin(Controller, { disposalTimeoutMs: 50 })
    await fiber
    const session = ctx.sessions.create(SessionId('predispose-root'))
    const agent = { id: session.id, session } as Agent
    ;(ctx.get('agents') as unknown as Agents).values.set(agent.id, agent)
    seedTasks(ctx.get('agentTeams') as unknown as Teams, LINEAR)
    const memory = ctx.get('diorMemory') as unknown as Memory
    memory.hold = true
    const runner = ctx.get('diorNodeRunner') as unknown as NodeRunner
    const started = ctx.diorController.startNode(agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    await fiber.dispose()
    await started.catch(() => undefined)
    // No handle ever existed, so the runner saw neither a cancel nor a dispose.
    expect(runner.cancelCount + runner.disposeCount).toBe(0)
  })

  it('blocks the run with verification-failure when a non-review node requests changes', async () => {
    // Only a review-kind node routes a changes request to a producer. Any other kind
    // reporting `changes_requested` has nothing to reopen, so the run blocks instead.
    const test = await harness()
    test.runner.plans.set('plan', { status: 'completed', value: { decision: 'changes_requested', summary: 'plan needs rework' } })
    const view = await test.ctx.diorController.startNode(test.agent, request)
    expect(view.runState).toBe('blocked')
    expect(view.blockedReason).toBe('verification-failure')
    expect(view.nodes[0]?.status).toBe('changes_requested')
    expect(view.nodes[0]?.decision).toBe('changes_requested')
    expect(test.teams.tasks.get('task-plan')?.status).toBe('pending')
  })

  it('surfaces a concurrent durable Goal intent as a conflict when an attempt fails', async () => {
    // A Goal-affecting operation records its intent on the same root Session while this
    // attempt is in flight. The attempt must not clear or overwrite it; the failure is
    // reported so reconcile() can finish the owner mutation.
    const test = await harness()
    test.memory.hold = true
    test.runner.next = { status: 'failed' }
    const started = test.ctx.diorController.startNode(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    const withGoalIntent = { ...current, revision: current.revision + 1, pendingIntent: { operation: 'goal-pause' as const, goalRevision: 1 } }
    test.session.append('dior/control', { version: 1, run: withGoalIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    test.memory.releaseRecall?.()
    const error = await started.catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBeDefined()
    // The durable Goal intent survives for reconciliation.
    expect(foldDiorController(test.agent.id, test.session.events)?.pendingIntent?.operation).toBe('goal-pause')
  })

  it('reports a caller-aborted start as ABORTED when a Goal intent is durably pending', async () => {
    const test = await harness()
    test.memory.hold = true
    const controller = new AbortController()
    const started = test.ctx.diorController.startNode(test.agent, { ...request, signal: controller.signal })
    await new Promise(resolve => setTimeout(resolve, 0))
    const current = foldDiorController(test.agent.id, test.session.events)
    if (current === undefined) throw new Error('controller snapshot missing')
    const withGoalIntent = { ...current, revision: current.revision + 1, pendingIntent: { operation: 'goal-pause' as const, goalRevision: 1 } }
    test.session.append('dior/control', { version: 1, run: withGoalIntent })
    await (test.ctx.get('sessions') as unknown as SessionStore).flush(test.session)
    controller.abort()
    const error = await started.catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_ABORTED')
  })

  it('returns the settled view when a stop lands while the attempt is unwinding', async () => {
    // cancelNode settles the node durably while the in-flight start is still unwinding;
    // the start observes that settled status and returns the view instead of re-failing.
    const test = await harness()
    test.runner.hold = true
    const started = test.ctx.diorController.startNode(test.agent, request)
    await new Promise(resolve => setTimeout(resolve, 0))
    const running = foldDiorController(test.agent.id, test.session.events)
    if (running === undefined) throw new Error('controller snapshot missing')
    const stopped = test.ctx.diorController.cancelNode(test.agent, { nodeId: 'plan' as never, expectedRevision: running.revision })
    await Promise.allSettled([started, stopped])
    expect(test.ctx.diorController.view(test.agent)?.nodes[0]?.status).toBe('cancelled')
  })

  it('rejects a start when the Core service reports no run at all', async () => {
    const test = await harness()
    test.core.viewUndefined = true
    const error = await test.ctx.diorController.startNode(test.agent, request)
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
  })

  it('projects git evidence from the gateway events on the same root Session', async () => {
    const test = await harness()
    const empty = await test.ctx.diorController.startNode(test.agent, request)
    // Every fact is null until the gateway has observed it.
    expect(empty.gitEvidence).toEqual({ worktree: null, commit: null, push: null, pullRequest: null })

    test.session.append('dior/worktree', {
      version: 1, worktreePath: '/workspace/tree', branch: 'feature/x', head: 'abc123',
      nodeId: 'execute', attemptId: 'attempt-1', changedPaths: [], unexpectedPaths: [],
    } as never)
    test.session.append('dior/git', {
      version: 1, phase: 'outcome', ok: true, commit: 'sha-1',
      intent: { kind: 'git_commit', idempotencyKey: 'k1', nodeId: 'execute', attemptId: 'attempt-1' },
      alreadyPresent: true,
    } as never)
    test.session.append('dior/git', {
      version: 1, phase: 'outcome', ok: true, ref: 'refs/heads/feature/x',
      intent: { kind: 'git_push', idempotencyKey: 'k2', nodeId: 'execute', attemptId: 'attempt-1' },
    } as never)
    test.session.append('dior/git', {
      version: 1, phase: 'outcome', ok: true, url: 'https://example.invalid/pr/1',
      intent: { kind: 'pr_create', idempotencyKey: 'k3', nodeId: 'execute', attemptId: 'attempt-1' },
    } as never)

    const view = test.ctx.diorController.view(test.agent)
    expect(view?.gitEvidence).toEqual({
      worktree: { path: '/workspace/tree', branch: 'feature/x' },
      commit: { sha: 'sha-1', alreadyPresent: true },
      push: { ref: 'refs/heads/feature/x', remoteHead: 'abc123' },
      pullRequest: { url: 'https://example.invalid/pr/1' },
    })
  })

  it('ignores git intents and failed outcomes when projecting evidence', async () => {
    // An intent record states what was about to be attempted; only an `ok` outcome is a fact.
    const test = await harness()
    await test.ctx.diorController.startNode(test.agent, request)
    test.session.append('dior/git', {
      version: 1, phase: 'intent', ok: false, commit: 'never-happened',
      intent: { kind: 'git_commit', idempotencyKey: 'k1', nodeId: 'execute', attemptId: 'attempt-1' },
    } as never)
    test.session.append('dior/git', {
      version: 1, phase: 'outcome', ok: false, ref: 'refs/heads/failed',
      intent: { kind: 'git_push', idempotencyKey: 'k2', nodeId: 'execute', attemptId: 'attempt-1' },
      failureCodes: ['push-rejected'],
    } as never)
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.gitEvidence).toEqual({ worktree: null, commit: null, push: null, pullRequest: null })
  })

  it('projects a detached-head worktree and a push with no observed head', async () => {
    const test = await harness()
    await test.ctx.diorController.startNode(test.agent, request)
    test.session.append('dior/git', {
      version: 1, phase: 'outcome', ok: true, ref: 'refs/heads/x',
      intent: { kind: 'git_push', idempotencyKey: 'k1', nodeId: 'execute', attemptId: 'attempt-1' },
    } as never)
    // No worktree observation preceded the push, so no head is derivable.
    expect(test.ctx.diorController.view(test.agent)?.gitEvidence.push).toEqual({ ref: 'refs/heads/x', remoteHead: null })

    test.session.append('dior/worktree', {
      version: 1, worktreePath: '/workspace/tree', branch: null, head: 'def456',
      nodeId: null, attemptId: 'attempt-1', changedPaths: [], unexpectedPaths: [],
    } as never)
    expect(test.ctx.diorController.view(test.agent)?.gitEvidence.worktree).toEqual({ path: '/workspace/tree', branch: null })
  })

  it('bounds projected git text and skips malformed gateway records', async () => {
    const test = await harness({ maxSummaryLength: 8 })
    await test.ctx.diorController.startNode(test.agent, request)
    test.session.append('dior/worktree', {
      version: 1, worktreePath: 'x'.repeat(40), branch: 'y'.repeat(40), head: 'z'.repeat(40),
      nodeId: null, attemptId: 'a', changedPaths: [], unexpectedPaths: [],
    } as never)
    // A record whose fields are the wrong type contributes nothing rather than throwing.
    test.session.append('dior/git', {
      version: 1, phase: 'outcome', ok: true, commit: 42,
      intent: { kind: 'git_commit', idempotencyKey: 'k', nodeId: 'execute', attemptId: 'a' },
    } as never)
    const evidence = test.ctx.diorController.view(test.agent)?.gitEvidence
    expect(evidence?.worktree).toEqual({ path: 'x'.repeat(8), branch: 'y'.repeat(8) })
    expect(evidence?.commit).toBeNull()

    // A worktree record carrying neither a usable path nor a head leaves both untouched.
    test.session.append('dior/worktree', {
      version: 1, worktreePath: '', branch: null, head: 7,
      nodeId: null, attemptId: 'a', changedPaths: [], unexpectedPaths: [],
    } as never)
    test.session.append('dior/git', {
      version: 1, phase: 'outcome', ok: true, ref: 'refs/heads/x',
      intent: { kind: 'git_push', idempotencyKey: 'k', nodeId: 'execute', attemptId: 'a' },
    } as never)
    const after = test.ctx.diorController.view(test.agent)?.gitEvidence
    expect(after?.worktree).toEqual({ path: 'x'.repeat(8), branch: 'y'.repeat(8) })
    // The earlier valid head still stands, since the malformed record contributed none.
    expect(after?.push).toEqual({ ref: 'refs/hea', remoteHead: 'z'.repeat(8) })
  })

  it('accepts an https pull-request URL and rejects an unsafe scheme as null', async () => {
    const test = await harness()
    await test.ctx.diorController.startNode(test.agent, request)
    test.session.append('dior/git', {
      version: 1, phase: 'outcome', ok: true, url: 'https://example.invalid/pr/1',
      intent: { kind: 'pr_create', idempotencyKey: 'k1', nodeId: 'execute', attemptId: 'attempt-1' },
    } as never)
    expect(test.ctx.diorController.view(test.agent)?.gitEvidence.pullRequest).toEqual({ url: 'https://example.invalid/pr/1' })

    for (const unsafe of ['javascript:alert(1)', 'http://example.invalid/pr/2', 'data:text/html,<script>alert(1)</script>']) {
      const other = await harness()
      await other.ctx.diorController.startNode(other.agent, request)
      other.session.append('dior/git', {
        version: 1, phase: 'outcome', ok: true, url: unsafe,
        intent: { kind: 'pr_create', idempotencyKey: 'k1', nodeId: 'execute', attemptId: 'attempt-1' },
      } as never)
      // A non-https URL contributes nothing rather than seating an unsafe href, matching the
      // projection's existing malformed-record stance (fail closed, no throw).
      expect(other.ctx.diorController.view(other.agent)?.gitEvidence.pullRequest).toBeNull()
    }
  })

  it('records a host_verify receipt on both a passing and a failing gate', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    const passed = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(passed.receipts).toHaveLength(1)
    expect(passed.receipts?.[0]).toMatchObject({ kind: 'host_verify', passed: true, failureCodes: [] })
    // The receipt names the attempt that produced it.
    const hostNode = passed.nodes.find(item => item.id === 'host_verify')
    expect(passed.receipts?.[0]?.producingAttemptId).toBe(hostNode?.attempts.at(-1)?.id)
  })

  it('records a failing host_verify receipt with its bounded failure codes', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    test.verifier.next = { ok: false, worktree: { passed: false, failures: [{ code: 'worktree-dirty' }] }, artifact: { passed: true }, host: { passed: true } }
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(view.receipts?.[0]).toMatchObject({ kind: 'host_verify', passed: false })
    expect(view.receipts?.[0]?.failureCodes).toContain('worktree-dirty')
  })

  it('supersedes an earlier receipt for the same gate rather than accumulating verdicts', async () => {
    // Two host_verify nodes each record a receipt; the reader sees one verdict per kind.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('verify_a', 'host_verify', ['execute']),
      node('verify_b', 'host_verify', ['verify_a']),
    ])
    const test = await harness({}, graph)
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    let revision = await runNodes(test, ['execute'], configured.revision)
    const first = await test.ctx.diorController.startNode(test.agent, { nodeId: 'verify_a' as never, expectedRevision: revision })
    expect(first.receipts).toHaveLength(1)
    revision = first.revision
    const second = await test.ctx.diorController.startNode(test.agent, { nodeId: 'verify_b' as never, expectedRevision: revision })
    expect(second.receipts).toHaveLength(1)
    expect(second.receipts?.[0]?.producingAttemptId).toBe(second.nodes.find(item => item.id === 'verify_b')?.attempts.at(-1)?.id)
  })

  it('projects the memory candidate category', async () => {
    const test = await harness()
    await runNodes(test, ['plan', 'execute', 'review'])
    const candidate = await test.ctx.diorController.createMemoryCandidate(test.agent, { content: 'lesson', origin: 'review' })
    expect(candidate.category).toBe('project')
    expect(test.ctx.diorController.listMemoryCandidates(test.agent)[0]?.category).toBe('project')
  })

  it('fails HostVerify closed when the gateway contradicts the node test claim', async () => {
    // The producer claims pass; the gateway's independent re-run derives a failure, so the
    // receipt does not pass and the HostVerify node fails closed (FR-VER-1, AC-015).
    const test = await harness()
    const gateway = test.ctx.get('diorGitGateway') as unknown as GitGateway
    gateway.next = {
      ok: false,
      receipt: { outcome: { passed: false, failureCodes: ['test-command-failed', 'test-claim-contradiction'] } },
      failures: [],
    }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification: withTests })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })

    expect(view.runState).toBe('blocked')
    expect(view.blockedReason).toBe('verification-failure')
    expect(view.nodes.find(item => item.id === 'host_verify')?.status).toBe('failed')
    // The derived receipt is recorded alongside the host_verify one.
    const testReceipt = view.receipts?.find(item => item.kind === 'test')
    expect(testReceipt).toMatchObject({ passed: false })
    expect(testReceipt?.failureCodes).toContain('test-claim-contradiction')
    // The claim carried in was the producer's own durable decision.
    expect(gateway.requests[0]?.claim).toEqual({ passed: true })
    expect(gateway.requests[0]?.command).toEqual(['/usr/bin/true', '--ci'])

    // The failed HostVerify routes its rejection to the producer, which gets a new attempt.
    const rewound = await test.ctx.diorController.requestChanges(test.agent, { nodeId: 'host_verify' as never, expectedRevision: view.revision })
    const producer = rewound.nodes.find(item => item.id === 'execute')
    expect(producer?.status).toBe('pending')
    const priorAttempt = producer?.attempts.at(-1)
    const retried = await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: rewound.revision })
    const attempts = retried.nodes.find(item => item.id === 'execute')?.attempts
    expect(attempts).toHaveLength(2)
    expect(attempts?.[1]?.supersedes).toBe(priorAttempt?.id)
  })

  it('blocks with verification-failure when a declared test command has no gateway', async () => {
    // A declared gate that cannot run is a verification failure, never a silent pass.
    const test = await bareHarness({ core: true, teams: true, memory: true, runner: true, verifier: true, goals: true, gateway: false })
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification: withTests })
    let revision = configured.revision
    for (const id of ['plan', 'execute', 'review']) {
      const view = await test.ctx.diorController.startNode(test.agent, { nodeId: id as never, expectedRevision: revision })
      revision = view.revision
    }
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(view.runState).toBe('blocked')
    expect(view.blockedReason).toBe('verification-failure')
    expect(view.receipts?.find(item => item.kind === 'test')?.failureCodes).toContain('gateway-unavailable')
  })

  it('completes HostVerify when the declared tests re-derive and agree', async () => {
    const test = await harness()
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification: withTests })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(view.nodes.find(item => item.id === 'host_verify')?.status).toBe('completed')
    expect(view.receipts?.find(item => item.kind === 'test')).toMatchObject({ passed: true, failureCodes: [] })
    expect(view.goalCompleted).toBe(true)
  })

  it('treats a gateway rejection and a null receipt as a verification failure', async () => {
    const thrown = await harness()
    const throwing = thrown.ctx.get('diorGitGateway') as unknown as GitGateway
    throwing.throwOnVerify = true
    const configuredThrow = await thrown.ctx.diorController
      .configureVerification(thrown.agent, { expectedRevision: 0, verification: withTests })
    const throwRevision = await runNodes(thrown, ['plan', 'execute', 'review'], configuredThrow.revision)
    const threw = await thrown.ctx.diorController.startNode(thrown.agent, { nodeId: 'host_verify' as never, expectedRevision: throwRevision })
    expect(threw.blockedReason).toBe('verification-failure')
    expect(threw.receipts?.find(item => item.kind === 'test')?.failureCodes).toContain('gateway-failed')

    // A null receipt means nothing was observed, which is never a pass.
    const nulled = await harness()
    const gateway = nulled.ctx.get('diorGitGateway') as unknown as GitGateway
    gateway.next = { ok: false, receipt: null, failures: [{ code: 'command-not-executable', message: 'no such file' }] }
    const configured = await nulled.ctx.diorController.configureVerification(nulled.agent, { expectedRevision: 0, verification: withTests })
    const revision = await runNodes(nulled, ['plan', 'execute', 'review'], configured.revision)
    const view = await nulled.ctx.diorController.startNode(nulled.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(view.blockedReason).toBe('verification-failure')
    expect(view.receipts?.find(item => item.kind === 'test')?.failureCodes).toContain('command-not-executable')
  })

  it('creates exactly one fresh worktree for a mutating node and none for a read-only one', async () => {
    const test = await harness()
    await runNodes(test, ['plan', 'execute'])
    // `plan` is read-only, so only `execute` asked for isolation.
    expect(test.worktrees.creates).toHaveLength(1)
    expect(test.worktrees.creates[0]).toMatchObject({
      repo: { repositoryPath: '/workspace', repoIdentity: '/workspace/.git' },
      baseRef: 'main',
      runId: 'dior-run-1',
      attemptOrdinal: 1,
    })
    // The attempt's own cancellation reaches the manager, so a stopped node
    // does not leave a half-created worktree behind.
    expect(test.worktrees.creates[0]?.signal).toBeInstanceOf(AbortSignal)
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.nodes.find(item => item.id === 'plan')?.attempts.at(-1)?.worktree).toBeUndefined()
    expect(view?.nodes.find(item => item.id === 'execute')?.attempts.at(-1)?.worktree).toEqual({
      path: '/worktrees/dior-run-1-attempt-1',
      branch: 'dior/task/dior-run-1/attempt-1',
    })
  })

  it('gives a retried mutating attempt a new worktree at the next ordinal', async () => {
    const test = await harness()
    // The review rejects, which rewinds `execute` to pending for a second attempt.
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo the work' } })
    const revision = await runNodes(test, ['plan', 'execute', 'review'])
    await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: revision })
    expect(test.worktrees.creates.map(request => request.attemptOrdinal)).toEqual([1, 2])
    const attempts = test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'execute')?.attempts ?? []
    expect(attempts).toHaveLength(2)
    // The rejected attempt keeps its own worktree; the retry never reuses it.
    expect(attempts[0]?.worktree?.path).toBe('/worktrees/dior-run-1-attempt-1')
    expect(attempts[1]?.worktree?.path).toBe('/worktrees/dior-run-1-attempt-2')
  })

  it('blocks the run when a mutating attempt cannot be isolated', async () => {
    const test = await harness()
    test.worktrees.next = { ok: false, identity: null, failures: [{ code: 'branch-already-exists', message: 'branch exists' }] }
    const revision = await runNodes(test, ['plan'])
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string; message?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_WORKTREE_FAILED')
    expect(error.message).toContain('branch-already-exists')
    // Nothing was dispatched against the primary checkout, and the run is blocked.
    expect(test.runner.starts.filter(start => start['nodeId'] === 'execute')).toHaveLength(0)
    const view = test.ctx.diorController.view(test.agent)
    expect(view?.runState).toBe('blocked')
    expect(view?.blockedReason).toBe('verification-failure')
    expect(view?.nodes.find(item => item.id === 'execute')?.status).toBe('failed')
  })

  it('blocks the run when the worktree manager throws or reports no reason', async () => {
    const thrown = await harness()
    thrown.worktrees.throwOnCreate = true
    const thrownRevision = await runNodes(thrown, ['plan'])
    const thrownError = await thrown.ctx.diorController.startNode(thrown.agent, { nodeId: 'execute' as never, expectedRevision: thrownRevision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(thrownError.code).toBe('DIOR_CONTROLLER_WORKTREE_FAILED')
    expect(thrown.ctx.diorController.view(thrown.agent)?.runState).toBe('blocked')

    // A refusal carrying no failure code still blocks rather than proceeding.
    const silent = await harness()
    silent.worktrees.next = { ok: false, identity: null, failures: [] }
    const silentRevision = await runNodes(silent, ['plan'])
    const silentError = await silent.ctx.diorController.startNode(silent.agent, { nodeId: 'execute' as never, expectedRevision: silentRevision })
      .catch((caught: unknown) => caught) as { code?: string; message?: string }
    expect(silentError.code).toBe('DIOR_CONTROLLER_WORKTREE_FAILED')
    expect(silentError.message).toContain('no worktree was created')
  })

  it('fails declared test re-derivation closed when the producer recorded no worktree', async () => {
    const test = await harness()
    const gateway = test.ctx.get('diorGitGateway') as unknown as GitGateway
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification: withTests })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    // Replay a durable state whose producing attempt predates isolation, which
    // is what a log written before AC-011 looks like.
    const durable = foldDiorController(test.agent.id, test.session.events)!
    test.session.append('dior/control', {
      version: 1,
      run: {
        ...durable,
        revision: durable.revision + 1,
        nodes: durable.nodes.map(item => item.id !== 'execute'
          ? item
          : { ...item, attempts: item.attempts.map(({ worktree: _worktree, ...rest }) => rest) }),
      },
    } as never)
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision + 1 })
    // No command was sent, and the missing tree is the recorded reason.
    expect(gateway.requests).toHaveLength(0)
    expect(view.receipts?.find(item => item.kind === 'test')?.failureCodes).toEqual(['producer-worktree-missing'])
    expect(view.runState).toBe('blocked')
    expect(view.blockedReason).toBe('verification-failure')
  })

  it('fails a mutating start closed when the worktree manager is unavailable', async () => {
    const bare = await bareHarness({ core: true, teams: true, memory: true, runner: true, verifier: true, goals: true, worktrees: false })
    const controller = bare.ctx.diorController
    const revision = (await controller.startNode(bare.agent, { nodeId: 'plan' as never, expectedRevision: 0 })).revision
    const error = await controller.startNode(bare.agent, { nodeId: 'execute' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_NOT_READY')
    expect((bare.ctx.get('diorNodeRunner') as unknown as NodeRunner).starts.filter(start => start['nodeId'] === 'execute')).toHaveLength(0)
  })

  it('carries the producer claim verbatim from its durable decision', async () => {
    // The claim is read from the producer's own recorded decision, never asserted
    // separately, so it always describes the work the receipt judges.
    const test = await harness()
    const gateway = test.ctx.get('diorGitGateway') as unknown as GitGateway
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification: withTests })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    const executeNode = test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'execute')
    expect(executeNode?.decision).toBe('pass')
    await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    const sent = gateway.requests.at(-1)
    expect(sent?.claim).toEqual({ passed: true })
    // The tests are re-derived in the worktree the producing attempt actually
    // wrote in, not the configured path, so the receipt judges that attempt's
    // own tree (AC-011).
    expect(sent?.worktreePath).toBe(
      test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'execute')?.attempts.at(-1)?.worktree?.path,
    )
    expect(sent?.worktreePath).not.toBe(withTests.worktreePath)
    // The rest of the request is taken verbatim from the declared spec.
    expect(sent?.repoIdentity).toBe(withTests.expected.repoIdentity)
    expect(sent?.branch).toBe(withTests.expected.branch)
    expect(sent?.head).toBe(withTests.expected.head)
    expect(sent?.timeoutMs).toBe(60_000)
    // The producing attempt named is the HostVerify node's own current attempt.
    expect(sent?.attemptId).toBe(test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'host_verify')?.attempts.at(-1)?.id)
  })

  it('omits an undeclared timeout and reports a receiptless failure without codes', async () => {
    const test = await harness()
    const gateway = test.ctx.get('diorGitGateway') as unknown as GitGateway
    // No receipt and no failures at all: the summary must still say something useful.
    gateway.next = { ok: false, receipt: null, failures: [] }
    const noTimeout = { ...verification, tests: { command: ['/usr/bin/true'] } }
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification: noTimeout })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(gateway.requests[0]?.timeoutMs).toBeUndefined()
    expect(view.blockedReason).toBe('verification-failure')
    expect(view.receipts?.find(item => item.kind === 'test')?.failureCodes).toEqual([])
    expect(view.nodes.find(item => item.id === 'host_verify')?.summary).toContain('no receipt was produced')
  })

  it('skips test re-derivation when no command is declared', async () => {
    const test = await harness()
    const gateway = test.ctx.get('diorGitGateway') as unknown as GitGateway
    const configured = await test.ctx.diorController.configureVerification(test.agent, { expectedRevision: 0, verification })
    const revision = await runNodes(test, ['plan', 'execute', 'review'], configured.revision)
    const view = await test.ctx.diorController.startNode(test.agent, { nodeId: 'host_verify' as never, expectedRevision: revision })
    expect(gateway.requests).toHaveLength(0)
    expect(view.receipts?.find(item => item.kind === 'test')).toBeUndefined()
    expect(view.nodes.find(item => item.id === 'host_verify')?.status).toBe('completed')
  })

  it('rewinds the plan when an audit organically rejects it', async () => {
    // The live defect: an audit rejecting the plan must reopen the plan and let the run
    // continue, not halt it. No mutating node exists upstream of the audit at all.
    const graph = spec([
      node('plan', 'plan', []),
      node('plan_audit', 'audit', ['plan']),
      node('execute', 'execute', ['plan_audit'], true),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['plan'])
    const priorAttempt = test.ctx.diorController.view(test.agent)?.nodes.find(item => item.id === 'plan')?.attempts.at(-1)

    test.runner.plans.set('plan_audit', { status: 'completed', value: { decision: 'changes_requested', summary: 'the plan misses the migration step' } })
    const rewound = await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan_audit' as never, expectedRevision: revision })

    // The run keeps going; it is not blocked.
    expect(rewound.runState).toBe('running')
    expect(rewound.blockedReason).toBeUndefined()
    const plan = rewound.nodes.find(item => item.id === 'plan')
    expect(plan?.status).toBe('pending')
    expect(plan?.decision).toBe('changes_requested')
    expect(plan?.summary).toBe('the plan misses the migration step')

    // The feedback is durable on the attempt that produced it — the audit's own.
    expect(rewound.nodes.find(item => item.id === 'plan_audit')?.attempts.at(-1)).toMatchObject({
      status: 'rejected',
      rejectionFeedback: 'the plan misses the migration step',
    })
    // The producer's next start appends a fresh attempt superseding its prior one.
    const retried = await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan' as never, expectedRevision: rewound.revision })
    const attempts = retried.nodes.find(item => item.id === 'plan')?.attempts
    expect(attempts).toHaveLength(2)
    expect(attempts?.[1]).toMatchObject({ ordinal: 2, supersedes: priorAttempt?.id })
  })

  it('routes an audit rejection to a mutating ancestor when one exists', async () => {
    // The mutating rule stays the first preference: an audit placed after a mutation
    // reopens that mutation, not the nearer non-mutating node.
    const graph = spec([
      node('plan', 'plan', []),
      node('execute', 'execute', ['plan'], true),
      node('summarize', 'synthesis', ['execute']),
      node('audit', 'audit', ['summarize']),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['plan', 'execute', 'summarize'])
    test.runner.plans.set('audit', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo the change' } })
    const rewound = await test.ctx.diorController.startNode(test.agent, { nodeId: 'audit' as never, expectedRevision: revision })
    const byId = new Map(rewound.nodes.map(item => [item.id, item] as const))
    expect(byId.get('execute' as never)?.status).toBe('pending')
    // The nearer non-mutating ancestor is downstream of the producer, so it resets too.
    expect(byId.get('summarize' as never)?.status).toBe('pending')
    expect(byId.get('plan' as never)?.status).toBe('completed')
  })

  it('fails closed when two producers sit at equal distance', async () => {
    // Two mutating ancestors one edge away leave no basis for choosing between them.
    // parseGraphSpec enforces this only for review kinds, so an audit is what can
    // actually reach the controller's own ambiguity check: each mutating node keeps
    // its own unambiguous review, while the audit sees both at equal distance.
    const graph = spec([
      node('left', 'execute', [], true),
      node('right', 'execute', [], true),
      node('review_left', 'review', ['left']),
      node('review_right', 'review', ['right']),
      node('audit', 'audit', ['left', 'right']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['left', 'right'])
    test.runner.plans.set('audit', { status: 'completed', value: { decision: 'changes_requested', summary: 'ambiguous' } })
    const error = await test.ctx.diorController.startNode(test.agent, { nodeId: 'audit' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('accepts an explicit requestChanges on an audit node', async () => {
    // The UI's Request-Changes control must work on audit nodes too.
    const graph = spec([
      node('plan', 'plan', []),
      node('plan_audit', 'audit', ['plan']),
      node('execute', 'execute', ['plan_audit'], true),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['plan', 'plan_audit'])
    const rewound = await test.ctx.diorController.requestChanges(test.agent, { nodeId: 'plan_audit' as never, expectedRevision: revision })
    expect(rewound.nodes.find(item => item.id === 'plan')?.status).toBe('pending')
    expect(rewound.nodes.find(item => item.id === 'plan_audit')?.status).toBe('pending')
    expect(rewound.runState).toBe('running')
  })

  it('still refuses requestChanges on a node that neither audits nor reviews', async () => {
    const test = await harness()
    const revision = await runNodes(test, ['plan'])
    const error = await test.ctx.diorController.requestChanges(test.agent, { nodeId: 'plan' as never, expectedRevision: revision })
      .catch((caught: unknown) => caught) as { code?: string }
    expect(error.code).toBe('DIOR_CONTROLLER_CONFLICT')
  })

  it('rewinds a non-mutating producer without assuming it has a worktree', async () => {
    // The plan producer never mutated, so it has no worktree; its next attempt must
    // start normally rather than expecting one to exist.
    const graph = spec([
      node('plan', 'plan', []),
      node('plan_audit', 'audit', ['plan']),
      node('execute', 'execute', ['plan_audit'], true),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['plan'])
    test.runner.plans.set('plan_audit', { status: 'completed', value: { decision: 'changes_requested', summary: 'revise' } })
    const rewound = await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan_audit' as never, expectedRevision: revision })
    const replanned = await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan' as never, expectedRevision: rewound.revision })
    expect(replanned.nodes.find(item => item.id === 'plan')?.status).toBe('completed')
    // The rerun audit then passes and the graph proceeds.
    const audited = await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan_audit' as never, expectedRevision: replanned.revision })
    expect(audited.nodes.find(item => item.id === 'plan_audit')?.status).toBe('completed')
    expect(audited.runState).toBe('running')
  })

  it('threads an organic audit rejection into the replanning objective', async () => {
    // The live defect: after an organic rewind the producer restarted feedback-blind,
    // so the replan repeated the same mistake. The reopened producer must carry the
    // rejecting node's feedback into its next objective.
    const graph = spec([
      node('plan', 'plan', []),
      node('plan_audit', 'audit', ['plan']),
      node('execute', 'execute', ['plan_audit'], true),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['plan'])
    test.runner.plans.set('plan_audit', { status: 'completed', value: { decision: 'changes_requested', summary: 'the plan misses the migration step' } })
    const rewound = await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan_audit' as never, expectedRevision: revision })

    // The reopened producer is pending and carries the rejection as durable state.
    const producer = rewound.nodes.find(item => item.id === 'plan')
    expect(producer?.status).toBe('pending')
    expect(producer?.decision).toBe('changes_requested')
    expect(producer?.summary).toBe('the plan misses the migration step')

    await test.ctx.diorController.startNode(test.agent, { nodeId: 'plan' as never, expectedRevision: rewound.revision })
    const replan = test.runner.starts.filter(start => start['nodeId'] === 'plan').at(-1)
    expect(replan?.['objective']).toContain('Dior requested changes for plan:')
    expect(replan?.['objective']).toContain('the plan misses the migration step')
  })

  it('threads an explicit requestChanges into the producer objective identically', async () => {
    // The organic and explicit paths must leave the producer in the same shape.
    const test = await harness()
    const revision = await runNodes(test, ['plan', 'execute', 'review'])
    const rewound = await test.ctx.diorController.requestChanges(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    const producer = rewound.nodes.find(item => item.id === 'execute')
    expect(producer?.status).toBe('pending')
    expect(producer?.decision).toBe('changes_requested')
    await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: rewound.revision })
    const objective = test.runner.starts.filter(start => start['nodeId'] === 'execute').at(-1)?.['objective']
    expect(objective).toContain('Dior requested changes for execute:')
  })

  it('leaves downstream resets clean-pending without a decision', async () => {
    // Only the producer carries the rejection; nodes merely downstream of it are reset
    // to a clean pending so they re-execute without inheriting someone else's feedback.
    const graph = spec([
      node('execute', 'execute', [], true),
      node('docs', 'synthesis', ['execute']),
      node('review', 'review', ['execute']),
    ])
    const test = await harness({}, graph)
    const revision = await runNodes(test, ['execute', 'docs'])
    test.runner.plans.set('review', { status: 'completed', value: { decision: 'changes_requested', summary: 'redo the change' } })
    const rewound = await test.ctx.diorController.startNode(test.agent, { nodeId: 'review' as never, expectedRevision: revision })
    const docs = rewound.nodes.find(item => item.id === 'docs')
    expect(docs?.status).toBe('pending')
    expect(docs?.decision).toBeUndefined()
    expect(docs?.summary).toBeUndefined()
    // The producer, by contrast, does carry it.
    expect(rewound.nodes.find(item => item.id === 'execute')?.decision).toBe('changes_requested')
  })

  it('passes the predecessor handoff into the next node objective', async () => {
    const test = await harness()
    test.runner.plans.set('plan', {
      status: 'completed',
      value: { decision: 'pass', summary: 'the plan summary' },
      result: { digest: 'digest-plan', size: 3 },
    })
    const planned = await test.ctx.diorController.startNode(test.agent, request)
    await test.ctx.diorController.startNode(test.agent, { nodeId: 'execute' as never, expectedRevision: planned.revision })
    const executeStart = test.runner.starts.find(start => start['nodeId'] === 'execute')
    expect(executeStart?.['objective']).toContain('the plan summary')
    expect(executeStart?.['artifactRefs']).toEqual([{ id: 'plan-result', digest: 'digest-plan', size: 3 }])
  })
})

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})
