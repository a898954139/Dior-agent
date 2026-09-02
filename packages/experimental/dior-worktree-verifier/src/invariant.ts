/** Package-owned invariant companion for the read-only Dior-agent Host verifier. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-worktree-verifier'

/** Cordis companion plugin name. */
export const name = 'dior-worktree-verifier-invariant'
/** Invariant registry required by the companion. */
export const inject = ['invariants']

/**
 * No runtime invariant: this package owns no durable event stream or mutable
 * registry. Input validation, read-only Git invocation, and artifact checks
 * are enforced at the service operation boundary itself.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant registry.
 * @returns the registration disposer.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
