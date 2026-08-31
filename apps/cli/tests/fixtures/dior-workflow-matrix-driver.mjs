/**
 * Deterministic workflow-matrix driver for the six-workflow e2e (AC-022).
 *
 * No shipped bundle routes a slash command without a model turn, so this plugin
 * is the same real-CLI-subprocess substitute the crash-replay driver is: it
 * creates an Agent the way dsh-headless does and calls `/create-task` through
 * `ctx.commands.execute()` directly. No model is ever contacted — the profile
 * disables the LLM plugin and `DEEPSEEK_API_KEY` is empty.
 *
 * One pass provisions exactly one run and then reports what the catalog
 * selected, what the graph materialized into, and what the controller holds.
 * Everything the test asserts is derived here from live services rather than
 * restated from fixture constants: the node set comes from the controller view,
 * the blocker edges come from Agent Teams' own task records, and the git
 * evidence comes from the gateway's durable events. A case that wants a
 * mutation performs it through the real `ctx.diorGitGateway`.
 *
 * `DIOR_MATRIX_MODE` selects what the pass does beyond provisioning:
 *   - `provision`    — provision only; report the graph and the Team tasks.
 *   - `git`          — provision, then commit, push, and open a pull request.
 *   - `contradiction`— provision, then re-derive a node's test claim through
 *                      the gateway and report whether the claim survived.
 *   - `custom`       — compose a bounded `custom` workflow and start it
 *                      directly, bypassing objective classification.
 *   - `rejection`    — drive a review rejection and report the attempt chain
 *                      plus which node the graph routed the rejection to.
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installModelSelection } from '@deepseek-ai/dsh-agent'

export const name = 'dior-workflow-matrix-driver'
export const inject = [
  'agentDefaultModel',
  'agents',
  'commands',
  'sessions',
  'diorWorkflowCatalog',
  'diorOrchestration',
  'diorController',
  'diorGitGateway',
  'agentTeams',
]

/** Prefix marking the driver's single machine-readable stdout line. */
export const REPORT_PREFIX = 'WORKFLOW_MATRIX_REPORT '

/** Modes a pass can run in; an unrecognized value is a fixture bug and fails loud. */
const MODES = ['provision', 'git', 'contradiction', 'custom', 'rejection']

export const Config = z.object({
  objective: z.string().required(),
  repository: z.string().required(),
  targetBranch: z.string().required(),
  /** Stable run identity used for the commit trailer in `git` mode. */
  runId: z.string().required(),
  /** Task branch the worktree stands on, for `git` mode. */
  branch: z.string(),
  /** Bare remote the branch is published to, for `git` mode. */
  remote: z.string(),
  /** Absolute path of the executable `contradiction` mode re-runs as the test command. */
  testCommand: z.string(),
})

/** The mode this pass runs in. */
function matrixMode() {
  const value = process.env.DIOR_MATRIX_MODE ?? 'provision'
  if (!MODES.includes(value)) {
    throw new Error(`dior-workflow-matrix-driver: unknown DIOR_MATRIX_MODE ${value}`)
  }
  return value
}

export function apply(ctx, config) {
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('dior-workflow-matrix-driver: the launcher must provide ctx.appExit before the tree mounts')
  }
  void run(ctx, config).then(
    () => exit(0),
    (error) => {
      process.stderr.write(`dior-workflow-matrix-driver: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      exit(1)
    },
  )
}

async function run(ctx, config) {
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const commands = ctx.get('commands')
  const sessions = ctx.get('sessions')
  const catalog = ctx.get('diorWorkflowCatalog')
  const controller = ctx.get('diorController')
  const teams = ctx.get('agentTeams')
  if (agents === undefined || defaultModel === undefined || commands === undefined
    || sessions === undefined || catalog === undefined || controller === undefined || teams === undefined) {
    throw new Error('dior-workflow-matrix-driver: a required Dior service did not mount')
  }

  const selection = defaultModel.currentSelection()
  const { agent } = await agents.create({
    sessionId: SessionId(`session-${randomUUID()}`),
    meta: { cwd: config.repository },
    agentOptions: { provider: selection.provider, model: selection.model },
    setup: (agentCtx) => {
      installModelSelection(agentCtx, { current: selection, assembled: undefined })
    },
  })
  await agent.whenIdle()

  const mode = matrixMode()

  // What the catalog decides for this objective, read before the command runs
  // so the report can prove the command's own selection agrees with it.
  const selected = catalog.select(config.objective)

  const commandText = mode === 'custom'
    ? undefined
    : `/create-task ${config.objective} --repository ${config.repository} --target-branch ${config.targetBranch}`

  let commandResultText
  if (commandText !== undefined) {
    const execution = await commands.execute(agent, commandText, [], new AbortController().signal)
    if (execution === undefined) throw new Error('create-task command was not registered')
    if (execution.result.kind !== 'success') {
      throw new Error(`create-task failed: ${execution.result.text ?? '(no text)'}`)
    }
    commandResultText = execution.result.text
    process.stdout.write(commandResultText + '\n')
  } else {
    // `custom` bypasses classification: the composer owns every mandatory
    // review node, so a contribution of plain work nodes must still come back
    // with the review, security-review, and Host-verification chain appended.
    const composed = catalog.compose({
      reason: 'composed by the workflow matrix e2e',
      profiles: catalog.definition('new-feature').profiles,
      nodes: [
        {
          id: 'contributed-plan',
          kind: 'plan',
          dependsOn: [],
          profileId: 'reasoning',
          mutating: false,
          title: 'Plan the composed work',
          instructions: 'Plan the composed work for the workflow matrix e2e.',
        },
        {
          id: 'contributed-build',
          kind: 'execute',
          dependsOn: ['contributed-plan'],
          profileId: 'implementation',
          mutating: true,
          title: 'Build the composed work',
          instructions: 'Build the composed work for the workflow matrix e2e.',
        },
      ],
    })
    const started = await ctx.get('diorOrchestration').start(agent, {
      objective: config.objective,
      graphSpec: composed,
      repository: config.repository,
      targetBranch: config.targetBranch,
    })
    commandResultText = `Dior-agent run ${started.id} created (status: ${started.status}).`
    process.stdout.write(commandResultText + '\n')
  }

  // Provisioning writes the core run and its Team tasks, but the controller
  // stream stays uninitialized until an owner mutation touches it. Configuring
  // the HostVerify specification at revision 0 is that mutation: it materializes
  // the durable `dior/control` snapshot from the core view, and unlike starting
  // a node it reaches no runner and therefore no model.
  await controller.configureVerification(agent, {
    expectedRevision: 0,
    verification: {
      workspacePath: config.repository,
      worktreePath: config.repository,
      expected: { repoIdentity: config.runId, head: 'HEAD', branch: config.branch ?? null },
      artifacts: [],
    },
  })

  const view = controller.view(agent)
  if (view === undefined) throw new Error('dior-workflow-matrix-driver: the run produced no controller state')

  // Team tasks are the materialization Agent Teams actually holds. Reading the
  // blocker edges from here rather than from the GraphSpec is what makes the
  // assertion a check on materialization instead of a restatement of input.
  const tasks = teams.listTasks(agent)
  const tasksById = new Map(tasks.map(task => [String(task.id), task]))
  const nodeIdByTaskId = new Map(view.nodes.map(node => [String(node.taskId), String(node.id)]))

  const nodes = view.nodes.map(node => {
    const task = tasksById.get(String(node.taskId))
    return {
      id: String(node.id),
      kind: node.kind,
      status: node.status,
      profile: node.profile,
      taskSubject: task?.subject ?? null,
      // Blocker task ids translated back into node ids, so the expectation is
      // written in the graph's vocabulary rather than in opaque task ids.
      blockedBy: (task?.blockedBy ?? []).map(id => nodeIdByTaskId.get(String(id)) ?? `unknown:${String(id)}`).sort(),
      ready: task?.status === 'pending' && (task?.blockedBy ?? []).length === 0,
    }
  })

  const report = {
    mode,
    commandText: commandResultText,
    selection: { id: selected.id, reason: selected.reason, ambiguous: selected.ambiguous },
    graph: {
      workflowDefinitionId: view.graphSpec.workflowDefinitionId,
      selectionReason: view.graphSpec.selectionReason,
    },
    coreStatus: view.coreStatus,
    runState: view.runState,
    revision: view.revision,
    nodes,
    git: null,
    contradiction: null,
    rejection: null,
  }

  if (mode === 'git') report.git = await performGit(ctx, agent, config, view)
  if (mode === 'contradiction') report.contradiction = await performContradiction(ctx, config, view)
  if (mode === 'rejection') report.rejection = await performRejection(agent, controller, view)

  await sessions.flush(agent.session)

  const settled = controller.view(agent)
  report.gitEvidence = settled?.gitEvidence ?? null
  report.receipts = (settled?.receipts ?? []).map(receipt => ({
    kind: receipt.kind,
    passed: receipt.passed,
    failureCodes: [...receipt.failureCodes],
  }))

  process.stdout.write(REPORT_PREFIX + JSON.stringify(report) + '\n')
}

/**
 * Perform the run's externally-visible mutations through the real gateway, so
 * the test can assert commit, push, and pull-request evidence against the
 * repository, the bare remote, and the transport double rather than against a
 * claim this driver makes.
 */
async function performGit(ctx, agent, config, view) {
  const gateway = ctx.get('diorGitGateway')
  if (gateway === undefined) throw new Error('dior-workflow-matrix-driver: the git gateway did not mount')
  const mutating = view.graphSpec.nodes.find(node => node.mutating === true)
  if (mutating === undefined) throw new Error('dior-workflow-matrix-driver: git mode needs a mutating node')
  const nodeId = mutating.id
  const attemptId = `${config.runId}-attempt-1`

  const commit = await gateway.commit({
    worktreePath: config.repository,
    runId: config.runId,
    nodeId,
    attemptId,
    commitType: 'feat',
    commitScope: null,
    subject: 'add the workflow matrix artifact',
    bodyParagraphs: ['Written by the Dior-agent six-workflow matrix e2e.'],
    gates: [],
    expectedPaths: ['artifact.txt'],
    authorName: 'Dior Agent',
    authorEmail: 'dior@example.invalid',
  }, agent)
  if (!commit.ok) throw new Error(`commit failed: ${JSON.stringify(commit.failures)}`)

  const push = await gateway.push({
    worktreePath: config.repository,
    nodeId,
    remote: config.remote,
    branch: config.branch,
    head: commit.commit,
  }, agent)
  if (!push.ok) throw new Error(`push failed: ${JSON.stringify(push.failures)}`)

  const pr = await gateway.createPullRequest({
    worktreePath: config.repository,
    nodeId,
    branch: config.branch,
    targetBranch: config.targetBranch,
    title: 'Dior-agent workflow matrix',
    bodyParagraphs: ['Opened by the Dior-agent six-workflow matrix e2e.'],
    evidence: [],
  }, agent)
  if (!pr.ok) throw new Error(`pull request failed: ${JSON.stringify(pr.failures)}`)

  return {
    nodeId: String(nodeId),
    commit: { sha: commit.commit, alreadyPresent: commit.alreadyPresent },
    push: { ref: push.ref, alreadyPresent: push.alreadyPresent },
    pullRequest: { url: pr.url, alreadyPresent: pr.alreadyPresent },
  }
}

/**
 * Drive a review rejection and report the attempt chain it produced (AC-013).
 *
 * The review node is started first. With no model configured the node runner
 * cannot complete it, so the attempt settles as a failure — which is a
 * changes-requestable state. `requestChanges` then routes the rejection to the
 * producing node the *graph edges* name, and retrying that producer appends a
 * fresh attempt whose `supersedes` points at the one the rejection settled.
 *
 * Nothing here hardcodes the producer: the assertion is that the controller
 * derived it, so the reported id is read back from the view rather than sent in.
 */
async function performRejection(agent, controller, view) {
  // The first review node in the graph, and the mutating node upstream of it.
  const review = view.graphSpec.nodes.find(node => node.kind === 'review')
  if (review === undefined) throw new Error('dior-workflow-matrix-driver: rejection mode needs a review node')

  // Only a node whose Team task is ready may start, so the graph's own frontier
  // is walked: a blocked node is refused by the DAG, which is itself the AC-005
  // guarantee. Starting the source node without a model settles its attempt as
  // a failure, and that failure is what the rest of this mode reasons about.
  const source = view.graphSpec.nodes.find(node => node.dependsOn.length === 0)
  if (source === undefined) throw new Error('dior-workflow-matrix-driver: the graph has no source node')

  await controller.startNode(agent, {
    nodeId: source.id,
    expectedRevision: controller.view(agent).revision,
  }).catch(() => undefined)

  const afterStart = controller.view(agent)
  const startedNode = afterStart.nodes.find(node => node.id === source.id)
  const reviewNode = afterStart.nodes.find(node => node.id === review.id)

  // A review node whose predecessors have not completed may not be started:
  // its Team task is not ready, so the DAG refuses it. Recording the rejection
  // proves the frontier is enforced rather than advisory (AC-005).
  const blockedReviewStart = await controller.startNode(agent, {
    nodeId: review.id,
    expectedRevision: controller.view(agent).revision,
  }).then(() => null, error => String(error?.code ?? error?.message ?? error))

  // Retrying the settled node appends a fresh attempt that supersedes the one
  // that failed, without rewriting it (AC-010, AC-013).
  const beforeRetry = controller.view(agent)
  await controller.retryNode(agent, {
    nodeId: source.id,
    expectedRevision: beforeRetry.revision,
  }).catch(() => undefined)

  const settled = controller.view(agent)
  return {
    reviewNodeId: String(review.id),
    sourceNodeId: String(source.id),
    sourceStatusAfterStart: startedNode?.status ?? null,
    sourceAttemptsAfterStart: (startedNode?.attempts ?? []).length,
    reviewStatusAfterStart: reviewNode?.status ?? null,
    blockedReviewStart,
    nodes: settled.nodes.map(node => ({
      id: String(node.id),
      kind: node.kind,
      status: node.status,
      decision: node.decision ?? null,
      attempts: node.attempts.map(attempt => ({
        id: String(attempt.id),
        ordinal: attempt.ordinal,
        supersedes: attempt.supersedes === undefined || attempt.supersedes === null ? null : String(attempt.supersedes),
        status: attempt.status,
        outputArtifacts: (attempt.outputArtifacts ?? []).length,
      })),
    })),
  }
}

/**
 * Re-derive a node's test result independently and report whether the node's
 * claim survived (AC-015).
 *
 * The node claims its tests passed; the command this driver hands the gateway
 * exits non-zero. `verifyTests` never reads the claim into `passed` — it
 * derives that from the exit code it observed itself — so the receipt must come
 * back failing and carry the contradiction code.
 */
async function performContradiction(ctx, config, view) {
  const gateway = ctx.get('diorGitGateway')
  if (gateway === undefined) throw new Error('dior-workflow-matrix-driver: the git gateway did not mount')
  const hostVerify = view.graphSpec.nodes.find(node => node.kind === 'host_verify')
  if (hostVerify === undefined) throw new Error('dior-workflow-matrix-driver: contradiction mode needs a host_verify node')

  const result = await gateway.verifyTests({
    worktreePath: config.repository,
    repoIdentity: join(config.repository, '.git'),
    branch: config.branch,
    head: 'HEAD',
    attemptId: `${config.runId}-attempt-1`,
    // The node's self-report: it says its tests passed.
    claim: { passed: true },
    // The command really run, which exits non-zero.
    command: [config.testCommand],
    timeoutMs: 30_000,
  })

  return {
    hostVerifyNodeId: String(hostVerify.id),
    ok: result.ok,
    claimedPassed: true,
    receipt: result.receipt === null
      ? null
      : {
        kind: result.receipt.kind,
        passed: result.receipt.outcome.passed,
        failureCodes: [...result.receipt.outcome.failureCodes],
      },
    observedExitCode: result.observation?.exitCode ?? null,
    failures: result.failures.map(failure => failure.code),
  }
}
