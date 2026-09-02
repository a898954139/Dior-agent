/** Shared open/closed state for the Tasks board overlay, one instance per Cordis mount. */

import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'

/** Bare open/closed flag store; the sidebar button and overlay share one instance. */
export type TasksOpenStore = SnapshotStore<boolean>

/**
 * Create a fresh open/closed store. Both `sidebar.footer.action` and
 * `shell.overlay` are `scope: 'root'`, so one store created in `apply()` and
 * closed over by both registrations is one instance for the whole mount —
 * no cross-tab or cross-session state to reconcile.
 * @returns a snapshot store initialized closed.
 */
export function createTasksOpenStore(): TasksOpenStore {
  return createSnapshotStore(false)
}
