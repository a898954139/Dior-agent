/** Import the two package entry artifacts after the build gate has produced them. */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import type * as diorAgentPresets from '../src/index.ts'

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const BUILT_ENTRY = join(PACKAGE_ROOT, 'lib', 'index.js')
const BUILT_INVARIANT = join(PACKAGE_ROOT, 'lib', 'invariant.js')

describe('Dior-agent preset built entries', () => {
  it.skipIf(!existsSync(BUILT_ENTRY) || !existsSync(BUILT_INVARIANT))(
    'imports the package and invariant artifacts without a model call',
    async () => {
      const entry = await import(pathToFileURL(BUILT_ENTRY).href) as typeof diorAgentPresets
      const invariant = await import(pathToFileURL(BUILT_INVARIANT).href) as typeof import('../src/invariant.ts')
      expect(entry).toBeDefined()
      expect(invariant.name).toBe('dior-agent-presets-invariant')
    },
  )
})
