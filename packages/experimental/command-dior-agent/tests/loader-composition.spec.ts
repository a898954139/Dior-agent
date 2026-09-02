import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { LocalWorkflowCatalog } from '@deepseek-ai/dsh-experimental-dior-workflow-catalog'
import { TeamId, TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { DiorRunSnapshot, DiorStartRequest } from '@deepseek-ai/dsh-experimental-dior-agent'
import type { GraphSpec, PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import * as commandDiorAgent from '../src/index.ts'

const packageDirectory = fileURLToPath(new URL('..', import.meta.url))
const repositoryRoot = resolve(packageDirectory, '../../..')
const builtEntry = join(packageDirectory, 'lib/index.js')
const builtInvariantEntry = join(packageDirectory, 'lib/invariant.js')
const builtDependencies = [
  join(repositoryRoot, 'vendor/cosmokit/lib/index.js'),
  join(repositoryRoot, 'vendor/schemastery/lib/index.mjs'),
].every(path => existsSync(path))

function fixtureProfiles(): { readonly [profileId: string]: PhaseProfile } {
  return {
    reasoning: { provider: 'claude-code', model: 'loader-reasoning', reasoningEffort: 'high' },
    critique: { provider: 'codex', model: 'loader-critique', reasoningEffort: 'high' },
    implementation: { provider: 'codex', model: 'loader-implementation', reasoningEffort: 'medium' },
    host: { provider: 'deepseek', model: 'host-verify', reasoningEffort: 'deterministic' },
  }
}

class LoaderDiorOrchestration extends Service {
  constructor(ctx: Context) {
    super(ctx, 'diorOrchestration')
  }

  start(agent: Agent, request: DiorStartRequest): Promise<DiorRunSnapshot> {
    const graphSpec = request.graphSpec as GraphSpec
    const firstNode = graphSpec.nodes[0]
    if (firstNode === undefined) throw new Error('fixture GraphSpec must contain at least one node')
    agent.session.append('team/task', {
      version: 1,
      teamId: TeamId(agent.id),
      task: {
        id: TeamTaskId('loader-task-0'),
        revision: 1,
        subject: firstNode.kind,
        description: `Dior-agent node ${firstNode.id}`,
        status: 'pending',
        blockedBy: [],
        writeScopes: [],
      },
    })
    const objective = request.objective.trim()
    const run = {
      id: 'dior-run-loader-1' as DiorRunSnapshot['id'],
      revision: 1 as const,
      rootSessionId: agent.id,
      objective,
      idempotencyKey: 'loader-run',
      status: 'ready' as const,
      graphSpec,
      nodes: graphSpec.nodes.map(node => ({ nodeId: node.id })),
      repository: request.repository,
      targetBranch: request.targetBranch,
    } satisfies DiorRunSnapshot
    agent.session.append('dior/run', { version: 1, run })
    return Promise.resolve(run)
  }
}

function agent(session: Session): Agent {
  return { id: session.id, session, options: {} } as Agent
}

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('command-dior-agent real Loader composition', () => {
  it('loads and executes /create-task with lifecycle around Dior domain events', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-command-dior-agent-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@deepseek-ai/dsh-session'",
      "- name: '@deepseek-ai/dsh-commands'",
      "- name: '@test/dior-orchestration'",
      "- name: '@test/dior-workflow-catalog'",
      "- name: '@deepseek-ai/dsh-experimental-command-dior-agent'",
      `  config: ${JSON.stringify({ profiles: fixtureProfiles() })}`,
      '',
    ].join('\n'))

    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    await context.plugin(Loader)
    context.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-session', SessionStore],
      ['@deepseek-ai/dsh-commands', CommandRuntime],
      ['@test/dior-orchestration', LoaderDiorOrchestration],
      ['@test/dior-workflow-catalog', LocalWorkflowCatalog],
      ['@deepseek-ai/dsh-experimental-command-dior-agent', commandDiorAgent],
    ])
    context.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
        return modules.get(specifier)
      },
    } as unknown as NonNullable<typeof context.loader.internal>
    await context.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await context.loader.await()

    const session = context.sessions.create(SessionId('loader-command-dior-agent'), { meta: { cwd: '/workspace/loader' } })
    const receivingAgent = agent(session)
    expect(context.commands.list(receivingAgent)).toEqual([{
      name: 'create-task',
      description: 'Create a Dior-agent task',
      input: { hint: '<objective> [--repository <path>] --target-branch <branch> [--workflow <name>]' },
    }])
    const execution = await context.commands.execute(
      receivingAgent,
      '/create-task  loader objective  --target-branch loader-branch',
      [],
      new AbortController().signal,
    )
    if (execution === undefined) throw new Error('Loader composition did not resolve /create-task')
    expect(execution.result.kind).toBe('success')
    if (execution.result.kind !== 'success') throw new Error('expected a successful create-task result')
    expect(execution.result.text)
      .toMatch(/^Dior-agent run dior-run-loader-1 created \(workflow: .+, reason: .+, nodes: \d+, status: ready\)\.$/u)
    expect(session.events.map(event => event.type)).toEqual([
      'command/run',
      'team/task',
      'dior/run',
      'command/done',
    ])
    const runEvent = session.events[0]
    expect(runEvent?.type === 'command/run' && Object.hasOwn(runEvent.data, 'args')).toBe(false)
  })

  it.skipIf(!builtDependencies || !existsSync(builtEntry) || !existsSync(builtInvariantEntry))(
    'loads the built package and its ./invariant companion through Loader',
    async () => {
      const built = await import(pathToFileURL(builtEntry).href) as typeof commandDiorAgent
      const builtInvariant = await import(pathToFileURL(builtInvariantEntry).href) as typeof import('../src/invariant.ts')
      expect('default' in built).toBe(false)
      expect(builtInvariant.name).toBe('command-dior-agent-invariant')

      root = await mkdtemp(join(tmpdir(), 'dsh-command-dior-agent-built-loader-'))
      const configPath = join(root, 'cordis.yml')
      await writeFile(configPath, [
        "- name: '@deepseek-ai/dsh-session'",
        "- name: '@deepseek-ai/dsh-commands'",
        "- name: '@test/dior-orchestration'",
        "- name: '@test/dior-workflow-catalog'",
        "- name: '@deepseek-ai/dsh-experimental-command-dior-agent'",
        `  config: ${JSON.stringify({ profiles: fixtureProfiles() })}`,
        '',
      ].join('\n'))

      context = new Context()
      context.baseUrl = pathToFileURL(root).href + '/'
      await context.plugin(Loader)
      context.loader.builtins.include = Include
      const modules = new Map<string, unknown>([
        ['@deepseek-ai/dsh-session', SessionStore],
        ['@deepseek-ai/dsh-commands', CommandRuntime],
        ['@test/dior-orchestration', LoaderDiorOrchestration],
        ['@test/dior-workflow-catalog', LocalWorkflowCatalog],
        ['@deepseek-ai/dsh-experimental-command-dior-agent', built],
      ])
      context.loader.internal = {
        version: 'v2',
        async import(specifier: string) {
          if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
          return modules.get(specifier)
        },
      } as unknown as NonNullable<typeof context.loader.internal>
      await context.loader.create({
        name: 'cordis:include',
        config: { path: pathToFileURL(configPath).href },
      })
      await context.loader.await()

      const session = context.sessions.create(SessionId('built-loader-command-dior-agent'), { meta: { cwd: '/workspace/loader' } })
      const receivingAgent = agent(session)
      const execution = await context.commands.execute(
        receivingAgent,
        '/create-task built package objective --target-branch built-branch',
        [],
        new AbortController().signal,
      )
      if (execution === undefined) throw new Error('built Loader did not resolve /create-task')
      expect(execution.result.kind).toBe('success')
      if (execution.result.kind !== 'success') throw new Error('expected a successful create-task result')
      expect(execution.result.text)
        .toMatch(/^Dior-agent run dior-run-loader-1 created \(workflow: .+, reason: .+, nodes: \d+, status: ready\)\.$/u)
      expect(session.events.map(event => event.type)).toEqual([
        'command/run',
        'team/task',
        'dior/run',
        'command/done',
      ])
    },
  )
})
