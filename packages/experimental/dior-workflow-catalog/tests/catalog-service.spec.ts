import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { afterEach, describe, expect, it } from 'vitest'
import * as Catalog from '../src/index.ts'
import { PROFILE_IDS, WORKFLOW_IDS } from '../src/definitions.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-workflow-catalog'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('workflow catalog through a real Loader composition', () => {
  it('mounts the named package row as ctx.diorWorkflowCatalog and removes it on disposal', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-dior-workflow-catalog-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, `- name: '${PACKAGE_NAME}'\n`)

    context = new Context()
    context.baseUrl = `${pathToFileURL(root).href}/`
    await context.plugin(Loader)
    const unwrapped = context.loader.unwrapExports(Catalog) as Record<string, unknown>
    expect(unwrapped).toBe(Catalog.default)
    expect(typeof unwrapped).toBe('function')
    context.loader.builtins.include = Include
    context.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (specifier === PACKAGE_NAME) return Catalog
        throw new Error(`unexpected Loader import: ${specifier}`)
      },
    } as unknown as NonNullable<typeof context.loader.internal>
    await context.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(context.diorWorkflowCatalog).toBeInstanceOf(Catalog.WorkflowCatalog)
    expect([...context.diorWorkflowCatalog.list()]).toEqual([...WORKFLOW_IDS])

    const entry = [...context.loader.entries()].find(candidate => candidate.options.name === PACKAGE_NAME)
    expect(entry?.fiber).toBeDefined()
    await entry!.fiber!.dispose()
    expect(context.get('diorWorkflowCatalog')).toBeUndefined()
  })
})

describe('local catalog provider', () => {
  async function catalog(): Promise<Catalog.LocalWorkflowCatalog> {
    context = new Context()
    await context.plugin(Catalog.LocalWorkflowCatalog)
    return context.diorWorkflowCatalog as Catalog.LocalWorkflowCatalog
  }

  it('answers list, definition, select, materialize, and compose from package data', async () => {
    const service = await catalog()
    expect([...service.list()]).toEqual([...WORKFLOW_IDS])
    expect(service.definition('refactor').id).toBe('refactor')

    const selection = service.select('Fix the crash in the parser')
    expect(selection.id).toBe('bug-fix')

    const spec = service.materialize(selection.id, selection.reason)
    expect(spec.workflowDefinitionId).toBe('bug-fix')
    expect(spec.selectionReason).toBe(selection.reason)

    const composed = service.compose({
      profiles: service.definition('bug-fix').profiles,
      nodes: [{
        id: 'work',
        kind: 'execute',
        dependsOn: [],
        profileId: PROFILE_IDS.implementation,
        mutating: true,
        title: 'Do the work',
        instructions: 'Change what the objective names.',
      }],
      reason: 'caller composed this run',
    })
    expect(composed.workflowDefinitionId).toBe('custom')
  })

  it('serves concurrent callers from the same instance without holding run state', async () => {
    const service = await catalog()
    const first = service.materialize('mvp', 'run one')
    const second = service.materialize('mvp', 'run two')
    expect(first.selectionReason).toBe('run one')
    expect(second.selectionReason).toBe('run two')
    expect(JSON.stringify(first.nodes)).toBe(JSON.stringify(second.nodes))
  })
})
