/**
 * Real cross-model acceptance driver for the Dior-agent graph run (AC-023).
 *
 * Every other Dior e2e is keyless. This one is the single credentialed run:
 * real native Claude and real native Codex execute the graph's model nodes,
 * and the driver's job is only to hold the controller's own control surface —
 * `/create-task`, then `startNode` / `approveNode` / `requestChanges` /
 * `retryNode` / `configureVerification` — while the models do the work.
 *
 * The run is a `new-feature` graph: plan → plan-audit → build (mutating) →
 * build-review → { security-review (conditional), host-verify }. Claude runs
 * the read-only planning node; Codex runs the audit, the mutating build, and
 * the review, so both providers really dispatch and both identities land in
 * the durable attempt chain.
 *
 * AC-023's core is the rejection loop, so the driver does not hope for one. It
 * asks the review node's model to judge the build against the objective's
 * stated acceptance text, which attempt 1 is instructed to leave incomplete;
 * if the model's own review nevertheless passes, the driver injects the
 * rejection through `requestChanges` on the review node that actually ran.
 * Either way a model executed the review, and the producer's attempt 2 carries
 * `supersedes` pointing at attempt 1.
 *
 * The pull request goes through a fixture client speaking `gh`'s argv, never
 * real `gh`: the shipped transport code path runs end to end without touching
 * a forge. Opening a real pull request is a separate, manually-driven run.
 *
 * One JSON summary line prefixed by REPORT_PREFIX carries everything the test
 * asserts, so the assertions read recorded identities rather than prose.
 */

import { execFile as execFileCallback } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'

const execFile = promisify(execFileCallback)

/** Prefix marking the driver's single machine-readable stdout line. */
export const REPORT_PREFIX = 'LIVE_DISPATCH_REPORT '

/** Artifact the mutating build node must produce, and the text it must end at. */
const PROOF_FILE = 'dior-live-proof.txt'
const PROOF_FINAL_TEXT = 'Dior-agent live dispatch proof.\n'

/** Bound on rejection cycles, so a model that never converges fails the run. */
const MAX_REVIEW_CYCLES = 8
const MAX_TRANSIENT_RETRIES = 2

/**
 * Node kinds whose rejection routes back to an upstream producer, mirroring
 * REVIEW_NODE_KINDS in dior-contracts/src/types.ts:22 — the controller accepts
 * requestChanges only for these, so the driver must pick from the same set.
 * `host_verify` is excluded here because it is driven separately below.
 */
const REVIEW_KINDS = ['review', 'security_review']

export const name = 'dior-live-dispatch-driver'
export const inject = [
  'agentDefaultModel',
  'agents',
  'commands',
  'sessions',
  'diorController',
  'diorGitGateway',
  // The controller's own state is created lazily by its first mutation, so the
  // graph a fresh run must walk is read from the orchestration core.
  'diorOrchestration',
]

export const Config = z.object({
  objective: z.string().required(),
  /** Repository the run is provisioned against. */
  repository: z.string().required(),
  /**
   * Directory containing both the repository and the managed worktree root.
   * The Host verifier requires `worktreePath` to resolve inside
   * `workspacePath` (dior-worktree-verifier/src/host.ts:35), and a managed
   * attempt worktree lives under DIOR_WORKTREE_ROOT rather than inside the
   * repository, so the enclosing directory is the only honest workspace.
   */
  workspacePath: z.string().required(),
  /** Branch the run's pull request opens against; `/create-task` requires it. */
  targetBranch: z.string().required(),
  /** Local bare remote the push publishes to. */
  remote: z.string().required(),
  /** Exact absolute Git executable, reused for the driver's own inspections. */
  gitPath: z.string().required(),
  /** Exact absolute Node executable the declared HostVerify test command runs. */
  nodePath: z.string().required(),
  /** Script the declared test command executes to prove the artifact is complete. */
  testScript: z.string().required(),
  /** File the driver writes its full JSON summary to. */
  outputPath: z.string().required(),
})

export function apply(ctx, config) {
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('dior-live-dispatch-driver: the launcher must provide ctx.appExit before the tree mounts')
  }
  void run(ctx, config).then(
    () => exit(0),
    async (error) => {
      // A failed live run is expensive to reproduce, so the durable view it
      // reached is written out before the process leaves.
      const agent = ctx.get('agents')?.list()[0]
      const view = agent === undefined ? undefined : ctx.get('diorController')?.view(agent)
      await writeFile(config.outputPath, JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        nodes: nodeReport(view),
      }, undefined, 2) + '\n').catch(() => undefined)
      process.stderr.write(`dior-live-dispatch-driver: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      exit(1)
    },
  )
}

async function git(gitPath, cwd, ...args) {
  const { stdout } = await execFile(gitPath, args, { cwd })
  return stdout.trim()
}

/** Every node's durable identity and attempt chain, exactly as the test asserts it. */
function nodeReport(view) {
  return view?.nodes.map(node => ({
    id: node.id,
    kind: node.kind,
    status: node.status,
    decision: node.decision ?? null,
    profile: node.profile,
    attempts: node.attempts.map(attempt => ({
      id: String(attempt.id),
      ordinal: attempt.ordinal,
      supersedes: attempt.supersedes === null ? null : String(attempt.supersedes),
      status: attempt.status,
      decision: attempt.decision ?? null,
      leaderRunId: attempt.leaderRunId ?? null,
      workflowRunId: attempt.workflowRunId ?? null,
      worktree: attempt.worktree ?? null,
    })),
  })) ?? []
}

function nodeState(view, id) {
  const node = view.nodes.find(candidate => candidate.id === id)
  if (node === undefined) throw new Error(`dior-live-dispatch-driver: the run has no node ${id}`)
  return node
}

/**
 * Run one node to a settled state, approving it when the graph holds it at an
 * approval gate. The returned view is always the latest, so the caller's next
 * CAS revision comes from the controller rather than from a stale copy.
 */
async function startNode(controller, agent, view, id) {
  const started = Date.now()
  process.stdout.write(`LIVE_NODE_START ${id} revision=${view.revision}\n`)
  let next = await controller.startNode(agent, { nodeId: id, expectedRevision: view.revision })
  const settled = nodeState(next, id)
  process.stdout.write(
    `LIVE_NODE_SETTLED ${id} status=${settled.status} decision=${settled.decision ?? ''}`
    + ` leader=${settled.attempts.at(-1)?.leaderRunId ?? ''} workflow=${settled.attempts.at(-1)?.workflowRunId ?? ''}`
    + ` ms=${Date.now() - started}\n`,
  )
  if (settled.status === 'awaiting_approval') {
    next = await controller.approveNode(agent, { nodeId: id, expectedRevision: next.revision })
    process.stdout.write(`LIVE_NODE_APPROVED ${id} revision=${next.revision}\n`)
  }
  return { view: next, durationMs: Date.now() - started }
}

/** Retry a node the graph rewound, which is what appends the superseding attempt. */
async function retryNode(controller, agent, view, id) {
  const started = Date.now()
  process.stdout.write(`LIVE_NODE_RETRY ${id} revision=${view.revision}\n`)
  let next = await controller.retryNode(agent, { nodeId: id, expectedRevision: view.revision })
  const settled = nodeState(next, id)
  process.stdout.write(`LIVE_NODE_SETTLED ${id} status=${settled.status} decision=${settled.decision ?? ''} ms=${Date.now() - started}\n`)
  if (settled.status === 'awaiting_approval') {
    next = await controller.approveNode(agent, { nodeId: id, expectedRevision: next.revision })
  }
  return { view: next, durationMs: Date.now() - started }
}

/**
 * Settle one node while absorbing transient live-model failures: a real model
 * can return a malformed workflow, which fails the node and blocks the run.
 * The controller's own retryNode path unblocks the run and appends a fresh
 * attempt, so the driver retries through it with the controller's current view
 * before giving up.
 */
async function settleNodeResilient(controller, agent, view, id, mode = 'start') {
  let failures = 0
  let current = view
  for (;;) {
    let settled
    try {
      settled = mode === 'start'
        ? await startNode(controller, agent, current, id)
        : await retryNode(controller, agent, current, id)
    } catch (error) {
      failures += 1
      const fresh = controller.view(agent)
      if (fresh === undefined || failures > MAX_TRANSIENT_RETRIES) throw error
      const message = String(error instanceof Error ? error.message : error)
      process.stdout.write(`LIVE_TRANSIENT_FAILURE ${id} retry=${failures} error=${JSON.stringify(message.slice(0, 300))}\n`)
      current = fresh
      mode = 'retry'
      continue
    }
    // A live model can also settle the node blocked (its generated workflow
    // returns decision 'blocked' when a child fails); that is the same
    // transient class, recovered through the controller's own retry path.
    const node = nodeState(settled.view, id)
    if (node.status !== 'blocked') return settled
    failures += 1
    if (failures > MAX_TRANSIENT_RETRIES) return settled
    process.stdout.write(`LIVE_BLOCKED_RETRY ${id} retry=${failures} summary=${JSON.stringify((node.summary ?? '').slice(0, 300))}\n`)
    current = settled.view
    mode = 'retry'
  }
}

/**
 * Build the HostVerify specification from the worktree as it actually stands,
 * including the declared test command AC-015 has the gateway re-derive.
 */
async function verificationSpec(config, worktreePath) {
  const commonDir = await git(config.gitPath, worktreePath, 'rev-parse', '--git-common-dir')
  const repoIdentity = resolve(worktreePath, commonDir)
  const head = await git(config.gitPath, worktreePath, 'rev-parse', 'HEAD')
  const branch = await git(config.gitPath, worktreePath, 'branch', '--show-current')
  const content = await readFile(resolve(worktreePath, PROOF_FILE))
  const fileStat = await stat(resolve(worktreePath, PROOF_FILE))
  // The artifact manifest pins a digest, so a build that never converged would
  // otherwise be pinned in its incomplete form and pass its own HostVerify.
  if (content.toString() !== PROOF_FINAL_TEXT) {
    throw new Error(`${PROOF_FILE} does not hold the required final text: ${JSON.stringify(content.toString().slice(0, 200))}`)
  }
  return {
    workspacePath: config.workspacePath,
    worktreePath,
    expected: { repoIdentity, head, branch: branch.length === 0 ? null : branch },
    artifacts: [{
      relativePath: PROOF_FILE,
      size: fileStat.size,
      sha256: createHash('sha256').update(content).digest('hex'),
    }],
    tests: { command: [config.nodePath, config.testScript, worktreePath], timeoutMs: 60_000 },
  }
}

async function run(ctx, config) {
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const commands = ctx.get('commands')
  const sessions = ctx.get('sessions')
  const controller = ctx.get('diorController')
  const gateway = ctx.get('diorGitGateway')
  if (agents === undefined || defaultModel === undefined || commands === undefined
    || sessions === undefined || controller === undefined || gateway === undefined) {
    throw new Error('dior-live-dispatch-driver: a required Dior service did not mount')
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

  const line = `/create-task ${config.objective} --repository ${config.repository} --target-branch ${config.targetBranch}`
  const command = await commands.execute(agent, line, [], new AbortController().signal)
  if (command === undefined) throw new Error('create-task command was not registered')
  if (command.result.kind !== 'success') {
    throw new Error(`create-task failed: ${command.result.text ?? '(no text)'}`)
  }
  process.stdout.write(command.result.text + '\n')

  // The controller writes no durable state until its first mutation, so a
  // freshly provisioned run has no controller view yet. The graph is read from
  // the orchestration core, and the first startNode below CASes at revision 0,
  // which is what creates that state.
  const core = ctx.get('diorOrchestration')?.view(agent)
  if (core === undefined) throw new Error('dior-live-dispatch-driver: /create-task provisioned no run')
  const spec = core.graphSpec
  const durations = {}

  // Node roles are read off the graph's own kinds and edges rather than by
  // position, so the driver stays correct if a definition reorders its nodes.
  const mutating = spec.nodes.find(node => node.mutating)
  if (mutating === undefined) throw new Error(`dior-live-dispatch-driver: ${core.id} selected a non-mutating workflow`)
  const buildId = mutating.id
  // The review that gates the mutation is the unconditional review-kind node
  // depending on it; the conditional security review is deliberately excluded.
  const review = spec.nodes.find(node => REVIEW_KINDS.includes(node.kind)
    && node.conditional !== true
    && node.dependsOn.includes(buildId))
  if (review === undefined) throw new Error(`dior-live-dispatch-driver: ${buildId} has no unconditional review`)
  const reviewId = review.id
  const hostVerify = spec.nodes.find(node => node.kind === 'host_verify')
  if (hostVerify === undefined) throw new Error('dior-live-dispatch-driver: the graph has no host_verify node')
  const hostVerifyId = hostVerify.id
  // Every remaining node the mutation depends on, in the graph's own order, so
  // the ancestors run before the build regardless of how many there are.
  const ancestors = spec.nodes
    .filter(node => node.id !== buildId && node.id !== reviewId && node.id !== hostVerifyId && node.conditional !== true)
    .map(node => node.id)

  // Revision 0 is the CAS the controller's lazy initialization expects.
  let view = { revision: 0, nodes: [] }

  const organicRejection = (node) => node.status !== 'completed' && node.decision === 'changes_requested'
  for (const [index, id] of ancestors.entries()) {
    let settled = await settleNodeResilient(controller, agent, view, id)
    view = settled.view
    durations[id] = settled.durationMs
    // A real audit model may organically reject its producer: the controller
    // rewinds both the producer and the rejecting node to pending with the
    // feedback durable on the rejection's own attempt. The driver re-runs the
    // rewound prefix in graph order, bounded like the build-review loop below.
    let organicCycles = 0
    while (organicRejection(nodeState(view, id)) && organicCycles < MAX_REVIEW_CYCLES) {
      organicCycles += 1
      const reopened = ancestors.find(candidate => candidate !== id && nodeState(view, candidate).decision === 'changes_requested')
      const feedback = reopened === undefined ? '' : (nodeState(view, reopened).summary ?? '')
      process.stdout.write(`LIVE_ORGANIC_REJECTION ${id} cycle=${organicCycles} feedback=${JSON.stringify(feedback.slice(0, 400))}\n`)
      for (const candidate of ancestors.slice(0, index + 1)) {
        if (nodeState(view, candidate).status === 'completed') continue
        const redo = await settleNodeResilient(controller, agent, view, candidate)
        view = redo.view
        durations[`${candidate}-organic-${organicCycles}`] = redo.durationMs
      }
    }
    if (nodeState(view, id).status !== 'completed') {
      throw new Error(`${id} did not complete: ${nodeState(view, id).status}`)
    }
  }

  const buildFirst = await settleNodeResilient(controller, agent, view, buildId)
  view = buildFirst.view
  durations[buildId] = buildFirst.durationMs
  // A live build leader may itself request changes — pushing an unbuildable
  // objective back at its producer. The controller rewinds the graph's named
  // producer, so the driver re-runs the rewound prefix and retries the build,
  // bounded like every other organic loop.
  let buildPushback = 0
  while (organicRejection(nodeState(view, buildId)) && buildPushback < MAX_REVIEW_CYCLES) {
    buildPushback += 1
    process.stdout.write(`LIVE_BUILD_PUSHBACK cycle=${buildPushback} summary=${JSON.stringify((nodeState(view, buildId).summary ?? '').slice(0, 300))}\n`)
    for (const candidate of ancestors) {
      if (nodeState(view, candidate).status === 'completed') continue
      const redo = await settleNodeResilient(controller, agent, view, candidate)
      view = redo.view
    }
    const again = await settleNodeResilient(controller, agent, view, buildId)
    view = again.view
    durations[`${buildId}-pushback-${buildPushback}`] = again.durationMs
  }
  if (nodeState(view, buildId).status !== 'completed') {
    throw new Error(`${buildId} did not complete: ${nodeState(view, buildId).status}`)
  }

  // The rejection loop. The review node runs a real model every cycle; only
  // the verdict is forced when the model's own judgment does not reject the
  // deliberately incomplete first build.
  let injectedRejection = false
  let rejectionCycles = 0
  for (let cycle = 0; cycle < MAX_REVIEW_CYCLES; cycle += 1) {
    const reviewRun = await settleNodeResilient(controller, agent, view, reviewId)
    view = reviewRun.view
    durations[reviewId] = reviewRun.durationMs
    const review = nodeState(view, reviewId)

    if (review.status === 'completed' && rejectionCycles === 0) {
      // A model ran the review and passed it, but AC-023 requires the loop to
      // be exercised. Injecting through requestChanges reopens the producer
      // the graph names, exactly as the model's own rejection would have.
      process.stdout.write(`LIVE_REVIEW_INJECT ${reviewId}\n`)
      view = await controller.requestChanges(agent, { nodeId: reviewId, expectedRevision: view.revision })
      injectedRejection = true
    } else if (review.status === 'completed') {
      break
    }

    const producer = nodeState(view, buildId)
    if (producer.status !== 'changes_requested' && producer.status !== 'pending') {
      throw new Error(`the rejection did not reopen ${buildId}: ${producer.status}`)
    }
    rejectionCycles += 1
    process.stdout.write(`LIVE_REVIEW_CHANGES cycle=${rejectionCycles} summary=${(producer.summary ?? '').slice(0, 200)}\n`)

    // requestChanges rewinds the producer to pending, and a rewound node is
    // driven through startNode; retryNode is only for a failed latest attempt.
    const rebuild = await settleNodeResilient(controller, agent, view, buildId)
    view = rebuild.view
    durations[`${buildId}-retry-${rejectionCycles}`] = rebuild.durationMs
    if (nodeState(view, buildId).status !== 'completed') {
      throw new Error(`the superseding ${buildId} attempt did not complete: ${nodeState(view, buildId).status}`)
    }
  }
  if (nodeState(view, reviewId).status !== 'completed') {
    throw new Error(`${reviewId} never completed after ${MAX_REVIEW_CYCLES} cycles`)
  }
  if (rejectionCycles === 0) throw new Error('the run recorded no rejection cycle')

  // A mutating attempt works in its own managed worktree on its own task
  // branch (AC-011), so the accepted attempt names the tree every later step
  // reads: HostVerify re-derives the declared tests there, and the commit and
  // push publish from there. Reading the path off the attempt rather than
  // assuming the primary checkout is what keeps this driver aligned with the
  // isolation the controller actually performed.
  // A live rebuild can drift from the required byte content when the
  // reviewer's quotation was imprecise; HostVerify would reject that later
  // anyway, so the driver requests changes through the graph's own control and
  // rebuilds first, bounded like every other organic loop.
  let attemptWorktree
  for (let contentFix = 0; ; contentFix += 1) {
    const acceptedAttempt = nodeState(view, buildId).attempts.at(-1)
    attemptWorktree = acceptedAttempt.worktree?.path
    if (attemptWorktree === undefined) {
      throw new Error(`the accepted ${buildId} attempt recorded no managed worktree`)
    }
    const found = await readFile(resolve(attemptWorktree, PROOF_FILE), 'utf8').catch(() => '')
    if (found === PROOF_FINAL_TEXT) break
    if (contentFix >= MAX_REVIEW_CYCLES) {
      throw new Error(`${PROOF_FILE} never reached the required final text: ${JSON.stringify(found.slice(0, 120))}`)
    }
    process.stdout.write(`LIVE_CONTENT_FIX cycle=${contentFix + 1} found=${JSON.stringify(found.slice(0, 120))}\n`)
    view = await controller.requestChanges(agent, { nodeId: reviewId, expectedRevision: view.revision })
    const rebuilt = await settleNodeResilient(controller, agent, view, buildId)
    view = rebuilt.view
    const rereviewed = await settleNodeResilient(controller, agent, view, reviewId)
    view = rereviewed.view
    if (nodeState(view, reviewId).status !== 'completed') {
      throw new Error(`${reviewId} did not complete after a content fix: ${nodeState(view, reviewId).status}`)
    }
  }
  const acceptedAttempt = nodeState(view, buildId).attempts.at(-1)
  const attemptBranch = acceptedAttempt.worktree.branch
  process.stdout.write(`LIVE_ATTEMPT_WORKTREE ${attemptWorktree} branch=${attemptBranch}\n`)

  // HostVerify re-derives the declared test command through the gateway rather
  // than trusting the build node's claim, so the specification is configured
  // from the worktree as it actually stands after the accepted attempt.
  const verification = await verificationSpec(config, attemptWorktree)
  view = await controller.configureVerification(agent, {
    expectedRevision: view.revision,
    verification,
  })
  const hostRun = await settleNodeResilient(controller, agent, view, hostVerifyId)
  view = hostRun.view
  durations[hostVerifyId] = hostRun.durationMs
  const hostVerified = nodeState(view, hostVerifyId)
  process.stdout.write(`LIVE_HOST_EVIDENCE ${JSON.stringify(view.hostEvidence ?? null).slice(0, 800)}\n`)
  if (hostVerified.status !== 'completed') {
    const status = await git(config.gitPath, attemptWorktree, 'status', '--porcelain')
      .catch(error => `unavailable: ${error instanceof Error ? error.message : String(error)}`)
    process.stdout.write(`LIVE_HOST_WORKTREE_STATUS ${JSON.stringify(String(status).slice(0, 400))}\n`)
    throw new Error(`host verification did not complete: ${hostVerified.status} ${hostVerified.summary ?? ''}`)
  }

  // The gateway's own mutations, driven exactly as the controller drives them:
  // commit carrying this run's trailer and the receipt-backed Checks-run list,
  // push to the local bare remote, then the pull request through the double.
  //
  // The controller records only a receipt summary (kind, passed, producing
  // attempt, failure codes), while a commit gate needs the whole
  // VerificationReceipt the gateway returns to its caller. HostVerify already
  // proved the command passes; this second call is what puts that receipt in
  // the driver's hands so the `Checks run:` line is backed by an observation
  // rather than by a claim.
  const verified = await gateway.verifyTests({
    worktreePath: verification.worktreePath,
    repoIdentity: verification.expected.repoIdentity,
    branch: verification.expected.branch,
    head: verification.expected.head,
    command: verification.tests.command,
    attemptId: String(acceptedAttempt.id),
    claim: { passed: true },
    timeoutMs: verification.tests.timeoutMs,
  })
  if (!verified.ok || verified.receipt === null) {
    throw new Error(`declared test verification did not produce a passing receipt: ${JSON.stringify(verified.failures)}`)
  }

  const commit = await gateway.commit({
    worktreePath: attemptWorktree,
    runId: view.id,
    nodeId: buildId,
    attemptId: acceptedAttempt.id,
    commitType: 'feat',
    commitScope: 'dior',
    subject: 'add the live dispatch proof artifact',
    bodyParagraphs: ['Produced by the Dior-agent live cross-model dispatch acceptance run.'],
    gates: [{ name: 'test', receipt: verified.receipt }],
    expectedPaths: [PROOF_FILE],
    authorName: 'Dior Agent',
    authorEmail: 'dior@example.invalid',
  }, agent)
  if (!commit.ok) throw new Error(`commit failed: ${JSON.stringify(commit.failures)}`)

  // The branch published is the attempt's own task branch, because that is the
  // ref the commit actually stands on.
  const push = await gateway.push({
    worktreePath: attemptWorktree,
    nodeId: buildId,
    remote: config.remote,
    branch: attemptBranch,
    head: commit.commit,
  }, agent)
  if (!push.ok) throw new Error(`push failed: ${JSON.stringify(push.failures)}`)

  const pullRequest = await gateway.createPullRequest({
    worktreePath: attemptWorktree,
    nodeId: buildId,
    branch: attemptBranch,
    targetBranch: config.targetBranch,
    title: 'Dior-agent live cross-model dispatch',
    bodyParagraphs: ['Opened by the Dior-agent live dispatch acceptance run through the fixture client.'],
    evidence: [],
  }, agent)
  if (!pullRequest.ok) throw new Error(`pull request failed: ${JSON.stringify(pullRequest.failures)}`)

  await sessions.flush(agent.session)

  const summary = {
    ok: true,
    runId: view.id,
    revision: view.revision,
    runState: view.runState,
    goalCompleted: view.goalCompleted,
    goalPhase: view.goalCurrent?.phase ?? null,
    injectedRejection,
    rejectionCycles,
    hostEvidence: view.hostEvidence ?? null,
    receipts: view.receipts?.map(receipt => ({ kind: receipt.kind, passed: receipt.passed })) ?? [],
    commit: { id: commit.commit, alreadyPresent: commit.alreadyPresent },
    push: { ref: push.ref, alreadyPresent: push.alreadyPresent },
    pullRequest: { url: pullRequest.url, alreadyPresent: pullRequest.alreadyPresent },
    durations,
    nodes: nodeReport(view),
  }
  await writeFile(config.outputPath, JSON.stringify(summary, undefined, 2) + '\n')
  process.stdout.write(REPORT_PREFIX + JSON.stringify(summary) + '\n')
  process.stdout.write(`LIVE_DISPATCH_COMPLETE ${view.id}\n`)
}
