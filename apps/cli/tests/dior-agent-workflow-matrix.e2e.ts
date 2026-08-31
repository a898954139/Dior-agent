/**
 * Six-workflow deterministic matrix for the private Dior-agent profile
 * (AC-022, AC-002, AC-005, AC-013, AC-015).
 *
 * Each case boots a real `dsh` subprocess against a real temporary Git
 * repository with a local bare remote, provisions one run through the real
 * `/create-task` command, and asserts against what the services actually hold:
 * the workflow the catalog selected and the reason it recorded, the exact node
 * set the GraphSpec materialized into, and the exact `blockedBy` edges Agent
 * Teams created for those nodes. The blocker edges are read back from Team task
 * records and translated into node ids by the driver, so a passing assertion
 * means materialization really produced that DAG rather than that the fixture
 * restated its own input.
 *
 * No model is contacted in any case: `DEEPSEEK_API_KEY` is empty, the LLM
 * plugin is disabled, and the driver calls the Dior services directly.
 */

import { execFile as execFileCallback } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { execa } from 'execa'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'

const execFile = promisify(execFileCallback)
const dshBinScript = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const driverPlugin = pathToFileURL(fileURLToPath(
  new URL('./fixtures/dior-workflow-matrix-driver.mjs', import.meta.url),
)).href
const pullRequestClient = fileURLToPath(new URL('./fixtures/dior-crash-replay-gh.mjs', import.meta.url))

const REPORT_PREFIX = 'WORKFLOW_MATRIX_REPORT '
const TARGET_BRANCH = 'main'
const TASK_BRANCH = 'dior/workflow-matrix'
const PASS_TIMEOUT_MS = 120_000

/** One node as the driver read it back from the controller and Agent Teams. */
interface ReportNode {
  readonly id: string
  readonly kind: string
  readonly status: string
  readonly profile: { readonly provider: string; readonly model: string; readonly reasoningEffort: string }
  readonly taskSubject: string | null
  readonly blockedBy: readonly string[]
  readonly ready: boolean
}

/** What one driver pass reported about the run it provisioned. */
interface MatrixReport {
  readonly mode: string
  readonly commandText: string
  readonly selection: { readonly id: string; readonly reason: string; readonly ambiguous: boolean }
  readonly graph: { readonly workflowDefinitionId: string; readonly selectionReason: string }
  readonly coreStatus: string
  readonly runState: string
  readonly revision: number
  readonly nodes: readonly ReportNode[]
  readonly git: {
    readonly nodeId: string
    readonly commit: { readonly sha: string; readonly alreadyPresent: boolean }
    readonly push: { readonly ref: string; readonly alreadyPresent: boolean }
    readonly pullRequest: { readonly url: string; readonly alreadyPresent: boolean }
  } | null
  readonly contradiction: {
    readonly hostVerifyNodeId: string
    readonly ok: boolean
    readonly claimedPassed: boolean
    readonly receipt: { readonly kind: string; readonly passed: boolean; readonly failureCodes: readonly string[] } | null
    readonly observedExitCode: number | null
    readonly failures: readonly string[]
  } | null
  readonly rejection: {
    readonly reviewNodeId: string
    readonly sourceNodeId: string
    readonly sourceStatusAfterStart: string | null
    readonly sourceAttemptsAfterStart: number
    readonly reviewStatusAfterStart: string | null
    /** The controller error code refusing a start on a still-blocked node. */
    readonly blockedReviewStart: string | null
    readonly nodes: readonly {
      readonly id: string
      readonly kind: string
      readonly status: string
      readonly decision: string | null
      readonly attempts: readonly {
        readonly id: string
        readonly ordinal: number
        readonly supersedes: string | null
        readonly status: string
        readonly outputArtifacts: number
      }[]
    }[]
  } | null
  readonly gitEvidence: {
    readonly commit: { readonly sha: string } | null
    readonly push: { readonly ref: string } | null
    readonly pullRequest: { readonly url: string } | null
  } | null
}

/** Everything one case allocated, so cleanup removes it whether or not the case passed. */
interface Fixture {
  readonly root: string
  readonly repository: string
  readonly remote: string
  readonly sessions: string
  readonly prStateFile: string
  readonly failingTest: string
  readonly gitPath: string
  readonly launchEnv: Record<string, string>
}

const fixtures: Fixture[] = []

afterEach(async () => {
  await killStragglers()
  const allocated = fixtures.splice(0, fixtures.length)
  await Promise.all(allocated.map(fixture => rm(fixture.root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  })))
})

/**
 * Kill any dsh subprocess this suite's temp roots left behind. `pkill -f`
 * matches on the temp root, so it can never reach a developer's own dsh.
 */
async function killStragglers(): Promise<void> {
  for (const fixture of fixtures) {
    await execFile('/usr/bin/pkill', ['-KILL', '-f', fixture.root]).catch(() => undefined)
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

/** Run one Git command in a directory with a fixed identity and no user config. */
async function git(gitPath: string, cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile(gitPath, args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Dior Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Dior Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    },
  })
  return stdout
}

/**
 * Build a temporary repository with a local bare remote and a `dsh` profile
 * layering the private Dior-agent Host bundle plus the matrix driver.
 *
 * `runId` is the stable run identity a `git`-mode pass writes into its commit
 * trailer; `objective` is what `/create-task` classifies.
 */
async function makeFixture(objective: string, runId: string): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dior-matrix-')))
  const gitPath = await resolveGitPath()
  const repository = join(root, 'repo')
  const remote = join(root, 'remote.git')
  const home = join(root, '.dsh')
  const sessions = join(home, 'sessions')
  const profileDir = join(home, 'profiles', 'matrix')
  const codexHome = join(root, '.codex-isolated')
  const worktreeRoot = join(root, 'worktrees')
  const memoryRoot = join(home, 'dior-agent')
  const prStateFile = join(root, 'pull-requests.json')
  const failingTest = join(root, 'failing-test.sh')

  await mkdir(repository, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(codexHome, { recursive: true })
  await mkdir(worktreeRoot, { recursive: true })
  // Dior memory treats its root as a trusted boundary and refuses to create it.
  await mkdir(memoryRoot, { recursive: true })

  // The declared "test command" the contradiction case re-runs. It exits
  // non-zero, which is the fact the gateway derives its verdict from — the
  // node's claim that tests passed is contradicted by this real exit code.
  await writeFile(failingTest, '#!/bin/sh\necho "1 test failed" >&2\nexit 1\n')
  await chmod(failingTest, 0o755)

  await git(gitPath, root, 'init', '--bare', `--initial-branch=${TARGET_BRANCH}`, remote)
  await git(gitPath, root, 'init', `--initial-branch=${TARGET_BRANCH}`, repository)
  await writeFile(join(repository, 'README.md'), 'workflow matrix fixture\n')
  await git(gitPath, repository, 'add', 'README.md')
  await git(gitPath, repository, 'commit', '--no-verify', '--message', 'chore: seed the fixture repository')
  await git(gitPath, repository, 'remote', 'add', 'origin', remote)
  await git(gitPath, repository, 'push', 'origin', TARGET_BRANCH)
  await git(gitPath, repository, 'checkout', '-b', TASK_BRANCH)
  await writeFile(join(repository, 'artifact.txt'), `dior workflow matrix ${runId}\n`)

  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-matrix',
    private: true,
    dependencies: {
      '@deepseek-ai/dsh-experimental-agent-team-profile': 'workspace:^',
      '@deepseek-ai/dsh-experimental-dior-agent-profile': 'workspace:^',
    },
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-experimental-agent-team-profile',
          '@deepseek-ai/dsh-experimental-dior-agent-profile',
        ],
      },
    },
  }, undefined, 2) + '\n')

  await writeFile(join(profileDir, 'cordis.patch.yml'), [
    '- id: llm-deepseek',
    '  disabled: true',
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: '${sessions}'`,
    '    compression: none',
    '- insert:',
    '    - id: dior-workflow-matrix-driver',
    `      name: '${driverPlugin}'`,
    '      config:',
    `        objective: '${objective}'`,
    `        repository: '${repository}'`,
    `        targetBranch: '${TARGET_BRANCH}'`,
    `        runId: '${runId}'`,
    `        branch: '${TASK_BRANCH}'`,
    `        remote: '${remote}'`,
    `        testCommand: '${failingTest}'`,
    '',
  ].join('\n'))

  const fixture: Fixture = {
    root,
    repository,
    remote,
    sessions,
    prStateFile,
    failingTest,
    gitPath,
    launchEnv: {
      DSH_HOME: home,
      DSH_AGENTS_HOME: join(root, '.agents'),
      DSH_TELEMETRY_DISABLED: '1',
      DEEPSEEK_API_KEY: '',
      DIOR_GIT_PATH: gitPath,
      DIOR_GH_PATH: pullRequestClient,
      DIOR_FIXTURE_PR_STATE: prStateFile,
      DIOR_CODEX_HOME: codexHome,
      DIOR_WORKTREE_ROOT: worktreeRoot,
      DIOR_REASONING_PROVIDER: 'deepseek',
      DIOR_REASONING_MODEL: 'fixture-reasoning-model',
      DIOR_REASONING_REASONING_EFFORT: 'fixture-reasoning-effort',
      DIOR_CRITIQUE_PROVIDER: 'deepseek',
      DIOR_CRITIQUE_MODEL: 'fixture-critique-model',
      DIOR_CRITIQUE_REASONING_EFFORT: 'fixture-critique-effort',
      DIOR_IMPLEMENTATION_PROVIDER: 'deepseek',
      DIOR_IMPLEMENTATION_MODEL: 'fixture-implementation-model',
      DIOR_IMPLEMENTATION_REASONING_EFFORT: 'fixture-implementation-effort',
      NODE_OPTIONS: [
        process.env.NODE_OPTIONS,
        '--disable-warning=ExperimentalWarning',
        '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
      ].filter(Boolean).join(' '),
    },
  }
  fixtures.push(fixture)
  return fixture
}

/** Boot dsh against the fixture in one mode and collect what it reported. */
async function runPass(fixture: Fixture, mode: string): Promise<MatrixReport> {
  const launch = resolveExampleLaunch({
    srcBin: dshBinScript,
    configArgs: ['--profile', 'matrix'],
    tsconfigPath,
    env: { ...fixture.launchEnv, DIOR_MATRIX_MODE: mode },
  })
  const result = await execa(launch.command, launch.args, {
    cwd: fixture.repository,
    env: launch.env,
    input: '',
    timeout: PASS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    reject: false,
  })
  expect(
    result.exitCode,
    `dsh matrix profile exited unexpectedly.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  ).toBe(0)
  const line = result.stdout.split('\n').find(candidate => candidate.startsWith(REPORT_PREFIX))
  expect(line, `the pass printed no matrix report.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBeDefined()
  return JSON.parse((line as string).slice(REPORT_PREFIX.length)) as MatrixReport
}

/** Every durable event in the run's single session log. */
async function sessionEvents(fixture: Fixture): Promise<Record<string, unknown>[]> {
  const files = (await readdir(fixture.sessions, { recursive: true })).filter(file => file.endsWith('.jsonl'))
  const contents = await Promise.all(files.map(file => readFile(join(fixture.sessions, file), 'utf8')))
  return contents.flatMap(content => content.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>))
}

/** The node id → sorted blocker node ids map the run actually materialized. */
function edges(report: MatrixReport): Record<string, readonly string[]> {
  return Object.fromEntries(report.nodes.map(node => [node.id, node.blockedBy]))
}

/** Assert no model was contacted during the pass. */
function expectNoModelTurn(events: readonly Record<string, unknown>[]): void {
  const types = events.map(event => event.type)
  for (const forbidden of ['turn/start', 'step/start', 'request/header', 'assistant/chunk']) {
    expect(types, `a keyless matrix case must not reach a model (${forbidden})`).not.toContain(forbidden)
  }
}

/**
 * One case of the matrix: the objective, the workflow it must select, and the
 * exact graph that selection must materialize into.
 *
 * The expected edges are written out per definition rather than derived from
 * the catalog, so a change to a definition's shape fails this suite instead of
 * silently redefining what it proves.
 */
interface MatrixCase {
  readonly name: string
  readonly objective: string
  readonly workflow: string
  readonly evidence: string
  readonly mutating: boolean
  readonly edges: Readonly<Record<string, readonly string[]>>
}

const MATRIX: readonly MatrixCase[] = [
  {
    name: 'bug-fix',
    objective: 'fix the broken parser crash on empty input',
    workflow: 'bug-fix',
    evidence: 'reports a defect to reproduce and repair',
    mutating: true,
    edges: {
      diagnose: [],
      reproduce: ['diagnose'],
      'reproduction-review': ['reproduce'],
      repair: ['reproduction-review'],
      'repair-review': ['repair'],
      'security-review': ['repair-review'],
      'host-verify': ['repair-review'],
    },
  },
  {
    name: 'new-feature',
    objective: 'add a new export format feature',
    workflow: 'new-feature',
    evidence: 'asks for behavior that does not exist yet',
    mutating: true,
    edges: {
      plan: [],
      'plan-audit': ['plan'],
      build: ['plan-audit'],
      'build-review': ['build'],
      'security-review': ['build-review'],
      'host-verify': ['build-review'],
    },
  },
  {
    name: 'behavior-change',
    objective: 'modify the retry policy to use exponential backoff',
    workflow: 'behavior-change',
    evidence: 'asks to alter behavior that already exists',
    mutating: true,
    edges: {
      'capture-current': [],
      'plan-change': ['capture-current'],
      'change-audit': ['plan-change'],
      'apply-change': ['change-audit'],
      'change-review': ['apply-change'],
      'security-review': ['change-review'],
      'host-verify': ['change-review'],
    },
  },
  {
    name: 'refactor',
    objective: 'refactor the session store into smaller modules',
    workflow: 'refactor',
    evidence: 'asks to restructure code without changing behavior',
    mutating: true,
    edges: {
      survey: [],
      'pin-behavior': ['survey'],
      'pin-review': ['pin-behavior'],
      restructure: ['pin-review'],
      'restructure-review': ['restructure'],
      'security-review': ['restructure-review'],
      'host-verify': ['restructure-review'],
    },
  },
  {
    name: 'research',
    objective: 'investigate why the scheduler drops tasks under load',
    workflow: 'research',
    evidence: 'asks a question about existing code rather than for a change',
    mutating: false,
    edges: {
      'frame-question': [],
      'investigate-code': ['frame-question'],
      'investigate-history': ['frame-question'],
      synthesize: ['investigate-code', 'investigate-history'],
    },
  },
  {
    name: 'mvp',
    objective: 'build an mvp for the billing dashboard',
    workflow: 'mvp',
    evidence: 'asks for a new minimum product built from nothing',
    mutating: true,
    edges: {
      scope: [],
      'scope-audit': ['scope'],
      'build-core': ['scope-audit'],
      'build-surface': ['scope-audit'],
      'core-review': ['build-core'],
      'surface-review': ['build-surface'],
      integrate: ['core-review', 'surface-review'],
      'integration-review': ['integrate'],
      'security-review': ['integration-review'],
      'host-verify': ['integration-review'],
    },
  },
]

describe('Dior-agent six-workflow matrix', () => {
  for (const workflowCase of MATRIX) {
    it(`selects and materializes the ${workflowCase.name} workflow`, async () => {
      const fixture = await makeFixture(workflowCase.objective, `dior-run-${workflowCase.name}`)
      const report = await runPass(fixture, 'provision')

      // The catalog's decision, recorded on the run rather than inferred.
      expect(report.selection.id).toBe(workflowCase.workflow)
      expect(report.selection.ambiguous).toBe(false)
      expect(report.selection.reason).toContain(`selected ${workflowCase.workflow}`)
      expect(report.selection.reason).toContain(workflowCase.evidence)
      // The reason the run carries is the reason the selector produced.
      expect(report.graph.workflowDefinitionId).toBe(workflowCase.workflow)
      expect(report.graph.selectionReason).toBe(report.selection.reason)
      expect(report.commandText).toContain(`workflow: ${workflowCase.workflow}`)

      // The exact node set, and the exact blocker edges Agent Teams holds.
      expect(edges(report)).toEqual(workflowCase.edges)
      expect(report.nodes).toHaveLength(Object.keys(workflowCase.edges).length)
      expect(report.coreStatus).toBe('ready')

      // Every node's Team task subject is its node kind, and exactly the
      // source nodes are ready — which is what makes the DAG live rather than
      // a drawing (AC-005).
      for (const node of report.nodes) {
        expect(node.taskSubject, `node ${node.id} carries its kind as the Team subject`).toBe(node.kind)
        expect(node.status).toBe('pending')
        expect(node.ready).toBe(node.blockedBy.length === 0)
      }

      // Only a mutating definition carries the review and verification chain.
      const kinds = report.nodes.map(node => node.kind)
      expect(kinds.includes('host_verify')).toBe(workflowCase.mutating)
      expect(kinds.includes('security_review')).toBe(workflowCase.mutating)

      // The deployment's profile catalog governs the nodes, not catalog
      // placeholders: the fixture bound these three roles through the profile
      // patch, so a node reading `catalog-default` would mean the binding was
      // ignored (AC-006, AC-009).
      const byId = new Map(report.nodes.map(node => [node.id, node]))
      for (const node of report.nodes) {
        expect(node.profile.model, `node ${node.id} model`).not.toBe('catalog-default')
      }
      const hostVerify = report.nodes.find(node => node.kind === 'host_verify')
      if (hostVerify !== undefined) expect(hostVerify.profile.model).toBe('host-verify')
      expect(byId.size).toBe(report.nodes.length)

      const events = await sessionEvents(fixture)
      expectNoModelTurn(events)
      const taskEvents = events.filter(event => event.type === 'team/task')
      expect(taskEvents.length).toBeGreaterThanOrEqual(report.nodes.length)
      expect(events.filter(event => event.type === 'command/run')).toHaveLength(1)
    }, 200_000)
  }

  it('completes a bounded custom composition with the mandatory review chain appended', async () => {
    const fixture = await makeFixture('compose a bounded custom workflow', 'dior-run-custom')
    const report = await runPass(fixture, 'custom')

    // The composer owns the three closing nodes; the caller contributed only
    // the two work nodes, and could not have supplied a review even by asking.
    expect(edges(report)).toEqual({
      'contributed-plan': [],
      'contributed-build': ['contributed-plan'],
      'composed-review': ['contributed-build'],
      'composed-security-review': ['composed-review'],
      'composed-host-verify': ['composed-review'],
    })
    expect(report.graph.workflowDefinitionId).toBe('custom')
    expect(report.coreStatus).toBe('ready')

    const kinds = new Map(report.nodes.map(node => [node.id, node.kind]))
    expect(kinds.get('composed-review')).toBe('review')
    expect(kinds.get('composed-security-review')).toBe('security_review')
    expect(kinds.get('composed-host-verify')).toBe('host_verify')

    expectNoModelTurn(await sessionEvents(fixture))
  }, 200_000)

  it('records commit, push, and pull-request evidence against a real remote', async () => {
    const fixture = await makeFixture('fix the broken release packaging', 'dior-run-git')
    const report = await runPass(fixture, 'git')

    expect(report.git, 'the git-mode pass reported no mutations').not.toBeNull()
    const evidence = report.git as NonNullable<MatrixReport['git']>

    // The commit exists in the repository, carrying this run's trailer — read
    // back with plain Git rather than trusted from the driver's report.
    const committed = (await git(
      fixture.gitPath,
      fixture.repository,
      'rev-list',
      '--fixed-strings',
      '--grep=Dior-Run: dior-run-git',
      TASK_BRANCH,
    )).split('\n').filter(Boolean)
    expect(committed).toEqual([evidence.commit.sha])
    expect(evidence.commit.alreadyPresent).toBe(false)

    // The bare remote's task branch really stands at that commit.
    const remoteRef = (await git(fixture.gitPath, fixture.repository, 'ls-remote', fixture.remote, `refs/heads/${TASK_BRANCH}`)).trim()
    expect(remoteRef.split(/\s+/u)[0]).toBe(evidence.commit.sha)
    expect(evidence.push.alreadyPresent).toBe(false)

    // The pull request was opened exactly once through the transport double,
    // and its URL is what the controller projects as git evidence (AC-020).
    const state = JSON.parse(await readFile(fixture.prStateFile, 'utf8')) as { calls: string[][] }
    expect(state.calls.filter(call => call[1] === 'create')).toHaveLength(1)
    expect(evidence.pullRequest.url).toMatch(/^https:\/\//u)
    expect(report.gitEvidence?.commit?.sha).toBe(evidence.commit.sha)
    expect(report.gitEvidence?.pullRequest?.url).toBe(evidence.pullRequest.url)

    // The gateway never merges, deploys, or deletes a branch (AC-021).
    for (const call of state.calls) {
      expect(call).not.toContain('merge')
    }

    expectNoModelTurn(await sessionEvents(fixture))
  }, 200_000)

  it('rejects a node whose passing test claim the independent re-derivation contradicts', async () => {
    const fixture = await makeFixture('fix the failing checkout test', 'dior-run-contradiction')
    const report = await runPass(fixture, 'contradiction')

    expect(report.contradiction, 'the contradiction pass reported no verification').not.toBeNull()
    const derived = report.contradiction as NonNullable<MatrixReport['contradiction']>

    // The node claimed its tests passed.
    expect(derived.claimedPassed).toBe(true)
    // The gateway ran the declared command itself and observed a failure.
    expect(derived.observedExitCode).toBe(1)
    // The receipt is derived from that exit code, never from the claim, so it
    // does not pass — and it names the contradiction explicitly (AC-015).
    expect(derived.ok).toBe(false)
    expect(derived.receipt?.kind).toBe('test')
    expect(derived.receipt?.passed).toBe(false)
    expect(derived.receipt?.failureCodes).toContain('test-command-failed')
    expect(derived.receipt?.failureCodes).toContain('test-claim-contradiction')
    expect(derived.failures.length).toBeGreaterThan(0)

    expectNoModelTurn(await sessionEvents(fixture))
  }, 200_000)

  it('appends a superseding attempt on retry and never rewrites the prior one', async () => {
    const fixture = await makeFixture('fix the broken checkout defect', 'dior-run-rejection')
    const report = await runPass(fixture, 'rejection')

    expect(report.rejection, 'the rejection pass reported no attempt chain').not.toBeNull()
    const rejection = report.rejection as NonNullable<MatrixReport['rejection']>

    // The graph's frontier is enforced, not advisory: a review node whose
    // predecessors have not completed cannot be started at all (AC-005).
    expect(rejection.reviewStatusAfterStart).toBe('pending')
    expect(rejection.blockedReviewStart).toBe('DIOR_CONTROLLER_NODE_NOT_READY')

    // The source node was startable and settled without a model.
    expect(rejection.sourceStatusAfterStart).toBe('failed')
    expect(rejection.sourceAttemptsAfterStart).toBe(1)

    const producer = rejection.nodes.find(node => node.id === rejection.sourceNodeId)
    expect(producer, `no node matched ${rejection.sourceNodeId}`).toBeDefined()
    const attempts = (producer as NonNullable<typeof producer>).attempts

    // The retry appended a second attempt rather than replacing the first: the
    // chain names its predecessor, ordinals ascend, and every id is distinct
    // (AC-010, AC-013).
    expect(attempts).toHaveLength(2)
    expect(attempts[0]?.ordinal).toBe(1)
    expect(attempts[0]?.supersedes).toBeNull()
    expect(attempts[1]?.ordinal).toBe(2)
    expect(attempts[1]?.supersedes).toBe(attempts[0]?.id)
    expect(new Set(attempts.map(attempt => attempt.id)).size).toBe(2)

    // Artifacts appear only from authorized producers. No node here completed,
    // so no attempt may carry an artifact — a non-mutating or unfinished node
    // producing one would mean the manifest is not gated on authorization.
    for (const node of rejection.nodes) {
      for (const attempt of node.attempts) {
        expect(
          attempt.outputArtifacts,
          `node ${node.id} attempt ${attempt.ordinal} produced artifacts without completing`,
        ).toBe(0)
      }
    }

    // Nodes downstream of the retried producer stay pending; the retry reopened
    // the producer without advancing anything that depends on it.
    const downstream = rejection.nodes.filter(node => node.id !== rejection.sourceNodeId)
    for (const node of downstream) {
      expect(node.status, `node ${node.id} should be untouched`).toBe('pending')
      expect(node.attempts).toHaveLength(0)
    }

    expectNoModelTurn(await sessionEvents(fixture))
  }, 200_000)
})
