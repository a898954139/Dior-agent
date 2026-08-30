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

const execFile = promisify(execFileCallback)
const dshBinScript = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const driverPlugin = pathToFileURL(fileURLToPath(
  new URL('./fixtures/dior-create-task-driver.mjs', import.meta.url),
)).href

const OBJECTIVE = 'ship the Dior-agent headless e2e'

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
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-dior-agent-headless-'))
    try {
      const gitPath = await resolveGitPath()
      const home = join(cwd, '.dsh')
      const sessions = join(home, 'sessions')
      const profileDir = join(home, 'profiles', 'headless')
      const codexHome = join(cwd, '.codex-isolated')
      await mkdir(profileDir, { recursive: true })
      await mkdir(codexHome, { recursive: true })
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
          DIOR_PLAN_MODEL: 'fixture-plan-model',
          DIOR_PLAN_REASONING_EFFORT: 'fixture-plan-reasoning',
          DIOR_PLAN_AUDIT_MODEL: 'fixture-plan-audit-model',
          DIOR_PLAN_AUDIT_REASONING_EFFORT: 'fixture-plan-audit-reasoning',
          DIOR_EXECUTE_MODEL: 'fixture-execute-model',
          DIOR_EXECUTE_REASONING_EFFORT: 'fixture-execute-reasoning',
          DIOR_REVIEW_MODEL: 'fixture-review-model',
          DIOR_REVIEW_REASONING_EFFORT: 'fixture-review-reasoning',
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
      expect(result.stdout).toMatch(/^Dior-agent run dior-run-.* created \(status: ready\)\.$/mu)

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
      expect(doneEvent?.data.text).toMatch(/^Dior-agent run dior-run-.* created \(status: ready\)\.$/u)

      const taskEvents = events.filter(event => event.type === 'team/task') as {
        data: { task: { id: unknown; subject: string; blockedBy: unknown[] } }
      }[]
      expect(taskEvents).toHaveLength(5)
      expect(taskEvents.map(event => event.data.task.subject)).toEqual([
        'plan', 'plan_audit', 'execute', 'review', 'host_verify',
      ])
      let previousId: unknown
      for (const [index, event] of taskEvents.entries()) {
        expect(event.data.task.blockedBy).toEqual(index === 0 ? [] : [previousId])
        previousId = event.data.task.id
      }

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
      await rm(cwd, { recursive: true, force: true })
    }
  }, 75_000)
})
