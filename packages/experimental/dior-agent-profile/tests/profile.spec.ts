/** The private Dior-agent Host bundle must compose in one ordered layer. */

import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import * as yaml from 'js-yaml'
import { Context } from '@deepseek-ai/cordis'
import Include, {
  applyEntryPatches,
  entryListSchema,
} from '@deepseek-ai/cordis-plugin-include'
import Loader, { type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as ProfileInvariant from '../src/invariant.ts'

interface PatchEntry extends EntryOptions {
  insert?: PatchEntry[]
}

interface BundleManifest {
  readonly private?: boolean
  readonly publishConfig?: unknown
  readonly bin?: unknown
  readonly dependencies?: Record<string, string>
  readonly dsh?: { readonly bundle?: { readonly patch?: string } }
}

interface CapturedComposition {
  readonly context: Context
  readonly root: string
  readonly configs: Map<string, unknown>
}

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const repositoryRoot = resolve(packageRoot, '../../..')
const profilePatchPath = join(packageRoot, 'cordis.patch.yml')
const basePatchPath = join(repositoryRoot, 'packages/bundle/base/cordis.patch.yml')
const teamsPatchPath = join(repositoryRoot, 'packages/experimental/agent-team-profile/cordis.patch.yml')
const builtEntryPath = join(packageRoot, 'lib/index.js')
const builtInvariantEntryPath = join(packageRoot, 'lib/invariant.js')

const phaseIds = ['plan', 'plan_audit', 'execute', 'review', 'host_verify'] as const
const phaseEnvNames = Object.fromEntries(phaseIds.map(phase => [
  phase,
  {
    model: `DIOR_${phase.toUpperCase()}_MODEL`,
    reasoningEffort: `DIOR_${phase.toUpperCase()}_REASONING_EFFORT`,
  },
])) as Record<(typeof phaseIds)[number], { model: string; reasoningEffort: string }>

const fixtureEnvironmentKeys = [
  'DSH_HOME',
  'DIOR_GIT_PATH',
  'DIOR_CODEX_HOME',
  ...phaseIds.flatMap(phase => [
    phaseEnvNames[phase].model,
    phaseEnvNames[phase].reasoningEffort,
  ]),
]

const profileDependencies = {
  '@deepseek-ai/dsh-subagent-codex': 'workspace:^',
  '@deepseek-ai/dsh-subagent-claude-code': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-memory': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-worktree-verifier': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-agent': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-agent-presets': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-phase-runner': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-controller': 'workspace:^',
  '@deepseek-ai/dsh-experimental-command-dior-agent': 'workspace:^',
} as const

const parseList = (path: string): PatchEntry[] => {
  const parsed = yaml.load(readText(path), { schema: entryListSchema })
  if (!Array.isArray(parsed)) throw new Error(`expected a patch list in ${path}`)
  return parsed as PatchEntry[]
}

const readText = (path: string): string => {
  // Profile fixtures are source files, so synchronous reads keep helpers pure
  // and ensure parse failures point to the owning path.
  return readFileSync(path, 'utf8')
}

const inserted = (patches: readonly PatchEntry[]): PatchEntry[] => (
  patches.flatMap(patch => patch.insert ?? [])
)

const findInserted = (patches: readonly PatchEntry[], id: string): PatchEntry => {
  const entry = inserted(patches).find(candidate => candidate.id === id)
  if (entry === undefined) throw new Error(`profile patch is missing ${id}`)
  return entry
}

const expression = (value: unknown): string => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected a serialized Loader expression')
  }
  const expr = (value as { __jsExpr?: unknown }).__jsExpr
  if (typeof expr !== 'string') throw new Error('expected a serialized Loader expression')
  return expr
}

const requiredText = (value: unknown, label: string): string => {
  if (typeof value !== 'string') throw new Error(`${label} must be text`)
  return value
}

function flattenRows(rows: readonly PatchEntry[], output: PatchEntry[] = []): PatchEntry[] {
  for (const row of rows) {
    output.push(row)
    if (row.group === true && Array.isArray(row.config)) {
      flattenRows(row.config as PatchEntry[], output)
    }
  }
  return output
}

function transformedRows(rows: readonly PatchEntry[]): PatchEntry[] {
  return rows.map((row) => {
    const transformed: PatchEntry = {
      ...row,
      name: `fixture:${row.id}`,
    }
    if (row.group === true && Array.isArray(row.config)) {
      transformed.config = transformedRows(row.config as PatchEntry[])
    }
    return transformed
  })
}

function fixtureEnvironment(root: string): Record<string, string> {
  const entries: [string, string][] = [
    ['DSH_HOME', root],
    ['DIOR_GIT_PATH', execFileSync('which', ['git'], { encoding: 'utf8' }).trim()],
    ['DIOR_CODEX_HOME', join(root, 'codex-home')],
    ...phaseIds.flatMap(phase => [
      [phaseEnvNames[phase].model, `fixture-${phase}-model`] as [string, string],
      [phaseEnvNames[phase].reasoningEffort, `fixture-${phase}-reasoning`] as [string, string],
    ]),
  ]
  return Object.fromEntries(entries)
}

function setEnvironment(values: Record<string, string | undefined>): () => void {
  const previous = new Map<string, string | undefined>()
  for (const key of fixtureEnvironmentKeys) {
    const value = values[key]
    previous.set(key, process.env[key])
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
  }
}

async function bootRows(rows: readonly PatchEntry[], environment: Record<string, string>): Promise<CapturedComposition> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dior-agent-profile-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, yaml.dump(transformedRows(rows), {
    schema: entryListSchema,
    lineWidth: -1,
    noRefs: true,
  }))

  const configs = new Map<string, unknown>()
  const context = new Context()
  context.baseUrl = `${pathToFileURL(root).href}/`
  context.provide('dshHomePath', (...segments: string[]) => join(root, ...segments))
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>()
  for (const row of flattenRows(transformedRows(rows))) {
    const id = requiredText(row.id, 'fixture id')
    const name = requiredText(row.name, 'fixture module')
    modules.set(name, {
      name: `fixture-${id}`,
      apply: (_ctx: Context, config: unknown) => {
        configs.set(id, structuredClone(config))
      },
    })
  }
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      const module = modules.get(specifier)
      if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
      return module
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  const restore = setEnvironment(environment)
  try {
    await context.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await context.loader.await()
  } catch (error: unknown) {
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    throw error
  } finally {
    restore()
  }
  return { context, root, configs }
}

function composedRows(): PatchEntry[] {
  let rows = applyEntryPatches([], parseList(basePatchPath), () => {})
  rows = applyEntryPatches(rows, parseList(teamsPatchPath), () => {})
  return applyEntryPatches(rows, parseList(profilePatchPath), () => {})
}

describe('Dior-agent Host profile bundle', () => {
  it('declares a private bundle with only its owned Host dependencies', () => {
    const manifest = JSON.parse(readText(join(packageRoot, 'package.json'))) as BundleManifest
    expect(manifest.private).toBe(true)
    expect(manifest.publishConfig).toBeUndefined()
    expect(manifest.bin).toBeUndefined()
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.dependencies).toEqual(profileDependencies)

    const patches = parseList(profilePatchPath)
    expect(patches).toHaveLength(1)
    const rows = inserted(patches)
    expect(rows.map(row => requiredText(row.id, 'profile id'))).toEqual([
      'dior-codex',
      'dior-codex-audit',
      'dior-claude',
      'dior-memory',
      'dior-worktree-verifier',
      'dior-agent',
      'dior-phase-runner',
      'dior-controller',
      'command-dior-agent',
    ])
    expect(new Set(rows.map(row => requiredText(row.id, 'profile id'))).size).toBe(rows.length)

    expect(findInserted(patches, 'dior-codex')).toMatchObject({
      name: '@deepseek-ai/dsh-subagent-codex',
      config: { providerName: 'dior-codex', permissionMode: 'approve-for-me' },
    })
    expect(findInserted(patches, 'dior-codex-audit')).toMatchObject({
      name: '@deepseek-ai/dsh-subagent-codex',
      config: { providerName: 'dior-codex-audit', permissionMode: 'never' },
    })
    const codexConfig = findInserted(patches, 'dior-codex').config as { env: { CODEX_HOME: unknown } }
    expect(expression(codexConfig.env.CODEX_HOME)).toContain('process.env.DIOR_CODEX_HOME')
    const codexAuditConfig = findInserted(patches, 'dior-codex-audit').config as { env: { CODEX_HOME: unknown } }
    expect(expression(codexAuditConfig.env.CODEX_HOME)).toContain('process.env.DIOR_CODEX_HOME')
    expect(findInserted(patches, 'dior-claude')).toMatchObject({
      name: '@deepseek-ai/dsh-subagent-claude-code',
      config: {
        providerName: 'dior-claude',
        permissionMode: 'dontAsk',
        settingSources: [],
        disallowedTools: ['Edit', 'Write', 'NotebookEdit', 'PowerShell', 'REPL'],
      },
    })
    expect(findInserted(patches, 'dior-codex').config).not.toHaveProperty('model')
    expect(findInserted(patches, 'dior-codex').config).not.toHaveProperty('reasoningEffort')
    expect(findInserted(patches, 'dior-codex-audit').config).not.toHaveProperty('model')
    expect(findInserted(patches, 'dior-codex-audit').config).not.toHaveProperty('reasoningEffort')
    expect(findInserted(patches, 'dior-claude').config).not.toHaveProperty('model')
    expect(findInserted(patches, 'dior-claude').config).not.toHaveProperty('reasoningEffort')

    expect(findInserted(patches, 'dior-memory')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-memory',
      config: { root: { __jsExpr: "dshHomePath('dior-agent')" } },
    })
    expect(findInserted(patches, 'dior-worktree-verifier')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-worktree-verifier',
      config: {
        gitPath: {
          __jsExpr: "process.env.DIOR_GIT_PATH || (() => { throw new Error('DIOR_GIT_PATH is required') })()",
        },
      },
    })
    expect(findInserted(patches, 'dior-agent')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-agent',
    })
    expect(findInserted(patches, 'dior-phase-runner')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-phase-runner',
    })
    expect(findInserted(patches, 'dior-controller')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-controller',
    })
    expect(findInserted(patches, 'command-dior-agent')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-command-dior-agent',
    })
  })

  it('keeps Agent Teams and Workflow rows in earlier layers and appends Dior rows once', () => {
    const baseRows = applyEntryPatches([], parseList(basePatchPath), () => {})
    const teamsRows = applyEntryPatches(baseRows, parseList(teamsPatchPath), () => {})
    const rows = composedRows()
    const ids = flattenRows(rows).map(row => requiredText(row.id, 'composed id'))
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.filter(id => id === 'agent-team')).toHaveLength(1)
    expect(ids.filter(id => id === 'tool-agent-team')).toHaveLength(1)
    expect(ids.filter(id => id === 'workflow-worker-thread')).toHaveLength(1)
    expect(ids.filter(id => id === 'tool-workflow')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-codex')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-codex-audit')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-claude')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-memory')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-worktree-verifier')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-agent')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-phase-runner')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-controller')).toHaveLength(1)
    expect(ids.filter(id => id === 'command-dior-agent')).toHaveLength(1)
    expect(flattenRows(rows).findIndex(row => row.id === 'dior-agent'))
      .toBeGreaterThan(flattenRows(teamsRows).length - 1)
    expect(flattenRows(rows).length).toBeGreaterThan(flattenRows(baseRows).length)
  })

  it('evaluates every profile expression through the real Loader with fixture environment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-profile-env-'))
    const environment = fixtureEnvironment(root)
    const composition = await bootRows(composedRows(), environment)
    try {
      expect(composition.configs.get('dior-memory')).toEqual({ root: join(composition.root, 'dior-agent') })
      expect(composition.configs.get('dior-worktree-verifier')).toEqual({
        gitPath: environment.DIOR_GIT_PATH,
      })
      expect(composition.configs.get('dior-codex')).toMatchObject({
        providerName: 'dior-codex',
        permissionMode: 'approve-for-me',
        env: { CODEX_HOME: environment.DIOR_CODEX_HOME },
      })
      expect(composition.configs.get('dior-codex-audit')).toMatchObject({
        providerName: 'dior-codex-audit',
        permissionMode: 'never',
        env: { CODEX_HOME: environment.DIOR_CODEX_HOME },
      })
      expect(composition.configs.get('dior-claude')).toMatchObject({
        providerName: 'dior-claude',
        permissionMode: 'dontAsk',
        settingSources: [],
        disallowedTools: ['Edit', 'Write', 'NotebookEdit', 'PowerShell', 'REPL'],
      })
      const commandConfig = composition.configs.get('command-dior-agent') as {
        profiles: Record<(typeof phaseIds)[number], Record<string, unknown>>
      }
      for (const phase of phaseIds) {
        expect(commandConfig.profiles[phase]).toMatchObject({
          providerName: phase === 'plan' || phase === 'review'
            ? 'dior-claude'
            : phase === 'plan_audit'
              ? 'dior-codex-audit'
              : phase === 'host_verify' ? 'deterministic-host' : 'dior-codex',
          model: phase === 'host_verify' ? 'host-verify' : environment[phaseEnvNames[phase].model],
          reasoningEffort: phase === 'host_verify' ? 'deterministic' : environment[phaseEnvNames[phase].reasoningEffort],
        })
      }
    } finally {
      await composition.context.fiber.dispose()
      await rm(composition.root, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  })

  it('fails during Loader evaluation when a required phase environment value is absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-profile-missing-env-'))
    const environment = fixtureEnvironment(root)
    delete environment.DIOR_PLAN_MODEL
    await expect(bootRows(composedRows(), environment)).rejects.toThrow('DIOR_PLAN_MODEL')
    await rm(root, { recursive: true, force: true })
  })

  it('fails during Loader evaluation when the required Git executable value is absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-profile-missing-git-'))
    const environment = fixtureEnvironment(root)
    delete environment.DIOR_GIT_PATH
    await expect(bootRows(composedRows(), environment)).rejects.toThrow('DIOR_GIT_PATH')
    await rm(root, { recursive: true, force: true })
  })

  it('fails during Loader evaluation when the isolated Codex home is absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-profile-missing-codex-home-'))
    const environment = fixtureEnvironment(root)
    delete environment.DIOR_CODEX_HOME
    await expect(bootRows(composedRows(), environment)).rejects.toThrow('loader entries failed to apply')
    await rm(root, { recursive: true, force: true })
  })

  it('uses raw Loader expressions for required values and fixed host metadata', () => {
    const command = findInserted(parseList(profilePatchPath), 'command-dior-agent')
    const profiles = (command.config as { profiles: Record<string, Record<string, unknown>> }).profiles
    for (const phase of phaseIds) {
      const profile = profiles[phase]
      if (profile === undefined) throw new Error(`missing ${phase} profile`)
      if (phase === 'host_verify') {
        expect(profile).toEqual({
          providerName: 'deterministic-host',
          model: 'host-verify',
          reasoningEffort: 'deterministic',
          approvalPolicy: 'not-required',
        })
        continue
      }
      expect(profile.providerName).toBe(phase === 'plan' || phase === 'review'
        ? 'dior-claude'
        : phase === 'plan_audit' ? 'dior-codex-audit' : 'dior-codex')
      expect(expression(profile.model)).toContain(`process.env.${phaseEnvNames[phase].model}`)
      expect(expression(profile.reasoningEffort)).toContain(`process.env.${phaseEnvNames[phase].reasoningEffort}`)
      expect(expression(profile.model)).toContain('throw new Error')
      expect(expression(profile.reasoningEffort)).toContain('throw new Error')
    }
  })

  it('registers and disposes the static invariant companion for HMR safety', async () => {
    const context = new Context()
    await context.plugin(InvariantRegistry, { enabled: true })
    const fiber = context.plugin(ProfileInvariant)
    await fiber.await()
    expect(ProfileInvariant.name).toBe('dior-agent-profile-invariant')
    expect(ProfileInvariant.inject).toEqual(['invariants'])
    expect(() => {
      Reflect.apply(context.emit.bind(context), undefined, ['unrelated/event'])
    }).not.toThrow()
    await fiber.dispose()
    const reloaded = context.plugin(ProfileInvariant)
    await reloaded.await()
    await reloaded.dispose()
    await context.fiber.dispose()
  })

  it.skipIf(!existsSync(builtEntryPath) || !existsSync(builtInvariantEntryPath))(
    'imports the built entry and invariant companion',
    async () => {
      const built = await import(pathToFileURL(builtEntryPath).href) as typeof import('../src/index.ts')
      const builtInvariant = await import(pathToFileURL(builtInvariantEntryPath).href) as typeof import('../src/invariant.ts')
      expect('default' in built).toBe(false)
      expect(builtInvariant.name).toBe('dior-agent-profile-invariant')
    },
  )
})
