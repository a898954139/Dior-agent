/** Mount the Dior controller Remote and its session-scoped Web view. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ISessions, ProjectionsFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { DiorKanban, type DiorKanbanInjected } from './DiorKanban.tsx'
import type {
  DiorControllerClientResult,
  DiorControllerProjection,
  DiorControllerRemoteResult,
  DiorControllerView,
} from './controller-contract.ts'
import { en, NS, zh } from './locales.ts'

/** This package's `conversation.view` registration id (`registerUi` below). */
const DIOR_AGENT_VIEW_ID = 'dior-agent'

/** Required browser services for Remote, Session, slot, and locale access. */
export const inject = ['sessions', 'remote', 'slots', 'locale']

function normalize<T>(
  result: DiorControllerClientResult<DiorControllerRemoteResult<T>>,
): DiorControllerRemoteResult<T> {
  if (!result.ok) {
    return {
      ok: false,
      error: {
        code: 'dior-controller-rejected',
        message: `${result.error.code}: ${result.error.message}`,
      },
    }
  }
  return result.value
}

function normalizeView(
  result: DiorControllerClientResult<DiorControllerRemoteResult<DiorControllerView | null>>,
): DiorControllerRemoteResult<DiorControllerView | undefined> {
  const normalized = normalize(result)
  return normalized.ok ? { ok: true, value: normalized.value ?? undefined } : normalized
}

/**
 * Read `ctx.sessions` as the browser Session Controller face.
 *
 * Both `dsh-session` (Host) and `dsh-api-session-controller/client` (browser)
 * declaration-merge `ctx.sessions` under the same key with different services.
 * This package's Client program reaches the Host declaration through the Dior
 * Host packages it imports types from, so the property's static type is the
 * Host `SessionStore` even though the browser only ever provides `ISessions`.
 * Naming the browser face here keeps every use below checked against the
 * service that actually answers at runtime.
 * @param ctx - browser client context that owns the Session Controller.
 * @returns the injected browser sessions service.
 */
function sessionsFace(ctx: ClientContext): ISessions {
  return ctx.sessions as unknown as ISessions
}

function rootSessionId(ctx: ClientContext, sessionId: SessionId): SessionId {
  const sessions = sessionsFace(ctx)
  const seen = new Set<SessionId>()
  let current = sessionId
  while (!seen.has(current)) {
    seen.add(current)
    const address = sessions.subagentAddress(current)
    if (address === undefined) break
    current = address.parentSessionId
  }
  return current
}

/**
 * Select the Dior-agent tab once the currently open session's root session's
 * Dior run first appears. `/create-task` registers `dior/run` as
 * Session-list content (see `ApiSessionList.registerContentEvent` and the
 * Dior Host profile that calls it), so the session-list `blank` bit clears
 * on its own and the ordinary hero/tab machinery already shows the
 * conversation — this bridge only owns landing on the right tab. `ctx.conversation`
 * is read through `ctx.get`, not a static `inject`, matching
 * `client-ui-dior-tasks`'s `selectDiorAgentView`: a deployment that never
 * mounts `ui-conversation` degrades to no auto-select rather than failing
 * plugin boot.
 * @param ctx - browser client context that owns slots and sessions.
 * @param sessions - the injected browser sessions service.
 */
function installSelectViewBridge(ctx: ClientContext, sessions: ISessions): void {
  // Faces are identity-stable per (session binding, key) — see
  // ProjectionValueStore.faceOf — so the subscription only needs replacing
  // when the observed session's root binding actually changes.
  let observedFace: ProjectionsFace | undefined
  let disposeFace: (() => void) | undefined
  // Sessions already switched to the Dior-agent tab by this bridge: a run
  // never reverts to absent once created, so membership here is exactly the
  // null→non-null edge — later projection pushes for the same session must
  // not reselect the tab out from under a user who since switched away.
  // Entries are never removed (a session ever seen with a run is selected at
  // most once per browser-tab lifetime, regardless of later switches back to
  // it), so this grows by one only for each distinct session that ever gets a
  // Dior run opened in this tab — bounded by that count, never unbounded
  // relative to list or projection churn, and never blocks a later manual
  // reselect (the user's own tab clicks write the store directly).
  const selected = new Set<SessionId>()
  // `binding()`/`scope()` eagerly materialize a Session Controller scope (a
  // synchronous Cordis fiber install) as a side effect of reading it — never
  // safe to call from inside `sessions.list`'s own notification (e.g. the
  // "new session" select), which can itself still be assembling that scope.
  // `sync()` below always runs from a microtask, after the triggering list
  // mutation has fully settled.
  let pendingSync = false
  let disposed = false
  const applyRun = (currentId: SessionId, run: DiorControllerProjection['run']): void => {
    if (run === null || selected.has(currentId)) return
    const conversation = sessionsFace(ctx).scope(currentId)?.get('conversation')
    if (conversation === undefined) return
    selected.add(currentId)
    conversation.selectView(DIOR_AGENT_VIEW_ID)
  }
  const sync = (): void => {
    pendingSync = false
    if (disposed) return
    const { current: currentId, ids } = sessions.list.getSnapshot()
    // Only a session the list snapshot already proves eligible (listed) is
    // safe to materialize a binding for — mirrors the Session Controller's
    // own scope-materialization eligibility rule (list membership; `current`
    // is always a listed id by the time this reads it — a masked gap holds
    // the previous stage instead of ever publishing an unlisted `current`).
    const eligibleId = currentId !== undefined && ids.includes(currentId) ? currentId : undefined
    const rootProjections = eligibleId === undefined
      ? undefined
      : sessionsFace(ctx).binding(rootSessionId(ctx, eligibleId))?.session.projections
    if (rootProjections !== observedFace) {
      disposeFace?.()
      disposeFace = undefined
      observedFace = rootProjections
      if (rootProjections !== undefined) {
        disposeFace = rootProjections.faceOf('diorController').subscribe(scheduleSync)
      }
    }
    if (eligibleId === undefined) return
    const projection = rootProjections?.faceOf('diorController').getSnapshot() as
      DiorControllerProjection | undefined
    applyRun(eligibleId, projection?.run ?? null)
  }
  const scheduleSync = (): void => {
    if (pendingSync) return
    pendingSync = true
    queueMicrotask(sync)
  }
  ctx.effect(() => {
    const disposeList = sessions.list.subscribe(scheduleSync)
    scheduleSync()
    return () => {
      disposed = true
      disposeList()
      disposeFace?.()
    }
  }, 'client-ui-dior-agent: selectView bridge')
}

function registerUi(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'client-ui-dior-agent: dictionaries')
  const remote = ctx.remote.diorController
  const t = ctx.locale.bind(NS)
  installSelectViewBridge(ctx, sessionsFace(ctx))

  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'dior-agent',
    order: 20,
    locale: NS,
    label: () => t('view.title'),
    inject: (sessionId: SessionId): DiorKanbanInjected => {
      const root = () => rootSessionId(ctx, sessionId)
      return {
        // See DiorKanbanInjected.rootProjections for why this targets root().
        // A resolver, not a resolved value: `inject()` here runs once per
        // binding and its result is cached, so a snapshot taken now would
        // freeze `undefined` forever if the root binding has not loaded yet.
        rootProjections: () => sessionsFace(ctx).binding(root())?.session.projections,
        load: async () => normalizeView(await remote.view(root())),
        updateNodeProfile: async request => normalize(await remote.updateNodeProfile(root(), request)),
        configureVerification: async request => normalize(await remote.configureVerification(root(), request)),
        startNode: async request => normalize(await remote.startNode(root(), request)),
        retryNode: async request => normalize(await remote.retryNode(root(), request)),
        approveNode: async request => normalize(await remote.approveNode(root(), request)),
        requestChanges: async request => normalize(await remote.requestChanges(root(), request)),
        blockNode: async request => normalize(await remote.blockNode(root(), request)),
        cancelNode: async request => normalize(await remote.cancelNode(root(), request)),
        loadCandidates: async () => normalize(await remote.listMemoryCandidates(root())),
        createMemoryCandidate: async input => normalize(await remote.createMemoryCandidate(root(), input)),
        acceptMemoryCandidate: async request => normalize(await remote.acceptMemoryCandidate(root(), request)),
        rejectMemoryCandidate: async request => normalize(await remote.rejectMemoryCandidate(root(), request)),
        openSession: (id) => {
          const sessions = sessionsFace(ctx)
          const candidate = id as SessionId
          const listed = sessions.list.getSnapshot()
          if (listed.byId[candidate] === undefined && sessions.binding(candidate) === undefined) return
          sessions.open(candidate)
        },
        sessionExists: (id) => {
          const sessions = sessionsFace(ctx)
          const candidate = id as SessionId
          const listed = sessions.list.getSnapshot()
          return listed.byId[candidate] !== undefined || sessions.binding(candidate) !== undefined
        },
      }
    },
  }, DiorKanban))
}

/**
 * Mount the generated controller contribution before registering the UI.
 * @param ctx - browser client context that owns slots and remotes.
 * @param contribution - Typert remote contribution generated for Dior control.
 * @returns disposer that unmounts both the UI and remote contribution.
 */
export async function mountDiorAgentUi(
  ctx: ClientContext,
  contribution: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['sessions', 'remote.diorController', 'slots', 'locale'], registerUi)
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await disposeRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await disposeRemote()
  }
}
