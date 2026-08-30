/** Mount the Dior controller Remote and its session-scoped Web view. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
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

function rootSessionId(ctx: ClientContext, sessionId: SessionId): SessionId {
  const seen = new Set<SessionId>()
  let current = sessionId
  while (!seen.has(current)) {
    seen.add(current)
    const address = ctx.sessions.subagentAddress(current)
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
        load: async () => normalizeView(await remote.view(root())),
        updatePhaseProfile: async request => normalize(await remote.updatePhaseProfile(root(), request)),
        configureVerification: async request => normalize(await remote.configureVerification(root(), request)),
        startPhase: async request => normalize(await remote.startPhase(root(), request)),
        retryPhase: async request => normalize(await remote.retryPhase(root(), request)),
        approvePhase: async request => normalize(await remote.approvePhase(root(), request)),
        requestChanges: async request => normalize(await remote.requestChanges(root(), request)),
        blockPhase: async request => normalize(await remote.blockPhase(root(), request)),
        cancelPhase: async request => normalize(await remote.cancelPhase(root(), request)),
        loadCandidates: async () => normalize(await remote.listMemoryCandidates(root())),
        createMemoryCandidate: async input => normalize(await remote.createMemoryCandidate(root(), input)),
        acceptMemoryCandidate: async request => normalize(await remote.acceptMemoryCandidate(root(), request)),
        rejectMemoryCandidate: async request => normalize(await remote.rejectMemoryCandidate(root(), request)),
        openSession: (id) => {
          const candidate = id as SessionId
          const sessions = ctx.sessions.list.getSnapshot()
          if (sessions.byId[candidate] === undefined && ctx.sessions.binding(candidate) === undefined) return
          ctx.sessions.open(candidate)
        },
        sessionExists: (id) => {
          const candidate = id as SessionId
          const sessions = ctx.sessions.list.getSnapshot()
          return sessions.byId[candidate] !== undefined || ctx.sessions.binding(candidate) !== undefined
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
