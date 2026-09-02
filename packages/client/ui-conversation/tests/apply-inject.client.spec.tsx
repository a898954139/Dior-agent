// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import type { ISession, SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  SlotTestRuntime, bindSnapshotSelector, makeTranslate, sessionSnapshot as sessionFixture, stubSettingsScope,
  usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionBehaviorOverrides } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import {
  apply, inject, type ComposerBarInjected, type ConversationInjected,
  type ConversationSessionInjected, type ViewTab,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { createConversationStore } from '../src/client/stores.ts'
import { EMPTY_CONVERSATION_SNAPSHOT } from '../src/client/contract/snapshot.ts'
import { ConversationSessionHeader } from '../src/client/skeleton/ConversationSession.tsx'
import { en } from '../src/client/locales.ts'

usePinnedBrowserLanguages('zh-CN')

const ROOT = 'root-1' as SessionId

type ConversationInstance = ReturnType<ReturnType<typeof createConversationStore>['create']>
type ConversationActions = ConversationInstance['actions']

function sessionFakeFor() {
  return {
    loadOlder: vi.fn<ISession['loadOlder']>(() => Promise.resolve()),
    prompt: vi.fn<ISession['prompt']>(() => Promise.resolve({ ok: true, value: { accepted: true } })),
    cancel: vi.fn<ISession['cancel']>(() => Promise.resolve({ ok: true, value: { accepted: true } })),
    command: vi.fn<ISession['command']>(() => Promise.resolve({ ok: true, value: { matched: true } })),
  } satisfies SessionBehaviorOverrides
}

async function bench() {
  const runtime = await SlotTestRuntime.create()
  runtime.ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope } as never)
  const connectWorkspace = vi.fn(async () => ROOT)
  runtime.ctx.provide('uiWorkspace', { connectWorkspace } as never)
  const sessionFake = sessionFakeFor()
  await runtime.sessions.add({
    id: ROOT,
    summary: { title: 'R', displayTitle: 'R', cwd: '/proj' },
    session: sessionFake,
  }, { current: false })
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  await runtime.root.declare({
    'conversation': { kind: 'single', scope: 'session-maybe' },
  }, (_props: { renderSlot?: unknown }) => null)

  const feature = await runtime.mount({ inject: [...inject], apply })
  runtime.renderRoot()
  const entryOf = (key: 'conversation' | 'conversation.session' | 'conversation.composer.bar') =>
    runtime.slots.entries(key)[0]!
  const conversationApi = (id: SessionId) => {
    const entry = entryOf('conversation.session')
    const instance = runtime.storeOf('conversation.session', id) as ConversationInstance
    const injected = (entry.inject as unknown as (
      sessionId: SessionId,
      actions: ConversationActions,
    ) => ConversationSessionInjected)(id, instance.actions)
    return { instance, injected }
  }
  const residentApi = (id: SessionId | undefined) => {
    const entry = entryOf('conversation')
    return (entry.inject as unknown as (sessionId: SessionId | undefined) => ConversationInjected)(id)
  }
  const composerApi = (id: SessionId | undefined) => {
    const entry = entryOf('conversation.composer.bar')
    return (entry.inject as unknown as (sessionId: SessionId | undefined) => ComposerBarInjected)(id)
  }
  const inputApi = (id: SessionId) => {
    const input = runtime.ctx.conversation.input.for(runtime.sessions.scope(id)!)
    return { state: input.state, actions: input }
  }
  const viewSource = (id: SessionId): ObservableSnapshot<readonly ViewTab[]> =>
    conversationApi(id).injected.hooks.conversationViews
  return {
    runtime, feature, slots: runtime.slots, entryOf, conversationApi, residentApi, composerApi,
    inputApi, viewSource, sessionFake, connectWorkspace,
  }
}

describe('Conversation inject API', () => {
  it('assembles the target-neutral read face without Session side effects', async () => {
    const b = await bench()
    const { injected } = b.conversationApi(ROOT)
    expect(b.sessionFake.loadOlder).not.toHaveBeenCalled()
    expect(Object.keys(injected)).toEqual(['hooks', 'bindDraftMirror'])
    expect(b.viewSource(ROOT).getSnapshot()).toEqual([])
    await b.runtime.dispose()
  })

  it('submits through the provided input machine and mirrors accepted draft edits', async () => {
    const b = await bench()
    const { injected } = b.conversationApi(ROOT)
    const { state, actions } = b.inputApi(ROOT)
    actions.setDraft('   ')
    actions.submit()
    expect(b.sessionFake.prompt).not.toHaveBeenCalled()
    expect(state.getSnapshot().draft).toBe('   ')

    actions.setDraft('hello')
    actions.submit()
    // Optimistic commit clears the draft at enter; the prompt lands after the
    // paint-yield inside the send pipeline.
    expect(state.getSnapshot().draft).toBe('')
    await vi.waitFor(() => {
      expect(b.sessionFake.prompt).toHaveBeenCalledWith(
        [{ type: 'text', text: 'hello' }], 'queue', expect.any(AbortSignal), expect.any(String),
      )
    })

    b.sessionFake.prompt.mockResolvedValueOnce({
      ok: false, error: { code: 'agent-busy', message: 'busy', details: { reason: 'busy' } },
    })
    actions.setDraft('retry me')
    actions.submit()
    await vi.waitFor(() => { expect(b.sessionFake.prompt).toHaveBeenCalledTimes(2) })
    await Promise.resolve()
    expect(state.getSnapshot().draft).toBe('retry me')

    const mirrored: string[] = []
    const unbind = injected.bindDraftMirror(text => mirrored.push(text))
    actions.setDraft('mirrored text')
    expect(mirrored).toEqual(['mirrored text'])
    unbind()
    expect(b.inputApi(ROOT).state).toBe(state)

    b.sessionFake.cancel.mockResolvedValueOnce({
      ok: false, error: { code: 'internal', message: 'stop failed', details: {} },
    })
    b.composerApi(ROOT).stop!()
    await vi.waitFor(() => { expect(b.sessionFake.cancel).toHaveBeenCalledOnce() })
    await b.runtime.dispose()
  })

  it('fails loud for an unknown binding or an unloaded scoped service', async () => {
    const b = await bench()
    const entry = b.entryOf('conversation.composer.bar')
    const injectBar = entry.inject as unknown as (
      sessionId: SessionId | undefined,
    ) => ComposerBarInjected
    expect(() => { injectBar('ghost' as SessionId).stop!() }).toThrow(/resolved no binding/)

    const absent = injectBar(undefined)
    expect(absent.keyboard).toBeUndefined()
    expect(absent.toggleCommandMenu).toBeUndefined()
    expect(absent.stop).toBeUndefined()
    expect(absent.hooks.notices.getSnapshot()).toBeNull()
    expect(absent.hooks.lexicon.getSnapshot().size).toBe(0)
    expect(absent.hooks.menuLauncher.getSnapshot()).toBeNull()

    const stop = injectBar(ROOT).stop!
    await b.feature.dispose()
    expect(() => { stop() }).toThrow(/unavailable through the session scope/)
    await b.runtime.dispose()
  })

  it('tells the writer why a command line went nowhere instead of consuming it silently', async () => {
    const b = await bench()
    const notices = () => b.composerApi(ROOT).hooks.notices.getSnapshot()

    // A line no registered command claims: without a notice this reads as the
    // composer ignoring the key, which is what made a rejected /create-task
    // look like nothing happened at all.
    b.sessionFake.command.mockResolvedValueOnce({ ok: true, value: { matched: false } })
    expect(await b.composerApi(ROOT).command!('/nope')).toBe(false)
    expect(notices()?.level).toBe('error')
    expect(notices()?.text).toContain('/nope')

    // A line that never reached the host at all.
    b.sessionFake.command.mockResolvedValueOnce({
      ok: false, error: { code: 'internal', message: 'transport died', details: {} },
    })
    const beforeTransport = notices()?.seq ?? 0
    expect(await b.composerApi(ROOT).command!('/create-task x')).toBe(false)
    expect(notices()?.level).toBe('error')
    expect(notices()?.seq).toBeGreaterThan(beforeTransport)

    // A matched command that refused: the hero composer has no flow to render
    // that outcome, so the refusal has to reach the writer here or it reads as
    // the line being ignored.
    b.sessionFake.command.mockResolvedValueOnce({
      ok: true,
      value: { matched: true, rejection: 'Dior-agent already has a run for this agent.' },
    })
    expect(await b.composerApi(ROOT).command!('/create-task x')).toBe(false)
    expect(notices()?.level).toBe('error')
    expect(notices()?.text).toBe('Dior-agent already has a run for this agent.')

    // A matched command that succeeded settles through its own durable
    // outcome; the composer adds no notice of its own.
    const beforeMatched = notices()?.seq ?? 0
    expect(await b.composerApi(ROOT).command!('/create-task x')).toBe(true)
    expect(notices()?.seq).toBe(beforeMatched)
    await b.runtime.dispose()
  })

  it('moves a draft only when Workspace navigation changes Session', async () => {
    const b = await bench()
    const resident = b.residentApi(ROOT)
    const { state, actions } = b.inputApi(ROOT)
    actions.setDraft('carry me')

    b.connectWorkspace.mockResolvedValueOnce(ROOT)
    await resident.selectWorkspace('workspace-1' as WorkspaceId)
    expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [ROOT] })
    expect(state.getSnapshot().draft).toBe('carry me')

    const other = 'other-1' as SessionId
    await b.runtime.sessions.add({ id: other }, { current: false })
    b.connectWorkspace.mockResolvedValueOnce(other)
    await resident.selectWorkspace('workspace-2' as WorkspaceId)
    expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [other] })
    expect(state.getSnapshot().draft).toBe('')
    expect(b.inputApi(other).state.getSnapshot().draft).toBe('carry me')
    await b.runtime.dispose()
  })

  it('supports no-Session navigation and propagates Workspace connection failure', async () => {
    const b = await bench()
    b.connectWorkspace.mockResolvedValueOnce(ROOT)
    await b.residentApi(undefined).selectWorkspace('workspace-0' as WorkspaceId)
    expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [ROOT] })

    const opens = b.runtime.sessions.calls.filter(call => call.method === 'open').length
    b.connectWorkspace.mockRejectedValueOnce(new Error('offline'))
    await expect(b.residentApi(ROOT).selectWorkspace('workspace-4' as WorkspaceId))
      .rejects.toThrow('offline')
    expect(b.runtime.sessions.calls.filter(call => call.method === 'open')).toHaveLength(opens)
    await b.runtime.dispose()
  })

  it('projects the dynamic View registration ledger', async () => {
    const b = await bench()
    const source = b.viewSource(ROOT)
    const before = source.getSnapshot()
    const listener = vi.fn()
    const unsubscribe = source.subscribe(listener)
    const removeNamed = b.slots.register(
      { name: 'conversation.view', id: 'trajectory', order: 5, label: 'Trajectory' },
      (() => null) as never,
    )
    await vi.waitFor(() => {
      expect(source.getSnapshot()).toEqual([{ id: 'trajectory', label: 'Trajectory' }])
    })
    expect(listener).toHaveBeenCalledOnce()
    expect(source.getSnapshot()).not.toBe(before)

    const removeBare = b.slots.register(
      { name: 'conversation.view', id: 'bare', order: 6 },
      (() => null) as never,
    )
    await vi.waitFor(() => {
      expect(source.getSnapshot().map(view => view.label)).toEqual(['Trajectory', 'bare'])
    })
    removeNamed()
    removeBare()
    unsubscribe()
    await b.runtime.dispose()
  })
})

describe('selectView reaches the live-mounted tablist', () => {
  const t = makeTranslate(en, commonEn)

  /** Render the REAL ConversationSessionHeader against a real registry-resolved store instance. */
  function renderHeader(runtime: SlotTestRuntime, id: SessionId, tabs: readonly ViewTab[]) {
    const instance = runtime.storeOf('conversation.session.header', id) as ConversationInstance
    const session = createSnapshotStore<SessionSnapshot>(sessionFixture(id))
    const sessions = createSnapshotStore<SessionListState>({
      ids: [id],
      byId: { [id]: { id, displayTitle: 'R', running: false, blank: false, updatedAt: 1 } },
      current: id,
      phase: 'ready', subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    })
    return render(
      <ConversationSessionHeader
        sessionId={id}
        SessionProvider={({ children }) => children}
        useSession={bindSnapshotSelector(session)}
        useSessions={bindSnapshotSelector(sessions)}
        useConversation={(() => EMPTY_CONVERSATION_SNAPSHOT) as never}
        useConversationViews={selector => selector(tabs)}
        useSessionPendingInteraction={(() => undefined) as never}
        useWorkspaces={(() => undefined) as never}
        useProjection={() => undefined}
        useInput={(() => undefined) as never}
        inputActions={undefined as never}
        useChat={() => { throw new Error('unused') }}
        useTrajectory={() => { throw new Error('unused') }}
        useStore={bindSnapshotSelector(instance)}
        actions={instance.actions}
        renderSlot={(() => null) as never}
        open={vi.fn()}
        t={t}
      />,
    )
  }

  it('a null→run edge selects the Dior-agent tab in the already-mounted tablist, no reload', async () => {
    const b = await bench()
    b.slots.register(
      { name: 'conversation.view', id: 'chat', order: 0, label: 'Chat' },
      (() => null) as never,
    )
    const removeDior = b.slots.register(
      { name: 'conversation.view', id: 'dior-agent', order: 20, label: 'Dior-agent' },
      (() => null) as never,
    )
    await b.runtime.flush()
    const tabs = b.viewSource(ROOT).getSnapshot()
    const view = renderHeader(b.runtime, ROOT, tabs)

    expect(view.getByRole('tab', { name: 'Chat' }).getAttribute('aria-selected')).toBe('true')
    expect(view.queryByRole('tab', { name: 'Dior-agent' })?.getAttribute('aria-selected')).toBe('false')

    // The exact IConversation.selectView path the bridge calls — through the
    // service face, not a fresh conversationStore.create(id) that would never
    // reach this already-mounted instance (the defect this fix closes).
    act(() => { b.runtime.sessions.scope(ROOT)!.get('conversation')!.selectView('dior-agent') })

    expect(view.getByRole('tab', { name: 'Dior-agent' }).getAttribute('aria-selected')).toBe('true')
    expect(view.getByRole('tab', { name: 'Chat' }).getAttribute('aria-selected')).toBe('false')
    removeDior()
    view.unmount()
    await b.runtime.dispose()
  })

  it('selectView before mount, then mount → selected (the bridge may fire before tabs mount)', async () => {
    const b = await bench()
    b.slots.register(
      { name: 'conversation.view', id: 'chat', order: 0, label: 'Chat' },
      (() => null) as never,
    )
    const removeDior = b.slots.register(
      { name: 'conversation.view', id: 'dior-agent', order: 20, label: 'Dior-agent' },
      (() => null) as never,
    )
    await b.runtime.flush()
    const tabs = b.viewSource(ROOT).getSnapshot()

    // selectView reaches the shared per-session instance before any tablist
    // for this session has rendered.
    act(() => { b.runtime.sessions.scope(ROOT)!.get('conversation')!.selectView('dior-agent') })

    const view = renderHeader(b.runtime, ROOT, tabs)
    // The tablist reads the already-stored selection on its first render.
    expect(view.getByRole('tab', { name: 'Dior-agent' }).getAttribute('aria-selected')).toBe('true')
    removeDior()
    view.unmount()
    await b.runtime.dispose()
  })
})
