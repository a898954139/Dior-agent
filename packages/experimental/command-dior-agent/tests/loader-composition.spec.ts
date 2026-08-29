import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import type { GoalSnapshot } from '@deepseek-ai/dsh-goal/types'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { TeamId, TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type {
  DiorProviderProfileMap,
  DiorRunSnapshot,
  DiorStartRequest,
} from '@deepseek-ai/dsh-experimental-dior-agent'
import * as commandDiorAgent from '../src/index.ts'

const DIOR_PHASE_IDS = ['plan', 'plan_audit', 'execute', 'review', 'host_verify'] as const
const packageDirectory = fileURLToPath(new URL('..', import.meta.url))
const repositoryRoot = resolve(packageDirectory, '../../..')
const builtEntry = join(packageDirectory, 'lib/index.js')
const builtInvariantEntry = join(packageDirectory, 'lib/invariant.js')
const builtDependencies = [
  join(repositoryRoot, 'vendor/cosmokit/lib/index.js'),
  join(repositoryRoot, 'vendor/schemastery/lib/index.mjs'),
].every(path => existsSync(path))

vi.mock('@deepseek-ai/dsh-experimental-dior-agent', () => ({
  DIOR_PHASE_IDS: ['plan', 'plan_audit', 'execute', 'review', 'host_verify'],
  DiorError: class DiorError extends Error {
    constructor(message: string, readonly code: string) {
      super(message)
      this.name = 'DiorError'
    }
  },
}))

vi.mock('@deepseek-ai/schemastery', async () => (
  await import('../../../../vendor/schemastery/src/index.ts')
))

let root: string | undefined
let context: Context | undefined

function profiles(): DiorProviderProfileMap {
  return Object.fromEntries(DIOR_PHASE_IDS.map(phase => [phase, {
    providerName: `loader-provider-${phase}`,
    model: `loader-model-${phase}`,
    reasoningEffort: 'high',
  }])) as DiorProviderProfileMap
}

class LoaderDiorOrchestration extends Service {
  constructor(ctx: Context) {
    super(ctx, 'diorOrchestration')
  }

  start(agent: Agent, request: DiorStartRequest): Promise<DiorRunSnapshot> {
    let previous: TeamTaskId | undefined
    const phases = DIOR_PHASE_IDS.map((phase) => {
      const taskId = `loader-task-${phase}` as TeamTaskId
      const blockedBy = previous === undefined ? [] : [previous]
      agent.session.append('team/task', {
        version: 1,
        teamId: agent.id as unknown as TeamId,
        task: {
          id: taskId,
          revision: 1,
          subject: phase,
          description: `Dior-agent ${phase}`,
          status: 'pending',
          blockedBy,
          writeScopes: [],
        },
      })
      previous = taskId
      return { id: phase, taskId, blockedBy }
    })
    const objective = request.objective.trim()
    const goal: GoalSnapshot = {
      id: 'loader-goal' as GoalSnapshot['id'],
      revision: 1,
      objective,
      phase: 'active',
      maxGoalRounds: 256,
    }
    const run = {
      id: 'dior-run-loader-1' as DiorRunSnapshot['id'],
      revision: 1 as const,
      rootSessionId: agent.id,
      objective,
      idempotencyKey: 'loader-run',
      status: 'ready' as const,
      goal: { id: goal.id, initialRevision: goal.revision },
      phases,
      profiles: request.profiles,
    } satisfies DiorRunSnapshot
    agent.session.append('dior/run', { version: 1, run })
    return Promise.resolve(run)
  }
}

function agent(session: Session): Agent {
  return { id: session.id, session, options: {} } as Agent
}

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
      "- name: '@deepseek-ai/dsh-commands'",
      "- name: '@test/dior-orchestration'",
      "- name: '@deepseek-ai/dsh-experimental-command-dior-agent'",
      `  config: ${JSON.stringify({ profiles: profiles() })}`,
      '',
    ].join('\n'))

    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    await context.plugin(Loader)
    context.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-commands', CommandRuntime],
      ['@test/dior-orchestration', LoaderDiorOrchestration],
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

    const session = Session.create(SessionId('loader-command-dior-agent'))
    const receivingAgent = agent(session)
    expect(context.commands.list(receivingAgent)).toEqual([{
      name: 'create-task',
      description: 'Create a Dior-agent task',
      input: { hint: '<objective>' },
    }])
    const execution = await context.commands.execute(
      receivingAgent,
      '/create-task  loader objective  ',
      [],
      new AbortController().signal,
    )
    if (execution === undefined) throw new Error('Loader composition did not resolve /create-task')
    expect(execution.result).toEqual({
      kind: 'success',
      text: 'Dior-agent run dior-run-loader-1 created (status: ready).',
    })
    expect(session.events.map(event => event.type)).toEqual([
      'command/run',
      'team/task',
      'team/task',
      'team/task',
      'team/task',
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
        "- name: '@deepseek-ai/dsh-commands'",
        "- name: '@test/dior-orchestration'",
        "- name: '@deepseek-ai/dsh-experimental-command-dior-agent'",
        `  config: ${JSON.stringify({ profiles: profiles() })}`,
        '',
      ].join('\n'))

      context = new Context()
      context.baseUrl = pathToFileURL(root).href + '/'
      await context.plugin(Loader)
      context.loader.builtins.include = Include
      const modules = new Map<string, unknown>([
        ['@deepseek-ai/dsh-commands', CommandRuntime],
        ['@test/dior-orchestration', LoaderDiorOrchestration],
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

      const session = Session.create(SessionId('built-loader-command-dior-agent'))
      const receivingAgent = agent(session)
      const execution = await context.commands.execute(
        receivingAgent,
        '/create-task built package objective',
        [],
        new AbortController().signal,
      )
      if (execution === undefined) throw new Error('built Loader did not resolve /create-task')
      expect(execution.result).toEqual({
        kind: 'success',
        text: 'Dior-agent run dior-run-loader-1 created (status: ready).',
      })
      expect(session.events.map(event => event.type)).toEqual([
        'command/run',
        'team/task',
        'team/task',
        'team/task',
        'team/task',
        'team/task',
        'dior/run',
        'command/done',
      ])
    },
  )
})
