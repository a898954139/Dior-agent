/** Real Codex/Claude Dior-agent dispatch acceptance in an isolated repository. */

import { execFile as execFileCallback } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execa } from 'execa'
import { describe, expect, it } from 'vitest'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'

const execFile = promisify(execFileCallback)
const dshBinScript = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const driverPlugin = pathToFileURL(fileURLToPath(
  new URL('./fixtures/dior-live-dispatch-driver.mjs', import.meta.url),
)).href
const artifactRoot = fileURLToPath(new URL('../../../.artifacts', import.meta.url))
const LIVE_DISPATCH = process.env.DSH_DIOR_LIVE_DISPATCH === '1'

const OBJECTIVE = [
  'Run the real Dior multi-provider acceptance task.',
  'For every model phase, the leader must return exactly the required DSH workflow JSON object.',
  'The workflow script must call exactly one child through agent(prompt), then return an object with decision and summary.',
  'Plan, PlanAudit, and Review children must inspect only and make no file changes.',
  'The Execute child must create dior-live-proof.txt with exactly this single line, including the final period: Dior-agent live dispatch proof.',
  'The Execute child must not modify any other file.',
  'Return decision pass when the phase child completed its assigned work; otherwise return blocked with a concise summary.',
].join(' ')

async function resolveGitPath(): Promise<string> {
  for (const candidate of ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git']) {
    if (existsSync(candidate)) return await realpath(candidate)
  }
  const { stdout } = await execFile('which', ['git'])
  return await realpath(stdout.trim())
}

async function git(gitPath: string, cwd: string, args: readonly string[]): Promise<void> {
  await execFile(gitPath, args, { cwd })
}

function yamlText(value: string): string[] {
  return value.split('\n').map(line => `          ${line}`)
}

describe.skipIf(!LIVE_DISPATCH)('real Dior-agent Codex/Claude dispatch', () => {
  it('runs Plan through HostVerify with real native providers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dior-live-dispatch-'))
    const workspace = join(root, 'workspace')
    const repo = join(workspace, 'repo')
    const home = join(root, '.dsh')
    const sessions = join(home, 'sessions')
    const profileDir = join(home, 'profiles', 'live')
    const codexHome = join(root, '.codex-isolated')
    const outputPath = join(root, 'summary.json')
    try {
      const gitPath = await resolveGitPath()
      await mkdir(repo, { recursive: true })
      await mkdir(profileDir, { recursive: true })
      await mkdir(join(home, 'dior-agent'), { recursive: true })
      await mkdir(codexHome, { recursive: true })
      await symlink(
        await realpath(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json')),
        join(codexHome, 'auth.json'),
      )
      await mkdir(artifactRoot, { recursive: true })
      await writeFile(join(repo, 'README.md'), '# Dior live dispatch fixture\n')
      await git(gitPath, repo, ['init'])
      await git(gitPath, repo, ['checkout', '-B', 'main'])
      await git(gitPath, repo, ['config', 'user.name', 'Dior Live Fixture'])
      await git(gitPath, repo, ['config', 'user.email', 'dior-live@example.test'])
      await git(gitPath, repo, ['add', 'README.md'])
      await git(gitPath, repo, ['commit', '-m', 'seed Dior live dispatch fixture'])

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
      await writeFile(join(profileDir, 'cordis.patch.yml'), [
        '- id: llm-deepseek',
        '  disabled: true',
        '- id: session-persistence-jsonl',
        '  config:',
        `    root: '${sessions}'`,
        '    compression: none',
        '- insert:',
        '    - id: dior-live-dispatch-driver',
        `      name: '${driverPlugin}'`,
        '      config:',
        `        gitPath: '${gitPath}'`,
        `        outputPath: '${outputPath}'`,
        `        workspacePath: '${workspace}'`,
        '        objective: >-',
        ...yamlText(OBJECTIVE),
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
          DEEPSEEK_API_KEY: '',
          DIOR_GIT_PATH: gitPath,
          DIOR_CODEX_HOME: codexHome,
          DIOR_PLAN_MODEL: 'sonnet',
          DIOR_PLAN_REASONING_EFFORT: 'max',
          DIOR_PLAN_AUDIT_MODEL: 'gpt-5.6-luna',
          DIOR_PLAN_AUDIT_REASONING_EFFORT: 'max',
          DIOR_EXECUTE_MODEL: 'gpt-5.6-luna',
          DIOR_EXECUTE_REASONING_EFFORT: 'max',
          DIOR_REVIEW_MODEL: 'sonnet',
          DIOR_REVIEW_REASONING_EFFORT: 'max',
          NODE_OPTIONS: [
            process.env.NODE_OPTIONS,
            '--disable-warning=ExperimentalWarning',
            '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
          ].filter(Boolean).join(' '),
        },
      })
      const result = await execa(launch.command, launch.args, {
        cwd: repo,
        env: launch.env,
        input: '',
        timeout: 25 * 60_000,
        killSignal: 'SIGKILL',
        reject: false,
      })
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
      const summary = JSON.parse(await readFile(outputPath, 'utf8')) as {
        ok: boolean
        goalCompleted: boolean
        goalPhase: string
        hostEvidence: { worktreePassed: boolean; artifactPassed: boolean; hostPassed: boolean }
        phases: { id: string; status: string; leaderRunId?: string; workflowRunId?: string }[]
        sessionCount: number
      }
      expect(summary.ok).toBe(true)
      expect(summary.goalCompleted).toBe(true)
      expect(summary.goalPhase).toBe('complete')
      expect(summary.phases.map(phase => [phase.id, phase.status])).toEqual([
        ['plan', 'completed'],
        ['plan_audit', 'completed'],
        ['execute', 'completed'],
        ['review', 'completed'],
        ['host_verify', 'completed'],
      ])
      expect(summary.phases.slice(0, 4).every(phase => phase.leaderRunId !== undefined && phase.workflowRunId !== undefined)).toBe(true)
      expect(summary.hostEvidence).toEqual({ worktreePassed: true, artifactPassed: true, hostPassed: true, failureCodes: [] })
      // Native one-shot providers expose run ids rather than SessionStore-backed child sessions.
      expect(summary.sessionCount).toBe(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30 * 60_000)
})
