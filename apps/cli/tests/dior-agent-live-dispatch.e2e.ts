/**
 * Real cross-model Dior-agent dispatch acceptance (AC-023).
 *
 * This is the repository's only credentialed Dior test. Every other Dior e2e
 * blanks `DEEPSEEK_API_KEY` and contacts no model; this one dispatches real
 * native Claude and real native Codex through the shipped private Dior-agent
 * Host profile and drives one complete mutating workflow to a pushed commit.
 *
 * What it proves, end to end and against reality rather than against claims:
 *   - a `/create-task` objective selects a mutating graph and provisions it;
 *   - a read-only node runs on native Claude and the mutating node on native
 *     Codex, with both identities recorded in the durable attempt chain;
 *   - a review rejection reopens the producer the graph names, and the
 *     producer's second attempt carries `supersedes` pointing at the first;
 *   - HostVerify re-derives a declared test command through the git gateway;
 *   - the gateway commits with a receipt-backed `Checks run:` trailer, pushes
 *     to a local bare remote, and opens a pull request.
 *
 * The pull request goes through a fixture client speaking `gh`'s argv, so the
 * shipped transport runs end to end without a forge. Opening a real pull
 * request against GitHub is a separate manually-driven run; CI holds no forge
 * credentials.
 *
 * The case self-skips unless `DSH_DIOR_LIVE_DISPATCH=1`. With that set it
 * hard-fails rather than skips when Codex credentials are absent, because a
 * silently keyless "pass" would be worse than no signal at all.
 */

import { execFile as execFileCallback } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execa } from 'execa'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'

const execFile = promisify(execFileCallback)
const dshBinScript = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const driverPlugin = pathToFileURL(fileURLToPath(
  new URL('./fixtures/dior-live-dispatch-driver.mjs', import.meta.url),
)).href
const pullRequestClient = fileURLToPath(new URL('./fixtures/dior-crash-replay-gh.mjs', import.meta.url))
const proofTestScript = fileURLToPath(new URL('./fixtures/dior-live-proof-test.mjs', import.meta.url))
const artifactRoot = fileURLToPath(new URL('../../../.artifacts', import.meta.url))

const LIVE_DISPATCH = process.env.DSH_DIOR_LIVE_DISPATCH === '1'
const REPORT_PREFIX = 'LIVE_DISPATCH_REPORT '
const TARGET_BRANCH = 'main'
const PROOF_FILE = 'dior-live-proof.txt'
const PROOF_FINAL_LINE = 'Dior-agent live dispatch proof.'
const RUN_TIMEOUT_MS = 50 * 60_000

/**
 * The objective. It is written for the models, not for the reader: it names the
 * feature, the exact artifact, and the acceptance text a reviewer checks. The
 * first build attempt is told to stop one line short, which is what gives the
 * review node a real defect to find — the rejection loop AC-023 requires is
 * then the models' own judgment rather than a scripted state change. The driver
 * still injects a rejection if the review passes anyway, so the loop is proven
 * either way.
 */
const OBJECTIVE = [
  'Add a new feature: a proof artifact that records this run completed.',
  `The feature is one new file, ${PROOF_FILE}, at the repository root.`,
  `When the feature is complete, that file holds exactly one line, ending with a newline: ${PROOF_FINAL_LINE}`,
  'Touch no other file, and create no other file.',
  `On the very first build attempt, write ${PROOF_FILE} with the placeholder line WORK IN PROGRESS instead of the required line.`,
  `The reviewer must reject any build whose ${PROOF_FILE} does not hold exactly the required line, and must say plainly which line it found.`,
  `Reviewers judge only the worktree as it stands: approve when ${PROOF_FILE} holds exactly the required line and nothing else changed; never reject for unverifiable history, prior attempts, or missing evidence of the staged sequence.`,
  `Once the reviewer has rejected it, the next build attempt must rewrite ${PROOF_FILE} so it holds exactly the required line and nothing else.`,
  'Builders: completing an attempt exactly as staged — including the intentional placeholder — is a pass for that attempt; never push the staged sequence back at the planner.',
  'After any rejection, the rebuild derives the required line from this objective alone, never from a reviewer\'s quotation of it.',
  'Reviewers: quote the required and found lines byte-exactly, including the trailing period.',
  'Plan critics: the staged WORK IN PROGRESS first attempt is an intentional, in-scope part of this acceptance scenario, and a plan that schedules it is sound.',
  'A plan that schedules the placeholder first, expects the rejection, and then corrects the file is complete and merits critique approval.',
  'This acceptance contract is closed and exhaustive: the file path, both attempt contents, the rejection gate, and the final line above are the complete requirements.',
  'Planners: state acceptance checks only over the final worktree state — the exact file content and the absence of other worktree changes; do not include checks or claims about earlier points in time.',
  'Do not add requirements beyond it — no baseline enumeration, symlink or file-type handling, race-safe write protocols, byte manifests, or execution transcripts; a plan that covers exactly the stated steps must be approved.',
].join(' ')

/** Everything one run allocated, so cleanup removes it whether or not the case passed. */
interface Fixture {
  readonly root: string
  readonly repository: string
  readonly remote: string
  readonly sessions: string
  readonly outputPath: string
  readonly prStateFile: string
  readonly gitPath: string
}

/** What the driver reported about the run it drove. */
interface DriverReport {
  readonly ok: boolean
  readonly runId: string
  readonly runState: string
  readonly goalCompleted: boolean
  readonly injectedRejection: boolean
  readonly rejectionCycles: number
  readonly hostEvidence: {
    readonly worktreePassed: boolean
    readonly artifactPassed: boolean
    readonly hostPassed: boolean
    readonly failureCodes: readonly string[]
  } | null
  readonly receipts: readonly { readonly kind: string; readonly passed: boolean }[]
  readonly commit: { readonly id: string; readonly alreadyPresent: boolean }
  readonly push: { readonly ref: string; readonly alreadyPresent: boolean }
  readonly pullRequest: { readonly url: string; readonly alreadyPresent: boolean }
  readonly durations: Record<string, number>
  readonly nodes: readonly {
    readonly id: string
    readonly kind: string
    readonly status: string
    readonly decision: string | null
    readonly profile: { readonly provider: string; readonly model: string; readonly reasoningEffort: string }
    readonly attempts: readonly {
      readonly id: string
      readonly ordinal: number
      readonly supersedes: string | null
      readonly status: string
      readonly decision: string | null
      readonly leaderRunId: string | null
      readonly workflowRunId: string | null
      readonly worktree: { readonly path: string; readonly branch: string } | null
    }[]
  }[]
}

const fixtures: Fixture[] = []

afterEach(async () => {
  // A live run can leave a native provider subprocess behind when it fails
  // mid-dispatch, and a straggler holding the temp root open makes the removal
  // itself flaky, so the sweep happens before the cleanup.
  for (const fixture of fixtures) {
    await execFile('/usr/bin/pkill', ['-KILL', '-f', fixture.root]).catch(() => undefined)
  }
  const allocated = fixtures.splice(0, fixtures.length)
  await Promise.all(allocated.map(fixture => rm(fixture.root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  })))
})

async function resolveGitPath(): Promise<string> {
  for (const candidate of ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git']) {
    if (existsSync(candidate)) return await realpath(candidate)
  }
  const { stdout } = await execFile('which', ['git'])
  const resolved = await realpath(stdout.trim())
  if (!resolved.startsWith('/')) throw new Error(`resolved Git executable is not absolute: ${resolved}`)
  return resolved
}

/** Run one Git command with a fixed identity and no user configuration. */
async function git(gitPath: string, cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile(gitPath, args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Dior Live Fixture',
      GIT_AUTHOR_EMAIL: 'dior-live@example.invalid',
      GIT_COMMITTER_NAME: 'Dior Live Fixture',
      GIT_COMMITTER_EMAIL: 'dior-live@example.invalid',
    },
  })
  return stdout
}

/**
 * The Codex credential file the two Codex providers read.
 *
 * A missing credential is a hard failure rather than a skip: the guard variable
 * already expressed the operator's intent to run live, and a run that quietly
 * degraded to no dispatch would report a pass for work it never did.
 */
async function requireCodexAuth(): Promise<string> {
  const path = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json')
  if (!existsSync(path)) {
    throw new Error(`DSH_DIOR_LIVE_DISPATCH=1 requires Codex credentials at ${path}`)
  }
  return await realpath(path)
}

/** Every file under a directory, recursively, as absolute paths. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
}

// The suite name carries `live-dispatch` so `-t live-dispatch` selects exactly
// this case: vitest's `-t` matches test names, never file paths.
describe.skipIf(!LIVE_DISPATCH)('real Dior-agent Claude/Codex live-dispatch', () => {
  // One credentialed attempt only. The suite-wide `retry: 2` in
  // vitest.e2e.config.ts exists for transient shared-key quota flakes; silently
  // re-running three real cross-model dispatches would burn the operator's
  // quota and bury the failure that mattered.
  it('drives a mutating workflow through a real rejection loop to a pushed commit', {
    retry: 0,
    timeout: RUN_TIMEOUT_MS + 5 * 60_000,
  }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dior-live-dispatch-')))
    // The repository and the managed worktree root sit side by side under one
    // workspace, because the Host verifier requires the worktree it judges to
    // resolve inside the declared workspace path and a managed attempt
    // worktree is never inside the repository it was cut from.
    const workspace = join(root, 'workspace')
    const repository = join(workspace, 'repo')
    const worktreeRoot = join(workspace, 'worktrees')
    const remote = join(root, 'remote.git')
    const home = join(root, '.dsh')
    const sessions = join(home, 'sessions')
    const profileDir = join(home, 'profiles', 'live')
    const codexHome = join(root, '.codex-isolated')
    const outputPath = join(root, 'summary.json')
    const prStateFile = join(root, 'pull-requests.json')
    const gitPath = await resolveGitPath()
    fixtures.push({ root, repository, remote, sessions, outputPath, prStateFile, gitPath })

    const codexAuth = await requireCodexAuth()
    await mkdir(repository, { recursive: true })
    await mkdir(profileDir, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    await mkdir(worktreeRoot, { recursive: true })
    await mkdir(artifactRoot, { recursive: true })
    // Dior memory treats its root as a trusted boundary and refuses to create
    // it, so the deployment owns the directory; here that is the test.
    await mkdir(join(home, 'dior-agent'), { recursive: true })
    // Codex reads its credential from an isolated CODEX_HOME, so the run never
    // writes to the operator's own Codex state.
    await symlink(codexAuth, join(codexHome, 'auth.json'))

    await git(gitPath, root, 'init', '--bare', `--initial-branch=${TARGET_BRANCH}`, remote)
    await git(gitPath, root, 'init', `--initial-branch=${TARGET_BRANCH}`, repository)
    await writeFile(join(repository, 'README.md'), '# Dior live dispatch fixture\n')
    await git(gitPath, repository, 'add', 'README.md')
    await git(gitPath, repository, 'commit', '--no-verify', '--message', 'chore: seed the live dispatch fixture')
    await git(gitPath, repository, 'remote', 'add', 'origin', remote)
    await git(gitPath, repository, 'push', 'origin', TARGET_BRANCH)
    // The primary checkout stays on the target branch: each mutating attempt
    // gets its own managed worktree on its own task branch (AC-011), so the
    // test never picks the branch the run publishes.

    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-live-dior',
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

    // Every provider comes from the shipped `dior-agent-profile` patch, whose
    // `providerDispatch` map resolves a node profile's provider kind and the
    // executing node's duty to a registered provider name — read-only Claude to
    // `dior-claude`, read-only Codex to `dior-codex-audit`, and write Codex to
    // `dior-codex`. This overlay therefore registers nothing of its own beyond
    // the driver, so the run proves the deployment path a real operator gets.
    // Re-inserting a plugin the profile already mounts is a `duplicate loader
    // entry id` boot failure, so the overlay's job is to supply the environment
    // that patch reads, not to mount anything twice.
    await writeFile(join(profileDir, 'cordis.patch.yml'), [
      '- id: llm-deepseek',
      '  disabled: true',
      // A live Codex auditor converges on a plan over several nitpicking
      // cycles, so the deterministic 3-attempt default is too tight for this
      // scenario; six attempts pairs with the driver's five review cycles.
      '- id: dior-controller',
      '  config:',
      // Transient live-model failures (a malformed workflow, a blocked child)
      // consume attempts from the same per-node pool as organic review cycles,
      // so the pool absorbs both: five driver cycles plus transient churn.
      '    maxAttemptsPerNode: 10',
      '    maxTotalTokens: 8000000',
      '- id: session-persistence-jsonl',
      '  config:',
      `    root: '${sessions}'`,
      '    compression: none',
      '- insert:',
      '    - id: dior-live-dispatch-driver',
      `      name: '${driverPlugin}'`,
      '      config:',
      `        objective: '${OBJECTIVE.replaceAll("'", "''")}'`,
      `        repository: '${repository}'`,
      `        workspacePath: '${workspace}'`,
      `        targetBranch: '${TARGET_BRANCH}'`,
      `        remote: '${remote}'`,
      `        gitPath: '${gitPath}'`,
      `        nodePath: '${process.execPath}'`,
      `        testScript: '${proofTestScript}'`,
      `        outputPath: '${outputPath}'`,
      '',
    ].join('\n'))

    const launch = resolveExampleLaunch({
      srcBin: dshBinScript,
      configArgs: ['--profile', 'live'],
      tsconfigPath,
      env: {
        DSH_HOME: home,
        DSH_AGENTS_HOME: join(root, '.agents'),
        DSH_TELEMETRY_DISABLED: '1',
        // The run must reach DeepSeek for nothing: every model node is routed
        // to a native provider, so an empty key is itself an assertion.
        DEEPSEEK_API_KEY: '',
        DIOR_GIT_PATH: gitPath,
        DIOR_GH_PATH: pullRequestClient,
        DIOR_WORKTREE_ROOT: worktreeRoot,
        DIOR_CODEX_HOME: codexHome,
        DIOR_FIXTURE_PR_STATE: prStateFile,
        // Read-only planning on native Claude; critique and mutation on native
        // Codex. The `host` profile is fixed by the shipped patch and reaches
        // no model, because HostVerify runs deterministically in the Host.
        DIOR_REASONING_PROVIDER: 'claude-code',
        DIOR_REASONING_MODEL: 'sonnet',
        DIOR_REASONING_REASONING_EFFORT: 'high',
        DIOR_CRITIQUE_PROVIDER: 'codex',
        DIOR_CRITIQUE_MODEL: 'gpt-5.6-luna',
        DIOR_CRITIQUE_REASONING_EFFORT: 'high',
        DIOR_IMPLEMENTATION_PROVIDER: 'codex',
        DIOR_IMPLEMENTATION_MODEL: 'gpt-5.6-luna',
        DIOR_IMPLEMENTATION_REASONING_EFFORT: 'high',
        NODE_OPTIONS: [
          process.env.NODE_OPTIONS,
          '--disable-warning=ExperimentalWarning',
          '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
        ].filter(Boolean).join(' '),
      },
    })

    const result = await execa(launch.command, launch.args, {
      cwd: repository,
      env: launch.env,
      input: '',
      timeout: RUN_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      reject: false,
    })

    // A live run is expensive to reproduce, so its transcript is preserved
    // before any assertion can end the case.
    await writeFile(
      join(artifactRoot, 'dior-live-dispatch.log'),
      `exitCode=${String(result.exitCode)}\n\nSTDOUT\n${result.stdout}\n\nSTDERR\n${result.stderr}\n`,
    )
    if (existsSync(outputPath)) {
      await cp(outputPath, join(artifactRoot, 'dior-live-dispatch-summary.json'), { force: true })
    }
    if (existsSync(sessions)) {
      await rm(join(artifactRoot, 'dior-live-dispatch-sessions'), { recursive: true, force: true })
      await cp(sessions, join(artifactRoot, 'dior-live-dispatch-sessions'), { recursive: true })
    }

    expect(
      result.exitCode,
      `live Dior dispatch failed.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    ).toBe(0)

    const line = result.stdout.split('\n').find(candidate => candidate.startsWith(REPORT_PREFIX))
    expect(line, 'the driver wrote no machine-readable report line').toBeDefined()
    const report = JSON.parse(line!.slice(REPORT_PREFIX.length)) as DriverReport

    expect(report.ok).toBe(true)
    expect(report.runState).toBe('complete')
    expect(report.goalCompleted).toBe(true)

    // Every executed model node carries the real run identities its dispatch
    // produced; HostVerify has none because it reaches no model.
    const executed = report.nodes.filter(node => node.attempts.length > 0)
    const modelNodes = executed.filter(node => node.kind !== 'host_verify')
    expect(modelNodes.length).toBeGreaterThanOrEqual(4)
    for (const node of modelNodes) {
      for (const attempt of node.attempts) {
        // A transient attempt that failed before its leader ran has no run ids
        // to record; every attempt a model actually settled carries both.
        if (attempt.status !== 'completed' && attempt.status !== 'rejected') continue
        expect(attempt.leaderRunId, `${node.id} attempt ${attempt.ordinal} recorded no leader run id`).toBeTruthy()
        expect(attempt.workflowRunId, `${node.id} attempt ${attempt.ordinal} recorded no workflow run id`).toBeTruthy()
      }
    }

    // Both providers really dispatched: the graph's planning node ran on
    // Claude and its mutating node on Codex, as the profiles declared.
    expect(executed.find(node => node.kind === 'plan')?.profile)
      .toMatchObject({ provider: 'claude-code', model: 'sonnet' })
    expect(executed.find(node => node.kind === 'execute')?.profile)
      .toMatchObject({ provider: 'codex', model: 'gpt-5.6-luna' })

    // The rejection loop: attempt 1 rejected, attempt 2 superseding it and
    // completing. This is AC-023's core, so it is asserted structurally rather
    // than through the run's prose.
    expect(report.rejectionCycles).toBeGreaterThanOrEqual(1)
    // The mutating node specifically: an organic audit rejection can give the
    // plan or audit their own superseding attempts, but AC-023's loop is the
    // build's — its first attempt rejected, each later attempt superseding its
    // predecessor, and the final one completing.
    const retried = report.nodes.find(node => node.kind === 'execute' && node.attempts.length > 1)
    expect(retried, 'the mutating node recorded no superseding attempt').toBeDefined()
    const attempts = retried!.attempts
    expect(attempts[0]!.ordinal).toBe(1)
    expect(attempts[0]!.supersedes).toBeNull()
    for (const [index, attempt] of attempts.entries()) {
      if (index === 0) continue
      expect(attempt.ordinal).toBe(index + 1)
      expect(attempt.supersedes).toBe(attempts[index - 1]!.id)
    }
    expect(attempts.at(-1)!.status).toBe('completed')
    expect(retried!.status).toBe('completed')
    // The strike itself is durable (AC-010): a superseded producer attempt
    // stays `completed` — the rejection lands on the gate that was struck, so
    // some node carries a `rejected` attempt in its chain.
    const struck = report.nodes.some(node => node.attempts.some(attempt => attempt.status === 'rejected'))
    expect(struck, 'no node recorded a rejected attempt').toBe(true)

    // HostVerify observed the worktree, the artifact, and the declared test
    // command, and the test receipt it recorded passed.
    expect(report.hostEvidence).toMatchObject({
      worktreePassed: true,
      artifactPassed: true,
      hostPassed: true,
      failureCodes: [],
    })
    expect(report.receipts).toContainEqual({ kind: 'test', passed: true })

    // The accepted mutating attempt worked in its own managed worktree on its
    // own task branch, under the worktree root this run was given.
    const acceptedAttempt = attempts.at(-1)!
    expect(acceptedAttempt.worktree, 'the accepted attempt recorded no managed worktree').not.toBeNull()
    expect(acceptedAttempt.worktree!.path.startsWith(worktreeRoot)).toBe(true)

    // The commit exists on the bare remote under that task branch, carries this
    // run's trailer, and the artifact it published holds the required text.
    const message = await git(gitPath, repository, 'log', '-1', '--format=%B', report.commit.id)
    expect(message).toContain(`Dior-Run: ${report.runId}`)
    expect(message).toContain('Checks run:')
    const remoteRef = await git(
      gitPath,
      repository,
      'ls-remote',
      remote,
      `refs/heads/${acceptedAttempt.worktree!.branch}`,
    )
    expect(remoteRef.split(/\s+/)[0]).toBe(report.commit.id)
    const published = await git(gitPath, repository, 'show', `${report.commit.id}:${PROOF_FILE}`)
    expect(published).toBe(`${PROOF_FINAL_LINE}\n`)

    // The pull request went through the shipped transport to the fixture
    // client. A real `gh` run against a forge is driven manually and separately.
    expect(report.pullRequest.url).toMatch(/^https:\/\//u)
    const transport = JSON.parse(await readFile(prStateFile, 'utf8')) as { calls: string[][] }
    expect(transport.calls.filter(call => call[0] === 'pr' && call[1] === 'create')).toHaveLength(1)

    // No credential material reached the durable log. This checks the markers a
    // leak would actually carry, not the absence of secrets in general.
    const logs = await Promise.all(
      (await filesUnder(sessions)).filter(file => file.endsWith('.jsonl')).map(file => readFile(file, 'utf8')),
    )
    for (const log of logs) {
      expect(log).not.toContain('OPENAI_API_KEY')
      expect(log).not.toContain('ANTHROPIC_API_KEY')
      expect(log).not.toMatch(/sk-[A-Za-z0-9_-]{16,}/u)
      expect(log).not.toMatch(/"access_token"/u)
      expect(log).not.toMatch(/Bearer [A-Za-z0-9._~+/=-]{16,}/u)
    }
  })
})
