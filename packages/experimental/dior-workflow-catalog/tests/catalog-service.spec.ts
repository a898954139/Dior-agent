import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  async function catalog(): Promise<Catalog.WorkflowCatalog> {
    context = new Context()
    await context.plugin(Catalog.LocalWorkflowCatalog)
    return context.diorWorkflowCatalog
  }

  it('answers list, definition, select, materialize, and compose from package data', async () => {
    const service = await catalog()
    expect([...service.list()]).toEqual([...WORKFLOW_IDS])
    expect(service.definition(Catalog.DiorWorkflowId('refactor')).id).toBe('refactor')

    const selection = service.select('Fix the crash in the parser')
    expect(selection.id).toBe('bug-fix')

    const spec = service.materialize(selection.id, selection.reason)
    expect(spec.workflowDefinitionId).toBe('bug-fix')
    expect(spec.selectionReason).toBe(selection.reason)

    const composed = service.compose({
      profiles: service.definition(Catalog.DiorWorkflowId('bug-fix')).profiles,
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
    const first = service.materialize(Catalog.DiorWorkflowId('mvp'), 'run one')
    const second = service.materialize(Catalog.DiorWorkflowId('mvp'), 'run two')
    expect(first.selectionReason).toBe('run one')
    expect(second.selectionReason).toBe('run two')
    expect(JSON.stringify(first.nodes)).toBe(JSON.stringify(second.nodes))
  })

  it('throws on an unknown workflow identity', async () => {
    const service = await catalog()
    expect(() => service.definition(Catalog.DiorWorkflowId('not-a-real-workflow'))).toThrow(/unknown Dior workflow/u)
  })
})

describe('$DSH_HOME overrides and home-only workflows', () => {
  let home: string | undefined
  let previousDshHome: string | undefined

  afterEach(async () => {
    if (previousDshHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = previousDshHome
    previousDshHome = undefined
    if (home !== undefined) await rm(home, { recursive: true, force: true })
    home = undefined
  })

  it('lists a home-only workflow after the six built-ins and materializes an overridden one', async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-dior-workflow-catalog-home-'))
    const workflows = join(home, 'dior', 'workflows')
    const roles = join(home, 'dior', 'roles')
    await mkdir(workflows, { recursive: true })
    await mkdir(roles, { recursive: true })
    await writeFile(join(roles, 'plan.md'), '---\nkind: plan\nprofile: reasoning\ntitle: t\n---\nbody\n')
    await writeFile(join(workflows, 'zzz-custom.yml'), 'summary: custom home workflow\nnodes:\n  - id: a\n    role: plan\n    dependsOn: []\n')
    await writeFile(join(roles, 'security-review.md'), '---\nkind: security_review\nprofile: critique\ntitle: Overridden\n---\nOverridden home instructions.\n')
    await writeFile(join(workflows, 'bug-fix.yml'), [
      'summary: overridden bug-fix',
      'nodes:',
      '  - id: a',
      '    role: security-review',
      '    dependsOn: []',
      '',
    ].join('\n'))

    previousDshHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = home

    const context = new Context()
    try {
      await context.plugin(Catalog.LocalWorkflowCatalog)
      const service = context.diorWorkflowCatalog
      expect([...service.list()].slice(0, WORKFLOW_IDS.length)).toEqual([...WORKFLOW_IDS])
      expect([...service.list()]).toContain('zzz-custom')
      expect(service.definition(Catalog.DiorWorkflowId('zzz-custom')).summary).toBe('custom home workflow')
      expect(service.definition(Catalog.DiorWorkflowId('bug-fix')).summary).toBe('overridden bug-fix')
    } finally {
      await context.fiber.dispose()
    }
  })
})
