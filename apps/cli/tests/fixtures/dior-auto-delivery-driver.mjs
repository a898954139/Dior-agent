/**
 * Automatic-execution driver for the auto-delivery e2e (AC-006, AC-019, AC-020).
 *
 * This driver exists to prove what no other Dior e2e proves: that the PRODUCT
 * advances and delivers a run. The workflow-matrix driver starts every node and
 * calls the git gateway itself, so it proves the services work while saying
 * nothing about whether anything drives them. Here the driver calls
 * `/create-task` and then calls NOTHING on the controller — no startNode, no
 * commit, no push, no createPullRequest. Every node that runs and every Git
 * mutation that lands is the controller's own doing under `autoContinue`.
 *
 * Node execution is deterministic and model-free: a stub `diorNodeRunner`
 * replaces the real one, so nodes settle from fixture decisions instead of a
 * provider. The controller's own contract with that seam is unchanged — it
 * still validates lineage, reads the decision, and enforces every gate — and
 * the real runner keeps its own coverage. The mutating node writes the file the
 * objective asks for into the attempt's isolated worktree, so HostVerify,
 * commit staging, and the pushed branch all see real repository content.
 */

import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installModelSelection } from '@deepseek-ai/dsh-agent'

export const name = 'dior-auto-delivery-driver'
export const inject = ['agentDefaultModel', 'agents', 'commands', 'sessions', 'diorController', 'diorOrchestration']

/** Prefix marking the driver's single machine-readable stdout line. */
export const REPORT_PREFIX = 'AUTO_DELIVERY_REPORT '

export const Config = z.object({
  objective: z.string().required(),
  repository: z.string().required(),
  targetBranch: z.string().required(),
  /** Repository-relative file the mutating node writes, and its exact content. */
  artifactPath: z.string().required(),
  artifactContent: z.string().required(),
  /** The content's SHA-256, which the artifact leg of HostVerify checks. */
  artifactSha256: z.string().required(),
  /** Root the worktree manager creates attempt directories under. */
  worktreeRoot: z.string().required(),
  /** Directory containing both the checkout and the worktree root. */
  workspaceRoot: z.string().required(),
  /** The repository HEAD an attempt worktree stands on. */
  baseHead: z.string().required(),
  /** Absolute path of the executable HostVerify re-derives as the declared test. */
  testCommand: z.string().required(),
  /** Milliseconds to wait for the run to settle before reporting what it reached. */
  settleTimeoutMs: z.number().default(120_000),
})

/**
 * Stub node runner standing in for the real provider-backed one.
 *
 * A mutating node writes the objective's file into its own attempt worktree;
 * every other node just passes. Nothing here decides whether the run advances —
 * that is the controller's decision, which is the whole point of this fixture.
 */
class StubNodeRunner extends Service {
  constructor(ctx, config) {
    super(ctx, 'diorNodeRunner')
    this.artifactPath = config.artifactPath
    this.artifactContent = config.artifactContent
    /** Every node id the controller asked this runner to execute, in order. */
    this.started = []
  }

  async start(agent, request) {
    const nodeId = String(request.nodeId)
    this.started.push(nodeId)
    const attemptId = String(request.attemptId)
    // A mutating node runs in the attempt's isolated worktree; writing there is
    // what gives HostVerify, commit staging, and the push real content.
    const worktreePath = request.worktreePath === undefined ? undefined : String(request.worktreePath)
    let result
    if (worktreePath !== undefined) {
      await writeFile(join(worktreePath, this.artifactPath), this.artifactContent)
      result = {
        digest: `sha256:${createHash('sha256').update(this.artifactContent).digest('hex')}`,
        size: Buffer.byteLength(this.artifactContent),
      }
    }
    const run = {
      status: 'completed',
      rootSessionId: agent.id,
      nodeId,
      taskId: String(request.taskId),
      attemptId,
      leaderRunId: `leader-${nodeId}`,
      workflowRunId: `workflow-${nodeId}`,
      usage: { totalTokens: 128 },
      ...result === undefined ? {} : { result },
    }
    return {
      id: `run-${nodeId}`,
      attemptId,
      result: Promise.resolve({
        run,
        value: { decision: 'pass', summary: `${nodeId} passed in the auto-delivery fixture` },
      }),
      cancel() {},
      async dispose() {},
    }
  }
}

export function apply(ctx, config) {
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('dior-auto-delivery-driver: the launcher must provide ctx.appExit before the tree mounts')
  }
  // Replacing the real runner before the run starts: the shipped profile's own
  // `dior-node-runner` row is disabled by this fixture's patch, so this is the
  // only service under that name.
  ctx.plugin(StubNodeRunner, config)
  void run(ctx, config).then(
    () => exit(0),
    (error) => {
      process.stderr.write(`dior-auto-delivery-driver: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      exit(1)
    },
  )
}

/** Wait until the run leaves `running`, or the timeout expires. */
async function settle(controller, agent, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const view = controller.view(agent)
    if (view !== undefined && view.runState !== 'running') return view
    if (Date.now() > deadline) return view
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

async function run(ctx, config) {
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const commands = ctx.get('commands')
  const sessions = ctx.get('sessions')
  const controller = ctx.get('diorController')
  const runner = ctx.get('diorNodeRunner')
  if (agents === undefined || defaultModel === undefined || commands === undefined
    || sessions === undefined || controller === undefined || runner === undefined) {
    throw new Error('dior-auto-delivery-driver: a required Dior service did not mount')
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

  const commandText = `/create-task ${config.objective} --repository ${config.repository} --target-branch ${config.targetBranch}`
  const execution = await commands.execute(agent, commandText, [], new AbortController().signal)
  if (execution === undefined) throw new Error('create-task command was not registered')
  if (execution.result.kind !== 'success') {
    throw new Error(`create-task failed: ${execution.result.text ?? '(no text)'}`)
  }
  process.stdout.write(execution.result.text + '\n')

  // The verification specification the deployment owns. It has to follow
  // provisioning, which is what creates the core run this configures — and the
  // command's automatic-execution kick has already fired by then, so the
  // expected revision is read from the live view rather than assumed to be 0.
  // A stale revision means the run advanced underneath this call, which is the
  // behavior under test; retrying against the newer revision keeps the spec
  // configured without ever starting a node.
  //
  // The worktree HostVerify inspects is the mutating attempt's, whose path the
  // manager derives from the run id and attempt ordinal. Naming it here rather
  // than the primary checkout is what makes the verdict describe the work the
  // run actually did (AC-011).
  const runId = String(ctx.get('diorOrchestration').view(agent)?.id ?? '')
  if (runId.length === 0) throw new Error('dior-auto-delivery-driver: the run reported no id')
  const attemptWorktree = join(config.worktreeRoot, `${runId.replaceAll('/', '-')}-attempt-1`)
  const attemptBranch = `dior/task/${runId}/attempt-1`
  const verification = {
    // The verifier requires the inspected worktree to sit inside the workspace,
    // and attempt worktrees live under DIOR_WORKTREE_ROOT rather than inside the
    // checkout, so the workspace is the root that contains both.
    workspacePath: config.workspaceRoot,
    worktreePath: attemptWorktree,
    expected: { repoIdentity: join(config.repository, '.git'), head: config.baseHead, branch: attemptBranch },
    artifacts: [{ relativePath: config.artifactPath, size: Buffer.byteLength(config.artifactContent), sha256: config.artifactSha256 }],
    tests: { command: [config.testCommand, '--ci'], timeoutMs: 60_000 },
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      await controller.configureVerification(agent, {
        expectedRevision: controller.view(agent)?.revision ?? 0,
        verification,
      })
      break
    } catch (error) {
      if (attempt >= 50) throw error
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  // NOTHING is called on the controller from here on. Whatever the run reaches
  // below, it reached on its own.
  const view = await settle(controller, agent, config.settleTimeoutMs)
  await sessions.flush(agent.session)

  const settled = controller.view(agent)
  process.stdout.write(REPORT_PREFIX + JSON.stringify({
    commandText: execution.result.text,
    runState: settled?.runState ?? null,
    blockedReason: settled?.blockedReason ?? null,
    goalCompleted: settled?.goalCompleted ?? null,
    // Every node the controller chose to execute, in the order it chose them.
    startedByController: runner.started,
    nodes: (settled?.nodes ?? []).map(node => ({
      id: String(node.id),
      kind: node.kind,
      status: node.status,
      attempts: node.attempts.length,
    })),
    hostEvidence: settled?.hostEvidence ?? null,
    gitEvidence: settled?.gitEvidence ?? null,
    receipts: (settled?.receipts ?? []).map(receipt => ({
      kind: receipt.kind,
      passed: receipt.passed,
      failureCodes: [...receipt.failureCodes],
    })),
    timedOut: view?.runState === 'running',
  }) + '\n')
}
