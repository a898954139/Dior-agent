import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import Controller from '../src/index.ts'

let root: string | undefined
let context: Context | undefined

class LoaderAgents extends Service {
  constructor(ctx: Context) { super(ctx, 'agents') }
  get(_id: string): undefined { return undefined }
}

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('Dior controller through a real Loader composition', () => {
  it('loads the private service and unregisters it on HMR disposal', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-dior-controller-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@test/controller-agents'",
      "- name: '@deepseek-ai/dsh-experimental-dior-controller'",
      '  config:',
      '    maxSummaryLength: 100',
      '',
    ].join('\n'))
    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    await context.plugin(Loader)
    context.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@test/controller-agents', LoaderAgents],
      ['@deepseek-ai/dsh-experimental-dior-controller', Controller],
    ])
    context.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        const module = modules.get(specifier)
        if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
        return module
      },
    } as unknown as NonNullable<typeof context.loader.internal>
    await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await context.loader.await()
    expect(context.diorController).toBeInstanceOf(Controller)
    expect(remoteMethods(context.diorController).map(marker => marker.method)).toEqual([
      'remoteView', 'remoteReconcile', 'remoteListMemoryCandidates', 'remoteCreateMemoryCandidate',
      'remoteAcceptMemoryCandidate', 'remoteRejectMemoryCandidate', 'remoteUpdatePhaseProfile',
      'remoteConfigureVerification', 'remoteStartPhase', 'remoteRetryPhase', 'remoteApprovePhase',
      'remoteRequestChanges', 'remoteBlockPhase', 'remoteCancelPhase',
    ])
    await context.fiber.dispose()
    expect(context.get('diorController')).toBeUndefined()
  })
})
