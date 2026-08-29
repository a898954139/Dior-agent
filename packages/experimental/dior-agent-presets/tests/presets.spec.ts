/**
 * Dior-agent's private preset tree is a data package: the tests exercise the
 * same discovery, metadata, Loader, and copy paths that a profile consumes.
 * No real provider is loaded; Loader rows use a no-op module map instead.
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Group from '@deepseek-ai/cordis-plugin-group'
import Include, { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as yaml from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'
import AgentPresets, { discoverPresets, type AgentPreset } from '@deepseek-ai/dsh-agent-presets'
import * as DiorAgentPresetsInvariant from '../src/invariant.ts'

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PRESETS_ROOT = join(PACKAGE_ROOT, 'presets')
const HARNESS_BASE = join(PACKAGE_ROOT, '../../bundle/base')
const PRESET_IDS = [
  'software-planner',
  'plan-auditor',
  'software-executor',
  'implementation-reviewer',
  'memory-curator',
  'skill-evaluator',
] as const

const EXPECTED_NAMES: Readonly<Record<(typeof PRESET_IDS)[number], string>> = {
  'software-planner': 'Dior-agent Software Planner',
  'plan-auditor': 'Dior-agent Plan Auditor',
  'software-executor': 'Dior-agent Software Executor',
  'implementation-reviewer': 'Dior-agent Implementation Reviewer',
  'memory-curator': 'Dior-agent Memory Curator',
  'skill-evaluator': 'Dior-agent Skill Evaluator',
}

const EXPECTED_TOOLS: Readonly<Record<(typeof PRESET_IDS)[number], readonly string[]>> = {
  'software-planner': [
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-web',
    '@deepseek-ai/dsh-plan-mode',
  ],
  'plan-auditor': [
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-web',
  ],
  'software-executor': [
    '@deepseek-ai/dsh-tool-bash',
    '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-pwsh',
    '@deepseek-ai/dsh-tool-todo',
  ],
  'implementation-reviewer': [
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-web',
  ],
  'memory-curator': ['@deepseek-ai/dsh-tool-fs-search'],
  'skill-evaluator': [
    '@deepseek-ai/dsh-skill-filesystem',
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-skill',
  ],
}

const READ_ONLY_PRESETS = new Set([
  'software-planner',
  'plan-auditor',
  'implementation-reviewer',
  'memory-curator',
  'skill-evaluator',
])

const MUTATING_PLUGIN_NAMES = new Set([
  '@deepseek-ai/dsh-tool-bash',
  '@deepseek-ai/dsh-tool-fs',
  '@deepseek-ai/dsh-tool-pwsh',
  '@deepseek-ai/dsh-tool-str-replace-editor',
])

const RESOLVABLE_PLUGIN_NAMES = new Set([
  '@deepseek-ai/dsh-persona',
  '@deepseek-ai/dsh-agent-instructions',
  ...Object.values(EXPECTED_TOOLS).flat(),
])

const contexts: Context[] = []

function compositionPath(id: string): string {
  return join(PRESETS_ROOT, id, 'agent.cordis.yml')
}

async function createResolutionHarness(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dior-agent-resolve-'))
  for (const name of RESOLVABLE_PLUGIN_NAMES) {
    const packagePath = join(root, 'node_modules', ...name.split('/'))
    await mkdir(packagePath, { recursive: true })
    await writeFile(join(packagePath, 'package.json'), JSON.stringify({ name }))
  }
  return root
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rowsOf(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new TypeError('preset composition must be a list')
  return value.filter(isRecord)
}

function rowNames(rows: readonly Record<string, unknown>[]): string[] {
  const names: string[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child)
      return
    }
    if (!isRecord(value)) return
    if (typeof value.name === 'string') names.push(value.name)
    visit(value.config)
  }
  visit(rows)
  return names
}

function rowById(rows: readonly Record<string, unknown>[], id: string): Record<string, unknown> | undefined {
  return rows.find(row => row.id === id)
}

function rowValues(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const values: Record<string, unknown>[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child)
      return
    }
    if (!isRecord(value)) return
    if (typeof value.name === 'string') values.push(value)
    visit(value.config)
  }
  visit(rows)
  return values
}

function pluginSpecifierRows(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return rowValues(rows).filter(row => row.name !== 'cordis:group')
}

async function loadRows(id: string): Promise<Record<string, unknown>[]> {
  const source = await readFile(compositionPath(id), 'utf8')
  return rowsOf(yaml.load(source, { schema: entryListSchema }))
}

async function loadWithNoopPlugins(id: string): Promise<Context> {
  const context = new Context()
  contexts.push(context)
  context.baseUrl = pathToFileURL(HARNESS_BASE).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  context.loader.builtins.group = Group
  const rows = await loadRows(id)
  const modules = new Map<string, unknown>()
  for (const row of pluginSpecifierRows(rows)) {
    if (typeof row.name === 'string') modules.set(row.name, () => {})
  }
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      const plugin = modules.get(specifier)
      if (plugin === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
      return plugin
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(compositionPath(id)).href },
  })
  await context.loader.await()
  return context
}

afterEach(async () => {
  while (contexts.length > 0) await contexts.pop()?.fiber.dispose()
})

describe('Dior-agent preset data', () => {
  it('registers the package-owned invariant companion', async () => {
    const context = new Context()
    contexts.push(context)
    await context.plugin(InvariantRegistry, { enabled: true })
    const fiber = context.plugin(DiorAgentPresetsInvariant)
    await fiber.await()
    expect(DiorAgentPresetsInvariant.name).toBe('dior-agent-presets-invariant')
    expect(DiorAgentPresetsInvariant.inject).toEqual(['invariants'])
  })

  it('declares a private config-tree package with no runtime dependencies', async () => {
    const manifest = JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
      name?: string
      private?: boolean
      publishConfig?: unknown
      dependencies?: Record<string, string>
      dsh?: { configTrees?: unknown }
    }
    expect(manifest).toMatchObject({
      name: '@deepseek-ai/dsh-experimental-dior-agent-presets',
      private: true,
    })
    expect(manifest.publishConfig).toBeUndefined()
    expect(Object.keys(manifest.dependencies ?? {}).every(name => name.startsWith('@deepseek-ai/'))).toBe(true)
    for (const id of PRESET_IDS) {
      const names = rowNames(await loadRows(id)).filter(name => name.startsWith('@deepseek-ai/'))
      for (const name of names) expect(manifest.dependencies?.[name], name).toBe('workspace:^')
    }
    expect(manifest.dsh?.configTrees).toEqual([{
      mount: 'config/dior-agent-presets',
      path: 'presets',
      scanRoster: true,
    }])
  })

  it('discovers every preset with metadata and stable order', async () => {
    const resolutionRoot = await createResolutionHarness()
    try {
      const discovered = await discoverPresets(
        [{ path: PRESETS_ROOT, trust: 'system' }],
        pathToFileURL(resolutionRoot).href + '/',
      )
      expect(discovered.map(preset => preset.id)).toEqual([...PRESET_IDS])
      expect(discovered).toEqual(PRESET_IDS.map((id, index) => expect.objectContaining<Partial<AgentPreset>>({
        id,
        trust: 'system',
        name: EXPECTED_NAMES[id],
        order: index + 1,
      }) as unknown as AgentPreset))
    } finally {
      await rm(resolutionRoot, { recursive: true, force: true })
    }
  })

  it('keeps each composition minimal, role-scoped, and free of provider choices', async () => {
    for (const id of PRESET_IDS) {
      const rows = await loadRows(id)
      const ids = rows
        .flatMap(row => rowValues([row]))
        .map(row => row.id)
        .filter((value): value is string => typeof value === 'string')
      expect(ids.length).toBeGreaterThan(0)
      expect(new Set(ids).size).toBe(ids.length)

      const persona = rowById(rows, 'persona')
      expect(persona?.name).toBe('@deepseek-ai/dsh-persona')
      expect((persona?.config as Record<string, unknown> | undefined)?.text)
        .toEqual(expect.stringContaining('Dior-agent'))
      expect((persona?.config as Record<string, unknown> | undefined)?.text)
        .toEqual(expect.stringContaining('{{model}}'))

      const names = rowNames(rows)
      for (const expected of EXPECTED_TOOLS[id]) expect(names).toContain(expected)
      expect(new Set(names).size).toBe(names.length)
      expect(names).not.toContain('@deepseek-ai/dsh-tool-cordis')
      expect(names).not.toContain('@deepseek-ai/dsh-tool-subagent')
      if (READ_ONLY_PRESETS.has(id)) {
        expect(names.some(name => MUTATING_PLUGIN_NAMES.has(name))).toBe(false)
      }

      const serialized = JSON.stringify(rows)
      expect(serialized).not.toMatch(/(?:^|["'])provider(?:Name)?["']\s*:/u)
      expect(serialized).not.toMatch(/(?:^|["'])model["']\s*:/u)
      if (id === 'memory-curator' || id === 'skill-evaluator') {
        expect(serialized).toMatch(/review candidate/u)
        expect(serialized).toMatch(/explicit acceptance/u)
      }
    }
  })

  it.each(PRESET_IDS)('loads %s through the real Loader without a model call', async (id) => {
    const context = await loadWithNoopPlugins(id)
    const entries = [...context.loader.entries()]
    expect(entries.some(entry => entry.options.name === 'cordis:include')).toBe(true)
    expect(entries.filter(entry => entry.options.name !== 'cordis:include')
      .every(entry => entry.disabled || entry.fiber !== undefined)).toBe(true)
  })

  it('lets Creator Mode inspect and copy each preset without changing its source', async () => {
    const userRoot = await mkdtemp(join(tmpdir(), 'dsh-dior-agent-presets-'))
    try {
      const context = new Context()
      contexts.push(context)
      context.baseUrl = pathToFileURL(HARNESS_BASE).href + '/'
      await context.plugin(Loader)
      context.loader.builtins.include = Include
      context.loader.builtins.group = Group
      await context.plugin(AgentPresets, {
        default: 'software-planner',
        roots: [
          { path: PRESETS_ROOT, trust: 'system' as const },
          { path: userRoot, trust: 'user' as const },
        ],
        includeShippedRoot: false,
        includeUserRoot: false,
      })

      for (const id of PRESET_IDS) {
        const source = await context.agentPresets.read(id)
        expect(source).toContain('@deepseek-ai/dsh-persona')
        await context.agentPresets.copy(id, `${id}-copy`, `Copied ${id}`)
        expect(await context.agentPresets.read(`${id}-copy`)).toBe(source)
      }
      const copied = await context.agentPresets.list()
      expect(copied.filter(preset => preset.trust === 'user')).toHaveLength(PRESET_IDS.length)
    } finally {
      await rm(userRoot, { recursive: true, force: true })
    }
  })
})
