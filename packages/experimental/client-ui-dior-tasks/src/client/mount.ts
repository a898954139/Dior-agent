/** Mount the sidebar toggle and overlay board registrations. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { createTasksOpenStore } from './open-state.ts'
import { TasksButton, type TasksButtonInjected } from './TasksButton.tsx'
import { TasksBoard, type TasksBoardInjected } from './TasksBoard.tsx'
import { en, NS, zh } from './locales.ts'

/**
 * `client-ui-dior-agent`'s `conversation.view` registration id
 * (`mount.ts:82`). No exported constant exists to import — this package
 * deliberately carries no dependency on that one, matching its purely
 * client-side, session-list-derived design (see the Agent Note). Selecting a
 * different id here is a no-op (`selectView` just writes an id no tab
 * matches) rather than a hard failure, so a future rename there is silent
 * here, not loud; that tradeoff also keeps the boards independent.
 */
const DIOR_AGENT_VIEW_ID = 'dior-agent'

/** Required browser services for slot and locale registration. */
export const inject = ['sessions', 'slots', 'locale']

/**
 * Read `ctx.sessions` as the browser Session Controller face (see
 * `client-ui-dior-agent`'s `sessionsFace` for why this cast is required: the
 * Client program also sees the Host `SessionStore` declaration through its
 * `dsh-experimental-dior-controller/types` import).
 * @param ctx - browser client context that owns the Session Controller.
 * @returns the injected browser sessions service.
 */
function sessionsFace(ctx: ClientContext): ISessions {
  return ctx.sessions as unknown as ISessions
}

/**
 * Select the Dior-agent conversation view for a session, best-effort. Known
 * limitation: this only reaches a session's persisted view selection, not an
 * already-mounted live tab (see `IConversation.selectView`'s own JSDoc) — a
 * session already open in this browser tab keeps showing whichever tab was
 * last active there. A session with no `conversation` service scoped (a
 * deployment that never mounted `client-ui-dior-agent`) is left alone; the
 * card click still opens the session, just onto whichever tab exists.
 * @param ctx - browser client context that owns the Session Controller.
 * @param id - target root session id.
 */
function selectDiorAgentView(ctx: ClientContext, id: SessionId): void {
  const scoped = sessionsFace(ctx).scope(id)
  const conversation = scoped?.get('conversation') as { selectView?(view: string): void } | undefined
  conversation?.selectView?.(DIOR_AGENT_VIEW_ID)
}

function registerUi(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'client-ui-dior-tasks: dictionaries')
  const store = createTasksOpenStore()
  const t = ctx.locale.bind(NS)

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'dior-tasks',
    order: 10,
    locale: NS,
    label: () => t('action.open'),
    inject: (): TasksButtonInjected => ({
      isOpen: () => store.getSnapshot(),
      subscribeOpen: fn => store.subscribe(fn),
      toggle: () => { store.set(!store.getSnapshot()) },
    }),
  }, TasksButton))

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'dior-tasks',
    order: 10,
    locale: NS,
    inject: (): TasksBoardInjected => ({
      isOpen: () => store.getSnapshot(),
      subscribeOpen: fn => store.subscribe(fn),
      close: () => { store.set(false) },
      openSession: (id: SessionId) => {
        selectDiorAgentView(ctx, id)
        sessionsFace(ctx).open(id)
      },
    }),
  }, TasksBoard))
}

/**
 * Mount both slot entries under one Cordis fiber.
 * @param ctx - browser client context that owns slots and locale.
 * @returns disposer that unmounts both registrations.
 */
export async function mountDiorTasksUi(ctx: ClientContext): Promise<() => Promise<void>> {
  const ui = ctx.inject(['sessions', 'slots', 'locale'], registerUi)
  await ui
  return async () => {
    await ui.dispose()
  }
}
