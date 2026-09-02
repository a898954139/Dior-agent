import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { afterEach, describe, expect, it } from 'vitest'
import * as Verifier from '../src/index.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('Dior-agent Host verifier through a real Loader composition', () => {
  it('loads the named package row over the real subprocess provider and disposes it', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-dior-worktree-loader-'))
    const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@deepseek-ai/dsh-subprocess-local'",
      "- name: '@deepseek-ai/dsh-experimental-dior-worktree-verifier'",
      '  config:',
      `    gitPath: ${JSON.stringify(gitPath)}`,
      '    maxOutputBytes: 1024',
      '',
    ].join('\n'))

    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    await context.plugin(Loader)
    const unwrapped = context.loader.unwrapExports(Verifier) as Record<string, unknown>
    expect(unwrapped).toBe(Verifier.default)
    expect(typeof unwrapped).toBe('function')
    context.loader.builtins.include = Include
    context.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (specifier === '@deepseek-ai/dsh-subprocess-local') return { default: LocalSubprocessRuntime }
        if (specifier === '@deepseek-ai/dsh-experimental-dior-worktree-verifier') return Verifier
        throw new Error(`unexpected Loader import: ${specifier}`)
      },
    } as unknown as NonNullable<typeof context.loader.internal>
    await context.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await context.loader.await()

    expect(context.diorWorktreeVerifier).toBeDefined()
    const entry = [...context.loader.entries()]
      .find(candidate => candidate.options.name === '@deepseek-ai/dsh-experimental-dior-worktree-verifier')
    expect(entry?.fiber).toBeDefined()
    await entry!.fiber!.dispose()
    expect(context.get('diorWorktreeVerifier')).toBeUndefined()
  })
})
