/**
 * Package-owned invariant companion for the Dior-agent Host profile bundle.
 *
 * @module @deepseek-ai/dsh-experimental-dior-agent-profile/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-agent-profile'

/** Cordis companion plugin name. */
export const name = 'dior-agent-profile-invariant'
/** Service required before the companion can register. */
export const inject = ['invariants']

/**
 * No runtime invariant: the bundle only composes package-owned providers and
 * services; their mutable relationships are checked by their owning packages.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
