import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantService from '@deepseek-ai/dsh-invariants'
import * as ContractsInvariant from '../src/invariant.ts'

describe('Dior contracts invariant companion', () => {
  it('reserves the package name exclusively', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantService, { enabled: true })

    const dispose = await ContractsInvariant.apply(ctx)
    expect(ContractsInvariant.name).toBe('dior-contracts-invariant')
    expect(ContractsInvariant.inject).toEqual(['invariants'])
    expect(dispose).toBeTypeOf('function')
    expect(() => ContractsInvariant.apply(ctx)).toThrow('already registered')

    dispose()
    await ctx.fiber.dispose()
  })
})
