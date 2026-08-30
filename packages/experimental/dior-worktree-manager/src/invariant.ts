/** Package-owned invariant companion for the Dior-agent managed-worktree service. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-worktree-manager'

/** Cordis companion plugin name. */
export const name = 'dior-worktree-manager-invariant'
/** Invariant registry required by the companion. */
export const inject = ['invariants']

/**
 * No runtime invariant: this package owns no durable event stream or mutable
 * registry. Every relationship it enforces — repository identity, managed-root
 * containment, branch uniqueness, and refusal of the primary checkout — is
 * checked against Git itself inside the operation that would otherwise act on
 * it, where a stale cached fact could not substitute for the live check.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant registry.
 * @returns the registration disposer.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
