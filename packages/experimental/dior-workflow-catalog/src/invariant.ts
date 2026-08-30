/**
 * Package-owned invariant companion for the Dior-agent workflow catalog.
 * @module @deepseek-ai/dsh-experimental-dior-workflow-catalog/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-workflow-catalog'

/** Cordis companion plugin name. */
export const name = 'dior-workflow-catalog-invariant'
/** Invariant registry required by the companion. */
export const inject = ['invariants']

/**
 * No runtime invariant: the catalog owns no event stream and no mutable
 * runtime data. Its six definitions are fixed source values whose graph policy
 * is proven once by unit tests, and every answer it returns has already passed
 * `parseGraphSpec` at the call that produced it.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant registry.
 * @returns the registration disposer.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
