/** The private Dior-agent Host bundle must compose in one ordered layer. */

import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import * as yaml from 'js-yaml'
import { Context, Service } from '@deepseek-ai/cordis'
import Include, {
  applyEntryPatches,
  entryListSchema,
} from '@deepseek-ai/cordis-plugin-include'
import Loader, { type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import CommandRuntime from '@deepseek-ai/dsh-commands'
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

/** The three model-bearing catalog roles; `host` is fixed deterministic metadata, not environment-driven. */
const modelRoleIds = ['reasoning', 'critique', 'implementation'] as const
const roleEnvNames = Object.fromEntries(modelRoleIds.map(role => [
  role,
  {
    provider: `DIOR_${role.toUpperCase()}_PROVIDER`,
    model: `DIOR_${role.toUpperCase()}_MODEL`,
    reasoningEffort: `DIOR_${role.toUpperCase()}_REASONING_EFFORT`,
  },
])) as Record<(typeof modelRoleIds)[number], { provider: string; model: string; reasoningEffort: string }>

const fixtureEnvironmentKeys = [
  'DSH_HOME',
  'DIOR_GIT_PATH',
  'DIOR_GH_PATH',
  'DIOR_CODEX_HOME',
  'DIOR_WORKTREE_ROOT',
  ...modelRoleIds.flatMap(role => [
    roleEnvNames[role].provider,
    roleEnvNames[role].model,
    roleEnvNames[role].reasoningEffort,
  ]),
]

const profileDependencies = {
  '@deepseek-ai/dsh-subagent-codex': 'workspace:^',
  '@deepseek-ai/dsh-subagent-claude-code': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-memory': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-worktree-verifier': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-worktree-manager': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-git-gateway': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-agent': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-agent-presets': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-node-runner': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-controller': 'workspace:^',
  '@deepseek-ai/dsh-experimental-dior-workflow-catalog': 'workspace:^',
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
    ['DIOR_WORKTREE_ROOT', join(root, 'worktrees')],
    ...modelRoleIds.flatMap(role => [
      [roleEnvNames[role].provider, 'codex'] as [string, string],
      [roleEnvNames[role].model, `fixture-${role}-model`] as [string, string],
      [roleEnvNames[role].reasoningEffort, `fixture-${role}-reasoning`] as [string, string],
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

/** Reject the promise if it has not settled by `timeoutMs`, with a diagnostic naming what hung. */
function withBootTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${label} did not settle within ${timeoutMs}ms — a fiber is likely stuck pending on an unresolved injected service`))
      }, timeoutMs)
      timer.unref()
    }),
  ])
}

/** Minimal live `diorOrchestration` stand-in: registers the service `command-dior-agent` injects, nothing else. */
class StubDiorOrchestration extends Service {
  constructor(ctx: Context) { super(ctx, 'diorOrchestration') }
}

/**
 * Boot every row the composed profile inserts, keeping each row's REAL
 * module name (no `fixture:` rename), so the Loader resolves `inject`
 * requirements exactly as a real deployment would. This is what
 * `bootRows`'s renamed-fixture stubs cannot exercise: whether the composed
 * patch chain actually mounts every service a consumer injects. A row whose
 * service the patch forgets to mount leaves the consumer's fiber pending
 * forever rather than failing a config-capture assertion, so `command-dior-agent`
 * and `dior-workflow-catalog` load as their real modules, `dior-agent` loads
 * as a minimal live stand-in registering the `diorOrchestration` service name
 * `command-dior-agent` also injects, and every other row — providers and
 * services needing a capability graph this test does not build (`agents`,
 * `sessions`, `fs`, `subprocess`) — loads as a dormant stub that registers no
 * service, matching how those rows are not on `command-dior-agent`'s
 * `inject` path.
 */
async function bootComposedProfile(environment: Record<string, string>): Promise<Context> {
  const rows = composedRows()
  const root = await mkdtemp(join(tmpdir(), 'dsh-dior-agent-profile-boot-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, yaml.dump(rows, {
    schema: entryListSchema,
    lineWidth: -1,
    noRefs: true,
  }))

  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-commands', CommandRuntime],
    ['@deepseek-ai/dsh-experimental-dior-workflow-catalog', await import('@deepseek-ai/dsh-experimental-dior-workflow-catalog')],
    ['@deepseek-ai/dsh-experimental-command-dior-agent', await import('@deepseek-ai/dsh-experimental-command-dior-agent')],
    ['@deepseek-ai/dsh-experimental-dior-agent', StubDiorOrchestration],
  ])
  for (const row of flattenRows(rows)) {
    const name = requiredText(row.name, 'row module')
    if (modules.has(name)) continue
    modules.set(name, { name: `stub:${name}`, apply: () => {} })
  }

  const context = new Context()
  context.baseUrl = `${pathToFileURL(root).href}/`
  context.provide('dshHomePath', (...segments: string[]) => join(root, ...segments))
  await context.plugin(Loader)
  context.loader.builtins.include = Include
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
    await withBootTimeout(context.loader.await(), 5_000, 'profile boot')
  } catch (error: unknown) {
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    throw error
  } finally {
    restore()
  }
  return context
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
      'dior-worktree-manager',
      'dior-git-gateway',
      'dior-agent',
      'dior-node-runner',
      'dior-controller',
      'dior-workflow-catalog',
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

    // The provider kinds the contracts allow are registry-agnostic, so the
    // profile states which registered provider serves each kind under each
    // duty. Codex splits audit (read-only) from execute (write); dior-claude
    // has the edit tools removed, so claude-code carries no write entry and a
    // write node routed to it fails closed rather than silently not writing.
    expect(findInserted(patches, 'dior-node-runner').config).toEqual({
      providerDispatch: [
        { kind: 'claude-code', duty: 'read-only', provider: 'dior-claude' },
        { kind: 'codex', duty: 'read-only', provider: 'dior-codex-audit' },
        { kind: 'codex', duty: 'write', provider: 'dior-codex' },
      ],
    })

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
    expect(findInserted(patches, 'dior-worktree-manager')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-worktree-manager',
      config: {
        gitPath: {
          __jsExpr: "process.env.DIOR_GIT_PATH || (() => { throw new Error('DIOR_GIT_PATH is required') })()",
        },
        worktreeRoot: {
          __jsExpr: "process.env.DIOR_WORKTREE_ROOT || (() => { throw new Error('DIOR_WORKTREE_ROOT is required') })()",
        },
      },
    })
    expect(findInserted(patches, 'dior-git-gateway')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-git-gateway',
      config: {
        gitPath: {
          __jsExpr: "process.env.DIOR_GIT_PATH || (() => { throw new Error('DIOR_GIT_PATH is required') })()",
        },
        pullRequestClientPath: { __jsExpr: 'process.env.DIOR_GH_PATH' },
      },
    })
    expect(findInserted(patches, 'dior-agent')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-agent',
    })
    expect(findInserted(patches, 'dior-node-runner')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-node-runner',
    })
    expect(findInserted(patches, 'dior-controller')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-controller',
    })
    expect(findInserted(patches, 'dior-workflow-catalog')).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-workflow-catalog',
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
    expect(ids.filter(id => id === 'dior-worktree-manager')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-git-gateway')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-agent')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-node-runner')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-controller')).toHaveLength(1)
    expect(ids.filter(id => id === 'dior-workflow-catalog')).toHaveLength(1)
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
      expect(composition.configs.get('dior-worktree-manager')).toEqual({
        gitPath: environment.DIOR_GIT_PATH,
        worktreeRoot: environment.DIOR_WORKTREE_ROOT,
      })
      expect(composition.configs.get('dior-git-gateway')).toEqual({
        gitPath: environment.DIOR_GIT_PATH,
        pullRequestClientPath: undefined,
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
      // Every provider the map names must be a provider this same composition
      // registers, or a run would resolve a name nothing serves.
      const dispatch = (composition.configs.get('dior-node-runner') as {
        providerDispatch: { kind: string; duty: string; provider: string }[]
      }).providerDispatch
      expect(dispatch).toEqual([
        { kind: 'claude-code', duty: 'read-only', provider: 'dior-claude' },
        { kind: 'codex', duty: 'read-only', provider: 'dior-codex-audit' },
        { kind: 'codex', duty: 'write', provider: 'dior-codex' },
      ])
      for (const { provider: providerName } of dispatch) {
        expect(composition.configs.get(providerName)).toMatchObject({ providerName })
      }
      const commandConfig = composition.configs.get('command-dior-agent') as {
        profiles: Record<(typeof modelRoleIds)[number] | 'host', Record<string, unknown>>
      }
      for (const role of modelRoleIds) {
        expect(commandConfig.profiles[role]).toEqual({
          provider: environment[roleEnvNames[role].provider],
          model: environment[roleEnvNames[role].model],
          reasoningEffort: environment[roleEnvNames[role].reasoningEffort],
        })
      }
      expect(commandConfig.profiles.host).toEqual({
        provider: 'deepseek',
        model: 'host-verify',
        reasoningEffort: 'deterministic',
      })
    } finally {
      await composition.context.fiber.dispose()
      await rm(composition.root, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  })

  it('resolves an optional configured pull-request client path without failing the load', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-profile-gh-path-'))
    const environment: Record<string, string> = { ...fixtureEnvironment(root), DIOR_GH_PATH: join(root, 'gh') }
    const composition = await bootRows(composedRows(), environment)
    try {
      expect(composition.configs.get('dior-git-gateway')).toEqual({
        gitPath: environment.DIOR_GIT_PATH,
        pullRequestClientPath: environment.DIOR_GH_PATH,
      })
    } finally {
      await composition.context.fiber.dispose()
      await rm(composition.root, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    }
  })

  it('fails during Loader evaluation when a required role environment value is absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-profile-missing-env-'))
    const environment = fixtureEnvironment(root)
    delete environment.DIOR_REASONING_PROVIDER
    await expect(bootRows(composedRows(), environment)).rejects.toThrow('DIOR_REASONING_PROVIDER')
    await rm(root, { recursive: true, force: true })
  })

  it('fails during Loader evaluation when the required Git executable value is absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-profile-missing-git-'))
    const environment = fixtureEnvironment(root)
    delete environment.DIOR_GIT_PATH
    // Both dior-worktree-verifier and dior-git-gateway fail loud on the same
    // missing DIOR_GIT_PATH, so the Loader's aggregate error collapses to its
    // generic multi-entry message rather than surfacing one row's text.
    await expect(bootRows(composedRows(), environment)).rejects.toThrow('loader entries failed to apply')
    await rm(root, { recursive: true, force: true })
  })

  it('fails during Loader evaluation when the required worktree root is absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-profile-missing-worktree-root-'))
    const environment = fixtureEnvironment(root)
    delete environment.DIOR_WORKTREE_ROOT
    await expect(bootRows(composedRows(), environment)).rejects.toThrow('DIOR_WORKTREE_ROOT')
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
    for (const role of modelRoleIds) {
      const profile = profiles[role]
      if (profile === undefined) throw new Error(`missing ${role} profile`)
      expect(expression(profile.provider)).toContain(`process.env.${roleEnvNames[role].provider}`)
      expect(expression(profile.model)).toContain(`process.env.${roleEnvNames[role].model}`)
      expect(expression(profile.reasoningEffort)).toContain(`process.env.${roleEnvNames[role].reasoningEffort}`)
      expect(expression(profile.provider)).toContain('throw new Error')
      expect(expression(profile.model)).toContain('throw new Error')
      expect(expression(profile.reasoningEffort)).toContain('throw new Error')
    }
    expect(profiles.host).toEqual({
      provider: 'deepseek',
      model: 'host-verify',
      reasoningEffort: 'deterministic',
    })
  })

  it('fails gitPath loud but leaves pullRequestClientPath as a bare optional passthrough', () => {
    const gateway = findInserted(parseList(profilePatchPath), 'dior-git-gateway')
    const config = gateway.config as { gitPath: unknown; pullRequestClientPath: unknown }
    expect(expression(config.gitPath)).toContain('process.env.DIOR_GIT_PATH')
    expect(expression(config.gitPath)).toContain('throw new Error')
    expect(expression(config.pullRequestClientPath)).toBe('process.env.DIOR_GH_PATH')
  })

  it('fails both gitPath and worktreeRoot loud for the worktree manager', () => {
    const manager = findInserted(parseList(profilePatchPath), 'dior-worktree-manager')
    const config = manager.config as { gitPath: unknown; worktreeRoot: unknown }
    expect(expression(config.gitPath)).toContain('process.env.DIOR_GIT_PATH')
    expect(expression(config.gitPath)).toContain('throw new Error')
    expect(expression(config.worktreeRoot)).toContain('process.env.DIOR_WORKTREE_ROOT')
    expect(expression(config.worktreeRoot)).toContain('throw new Error')
  })

  it('boots to completion with every service /create-task injects present, and registers /create-task', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-dior-profile-full-boot-'))
    const environment = fixtureEnvironment(root)
    const context = await bootComposedProfile(environment)
    try {
      expect(context.get('commands')).toBeDefined()
      expect(context.get('diorOrchestration')).toBeDefined()
      expect(context.get('diorWorkflowCatalog')).toBeDefined()
      const commandNames = context.commands.list({} as never).map(command => command.name)
      expect(commandNames).toContain('create-task')
    } finally {
      await context.fiber.dispose()
      await rm(root, { recursive: true, force: true })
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
