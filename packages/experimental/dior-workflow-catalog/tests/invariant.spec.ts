import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantService from '@deepseek-ai/dsh-invariants'
import * as CatalogInvariant from '../src/invariant.ts'

describe('workflow catalog invariant companion', () => {
  it('reserves the package name exclusively', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantService, { enabled: true })

    const dispose = await CatalogInvariant.apply(ctx)
    expect(CatalogInvariant.name).toBe('dior-workflow-catalog-invariant')
    expect(CatalogInvariant.inject).toEqual(['invariants'])
    expect(dispose).toBeTypeOf('function')
    expect(() => CatalogInvariant.apply(ctx)).toThrow('already registered')

    dispose()
    await ctx.fiber.dispose()
  })
})
