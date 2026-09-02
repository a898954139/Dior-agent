/** The private Dior-agent Web bundle must contain exactly the Dior Client UI rows (agent board + central Tasks board). */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as yaml from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import * as WebProfileInvariant from '../src/invariant.ts'

describe('Dior-agent Web profile bundle', () => {
  it('declares a private parseable layer containing only the Dior Client UI rows', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      private?: boolean
      publishConfig?: unknown
      dependencies?: Record<string, string>
      dsh?: { bundle?: { patch?: string } }
    }
    expect(manifest.private).toBe(true)
    expect(manifest.publishConfig).toBeUndefined()
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.dependencies).toEqual({
      '@deepseek-ai/dsh-experimental-client-ui-dior-agent': 'workspace:^',
      '@deepseek-ai/dsh-experimental-client-ui-dior-tasks': 'workspace:^',
    })

    const parsed = yaml.load(
      readFileSync(resolve(root, manifest.dsh!.bundle!.patch!), 'utf8'),
      { schema: entryListSchema },
    ) as { insert?: { id?: string; name?: string }[] }[]
    expect(parsed.flatMap(patch => patch.insert ?? [])).toEqual([
      { id: 'ui-dior-agent', name: '@deepseek-ai/dsh-experimental-client-ui-dior-agent' },
      { id: 'ui-dior-tasks', name: '@deepseek-ai/dsh-experimental-client-ui-dior-tasks' },
    ])
  })

  it('reserves package ownership without installing a runtime audit', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const fiber = ctx.plugin(WebProfileInvariant)
    await fiber.await()
    expect(WebProfileInvariant.name).toBe('dior-agent-web-profile-invariant')
    expect(WebProfileInvariant.inject).toEqual(['invariants'])
    expect(() => {
      Reflect.apply(ctx.emit.bind(ctx), undefined, ['unrelated/event'])
    }).not.toThrow()
    await fiber.dispose()
  })
})
