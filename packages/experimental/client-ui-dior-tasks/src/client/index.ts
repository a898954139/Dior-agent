/** Browser entry for the private cross-session Dior-agent Tasks board. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { mountDiorTasksUi } from './mount.ts'

export { inject } from './mount.ts'
export type { TaskCard, TaskColumnId, TaskColumns } from '../types.ts'
export type { DiorTasksKey } from './locales.ts'

/** Mount the sidebar toggle and overlay board registrations. */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  return await mountDiorTasksUi(ctx)
}
