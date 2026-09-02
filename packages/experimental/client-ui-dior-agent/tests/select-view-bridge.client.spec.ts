/**
 * `/create-task` appends `dior/run` to the current (root) session's log;
 * `dior/run` is registered as Session-list content (see
 * `ApiSessionList.registerContentEvent` and the Dior Host profile that calls
 * it), so the session-list `blank` bit clears on its own and the ordinary
 * hero/tab machinery already shows the conversation. This bridge only owns
 * landing on the Dior-agent tab once the run first appears. These cases
 * exercise `installSelectViewBridge` through the real plugin mount: a fake
 * `diorController` projection face and a fake `sessions.list`/`scope` stand
 * in for the Session Controller and `ui-conversation`.
 *
 * The bridge defers its reactive work to a microtask (see `mount.ts`'s
 * `scheduleSync`) specifically so it never calls the Session Controller's
 * `binding()`/`scope()` — both of which eagerly materialize a Cordis scope
 * as a side effect of reading them — from inside `sessions.list`'s own
 * notification. Every case here awaits a microtask flush after a list
 * mutation before asserting.
 */
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { describe, expect, it, vi } from 'vitest'
import { mountDiorAgentUi } from '../src/client/mount.ts'
import type { DiorControllerProjection } from '../src/client/controller-contract.ts'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'

const ROOT = 'root-session' as never
const UNSCOPED = 'unscoped-session' as never
const contribution: TypertRemoteContribution = {
  package: '@deepseek-ai/dsh-experimental-dior-controller', descriptors: [],
}

/** Flush the microtask queue the bridge schedules its sync onto. */
async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

/** A minimal reactive `diorController` projection face: set() notifies subscribers. */
function fakeFace() {
  let value: DiorControllerProjection | undefined
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set: (next: DiorControllerProjection | undefined) => { value = next; for (const listener of listeners) listener() },
  }
}

function harness(options: { bindingThrowsDuringNotify?: boolean } = {}) {
  const ctx = new Context()
  const slots = new SlotRegistry(ctx)
  slots.register({ name: 'root', children: { 'conversation.view': { kind: 'list', scope: 'session' } } } as never, () => null)
  const locale = new LocaleRuntime(ctx)
  const disposeMount = vi.fn(async () => {})
  const remoteValue = () => ({ ok: true as const, value: { ok: true as const, value: undefined } })
  const remoteCall = vi.fn(async () => remoteValue())
  const remote = {
    $mount: vi.fn(async () => disposeMount),
    diorController: {
      view: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: null } })),
      updateNodeProfile: remoteCall,
      configureVerification: remoteCall,
      startNode: remoteCall,
      retryNode: remoteCall,
      approveNode: remoteCall,
      requestChanges: remoteCall,
      blockNode: remoteCall,
      cancelNode: remoteCall,
      listMemoryCandidates: remoteCall,
      createMemoryCandidate: remoteCall,
      acceptMemoryCandidate: remoteCall,
      rejectMemoryCandidate: remoteCall,
    },
  }
  const face = fakeFace()
  const rootProjections = { faceOf: (key: string) => key === 'diorController' ? face : undefined }
  const conversation = { selectView: vi.fn() }
  let current: string | undefined
  let ids: string[] = []
  const listListeners = new Set<() => void>()
  // Mirrors the real Session Controller: a listener fired synchronously
  // during notifyList() is "inside the list's own notification" — the exact
  // window binding()/scope() must never be called from.
  let notifying = false
  const notifyList = () => {
    notifying = true
    try {
      for (const listener of listListeners) listener()
    } finally {
      notifying = false
    }
  }
  const bindingCalls: string[] = []
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: Object.fromEntries(ids.map(id => [id, {}])), ids, current }),
      subscribe: (listener: () => void) => { listListeners.add(listener); return () => { listListeners.delete(listener) } },
    },
    subagentAddress: () => undefined,
    binding: (id: never) => {
      bindingCalls.push(id)
      if (options.bindingThrowsDuringNotify === true && notifying) {
        throw new Error(`binding() called re-entrantly from inside sessions.list's own notification for "${id}"`)
      }
      return id === ROOT || id === UNSCOPED ? { session: { projections: rootProjections } } : undefined
    },
    scope: (id: never) => {
      if (options.bindingThrowsDuringNotify === true && notifying) {
        throw new Error(`scope() called re-entrantly from inside sessions.list's own notification for "${id}"`)
      }
      return id === current && id !== UNSCOPED ? { get: () => conversation } : undefined
    },
    open: vi.fn(),
  }
  ctx.provide('locale', locale)
  ctx.provide('remote', remote)
  ctx.provide('remote.diorController', remote.diorController)
  ctx.provide('sessions', sessions)
  return {
    async mount() { return mountDiorAgentUi(ctx, contribution) },
    /**
     * The bridge's captured list-change callback, retained even after
     * dispose unsubscribes it from the (fixture) list store — the only way
     * to schedule a sync deterministically after a full dispose.
     */
    capturedListener: () => [...listListeners][0],
    async openSession(id: string) {
      current = id
      if (!ids.includes(id)) ids = [...ids, id]
      notifyList()
      await flush()
    },
    /** Add a session to the list and select it without awaiting the flush — for coalescing/dispose races. */
    openSessionWithoutFlush(id: string) {
      current = id
      if (!ids.includes(id)) ids = [...ids, id]
      notifyList()
    },
    getCurrent: () => current,
    bindingCalls,
    faceSet: face.set,
    conversation,
  }
}

describe('Dior-agent selectView bridge', () => {
  it('a null→run projection transition on the open session calls selectView exactly once', async () => {
    const h = harness()
    await h.mount()
    await h.openSession(ROOT)
    expect(h.conversation.selectView).not.toHaveBeenCalled()

    h.faceSet({ rootSessionId: ROOT, run: { id: 'run-1' } as never, objective: null, pullRequestUrl: null, commit: null })
    await flush()
    expect(h.conversation.selectView).toHaveBeenCalledExactlyOnceWith('dior-agent')

    // A later, unrelated projection push while the run is already present
    // must not call selectView again.
    h.faceSet({ rootSessionId: ROOT, run: { id: 'run-1' } as never, objective: 'goal', pullRequestUrl: null, commit: null })
    await flush()
    expect(h.conversation.selectView).toHaveBeenCalledOnce()
  })

  it('a refused command (no run ever appears) never calls selectView', async () => {
    const h = harness()
    await h.mount()
    await h.openSession(ROOT)
    expect(h.conversation.selectView).not.toHaveBeenCalled()
  })

  it('does nothing while no session is open', async () => {
    const h = harness()
    await h.mount()
    await flush()
    expect(h.conversation.selectView).not.toHaveBeenCalled()
  })

  it('releases the projection subscription when switching away from a bound session', async () => {
    const h = harness()
    await h.mount()
    await h.openSession(ROOT)
    await h.openSession('unbound-session')
    // The face subscription is released, not left pointed at ROOT: a later
    // push on it must not reach the no-longer-current session.
    h.faceSet({ rootSessionId: ROOT, run: { id: 'run-1' } as never, objective: null, pullRequestUrl: null, commit: null })
    await flush()
    expect(h.conversation.selectView).not.toHaveBeenCalled()
  })

  it('a session with no scoped conversation service degrades to no auto-select', async () => {
    const h = harness()
    await h.mount()
    await h.openSession(UNSCOPED)
    h.faceSet({ rootSessionId: ROOT, run: { id: 'run-1' } as never, objective: null, pullRequestUrl: null, commit: null })
    await flush()
    expect(h.conversation.selectView).not.toHaveBeenCalled()
  })

  it('never calls binding()/scope() re-entrantly from inside a list notification (new-session repro)', async () => {
    const h = harness({ bindingThrowsDuringNotify: true })
    await h.mount()
    // Reproduces "New session": current flips to a brand-new id inside one
    // synchronous list notification. A binding()/scope() call made directly
    // from that notification (not deferred to a microtask) throws in this
    // fixture — the assertion is simply that opening two sessions in a row
    // never throws and the bridge settles on the final current id.
    await expect(h.openSession(ROOT)).resolves.toBeUndefined()
    await expect(h.openSession('new-session-2')).resolves.toBeUndefined()
    expect(h.getCurrent()).toBe('new-session-2')
    // binding() was still eventually called (after the deferred flush), just
    // never synchronously inside notifyList().
    expect(h.bindingCalls.length).toBeGreaterThan(0)
  })

  it('coalesces two synchronous list notifications into one deferred sync', async () => {
    const h = harness()
    await h.mount()
    const callsBeforeCoalescing = h.bindingCalls.length
    h.openSessionWithoutFlush(ROOT)
    // A second notification lands before the first's microtask runs — the
    // pending-sync guard must coalesce these into a single sync(), not queue two.
    h.openSessionWithoutFlush('second-session')
    await flush()
    expect(h.getCurrent()).toBe('second-session')
    // One coalesced sync settles on the final current id ('second-session',
    // unbound in this fixture) — one binding() lookup for it, never one per
    // notification (which would also have produced a stale ROOT lookup).
    expect(h.bindingCalls.length - callsBeforeCoalescing).toBe(1)
    expect(h.bindingCalls.at(-1)).toBe('second-session')
    expect(h.conversation.selectView).not.toHaveBeenCalled()
  })

  it('a sync scheduled after full dispose is a safe no-op (the disposed guard)', async () => {
    const h = harness()
    const disposer = await h.mount()
    await h.openSession(ROOT)
    const listener = h.capturedListener()
    await disposer()
    // Dispose has fully settled: the bridge's own `sessions.list.subscribe`
    // is unsubscribed, so nothing but this direct call can schedule a sync
    // now. Without the `disposed` guard inside `sync()`, this would still
    // reach into the (now torn-down) context to resolve `binding()`.
    listener?.()
    await expect(flush()).resolves.toBeUndefined()
    expect(h.conversation.selectView).not.toHaveBeenCalled()
  })
})
