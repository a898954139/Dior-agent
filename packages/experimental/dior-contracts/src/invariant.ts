/**
 * Package-owned invariant companion for the Dior contract vocabulary.
 * @module @deepseek-ai/dsh-experimental-dior-contracts/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-contracts'

/** Cordis companion plugin name. */
export const name = 'dior-contracts-invariant'
/** Invariant registry required by the companion. */
export const inject = ['invariants']

/**
 * No runtime invariant: this package owns no event stream, service, or mutable
 * runtime data. Its rules are pure input validation applied at each `parse*`
 * call and proven by unit tests.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant registry.
 * @returns the registration disposer.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
