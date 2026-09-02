/** Browser entry for the private Dior-agent Kanban projection. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import diorControllerRemote from '@deepseek-ai/dsh-experimental-dior-controller/remote'
import type {} from '@deepseek-ai/dsh-experimental-dior-controller/remote'
import { mountDiorAgentUi } from './mount.ts'

export { inject } from './mount.ts'
export type { DiorKanbanInjected, DiorKanbanProps } from './DiorKanban.tsx'
export type { DiorAgentKey } from './locales.ts'

/** Mount the generated Dior controller Remote and browser projection. */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  return await mountDiorAgentUi(ctx, diorControllerRemote)
}
