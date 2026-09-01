// Keyless assembled-browser coverage for the private Dior-agent profiles over
// the real command plane, generated controller Remote, Agent Teams, and local
// HostVerify verifier.
import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import * as yaml from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import { DiorAttemptId, DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type {
  DiorControllerChange,
  DiorControllerSnapshot,
  DiorControllerView,
  DiorVerificationSpec,
} from '@deepseek-ai/dsh-experimental-dior-controller'
import {
  acknowledgeReloadConnectionLoss,
  launchWebScaffold,
  watchConsole,
  webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const execFile = promisify(execFileCallback)

const OVERLAY = fileURLToPath(new URL('./dior-agent.overlay.yml', import.meta.url))
const AGENT_TEAM_HOST_PATCH = fileURLToPath(new URL('../../../packages/experimental/agent-team-profile/cordis.patch.yml', import.meta.url))
const DIOR_HOST_PATCH = fileURLToPath(new URL('../../../packages/experimental/dior-agent-profile/cordis.patch.yml', import.meta.url))
const AGENT_TEAM_WEB_PATCH = fileURLToPath(new URL('../../../packages/experimental/agent-team-web-profile/cordis.patch.yml', import.meta.url))
const DIOR_WEB_PATCH = fileURLToPath(new URL('../../../packages/experimental/dior-agent-web-profile/cordis.patch.yml', import.meta.url))
const INSTALL_ANCHORS = [
  fileURLToPath(new URL('../../../packages/experimental/agent-team-profile/package.json', import.meta.url)),
  fileURLToPath(new URL('../../../packages/experimental/dior-agent-profile/package.json', import.meta.url)),
  fileURLToPath(new URL('../../../packages/experimental/agent-team-web-profile/package.json', import.meta.url)),
  fileURLToPath(new URL('../../../packages/experimental/dior-agent-web-profile/package.json', import.meta.url)),
]
// The overlay's own trailing entries, appended after the mirrored shipped
// layers: this scenario seeds node completions itself and starts HostVerify
// from a button, so it pins automatic execution back off.
const TEST_ONLY_ENTRIES: readonly unknown[] = [{ id: 'dior-controller', config: { autoContinue: false } }]
const MODE = webSnapshotMode()
const OBJECTIVE = 'Build a deterministic Dior host verification fixture'
/** The branch a run's pull request would target; `/create-task` requires one. */
const TARGET_BRANCH = 'main'
// The profile catalog binds four roles — `reasoning`, `critique`,
// `implementation`, and `host` — rather than one entry per phase; `host` is
// fixed in the shipped patch and needs no variable here.
const DIOR_ENV = {
  DEEPSEEK_API_KEY: '',
  DIOR_REASONING_PROVIDER: 'deepseek',
  DIOR_REASONING_MODEL: 'fixture-reasoning-model',
  DIOR_REASONING_REASONING_EFFORT: 'fixture-reasoning-effort',
  DIOR_CRITIQUE_PROVIDER: 'deepseek',
  DIOR_CRITIQUE_MODEL: 'fixture-critique-model',
  DIOR_CRITIQUE_REASONING_EFFORT: 'fixture-critique-effort',
  DIOR_IMPLEMENTATION_PROVIDER: 'deepseek',
  DIOR_IMPLEMENTATION_MODEL: 'fixture-implementation-model',
  DIOR_IMPLEMENTATION_REASONING_EFFORT: 'fixture-implementation-effort',
} as const
// OBJECTIVE contains "Build", which the deterministic selector classifies as
// `new-feature` — asserted in the board case rather than assumed here. Its
// definition materializes these six nodes, with `security-review` and
// `host-verify` both hanging off `build-review`.
const NODES: readonly DiorNodeId[] = [
  'plan', 'plan-audit', 'build', 'build-review', 'security-review', 'host-verify',
].map(DiorNodeId)
// Every node upstream of HostVerify, seeded completed so HostVerify is ready.
const SETUP_NODES: readonly DiorNodeId[] = [
  'plan', 'plan-audit', 'build', 'build-review', 'security-review',
].map(DiorNodeId)
/** The GraphSpec titles the board renders for those nodes, in the same order. */
const NODE_TITLES: readonly string[] = [
  'Plan the feature',
  'Audit the plan',
  'Build the feature',
  'Review the implementation',
  'Security review',
  'Host verification',
]

type Agent = ReturnType<WebScaffold['ctx']['agents']['list']>[number]
interface DiorCoreReader {
  view(agent: Agent): { readonly status: 'provisioning' | 'ready' | 'failed' | 'interrupted' } | undefined
}

function profileEntries(path: string): unknown[] {
  const parsed = yaml.load(readFileSync(path, 'utf8'), { schema: entryListSchema })
  if (!Array.isArray(parsed)) throw new Error(`profile layer at ${path} must be a list`)
  return parsed
}

function saveEnv(keys: readonly string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map(key => [key, process.env[key]]))
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
}

async function resolveGitPath(): Promise<string> {
  const candidates = ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git']
  for (const candidate of candidates) {
    if (existsSync(candidate)) return await realpath(candidate)
  }
  const { stdout } = await execFile('which', ['git'])
  const resolved = await realpath(stdout.trim())
  if (!resolved.startsWith('/')) throw new Error(`resolved Git executable is not absolute: ${resolved}`)
  return resolved
}

async function runGit(gitPath: string, cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFile(gitPath, args, { cwd })
  return stdout.trim()
}

async function createCleanRepository(scaffold: WebScaffold, gitPath: string): Promise<DiorVerificationSpec> {
  const workspacePath = await realpath(scaffold.workspaceCwd)
  const worktreePath = join(workspacePath, 'dior-host-verify-repo')
  await mkdir(worktreePath, { recursive: true })
  const artifactText = 'Dior HostVerify deterministic artifact\n'
  await writeFile(join(worktreePath, 'README.md'), artifactText)
  await runGit(gitPath, worktreePath, ['init'])
  await runGit(gitPath, worktreePath, ['checkout', '-B', 'main'])
  await runGit(gitPath, worktreePath, ['config', 'user.name', 'Dior Fixture'])
  await runGit(gitPath, worktreePath, ['config', 'user.email', 'dior-fixture@example.test'])
  await runGit(gitPath, worktreePath, ['add', 'README.md'])
  await runGit(gitPath, worktreePath, ['commit', '-m', 'seed deterministic host verify artifact'])
  const head = await runGit(gitPath, worktreePath, ['rev-parse', 'HEAD'])
  const commonDir = await runGit(gitPath, worktreePath, ['rev-parse', '--git-common-dir'])
  const repoIdentity = await realpath(join(worktreePath, commonDir))
  const artifact = Buffer.from(artifactText)
  return {
    workspacePath,
    worktreePath: await realpath(worktreePath),
    expected: { repoIdentity, head, branch: 'main' },
    artifacts: [{
      relativePath: 'README.md',
      size: artifact.byteLength,
      sha256: createHash('sha256').update(artifact).digest('hex'),
    }],
  }
}

/**
 * Assert Dior-agent's own operations open no model turn, scoped to the
 * events at or after `sinceSeq` — the durable seq of the seeded setup turn's
 * `turn/end` (see {@link openConversation}). The setup turn establishes a
 * real, active conversation the way a user would before typing
 * `/create-task`; scoping past it keeps the assertion aimed at Dior's own
 * command and phase machinery, which the product guarantees opens no model
 * turn of its own (`docs`/READMEs: "`/create-task` creates no model turn").
 */
function assertNoModelOrTurnEvents(events: readonly SessionEvent[], sinceSeq: number): void {
  const scoped = events.filter(event => event.seq >= sinceSeq)
  const eventTypes = scoped.map(event => event.type)
  expect(scoped.some(event => event.type === 'turn/start'), JSON.stringify(eventTypes)).toBe(false)
  expect(scoped.some(event => event.type === 'step/start')).toBe(false)
  expect(scoped.some(event => event.type === 'request/header')).toBe(false)
  expect(scoped.some(event => event.type === 'assistant/chunk')).toBe(false)
}

function createTaskOutcome(events: readonly SessionEvent[]): { readonly kind: string; readonly text: string | undefined } | undefined {
  const run = events.findLast(event => event.type === 'command/run' && event.data.name === 'create-task')
  if (run?.type !== 'command/run') return undefined
  const done = events.findLast(event => event.type === 'command/done' && event.data.commandId === run.data.commandId)
  if (done?.type !== 'command/done') return undefined
  return { kind: done.data.kind, text: done.data.text }
}

async function waitForDiorReady(scaffold: WebScaffold, agent: Agent): Promise<void> {
  const core = scaffold.ctx.get('diorOrchestration') as DiorCoreReader | undefined
  if (core === undefined) throw new Error('Dior orchestration service is missing')
  await expect.poll(() => core.view(agent)?.status, { timeout: 15_000 }).toBe('ready')
}

function requireControllerView(scaffold: WebScaffold, agent: Agent): DiorControllerView {
  const view = scaffold.ctx.diorController.view(agent)
  if (view === undefined) throw new Error('Dior controller view is missing')
  return view
}

function snapshotOf(view: DiorControllerView): DiorControllerSnapshot {
  const {
    objective: _objective,
    coreStatus: _coreStatus,
    goalCurrent: _goalCurrent,
    taskCurrent: _taskCurrent,
    gitEvidence: _gitEvidence,
    ...snapshot
  } = view
  return snapshot
}

async function appendController(scaffold: WebScaffold, agent: Agent, run: DiorControllerSnapshot): Promise<void> {
  agent.session.append('dior/control', { version: 1, run } satisfies DiorControllerChange)
  await scaffold.ctx.sessions.flush(agent.session)
}

function nextNode(
  view: DiorControllerView,
  nodeId: DiorNodeId,
  update: Partial<DiorControllerSnapshot['nodes'][number]>,
): DiorControllerSnapshot {
  return {
    ...snapshotOf(view),
    revision: view.revision + 1,
    nodes: view.nodes.map(node => node.id === nodeId ? { ...node, ...update } : node),
  }
}

async function completeTeamTask(scaffold: WebScaffold, agent: Agent, taskId: TeamTaskId): Promise<void> {
  const pending = scaffold.ctx.agentTeams.getTask(agent, taskId)
  await scaffold.ctx.agentTeams.updateTask(agent, { taskId, expectedRevision: pending.revision, action: 'claim' })
  const claimed = scaffold.ctx.agentTeams.getTask(agent, taskId)
  await scaffold.ctx.agentTeams.updateTask(agent, { taskId, expectedRevision: claimed.revision, action: 'complete' })
}

/**
 * Drive one node to `completed` on the durable control stream, the way a real
 * run would leave it, so the node downstream of it becomes ready.
 *
 * `attempts` is an append-only chain rather than a counter, so the seed appends
 * one attempt carrying this node's run ids and then settles it — the trace view
 * reads those ids back, which is what the reload assertion later checks.
 */
async function seedCompletedNode(scaffold: WebScaffold, agent: Agent, nodeId: DiorNodeId): Promise<void> {
  const current = requireControllerView(scaffold, agent)
  const node = current.nodes.find(item => item.id === nodeId)
  if (node === undefined) throw new Error(`missing Dior node ${nodeId}`)
  const attemptId = `seed-${nodeId}` as NonNullable<typeof node.currentAttemptId>
  const attempt: DiorControllerSnapshot['nodes'][number]['attempts'][number] = {
    id: DiorAttemptId(`seed-${nodeId}`),
    nodeId,
    ordinal: node.attempts.length + 1,
    status: 'running',
    supersedes: null,
    rejectionFeedback: null,
    nodeRunId: `seed-node-run-${nodeId}`,
    leaderRunId: `seed-leader-${nodeId}`,
    workflowRunId: `seed-workflow-${nodeId}`,
  }
  await appendController(scaffold, agent, nextNode(current, nodeId, {
    status: 'running',
    attempts: [...node.attempts, attempt],
    currentAttemptId: attemptId,
    summary: `${nodeId} setup started`,
  }))
  await completeTeamTask(scaffold, agent, node.taskId)
  const running = requireControllerView(scaffold, agent)
  const settledAttempts = (running.nodes.find(item => item.id === nodeId)?.attempts ?? [])
    .map(entry => entry.id === attempt.id
      ? { ...entry, status: 'completed' as const, decision: 'pass' as const }
      : entry)
  await appendController(scaffold, agent, nextNode(running, nodeId, {
    status: 'completed',
    decision: 'pass',
    attempts: settledAttempts,
    summary: `${nodeId} setup passed`,
  }))
}

/**
 * Seed one real, settled turn on the Agent's session and wait for its
 * assistant text to render — the same durable `turn/start`…`turn/end`
 * sequence `agent-team-panel.e2e.ts` drives to reach an active session
 * without a model call. The Conversation shell hides its tab strip and view
 * area for a session that never had a turn (`session.blank`; Chat's own
 * `chatViewDefinition.isActive` explicitly excludes command-only rows) —
 * exactly the state a real user's browser session is in before opening a
 * conversation. This establishes that real precondition so the later
 * `/create-task` command and Dior-agent tab are reached through the product's
 * actual UI, not injected state.
 * @param scaffold - the launched web scaffold.
 * @param agent - the connected workspace's Agent.
 * @param page - the browser page under test.
 * @returns the durable seq of the seeded turn's `turn/end` event, so callers
 * can scope later "Dior opens no model turn" assertions to events after it.
 */
async function openConversation(scaffold: WebScaffold, agent: Agent, page: Page): Promise<number> {
  const greeting = 'Ready.'
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Open the conversation.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  agent.session.append('step/start', { turn: 1, step: 1 })
  agent.session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: greeting }],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    }),
  }, { surfaceOp: 'append' })
  agent.session.append('step/end', { turn: 1, step: 1 })
  const turnEnd = agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await scaffold.ctx.sessions.flush(agent.session)
  await page.getByText(greeting).waitFor({ timeout: 10_000 })
  return turnEnd.seq
}

async function openDiorTab(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Dior-agent', exact: true }).click()
  await page.getByRole('main', { name: 'Dior-agent workspace' }).waitFor({ timeout: 15_000 })
}

/**
 * Assert the board's dynamic shape: lanes keyed by node *state* rather than by
 * a fixed phase list, and one card per GraphSpec node titled with the graph's
 * own data. A freshly provisioned run has every node pending, so `Pending`
 * holds the whole node set and the other lanes are empty — which is what makes
 * the lanes membership-driven rather than positional (AC-007).
 */
async function expectBoardShape(page: Page): Promise<void> {
  const board = page.getByRole('region', { name: 'Node board' }).first()
  await board.waitFor({ timeout: 15_000 })
  for (const lane of ['Pending', 'Ready', 'Running', 'Paused', 'Completed']) {
    await expect.poll(() => board.getByRole('region', { name: lane, exact: true }).count(), { timeout: 10_000 }).toBe(1)
  }
  for (const title of NODE_TITLES) {
    // level: 3 targets the node card's own <h3> (DiorKanban.tsx), not the
    // <h2> lane header.
    await board.getByRole('heading', { name: title, exact: true, level: 3 }).waitFor({ timeout: 10_000 })
  }
}

/**
 * Assert the DAG view renders the graph and its dependency edges. Each edge
 * carries an accessible `<title>` naming both endpoints, so the assertion reads
 * the real edge set rather than counting drawn lines (AC-007).
 */
async function expectGraphShape(page: Page): Promise<void> {
  const graph = page.getByRole('region', { name: 'Dior-agent node dependency graph' }).first()
  await graph.waitFor({ timeout: 15_000 })
  await graph.getByRole('heading', { name: 'Execution graph', exact: true }).waitFor({ timeout: 10_000 })
  // `new-feature`'s five edges, including the fan-out where security-review and
  // host-verify both depend on build-review.
  for (const [from, to] of [
    ['plan', 'plan-audit'],
    ['plan-audit', 'build'],
    ['build', 'build-review'],
    ['build-review', 'security-review'],
    ['build-review', 'host-verify'],
  ]) {
    // Playwright's getByTitle matches title attributes, not SVG <title>
    // children, so the edge set is read through each line's data-testid.
    await expect.poll(
      () => graph.getByTestId(`dior-edge-${from}-${to}`).count(),
      { timeout: 10_000 },
    ).toBeGreaterThan(0)
  }
  await graph.getByText('Execution frontier').waitFor({ timeout: 10_000 })
}

describe('Dior-agent profile overlay', () => {
  it('matches the shipped Host and Web profile layers in install order', () => {
    const overlay = profileEntries(OVERLAY)
    const mirrored = [
      ...profileEntries(AGENT_TEAM_HOST_PATCH),
      ...profileEntries(DIOR_HOST_PATCH),
      ...profileEntries(AGENT_TEAM_WEB_PATCH),
      ...profileEntries(DIOR_WEB_PATCH),
    ]
    // The trailing test-only entries are this suite's own, not a shipped layer.
    expect(overlay.slice(0, mirrored.length)).toEqual(mirrored)
    expect(overlay.slice(mirrored.length)).toEqual(TEST_ONLY_ENTRIES)
  })
})

describe.skipIf(MODE === 'record')('web e2e: Dior-agent HostVerify', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let agent: Agent
  let savedEnvironment: Record<string, string | undefined>
  let codexHome: string | undefined
  let worktreeRoot: string | undefined
  // Durable seq of the seeded setup turn's `turn/end` (see openConversation);
  // scopes the "Dior opens no model turn" assertions to events at or after it.
  let dialogTurnEndSeq: number

  beforeAll(async () => {
    const gitPath = await resolveGitPath()
    codexHome = await mkdtemp(join(tmpdir(), 'dior-web-e2e-codex-'))
    // The worktree manager's `worktreeRoot` is `.required()`, so the profile
    // refuses to load without it.
    worktreeRoot = await mkdtemp(join(tmpdir(), 'dior-web-e2e-worktrees-'))
    savedEnvironment = saveEnv(['DIOR_GIT_PATH', 'DIOR_CODEX_HOME', 'DIOR_WORKTREE_ROOT', ...Object.keys(DIOR_ENV)])
    Object.assign(process.env, DIOR_ENV, {
      DIOR_GIT_PATH: gitPath,
      DIOR_CODEX_HOME: codexHome,
      DIOR_WORKTREE_ROOT: worktreeRoot,
    })
    scaffold = await launchWebScaffold({ extraOverlayPath: OVERLAY, extraInstallAnchors: INSTALL_ANCHORS })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const candidate = scaffold.ctx.agents.list()[0]
    if (candidate === undefined) throw new Error('connected Dior workspace did not create an Agent')
    agent = candidate
    dialogTurnEndSeq = await openConversation(scaffold, agent, page)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    if (savedEnvironment !== undefined) restoreEnv(savedEnvironment)
    if (codexHome !== undefined) await rm(codexHome, { recursive: true, force: true })
    if (worktreeRoot !== undefined) await rm(worktreeRoot, { recursive: true, force: true })
  })

  it('creates a Dior run through the real slash command and renders its graph across dynamic lanes', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-dior-agent-board'))
    const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
    await composer.fill('/create-task')
    await composer.press('Enter')
    await expect.poll(() => composer.textContent()).toBe('/create-task ')
    // `--target-branch` is mandatory: Dior-agent never defaults to main or
    // master, so the real command line the user types carries it.
    await composer.pressSequentially(`${OBJECTIVE} --target-branch ${TARGET_BRANCH}`)
    await composer.press('Enter')
    await expect.poll(() => createTaskOutcome(agent.session.events)?.kind, { timeout: 15_000 }).toBe('success')
    const outcome = createTaskOutcome(agent.session.events)
    // The command names the workflow it selected and the reason it recorded.
    expect(outcome?.text).toMatch(
      /^Dior-agent run dior-run-.* created \(workflow: new-feature, reason: selected new-feature:.*, /u,
    )
    expect(outcome?.text).toMatch(
      /nodes: 6, status: (provisioning|ready)\)\.$/u,
    )
    await waitForDiorReady(scaffold, agent)
    assertNoModelOrTurnEvents(agent.session.events, dialogTurnEndSeq)

    const verification = await createCleanRepository(scaffold, process.env.DIOR_GIT_PATH ?? '')
    await scaffold.ctx.diorController.configureVerification(agent, { expectedRevision: 0, verification })
    await openDiorTab(page)
    await expectBoardShape(page)
    await expectGraphShape(page)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 90_000)

  it('runs deterministic HostVerify from the browser and persists evidence, Goal completion, and trace reload', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-dior-agent-host-verify'))
    for (const node of SETUP_NODES) await seedCompletedNode(scaffold, agent, node)
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    // The HostVerify card is found by its GraphSpec title, which is the node's
    // own data — the board renders titles as content, not locale keys.
    const hostVerifyCard = page.locator('article').filter({ hasText: 'Host verification' })
    await expect.poll(() => hostVerifyCard.getByText('Ready').count(), { timeout: 15_000 }).toBe(1)
    await hostVerifyCard.getByRole('button', { name: 'Start', exact: true }).click()
    await expect.poll(() => {
      const view = scaffold.ctx.diorController.view(agent)
      return view?.nodes.find(node => node.id === 'host-verify')?.status
    }, { timeout: 30_000 }).toBe('completed')

    await page.getByText('Host verification passed').first().waitFor({ timeout: 15_000 })
    const evidence = page.getByRole('region', { name: 'Host evidence' })
    await evidence.getByText('Worktree').waitFor()
    await evidence.getByText('Artifact').waitFor()
    await evidence.getByText('Host', { exact: true }).waitFor()
    await expect.poll(() => evidence.getByText('Pass', { exact: true }).count(), { timeout: 10_000 }).toBe(3)
    await page.getByRole('region', { name: 'Dior-agent calling trace' }).getByText('seed-workflow-build-review').waitFor()

    // HostVerify records its own receipt either way, so a passing gate leaves
    // a `host_verify` receipt a reader can see (AC-016).
    const receipts = page.getByRole('region', { name: 'Verification receipts' })
    await receipts.getByText('HostVerify').waitFor({ timeout: 10_000 })

    const completed = requireControllerView(scaffold, agent)
    expect(completed.goalCompleted).toBe(true)
    expect(completed.goalCurrent?.phase).toBe('complete')
    // The evidence names the node that produced it: HostVerify is one node kind
    // the graph places, not a fixed fifth phase.
    expect(completed.hostEvidence).toEqual({
      nodeId: 'host-verify',
      worktreePassed: true,
      artifactPassed: true,
      hostPassed: true,
      failureCodes: [],
    })
    expect(completed.nodes.map(node => node.id)).toEqual(NODES)
    expect(completed.nodes.every(node => node.status === 'completed')).toBe(true)
    expect(completed.receipts?.some(receipt => receipt.kind === 'host_verify' && receipt.passed)).toBe(true)
    assertNoModelOrTurnEvents(agent.session.events, dialogTurnEndSeq)

    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await page.getByText('Goal status: Complete').waitFor({ timeout: 10_000 })
    const warningStart = tripwire.warnings.length
    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    await openDiorTab(page)
    await page.getByText('Goal status: Complete').waitFor({ timeout: 15_000 })
    await page.getByRole('region', { name: 'Dior-agent calling trace' }).getByText('seed-workflow-build-review').waitFor()
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)
})
