/**
 * Crash/replay recovery for the private Dior-agent profile (AC-018).
 *
 * Recovery is only worth the name if the process really dies. These cases boot
 * a real `dsh` subprocess against a real temporary Git repository with a local
 * bare remote, let it flush a durable intent for one externally-visible
 * mutation, then SIGKILL it inside the window between that intent and the
 * mutation itself. A second subprocess restarts against the same session log
 * and the same worktree, and the assertions are made against reality — the
 * repository's commits, the remote's refs, the pull-request double's state —
 * rather than against what either process claimed.
 *
 * The three windows are where probe-then-act either holds or does not:
 *   - after the `git_commit` intent, before the commit lands;
 *   - after the commit, after the `git_push` intent, before the push;
 *   - after the push, after the `pr_create` intent, before the pull request.
 *
 * No model is contacted: `DEEPSEEK_API_KEY` is empty, the LLM plugin is
 * disabled, and the driver plugin calls the Dior services directly.
 */

import { execFile as execFileCallback } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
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
  new URL('./fixtures/dior-crash-replay-driver.mjs', import.meta.url),
)).href
const pullRequestClient = fileURLToPath(new URL('./fixtures/dior-crash-replay-gh.mjs', import.meta.url))

const REPORT_PREFIX = 'CRASH_REPLAY_REPORT '
const OBJECTIVE = 'fix the crash replay defect'
const TARGET_BRANCH = 'main'
const RUN_ID = 'dior-run-crash-replay'
const TASK_BRANCH = 'dior/crash-replay'
const PASS_TIMEOUT_MS = 90_000

/** What one driver pass reported about the mutations it performed or skipped. */
interface DriverReport {
  readonly firstPass: boolean
  readonly controllerReconciled: boolean
  readonly recoveredCandidates: number
  readonly commit: { readonly id: string; readonly alreadyPresent: boolean }
  readonly push: { readonly ref: string; readonly alreadyPresent: boolean }
  readonly pullRequest: { readonly url: string; readonly alreadyPresent: boolean }
  readonly worktreeCreate: { readonly ok: boolean; readonly failures: readonly string[] }
  readonly nodes: readonly {
    readonly id: string
    readonly status: string
    readonly attempts: readonly {
      readonly id: string
      readonly ordinal: number
      readonly supersedes: string | null
      readonly status: string
    }[]
  }[]
}

/** Everything one case allocated, so cleanup removes it whether or not the case passed. */
interface Fixture {
  readonly root: string
  readonly repository: string
  readonly remote: string
  readonly worktreePath: string
  readonly home: string
  readonly memoryRoot: string
  readonly sessions: string
  readonly sessionIdFile: string
  readonly actionLog: string
  readonly prStateFile: string
  readonly gitPath: string
  readonly launchEnv: Record<string, string>
}

const fixtures: Fixture[] = []

afterEach(async () => {
  // Cleanup runs even when a case fails mid-kill, and a straggler subprocess
  // holding a temp directory open would make the removal itself flaky, so the
  // process sweep happens first.
  await killStragglers()
  const allocated = fixtures.splice(0, fixtures.length)
  // `maxRetries` covers the window between the kill signal and the kernel
  // releasing the child's open files, which is what makes a plain rm here
  // fail with ENOTEMPTY.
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
 * Build a temporary repository on a task branch with one uncommitted change,
 * a local bare remote, and a `dsh` profile layering the private Dior-agent
 * Host bundle plus the driver plugin.
 *
 * Every Dior plugin comes from the shipped `dior-agent-profile` patch; this
 * overlay inserts only the driver. Re-inserting a plugin the profile already
 * mounts is a `duplicate loader entry id` boot failure, so the fixture's job
 * is to supply the environment that patch reads, not to mount anything twice.
 */
async function makeFixture(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dior-crash-replay-')))
  const gitPath = await resolveGitPath()
  const repository = join(root, 'repo')
  const remote = join(root, 'remote.git')
  const home = join(root, '.dsh')
  const sessions = join(home, 'sessions')
  const profileDir = join(home, 'profiles', 'crash-replay')
  const codexHome = join(root, '.codex-isolated')
  const worktreeRoot = join(root, 'worktrees')
  const memoryRoot = join(home, 'dior-agent')
  const sessionIdFile = join(root, 'session-id')
  const actionLog = join(root, 'actions.log')
  const prStateFile = join(root, 'pull-requests.json')

  await mkdir(repository, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(codexHome, { recursive: true })
  await mkdir(worktreeRoot, { recursive: true })
  // Dior memory treats its root as a trusted boundary and refuses to create
  // it, so the deployment owns the directory; here that is the fixture.
  await mkdir(memoryRoot, { recursive: true })

  await git(gitPath, root, 'init', '--bare', `--initial-branch=${TARGET_BRANCH}`, remote)
  await git(gitPath, root, 'init', `--initial-branch=${TARGET_BRANCH}`, repository)
  await writeFile(join(repository, 'README.md'), 'crash replay fixture\n')
  await git(gitPath, repository, 'add', 'README.md')
  await git(gitPath, repository, 'commit', '--no-verify', '--message', 'chore: seed the fixture repository')
  await git(gitPath, repository, 'remote', 'add', 'origin', remote)
  await git(gitPath, repository, 'push', 'origin', TARGET_BRANCH)
  // The driver mutates the primary checkout rather than a per-attempt worktree:
  // the mutation windows under test are the gateway's, and keeping the commit
  // in one known place lets the assertions read it with plain Git.
  await git(gitPath, repository, 'checkout', '-b', TASK_BRANCH)
  await writeFile(join(repository, 'artifact.txt'), `dior crash replay ${RUN_ID}\n`)

  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-crash-replay',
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
    '    - id: dior-crash-replay-driver',
    `      name: '${driverPlugin}'`,
    '      config:',
    `        objective: '${OBJECTIVE}'`,
    `        repository: '${repository}'`,
    `        targetBranch: '${TARGET_BRANCH}'`,
    `        sessionIdFile: '${sessionIdFile}'`,
    `        runId: '${RUN_ID}'`,
    `        worktreePath: '${repository}'`,
    `        branch: '${TASK_BRANCH}'`,
    `        remote: '${remote}'`,
    `        actionLog: '${actionLog}'`,
    '',
  ].join('\n'))

  const fixture: Fixture = {
    root,
    repository,
    remote,
    memoryRoot,
    worktreePath: repository,
    home,
    sessions,
    sessionIdFile,
    actionLog,
    prStateFile,
    gitPath,
    launchEnv: {
      DSH_HOME: home,
      DSH_AGENTS_HOME: join(root, '.agents'),
      DSH_TELEMETRY_DISABLED: '1',
      DEEPSEEK_API_KEY: '',
      DIOR_GIT_PATH: gitPath,
      DIOR_GH_PATH: pullRequestClient,
      DIOR_WORKTREE_ROOT: worktreeRoot,
      DIOR_FIXTURE_PR_STATE: prStateFile,
      DIOR_CODEX_HOME: codexHome,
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

/**
 * One driver pass: boot dsh against the fixture and collect what it did.
 * `killWindow` is the window this pass crashes in; a restart passes `none`,
 * so the crash and the restart differ only in that variable.
 */
async function runPass(fixture: Fixture, killWindow: string): Promise<{
  readonly exitCode: number | undefined
  readonly signal: string | undefined
  readonly stdout: string
  readonly stderr: string
  readonly report: DriverReport | undefined
}> {
  const launch = resolveExampleLaunch({
    srcBin: dshBinScript,
    configArgs: ['--profile', 'crash-replay'],
    tsconfigPath,
    env: { ...fixture.launchEnv, DIOR_CRASH_WINDOW: killWindow },
  })
  const result = await execa(launch.command, launch.args, {
    cwd: fixture.repository,
    env: launch.env,
    input: '',
    timeout: PASS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    reject: false,
  })
  const line = result.stdout.split('\n').find(candidate => candidate.startsWith(REPORT_PREFIX))
  return {
    exitCode: result.exitCode ?? undefined,
    signal: result.signal ?? undefined,
    stdout: result.stdout,
    stderr: result.stderr,
    report: line === undefined ? undefined : JSON.parse(line.slice(REPORT_PREFIX.length)) as DriverReport,
  }
}

/** Commits on the task branch carrying this run's `Dior-Run` trailer. */
async function trailerCommits(fixture: Fixture): Promise<string[]> {
  const stdout = await git(
    fixture.gitPath,
    fixture.repository,
    'rev-list',
    '--fixed-strings',
    `--grep=Dior-Run: ${RUN_ID}`,
    TASK_BRANCH,
  )
  return stdout.split('\n').filter(Boolean)
}

/** The commit the bare remote's task branch stands at, or null when absent. */
async function remoteHead(fixture: Fixture): Promise<string | null> {
  const stdout = await git(fixture.gitPath, fixture.repository, 'ls-remote', fixture.remote, `refs/heads/${TASK_BRANCH}`)
  const first = stdout.trim().split('\n')[0] ?? ''
  const commit = first.split(/\s+/)[0] ?? ''
  return commit.length === 0 ? null : commit
}

/** Every argv the pull-request double was invoked with, across all passes. */
async function transportCalls(fixture: Fixture): Promise<string[][]> {
  try {
    const state = JSON.parse(await readFile(fixture.prStateFile, 'utf8')) as { calls: string[][] }
    return state.calls
  } catch {
    return []
  }
}

/** Lines the driver appended for operations it actually performed. */
async function actions(fixture: Fixture): Promise<string[]> {
  try {
    return (await readFile(fixture.actionLog, 'utf8')).split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/** Every durable event in the run's single session log. */
async function sessionEvents(fixture: Fixture): Promise<Record<string, unknown>[]> {
  const files = (await readdir(fixture.sessions, { recursive: true })).filter(file => file.endsWith('.jsonl'))
  const contents = await Promise.all(files.map(file => readFile(join(fixture.sessions, file), 'utf8')))
  return contents.flatMap(content => content.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>))
}

/** Assert the killed pass really died by signal rather than exiting normally. */
function expectKilled(pass: Awaited<ReturnType<typeof runPass>>, window: string): void {
  expect(
    pass.signal ?? `exit ${String(pass.exitCode)}`,
    `the ${window} pass was expected to die by SIGKILL.\nstdout:\n${pass.stdout}\nstderr:\n${pass.stderr}`,
  ).toBe('SIGKILL')
  expect(pass.report, 'a killed pass must not print a completion report').toBeUndefined()
}

/** Assert the restarted pass completed and reported its recovery decisions. */
function expectRecovered(pass: Awaited<ReturnType<typeof runPass>>): DriverReport {
  expect(
    pass.exitCode,
    `the restart pass exited unexpectedly.\nstdout:\n${pass.stdout}\nstderr:\n${pass.stderr}`,
  ).toBe(0)
  expect(pass.report, 'the restart pass printed no completion report').toBeDefined()
  return pass.report as DriverReport
}

describe('Dior-agent crash-replay recovery across the three mutation windows', () => {
  it('re-performs a commit exactly once when killed after the git_commit intent', async () => {
    const fixture = await makeFixture()

    const crashed = await runPass(fixture, 'after-commit-intent')
    expectKilled(crashed, 'after-commit-intent')
    // The window is real only if the crash landed before the commit existed.
    expect(await trailerCommits(fixture)).toEqual([])

    const restart = await runPass(fixture, 'none')
    const report = expectRecovered(restart)

    expect(report.firstPass).toBe(false)
    expect(report.controllerReconciled).toBe(true)
    // The probe found no commit with this run's trailer, so the restart made
    // it — exactly one, and no second copy from the interrupted pass.
    expect(report.commit.alreadyPresent).toBe(false)
    expect(await trailerCommits(fixture)).toEqual([report.commit.id])
    expect((await actions(fixture)).filter(line => line === 'commit-performed')).toHaveLength(1)

    // The run provisioned before the crash is not provisioned a second time,
    // and its completed Team tasks keep their identity across the restart.
    expect((await actions(fixture)).filter(line => line === 'provisioned')).toHaveLength(1)
    const events = await sessionEvents(fixture)
    const commandRuns = events.filter(event => event.type === 'command/run')
    expect(commandRuns).toHaveLength(1)

    // The candidate was accepted before the crash; the restart's recover()
    // re-inspected its acceptance marker rather than appending again, so the
    // memory file carries the content exactly once.
    expect(report.recoveredCandidates).toBeGreaterThan(0)
    const memory = await readFile(join(fixture.memoryRoot, 'MEMORY.md'), 'utf8')
    expect(memory.split(`Dior crash-replay run ${RUN_ID}`)).toHaveLength(2)
    expect((await actions(fixture)).filter(line => line === 'memory-accepted')).toHaveLength(1)

    // Each attempt owns its own worktree, and the manager rejects rather than
    // reopens an occupied path, so the replay creates no duplicate.
    expect(
      (await actions(fixture)).filter(line => line === 'worktree-created'),
      `restart worktree create reported ${JSON.stringify(report.worktreeCreate)}`,
    ).toHaveLength(1)
    expect(report.worktreeCreate.ok).toBe(false)
    // Either guard is a rejection rather than a reopen; which one fires first
    // is the manager's ordering, not a property this case pins.
    expect(['branch-already-exists', 'worktree-path-occupied'])
      .toContain(report.worktreeCreate.failures[0])
  }, 240_000)

  it('reconciles an interrupted running node into a new attempt that supersedes it', async () => {
    const fixture = await makeFixture()

    const crashed = await runPass(fixture, 'after-node-running')
    expectKilled(crashed, 'after-node-running')

    // reconcile() settles the orphan — running with no live reservation — and
    // retryNode() then appends attempt 2 pointing back at the one the crash
    // interrupted. Nothing in attempt 1 is rewritten.
    const restart = await runPass(fixture, 'none')
    const report = expectRecovered(restart)
    expect(report.controllerReconciled).toBe(true)

    const interrupted = report.nodes.find(node => node.attempts.length > 0)
    expect(interrupted, `no node carried an attempt: ${JSON.stringify(report.nodes)}`).toBeDefined()
    const attempts = (interrupted as NonNullable<typeof interrupted>).attempts
    expect(attempts.length).toBeGreaterThanOrEqual(2)
    expect(attempts[0]?.ordinal).toBe(1)
    expect(attempts[0]?.supersedes).toBeNull()
    expect(attempts[0]?.status).not.toBe('running')
    expect(attempts[1]?.ordinal).toBe(2)
    // The chain, not merely a second entry: attempt 2 names attempt 1.
    expect(attempts[1]?.supersedes).toBe(attempts[0]?.id)
    expect(new Set(attempts.map(attempt => attempt.id)).size).toBe(attempts.length)
  }, 240_000)

  it('pushes exactly once when killed after the git_push intent, leaving one commit', async () => {
    const fixture = await makeFixture()

    const crashed = await runPass(fixture, 'after-push-intent')
    expectKilled(crashed, 'after-push-intent')
    // The commit landed before the kill; the push had not.
    const committed = await trailerCommits(fixture)
    expect(committed).toHaveLength(1)
    expect(await remoteHead(fixture)).toBeNull()

    const restart = await runPass(fixture, 'none')
    const report = expectRecovered(restart)

    // The commit probe finds the pre-crash commit, so nothing is committed
    // twice; the push probe finds no remote ref, so the push is performed.
    expect(report.commit.alreadyPresent).toBe(true)
    expect(report.commit.id).toBe(committed[0])
    expect(await trailerCommits(fixture)).toEqual(committed)
    expect(report.push.alreadyPresent).toBe(false)
    expect(await remoteHead(fixture)).toBe(report.commit.id)

    const performed = await actions(fixture)
    expect(performed.filter(line => line === 'commit-performed')).toHaveLength(1)
    expect(performed.filter(line => line === 'push-performed')).toHaveLength(1)
  }, 240_000)

  it('opens one pull request when killed after the pr_create intent, and replays as a no-op', async () => {
    const fixture = await makeFixture()

    const crashed = await runPass(fixture, 'after-pr-intent')
    expectKilled(crashed, 'after-pr-intent')
    // Commit and push landed; the pull request had not been opened.
    const committed = await trailerCommits(fixture)
    expect(committed).toHaveLength(1)
    expect(await remoteHead(fixture)).toBe(committed[0])
    expect((await transportCalls(fixture)).filter(call => call[1] === 'create')).toEqual([])

    const restart = await runPass(fixture, 'none')
    const report = expectRecovered(restart)

    expect(report.pullRequest.alreadyPresent).toBe(false)
    expect(report.pullRequest.url).toMatch(/^https:\/\//u)
    expect(report.commit.alreadyPresent).toBe(true)
    expect(report.push.alreadyPresent).toBe(true)

    // A further full replay is a no-op at every step: the probes answer from
    // the repository, the remote, and the transport's own durable state.
    const replay = await runPass(fixture, 'none')
    const replayReport = expectRecovered(replay)
    expect(replayReport.commit.alreadyPresent).toBe(true)
    expect(replayReport.push.alreadyPresent).toBe(true)
    expect(replayReport.pullRequest.alreadyPresent).toBe(true)
    expect(replayReport.pullRequest.url).toBe(report.pullRequest.url)

    expect(await trailerCommits(fixture)).toEqual(committed)
    const calls = await transportCalls(fixture)
    expect(calls.filter(call => call[1] === 'create')).toHaveLength(1)
    const performed = await actions(fixture)
    expect(performed.filter(line => line === 'pr-performed')).toHaveLength(1)
    expect(performed.filter(line => line === 'push-performed')).toHaveLength(1)
    expect(performed.filter(line => line === 'commit-performed')).toHaveLength(1)
  }, 300_000)
})
