import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile as execFileCallback } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execa } from 'execa'
import { describe, expect, it } from 'vitest'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'

// No shipped bundle routes a slash command without a model turn: dsh-headless
// (packages/bundle/headless/src/index.ts) always sends its task string
// through agent.followup() as a user message, and /create-task otherwise
// reaches ctx.commands.execute() only through the Web session-controller
// Remote (packages/api/session-controller/src/client/sessions/session.ts),
// which apps/web drives from a browser composer, not from dsh CLI argv. This
// e2e is the real-CLI-subprocess substitute: it boots the shipped private
// Dior-agent Host profile layer (dsh-base + Agent Teams profile + Dior-agent
// profile, no dsh-headless) through the real dsh source launch, and an
// inserted driver plugin (tests/fixtures/dior-create-task-driver.mjs) calls
// ctx.commands.execute() directly instead of starting a turn.
//
// This case covers the command surface itself — that `/create-task` parses its
// mandatory `--target-branch`, provisions a run, and starts no turn. The graph
// shapes the six workflow definitions produce are covered separately by
// dior-agent-workflow-matrix.e2e.ts.

const execFile = promisify(execFileCallback)
const dshBinScript = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const driverPlugin = pathToFileURL(fileURLToPath(
  new URL('./fixtures/dior-create-task-driver.mjs', import.meta.url),
)).href

// The objective names a defect, so the deterministic selector classifies it as
// `bug-fix` — asserted below rather than assumed.
const OBJECTIVE = 'fix the broken Dior-agent headless defect'
const TARGET_BRANCH = 'main'

function records(content: string): Record<string, unknown>[] {
  return content.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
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

describe('dsh run with the private Dior-agent profile enabled', () => {
  it('provisions a Dior run through /create-task without starting a model turn', async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-dior-agent-headless-')))
    try {
      const gitPath = await resolveGitPath()
      const home = join(cwd, '.dsh')
      const sessions = join(home, 'sessions')
      const profileDir = join(home, 'profiles', 'headless')
      const codexHome = join(cwd, '.codex-isolated')
      const worktreeRoot = join(cwd, 'worktrees')
      const repository = join(cwd, 'repo')
      await mkdir(profileDir, { recursive: true })
      await mkdir(codexHome, { recursive: true })
      await mkdir(worktreeRoot, { recursive: true })
      await mkdir(repository, { recursive: true })
      // Dior memory treats its root as a trusted boundary and refuses to
      // create it, so the deployment owns the directory; here that is the test.
      await mkdir(join(home, 'dior-agent'), { recursive: true })
      await writeFile(join(profileDir, 'package.json'), JSON.stringify({
        name: 'dsh-profile-headless',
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
        '    - id: dior-create-task-driver',
        `      name: '${driverPlugin}'`,
        '      config:',
        `        objective: '${OBJECTIVE}'`,
        `        repository: '${repository}'`,
        `        targetBranch: '${TARGET_BRANCH}'`,
        '',
      ].join('\n'))
      const launch = resolveExampleLaunch({
        srcBin: dshBinScript,
        configArgs: ['--profile', 'headless'],
        tsconfigPath,
        env: {
          DSH_HOME: home,
          DSH_AGENTS_HOME: join(cwd, '.agents'),
          DSH_TELEMETRY_DISABLED: '1',
          DEEPSEEK_API_KEY: '',
          DIOR_GIT_PATH: gitPath,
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
      })
      const result = await execa(launch.command, launch.args, {
        cwd,
        env: launch.env,
        input: '',
        timeout: 60_000,
        killSignal: 'SIGKILL',
        reject: false,
      })
      expect(
        result.exitCode,
        `dsh headless profile exited unexpectedly.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      ).toBe(0)
      expect(result.stdout).toMatch(/^Dior-agent run dior-run-.* created \(workflow: bug-fix, /mu)

      const files = (await readdir(sessions, { recursive: true }))
        .filter(file => file.endsWith('.jsonl'))
      expect(files).toHaveLength(1)
      const log = await readFile(join(sessions, files[0]!), 'utf8')
      const events = records(log)
      const eventTypes = events.map(event => event.type)

      expect(eventTypes.filter(type => type === 'command/run')).toHaveLength(1)
      expect(eventTypes.filter(type => type === 'command/done')).toHaveLength(1)
      const runEvent = events.find(event => event.type === 'command/run') as {
        data: { commandId: string; name: string }
      } | undefined
      expect(runEvent?.data.name).toBe('create-task')
      const doneEvent = events.find(event => event.type === 'command/done') as {
        data: { commandId: string; kind: string; text?: string }
      } | undefined
      expect(doneEvent?.data.commandId).toBe(runEvent?.data.commandId)
      expect(doneEvent?.data.kind).toBe('success')
      // The command names the workflow it selected and the reason it recorded,
      // so a reader can reconstruct the classification from the output alone.
      expect(doneEvent?.data.text).toMatch(
        /^Dior-agent run dior-run-.* created \(workflow: bug-fix, reason: selected bug-fix:.*, nodes: 7, status: ready\)\.$/u,
      )

      // The `bug-fix` definition materializes seven nodes: its Team tasks carry
      // each node's kind as the subject, in the graph's own topological order.
      const taskEvents = events.filter(event => event.type === 'team/task') as {
        data: { task: { id: unknown; subject: string; blockedBy: unknown[] } }
      }[]
      const byId = new Map<unknown, { subject: string; blockedBy: unknown[] }>()
      for (const event of taskEvents) {
        byId.set(event.data.task.id, { subject: event.data.task.subject, blockedBy: event.data.task.blockedBy })
      }
      expect(byId.size).toBe(7)
      expect([...byId.values()].map(task => task.subject)).toEqual([
        'plan', 'execute', 'review', 'execute', 'review', 'security_review', 'host_verify',
      ])

      // The chain is a real DAG rather than a linear list: `security_review`
      // and `host_verify` both hang off the same `repair-review` predecessor,
      // so exactly one node is a source and two share a blocker (AC-005).
      const ids = [...byId.keys()]
      const blockerSets = ids.map(id => byId.get(id)?.blockedBy ?? [])
      expect(blockerSets[0]).toEqual([])
      expect(blockerSets[5]).toEqual([ids[4]])
      expect(blockerSets[6]).toEqual([ids[4]])

      const runSnapshots = events.filter(event => event.type === 'dior/run') as {
        data: { run: { status: string } }
      }[]
      expect(runSnapshots.length).toBeGreaterThan(0)
      expect(runSnapshots.at(-1)?.data.run.status).toBe('ready')

      expect(eventTypes).not.toContain('turn/start')
      expect(eventTypes).not.toContain('step/start')
      expect(eventTypes).not.toContain('request/header')
      expect(eventTypes).not.toContain('assistant/chunk')
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }, 120_000)
})
