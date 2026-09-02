import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import DiorOrchestrationService from '../src/index.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('Dior-agent through a real Loader composition', () => {
  it('loads the private service with the declared config and releases it on disposal', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-dior-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@deepseek-ai/dsh-agent'",
      "- name: '@deepseek-ai/dsh-experimental-dior-agent'",
      '  config:',
      '    maxObjectiveLength: 100',
      '    maxProfileTextLength: 80',
      '',
    ].join('\n'))

    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    // The Session Controller is a required peer (registerContentEvent for
    // "dior/run"); this test exercises Loader/config resolution, not the
    // real Host service, so a minimal double stands in.
    context.provide('sessionController', { registerContentEvent: () => () => {} } as never)
    await context.plugin(Loader)
    context.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-agent', AgentRegistry],
      ['@deepseek-ai/dsh-experimental-dior-agent', DiorOrchestrationService],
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

    expect([...context.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled))
      .toEqual([])
    expect(context.diorOrchestration).toBeInstanceOf(DiorOrchestrationService)
    expect(remoteMethods(context.diorOrchestration).map(marker => marker.method))
      .toEqual(['remoteView', 'remoteStart', 'remoteResume'])
  })
})
