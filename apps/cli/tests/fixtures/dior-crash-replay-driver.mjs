/**
 * Deterministic crash/replay driver for the Dior-agent recovery e2e (AC-018).
 *
 * The shipped bundles route every slash command through a model turn, so this
 * plugin is the same real-CLI-subprocess substitute the create-task e2e uses:
 * it creates an Agent the way dsh-headless does and calls the Dior services
 * directly. No model is ever contacted.
 *
 * What it scripts is a run's externally-visible mutations — the auto-commit,
 * the branch publish, and the pull request — each performed through the real
 * `ctx.diorGitGateway`. Between the durable intent the gateway flushes and the
 * mutation itself there is a window in which a crash loses the process but not
 * the log. DIOR_CRASH_WINDOW names that window, and the driver raises SIGKILL
 * on its own pid inside it, so the restart that follows exercises probe-then-
 * act against reality rather than against a mock. The window is read from the
 * environment rather than from plugin config because it varies per pass while
 * the profile stays byte-identical across the crash and the restart.
 *
 * The driver is idempotent by construction: every pass performs the same
 * sequence of operations against the same worktree and session log, and the
 * gateway's own probes decide whether each one acts or reports the mutation
 * already present. A pass that reaches the end writes one JSON summary line to
 * stdout, prefixed by REPORT_PREFIX, which the test parses.
 */

import { randomUUID } from 'node:crypto'
import { appendFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installModelSelection } from '@deepseek-ai/dsh-agent'

export const name = 'dior-crash-replay-driver'
export const inject = [
  'agentDefaultModel',
  'agents',
  'commands',
  'sessions',
  // resume() loads through session persistence, so the driver must not run
  // before that service exists.
  'sessionPersistence',
  'diorGitGateway',
  'diorWorktreeManager',
  'diorMemory',
  'diorOrchestration',
  'diorController',
]

/** Prefix marking the driver's single machine-readable stdout line. */
export const REPORT_PREFIX = 'CRASH_REPLAY_REPORT '

/** Windows the driver can crash in, each between a flushed intent and its act. */
const KILL_WINDOWS = ['none', 'after-node-running', 'after-commit-intent', 'after-push-intent', 'after-pr-intent']

/**
 * The window this pass crashes in. An unset variable is `none`, so a restart
 * simply omits it; an unrecognized value is a fixture bug and fails loud.
 */
function killWindow() {
  const value = process.env.DIOR_CRASH_WINDOW ?? 'none'
  if (!KILL_WINDOWS.includes(value)) {
    throw new Error(`dior-crash-replay-driver: unknown DIOR_CRASH_WINDOW ${value}`)
  }
  return value
}

export const Config = z.object({
  objective: z.string().required(),
  repository: z.string().required(),
  targetBranch: z.string().required(),
  /** Where the run's session id is recorded so a restart rejoins the same log. */
  sessionIdFile: z.string().required(),
  /** Stable run identity shared by every pass, so the commit trailer matches. */
  runId: z.string().required(),
  /** Managed worktree the mutations are performed in. */
  worktreePath: z.string().required(),
  /** Task branch the worktree stands on. */
  branch: z.string().required(),
  /** Bare remote the branch is published to. */
  remote: z.string().required(),
  /** File the driver appends one line to per operation it actually performed. */
  actionLog: z.string().required(),
})

export function apply(ctx, config) {
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('dior-crash-replay-driver: the launcher must provide ctx.appExit before the tree mounts')
  }
  void run(ctx, config).then(
    () => exit(0),
    (error) => {
      process.stderr.write(`dior-crash-replay-driver: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      exit(1)
    },
  )
}

/**
 * Crash this process the way a power loss would: no teardown, no flush, no
 * exit handler. SIGKILL to our own pid is the only signal a process cannot
 * observe or defer, which is what makes the window it lands in truthful.
 */
function crash(window) {
  process.stderr.write(`dior-crash-replay-driver: killing in window ${window}\n`)
  process.kill(process.pid, 'SIGKILL')
  // SIGKILL is immediate, but the runtime still needs a statement that never
  // returns so no caller proceeds on the theory that the kill was deferred.
  return new Promise(() => {})
}

/** Record one performed operation so a replay's no-ops are distinguishable. */
async function note(config, line) {
  await appendFile(config.actionLog, line + '\n')
}

async function run(ctx, config) {
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const commands = ctx.get('commands')
  const sessions = ctx.get('sessions')
  const gateway = ctx.get('diorGitGateway')
  const memory = ctx.get('diorMemory')
  if (agents === undefined || defaultModel === undefined || commands === undefined
    || sessions === undefined || gateway === undefined || memory === undefined) {
    throw new Error('dior-crash-replay-driver: a required Dior service did not mount')
  }

  const selection = defaultModel.currentSelection()
  const priorSessionId = await readSessionId(config.sessionIdFile)
  const setup = (agentCtx) => {
    installModelSelection(agentCtx, { current: selection, assembled: undefined })
  }
  const agentOptions = { provider: selection.provider, model: selection.model }
  // A restart must rejoin the durable log rather than start a second session:
  // resume() loads the persisted events, which is what every probe and every
  // fold in the recovery path reads.
  const { agent } = priorSessionId === undefined
    ? await agents.create({
      sessionId: SessionId(`session-${randomUUID()}`),
      meta: { cwd: config.repository },
      agentOptions,
      setup,
    })
    : await agents.resume({ resumeSessionId: priorSessionId, agentOptions, setup })
  await agent.whenIdle()

  const firstPass = priorSessionId === undefined
  if (firstPass) {
    await appendFile(config.sessionIdFile, String(agent.id))
    const line = `/create-task ${config.objective} --repository ${config.repository} --target-branch ${config.targetBranch}`
    const execution = await commands.execute(agent, line, [], new AbortController().signal)
    if (execution === undefined) throw new Error('create-task command was not registered')
    if (execution.result.kind !== 'success') {
      throw new Error(`create-task failed: ${execution.result.text ?? '(no text)'}`)
    }
    process.stdout.write(execution.result.text + '\n')
    await note(config, 'provisioned')
  }

  // A restart drives the durable recovery paths before performing anything:
  // memory finishes any interrupted accepting write, and the controller
  // completes or abandons the owner mutation its pending intent recorded.
  const recovered = await memory.recover(agent)
  const controller = ctx.get('diorController')
  if (controller === undefined) throw new Error('dior-crash-replay-driver: the Dior controller did not mount')

  let controllerReconciled = false
  if (firstPass) {
    // Materialize durable controller state without dispatching a node.
    // Configuring the HostVerify specification at revision 0 is a real owner
    // mutation that writes the initial `dior/control` snapshot, and unlike a
    // node start it reaches no runner and therefore no model.
    await controller.configureVerification(agent, {
      expectedRevision: 0,
      verification: {
        workspacePath: config.repository,
        worktreePath: config.worktreePath,
        expected: { repoIdentity: config.runId, head: 'HEAD', branch: config.branch },
        artifacts: [],
      },
    })
  } else {
    const view = controller.view(agent)
    if (view === undefined) throw new Error('dior-crash-replay-driver: the restart found no controller state')
    const reconciled = await controller.reconcile(agent, { expectedRevision: view.revision })
    controllerReconciled = true

    // A node the crash left running is settled by reconcile() above; retrying
    // it is what appends the superseding attempt. The retry dispatches a
    // runner that has no model here, so its rejection is expected and the
    // durable attempt chain it wrote is what this pass reports.
    const settled = reconciled.nodes.find(node => node.attempts.length > 0 && node.status === 'failed')
    if (settled !== undefined) {
      await controller.retryNode(agent, {
        nodeId: settled.id,
        expectedRevision: reconciled.revision,
      }).catch(() => undefined)
    }
  }

  const nodeId = firstNodeId(agent, controller)

  // A node the crash catches mid-flight. startNode() durably claims the Team
  // task and appends the running attempt before the runner dispatches, so
  // killing while it awaits the runner leaves exactly the orphan that
  // reconcile() is built to settle: status running with no live reservation.
  if (killWindow() === 'after-node-running') {
    void controller.startNode(agent, {
      nodeId,
      expectedRevision: controller.view(agent).revision,
    }).catch(() => undefined)
    await whenNodeRunning(agent, controller, nodeId)
    await sessions.flush(agent.session)
    await crash('after-node-running')
  }
  const attemptId = `${config.runId}-attempt-1`

  // One candidate for the whole run, accepted on the pass that creates it.
  // A restart does not create a second one: it calls recover() above, which
  // re-inspects the acceptance marker and completes an interrupted write
  // without appending the content twice.
  if (firstPass) {
    const candidate = await memory.createCandidate(agent, {
      file: 'MEMORY.md',
      content: `Dior crash-replay run ${config.runId}`,
      origin: 'review',
      category: 'project',
    })
    await memory.acceptCandidate(agent, { candidateId: candidate.id, expectedRevision: candidate.revision })
    await note(config, 'memory-accepted')
  }

  // One managed worktree per attempt, created before any mutation so both the
  // crashed pass and the restart attempt it. The manager rejects rather than
  // reopens an occupied path, so the second attempt must fail closed — that
  // rejection is what proves a replay leaves no duplicate worktree behind.
  const manager = ctx.get('diorWorktreeManager')
  const created = await manager.create({
    repo: { repositoryPath: config.repository, repoIdentity: join(config.repository, '.git') },
    baseRef: config.targetBranch,
    runId: config.runId,
    attemptOrdinal: 1,
  })
  if (created.ok) await note(config, 'worktree-created')

  const window = killWindow()

  if (window === 'after-commit-intent') {
    // The gateway flushes its `dior/git` intent before probing, so scheduling
    // the kill on the next macrotask lands it after the intent reaches the log
    // and before the commit is created.
    setTimeout(() => { void crash(window) }, 0)
  }
  const commit = await gateway.commit({
    worktreePath: config.worktreePath,
    runId: config.runId,
    nodeId,
    attemptId,
    commitType: 'feat',
    commitScope: null,
    subject: 'add the crash replay artifact',
    bodyParagraphs: ['Written by the Dior-agent crash/replay e2e.'],
    gates: [],
    expectedPaths: ['artifact.txt'],
    authorName: 'Dior Agent',
    authorEmail: 'dior@example.invalid',
  }, agent)
  if (!commit.ok) throw new Error(`commit failed: ${JSON.stringify(commit.failures)}`)
  if (!commit.alreadyPresent) await note(config, 'commit-performed')

  if (window === 'after-push-intent') {
    setTimeout(() => { void crash(window) }, 0)
  }
  const push = await gateway.push({
    worktreePath: config.worktreePath,
    nodeId,
    remote: config.remote,
    branch: config.branch,
    head: commit.commit,
  }, agent)
  if (!push.ok) throw new Error(`push failed: ${JSON.stringify(push.failures)}`)
  if (!push.alreadyPresent) await note(config, 'push-performed')

  if (window === 'after-pr-intent') {
    setTimeout(() => { void crash(window) }, 0)
  }
  const pr = await gateway.createPullRequest({
    worktreePath: config.worktreePath,
    nodeId,
    branch: config.branch,
    targetBranch: config.targetBranch,
    title: 'Dior-agent crash replay',
    bodyParagraphs: ['Opened by the Dior-agent crash/replay e2e.'],
    evidence: [],
  }, agent)
  if (!pr.ok) throw new Error(`pull request failed: ${JSON.stringify(pr.failures)}`)
  if (!pr.alreadyPresent) await note(config, 'pr-performed')

  await sessions.flush(agent.session)

  const view = controller?.view(agent)
  process.stdout.write(REPORT_PREFIX + JSON.stringify({
    firstPass,
    controllerReconciled,
    recoveredCandidates: recovered.length,
    commit: { id: commit.commit, alreadyPresent: commit.alreadyPresent },
    push: { ref: push.ref, alreadyPresent: push.alreadyPresent },
    pullRequest: { url: pr.url, alreadyPresent: pr.alreadyPresent },
    worktreeCreate: { ok: created.ok, failures: created.failures?.map(failure => failure.code) ?? [] },
    nodes: view?.nodes.map(node => ({
      id: node.id,
      status: node.status,
      attempts: node.attempts.map(attempt => ({
        id: attempt.id,
        ordinal: attempt.ordinal,
        supersedes: attempt.supersedes,
        status: attempt.status,
      })),
    })) ?? [],
  }) + '\n')
}

/**
 * Wait until one node is durably `running`, which is the state a crash must
 * catch for reconcile() to have an orphan to settle. Bounded so a run that
 * never reaches it fails the pass rather than hanging it.
 */
async function whenNodeRunning(agent, controller, nodeId) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const node = controller.view(agent)?.nodes.find(candidate => candidate.id === nodeId)
    if (node?.status === 'running' && node.attempts.length > 0) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('dior-crash-replay-driver: the node never reached running')
}

/** Read the session id a prior pass recorded, or `undefined` on the first pass. */
async function readSessionId(path) {
  try {
    const raw = (await readFile(path, 'utf8')).trim()
    return raw.length === 0 ? undefined : SessionId(raw)
  } catch (error) {
    // ENOENT is the first pass; anything else is a real fault worth surfacing.
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

/** The graph's first node id, which every pass performs its mutations for. */
function firstNodeId(agent, controller) {
  const first = controller.view(agent)?.nodes[0]?.id
  if (first === undefined) throw new Error('dior-crash-replay-driver: the run has no controller node')
  return first
}
