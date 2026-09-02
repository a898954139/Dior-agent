/**
 * Automatic execution and delivery for the private Dior-agent Web profile
 * (AC-006, AC-019, AC-020, AC-021).
 *
 * Every other Dior e2e drives the run: the workflow-matrix driver starts each
 * node and calls the git gateway itself, which proves the services work but
 * says nothing about whether the product drives them. This case removes the
 * driver. It boots a real `dsh` subprocess against a real temporary Git
 * repository with a local bare remote, composes the shipped Web profile layer —
 * the one that sets `autoContinue: true` — provisions one run through the real
 * `/create-task`, and then calls nothing at all. Whatever the run reaches, it
 * reaches on its own.
 *
 * Node execution is deterministic: the shipped `dior-node-runner` row is
 * disabled and a stub under the same service name settles nodes from fixture
 * decisions, writing the objective's file into each mutating attempt's isolated
 * worktree so HostVerify, commit staging, and the pushed branch see real
 * content. The controller's contract with that seam is untouched — lineage,
 * decisions, and every gate still apply — and the real runner keeps its own
 * coverage elsewhere.
 *
 * No model is contacted: `DEEPSEEK_API_KEY` is empty, the LLM plugin is
 * disabled, and no turn is ever started.
 */

import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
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
  new URL('./fixtures/dior-auto-delivery-driver.mjs', import.meta.url),
)).href
const pullRequestClient = fileURLToPath(new URL('./fixtures/dior-crash-replay-gh.mjs', import.meta.url))

const REPORT_PREFIX = 'AUTO_DELIVERY_REPORT '
const TARGET_BRANCH = 'main'
const PASS_TIMEOUT_MS = 180_000
// A feature objective, so the deterministic selector classifies it `new-feature`
// — a graph whose mutating `build` node makes delivery meaningful.
const OBJECTIVE = 'Add a new feature: a greeting file for the Dior auto delivery case'
const ARTIFACT_PATH = 'hello.txt'
const ARTIFACT_CONTENT = 'Hello from Dior.\n'

/** What the driver reported about the run it provisioned and then left alone. */
interface AutoDeliveryReport {
  readonly commandText: string
  readonly runState: string | null
  readonly blockedReason: string | null
  readonly goalCompleted: boolean | null
  readonly startedByController: readonly string[]
  readonly nodes: readonly { readonly id: string; readonly kind: string; readonly status: string; readonly attempts: number }[]
  readonly hostEvidence: {
    readonly nodeId: string
    readonly worktreePassed: boolean
    readonly artifactPassed: boolean
    readonly hostPassed: boolean
    readonly failureCodes: readonly string[]
  } | null
  readonly gitEvidence: {
    readonly commit: { readonly sha: string } | null
    readonly push: { readonly ref: string } | null
    readonly pullRequest: { readonly url: string } | null
  } | null
  readonly receipts: readonly { readonly kind: string; readonly passed: boolean; readonly failureCodes: readonly string[] }[]
  readonly timedOut: boolean
}

interface Fixture {
  readonly root: string
  readonly repository: string
  readonly remote: string
  readonly sessions: string
  readonly prStateFile: string
  readonly gitPath: string
  readonly launchEnv: Record<string, string>
}

const fixtures: Fixture[] = []

afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop() as Fixture
    await rm(fixture.root, { recursive: true, force: true })
  }
})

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
    },
  })
  return stdout
}

async function makeFixture(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dior-auto-delivery-')))
  const gitPath = await resolveGitPath()
  const repository = join(root, 'repo')
  const remote = join(root, 'remote.git')
  const home = join(root, '.dsh')
  const sessions = join(home, 'sessions')
  const profileDir = join(home, 'profiles', 'auto')
  const codexHome = join(root, '.codex-isolated')
  const worktreeRoot = join(root, 'worktrees')
  const memoryRoot = join(home, 'dior-agent')
  const prStateFile = join(root, 'pull-requests.json')
  const passingTest = join(root, 'passing-test.sh')

  await mkdir(repository, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(codexHome, { recursive: true })
  await mkdir(worktreeRoot, { recursive: true })
  // Dior memory treats its root as a trusted boundary and refuses to create it.
  await mkdir(memoryRoot, { recursive: true })

  // The declared test command HostVerify re-derives through the gateway. It
  // exits zero, so the receipt it produces is what the delivery commit's
  // `Checks run:` line is rendered from.
  await writeFile(passingTest, '#!/bin/sh\necho "1 test passed"\nexit 0\n')
  await chmod(passingTest, 0o755)

  await git(gitPath, root, 'init', '--bare', `--initial-branch=${TARGET_BRANCH}`, remote)
  await git(gitPath, root, 'init', `--initial-branch=${TARGET_BRANCH}`, repository)
  await writeFile(join(repository, 'README.md'), 'auto delivery fixture\n')
  await git(gitPath, repository, 'add', 'README.md')
  await git(gitPath, repository, 'commit', '--no-verify', '--message', 'chore: seed the fixture repository')
  await git(gitPath, repository, 'remote', 'add', 'origin', remote)
  await git(gitPath, repository, 'push', 'origin', TARGET_BRANCH)
  // The commit an attempt worktree stands on, and the digest the artifact leg
  // of HostVerify checks the written file against.
  const baseHead = (await git(gitPath, repository, 'rev-parse', 'HEAD')).trim()
  const artifactSha256 = createHash('sha256').update(ARTIFACT_CONTENT).digest('hex')

  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-auto',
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
    // The shipped Web layer's own automatic-execution row, applied here over the
    // Host layers. This case exists to prove that row does what it claims, so it
    // is copied verbatim rather than inferred.
    '- id: dior-controller',
    '  config:',
    '    autoContinue: true',
    // Node execution is the stub's, not a provider's: disabling the shipped row
    // leaves exactly one service registered under `diorNodeRunner`.
    '- id: dior-node-runner',
    '  disabled: true',
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: '${sessions}'`,
    '    compression: none',
    '- insert:',
    '    - id: dior-auto-delivery-driver',
    `      name: '${driverPlugin}'`,
    '      config:',
    `        objective: '${OBJECTIVE}'`,
    `        repository: '${repository}'`,
    `        targetBranch: '${TARGET_BRANCH}'`,
    `        artifactPath: '${ARTIFACT_PATH}'`,
    `        artifactContent: "${ARTIFACT_CONTENT.replace(/\n/gu, '\\n')}"`,
    `        artifactSha256: '${artifactSha256}'`,
    `        worktreeRoot: '${worktreeRoot}'`,
    `        workspaceRoot: '${root}'`,
    `        baseHead: '${baseHead}'`,
    `        testCommand: '${passingTest}'`,
    '        settleTimeoutMs: 120000',
    '',
  ].join('\n'))

  const fixture: Fixture = {
    root,
    repository,
    remote,
    sessions,
    prStateFile,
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

/** Boot dsh against the fixture and collect what the untouched run reached. */
async function runPass(fixture: Fixture): Promise<AutoDeliveryReport> {
  const launch = resolveExampleLaunch({
    srcBin: dshBinScript,
    configArgs: ['--profile', 'auto'],
    tsconfigPath,
    env: fixture.launchEnv,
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
    `dsh auto profile exited unexpectedly.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  ).toBe(0)
  const line = result.stdout.split('\n').find(candidate => candidate.startsWith(REPORT_PREFIX))
  expect(line, `the pass printed no auto-delivery report.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBeDefined()
  return JSON.parse((line as string).slice(REPORT_PREFIX.length)) as AutoDeliveryReport
}

/** Every durable event in the run's single session log. */
async function sessionEvents(fixture: Fixture): Promise<Record<string, unknown>[]> {
  const files = (await readdir(fixture.sessions, { recursive: true })).filter(file => file.endsWith('.jsonl'))
  const contents = await Promise.all(files.map(file => readFile(join(fixture.sessions, file), 'utf8')))
  return contents.flatMap(content => content.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>))
}

describe('dsh with the private Dior-agent Web profile automatic execution enabled', () => {
  it('runs a created task to a delivered pull request without any per-node call', async () => {
    const fixture = await makeFixture()
    const report = await runPass(fixture)

    // The run stopped because it finished, not because the fixture gave up.
    expect(report.timedOut, `the run never left "running": ${JSON.stringify(report, undefined, 2)}`).toBe(false)
    expect(report.blockedReason, `the run blocked: ${JSON.stringify(report, undefined, 2)}`).toBeNull()
    expect(report.runState).toBe('complete')
    expect(report.goalCompleted).toBe(true)

    // AC-006: every node the graph placed was started by the controller itself.
    // The driver made no startNode call, so this list is entirely its doing.
    expect(report.startedByController.length).toBeGreaterThan(0)
    const executed = report.nodes.filter(node => node.status === 'completed').map(node => node.id)
    expect(executed).toEqual(expect.arrayContaining([...report.startedByController]))
    // A conditional node the trigger never fired stays unstarted, and never
    // holds the goal open (AC-014).
    for (const node of report.nodes) {
      expect(['completed', 'pending']).toContain(node.status)
    }

    // AC-015: HostVerify's three legs all passed on real repository state.
    expect(report.hostEvidence).toMatchObject({
      worktreePassed: true,
      artifactPassed: true,
      hostPassed: true,
      failureCodes: [],
    })
    // The declared test command was re-derived through the gateway, and its
    // receipt is what the delivery commit's `Checks run:` line rests on.
    expect(report.receipts.some(receipt => receipt.kind === 'host_verify' && receipt.passed)).toBe(true)

    // AC-020: the controller committed, pushed, and opened the pull request.
    expect(report.gitEvidence?.commit?.sha, 'no commit was delivered').toMatch(/^[0-9a-f]{40}$/u)
    expect(report.gitEvidence?.push?.ref, 'no branch was pushed').toBeTruthy()
    expect(report.gitEvidence?.pullRequest?.url, 'no pull request was opened').toBeTruthy()

    // The pushed branch really exists on the bare remote, and really carries
    // the file the objective asked for — read from Git, not from the report.
    const pushedRef = report.gitEvidence?.push?.ref as string
    const branch = pushedRef.replace(/^refs\/heads\//u, '')
    const remoteHead = (await git(fixture.gitPath, fixture.repository, 'ls-remote', fixture.remote, branch)).trim()
    expect(remoteHead, `branch ${branch} is absent from the bare remote`).toContain(report.gitEvidence?.commit?.sha)
    const delivered = await git(fixture.gitPath, fixture.repository, 'show', `${report.gitEvidence?.commit?.sha}:${ARTIFACT_PATH}`)
    expect(delivered).toBe(ARTIFACT_CONTENT)

    // The commit is the Lore-protocol one the gateway writes, carrying the run
    // trailer recovery depends on and the receipt-backed check line.
    const message = await git(fixture.gitPath, fixture.repository, 'show', '--no-patch', '--format=%B', report.gitEvidence?.commit?.sha as string)
    expect(message).toContain('Dior-Run:')
    expect(message).toContain('Checks run:')

    // AC-021: nothing merged the branch into the target, and the target branch
    // on the remote still points where it did before the run.
    const targetBefore = await git(fixture.gitPath, fixture.repository, 'rev-parse', TARGET_BRANCH)
    const targetRemote = (await git(fixture.gitPath, fixture.repository, 'ls-remote', fixture.remote, TARGET_BRANCH)).trim()
    expect(targetRemote).toContain(targetBefore.trim())

    // The pull request the transport double recorded targets the branch the
    // command named, and nothing asked it to merge.
    const prState = JSON.parse(await readFile(fixture.prStateFile, 'utf8')) as Record<string, unknown>
    expect(JSON.stringify(prState)).toContain(TARGET_BRANCH)

    // No model was ever contacted: this whole run is keyless.
    const types = (await sessionEvents(fixture)).map(event => event.type)
    for (const forbidden of ['turn/start', 'step/start', 'request/header', 'assistant/chunk']) {
      expect(types, `automatic execution must not reach a model (${forbidden})`).not.toContain(forbidden)
    }
  }, PASS_TIMEOUT_MS)
})
