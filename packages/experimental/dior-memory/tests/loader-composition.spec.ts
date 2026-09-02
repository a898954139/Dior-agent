import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import FileSystemLocal from '@deepseek-ai/dsh-fs-local'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import DiorMemoryService from '../src/index.ts'

let context: Context | undefined
let root: string | undefined

function stubAgent(session: Session): Agent {
  return {
    id: session.id,
    options: {},
    session,
    inbox: undefined as never,
    ctx: new Context(),
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel: () => {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('Dior memory real Loader composition', () => {
  it('mounts the service from cordis.yml and disposes the exact entry', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-dior-memory-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      '- id: sessions',
      "  name: '@deepseek-ai/dsh-session'",
      '- id: agents',
      "  name: '@deepseek-ai/dsh-agent'",
      '- id: fs',
      "  name: '@deepseek-ai/dsh-fs-local'",
      '  config:',
      `    cwd: ${JSON.stringify(root)}`,
      '- id: memory',
      "  name: '@deepseek-ai/dsh-experimental-dior-memory'",
      '  config:',
      `    root: ${JSON.stringify(root)}`,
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
          ['@deepseek-ai/dsh-agent', AgentRegistry],
          ['@deepseek-ai/dsh-fs-local', FileSystemLocal],
          ['@deepseek-ai/dsh-experimental-dior-memory', DiorMemoryService],
        ])
        const module = modules.get(specifier)
        if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
        return module
      },
    } as unknown as NonNullable<typeof context.loader.internal>
    await context.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await context.loader.await()

    vi.spyOn(context.sessions, 'flush').mockResolvedValue(true)
    await writeFile(join(root, 'MEMORY.md'), 'loader memory')
    const session = context.sessions.create(SessionId('loader-memory'))
    const agent = stubAgent(session)
    context.agents.register(agent)
    const result = await context.diorMemory.recall(agent)
    expect(result.sources.map(source => source.file)).toEqual(['MEMORY.md'])
    expect(context.diorMemory).toBeDefined()

    const entry = [...context.loader.entries()].find(candidate => candidate.options.name === '@deepseek-ai/dsh-experimental-dior-memory')
    expect(entry?.fiber).toBeDefined()
    await entry?.fiber?.dispose()
    expect(context.get('diorMemory')).toBeUndefined()
  }, 60_000)
})
