/** Package-owned invariant companion for the Dior-agent Web profile. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-experimental-dior-agent-web-profile'

/** Cordis companion plugin name. */
export const name = 'dior-agent-web-profile-invariant'
/** Service required before the companion can register. */
export const inject = ['invariants']

// No runtime invariant: this package contains only one static Client row.
const install: InvariantInstaller = () => {}

/** Register this static package's invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
