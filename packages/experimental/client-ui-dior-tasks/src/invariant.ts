/** Package-owned invariant companion for the Dior-agent Tasks board projection. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-client-ui-dior-tasks'

/** Cordis companion plugin name. */
export const name = 'client-ui-dior-tasks-invariant'
/** Invariant registry dependency. */
export const inject = ['invariants']

/** No runtime invariant: the board derives every card from the existing Session list projections. */
const install: InvariantInstaller = () => {}

/** Register this package's invariant ownership. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
