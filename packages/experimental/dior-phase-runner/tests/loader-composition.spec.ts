import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SessionStore from '@deepseek-ai/dsh-session'
import WorkflowEngine from '@deepseek-ai/dsh-workflow'
import type { WorkflowRun, WorkflowStartRequest } from '@deepseek-ai/dsh-workflow'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentRun, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import PhaseRunner from '../src/index.ts'

class LoaderAgents extends Service {
  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  get(_id: string): Agent | undefined {
    return undefined
  }
}

class LoaderSubagents extends Service {
  constructor(ctx: Context) {
    super(ctx, 'subagents')
  }

  start(_name: string, _request: SubagentStartRequest): Promise<SubagentRun> {
    return Promise.reject(new Error('not called'))
  }
}

class LoaderWorkflow extends WorkflowEngine {
  start(_request: WorkflowStartRequest): WorkflowRun {
    throw new Error('not called')
  }
}

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('Dior phase runner through a real Loader composition', () => {
  it('loads the service and unregisters it on HMR disposal', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-dior-phase-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@deepseek-ai/dsh-session'",
      "- name: '@test/phase-agents'",
      "- name: '@test/phase-subagents'",
      "- name: '@test/phase-workflow'",
      "- name: '@deepseek-ai/dsh-experimental-dior-phase-runner'",
      '',
    ].join('\n'))

    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    await context.plugin(Loader)
    context.loader.builtins.include = Include
    context.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        const modules = new Map<string, unknown>([
          ['@deepseek-ai/dsh-session', SessionStore],
          ['@test/phase-agents', LoaderAgents],
          ['@test/phase-subagents', LoaderSubagents],
          ['@test/phase-workflow', LoaderWorkflow],
          ['@deepseek-ai/dsh-experimental-dior-phase-runner', PhaseRunner],
        ])
        const module = modules.get(specifier)
        if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
        return module
      },
    } as unknown as NonNullable<typeof context.loader.internal>
    await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await context.loader.await()
    expect(context.diorPhaseRunner).toBeInstanceOf(PhaseRunner)
    await context.fiber.dispose()
    expect(context.get('diorPhaseRunner')).toBeUndefined()
  })
})
