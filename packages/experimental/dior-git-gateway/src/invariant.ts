/** Package-owned invariant companion for the Dior-agent git gateway service. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-git-gateway'

/** Cordis companion plugin name. */
export const name = 'dior-git-gateway-invariant'
/** Invariant registry required by the companion. */
export const inject = ['invariants']

/**
 * No runtime invariant: this package holds no mutable registry, and it appends
 * `dior/git` and `dior/worktree` to a Session owned by its caller rather than
 * accumulating owned state a checker could read back.
 *
 * Its two rules are enforced where the fact is produced, not where a cached
 * copy could stand in for it. A receipt's `passed` derives from this gateway's
 * own observed exit code, and a commit's `Checks run:` list renders only from
 * receipts the request carried — the request type pairs each gate with its
 * receipt, so an unbacked gate is unrepresentable rather than rejected. Each
 * mutation's probe reads live repository or forge state for the same reason.
 * Unit tests prove all three.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant registry.
 * @returns the registration disposer.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
