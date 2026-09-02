/** Mount the Dior controller Remote and its session-scoped Web view. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { DiorKanban, type DiorKanbanInjected } from './DiorKanban.tsx'
import type {
  DiorControllerClientResult,
  DiorControllerRemoteResult,
  DiorControllerView,
} from './controller-contract.ts'
import { en, NS, zh } from './locales.ts'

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

function registerUi(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'client-ui-dior-agent: dictionaries')
  const remote = ctx.remote.diorController
  const t = ctx.locale.bind(NS)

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
