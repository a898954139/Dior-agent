import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { describe, expect, it, vi } from 'vitest'
import { apply as clientApply } from '../src/client/index.ts'
import { apply as nodeApply } from '../src/index.ts'
import { inject, mountDiorAgentUi } from '../src/client/mount.ts'
import type { DiorKanbanInjected } from '../src/client/DiorKanban.tsx'
import type {
  DiorControllerClientResult,
  DiorControllerRemoteResult,
  DiorControllerView,
} from '../src/client/controller-contract.ts'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'

const SESSION = 'session-1' as never
const contribution: TypertRemoteContribution = {
  package: '@deepseek-ai/dsh-experimental-dior-controller', descriptors: [],
}
type ViewRemoteResult = DiorControllerClientResult<DiorControllerRemoteResult<DiorControllerView | null>>

describe('Dior-agent browser plugin', () => {
  it('keeps the Host half inert', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })

  it('mounts one session view and disposes the Remote and slot together', async () => {
    expect(inject).toEqual(['sessions', 'remote', 'slots', 'locale'])
    const ctx = new Context()
    const slots = new SlotRegistry(ctx)
    slots.register({ name: 'root', children: { 'conversation.view': { kind: 'list', scope: 'session' } } } as never, () => null)
    const locale = new LocaleRuntime(ctx)
    const disposeMount = vi.fn(async () => {})
    const remoteValue = () => ({ ok: true as const, value: { ok: true as const, value: undefined } })
    const remoteCall = vi.fn(async () => remoteValue())
    const remoteView = vi.fn(async (): Promise<ViewRemoteResult> => ({
      ok: true,
      value: { ok: true, value: null },
    }))
    const remote = {
      $mount: vi.fn(async () => disposeMount),
      diorController: {
        view: remoteView,
        updatePhaseProfile: remoteCall,
        configureVerification: remoteCall,
        startPhase: remoteCall,
        retryPhase: remoteCall,
        approvePhase: remoteCall,
        requestChanges: remoteCall,
        blockPhase: remoteCall,
        cancelPhase: remoteCall,
        listMemoryCandidates: remoteCall,
        createMemoryCandidate: remoteCall,
        acceptMemoryCandidate: remoteCall,
        rejectMemoryCandidate: remoteCall,
      },
    }
    const sessions = {
      list: { getSnapshot: () => ({ byId: { [SESSION]: {} } }) },
      subagentAddress: (id: never) => id === SESSION ? { parentSessionId: 'root-session' as never } : undefined,
      binding: (id: never) => id === ('bound-session' as never) ? {} : undefined,
      open: vi.fn(),
    }
    ctx.provide('locale', locale)
    ctx.provide('remote', remote)
    ctx.provide('remote.diorController', remote.diorController)
    ctx.provide('sessions', sessions)
    const disposer = await mountDiorAgentUi(ctx, contribution)
    expect(remote.$mount).toHaveBeenCalledWith(contribution)
    expect(slots.entries('conversation.view').map(entry => entry.options.id)).toEqual(['dior-agent'])
    const entry = slots.entries('conversation.view')[0]!
    const label = entry.options.label as unknown as (() => string) | undefined
    expect(label?.()).toBe('Dior-agent')
    const actions = (entry.inject as unknown as (sessionId: never) => DiorKanbanInjected)(SESSION)
    await expect(actions.load()).resolves.toEqual({ ok: true, value: undefined })
    expect(remote.diorController.view).toHaveBeenCalledWith('root-session')
    expect(actions.sessionExists?.(SESSION)).toBe(true)
    expect(actions.sessionExists?.('bound-session')).toBe(true)
    expect(actions.sessionExists?.('unknown')).toBe(false)
    await actions.updatePhaseProfile({ phase: 'plan', expectedRevision: 1, profile: { providerName: 'p', model: 'm', reasoningEffort: 'r' } } as never)
    await actions.configureVerification({ expectedRevision: 1, verification: {} } as never)
    await actions.startPhase({ phase: 'plan', expectedRevision: 1 })
    await actions.retryPhase({ phase: 'plan', expectedRevision: 1 })
    await actions.approvePhase({ phase: 'plan', expectedRevision: 1 })
    await actions.requestChanges({ phase: 'review', expectedRevision: 1 })
    await actions.blockPhase({ phase: 'plan', expectedRevision: 1, reason: { code: 'x', message: 'y' } })
    await actions.cancelPhase({ phase: 'plan', expectedRevision: 1 })
    await actions.loadCandidates?.()
    await actions.createMemoryCandidate?.({ content: 'candidate', origin: 'review' } as never)
    await actions.acceptMemoryCandidate?.({ candidateId: 'memory-candidate-1', expectedRevision: 1 })
    await actions.rejectMemoryCandidate?.({ candidateId: 'memory-candidate-1', expectedRevision: 1 })
    actions.openSession(SESSION)
    actions.openSession('bound-session')
    actions.openSession('unknown')
    expect(sessions.open).toHaveBeenCalledWith(SESSION)
    expect(sessions.open).toHaveBeenCalledWith('bound-session')

    remote.diorController.view.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'transport' as const, message: 'offline', details: {} },
    })
    await expect(actions.load()).resolves.toEqual({
      ok: false,
      error: { code: 'dior-controller-rejected', message: 'transport: offline' },
    })
    await disposer()
    expect(slots.entries('conversation.view')).toHaveLength(0)
    expect(disposeMount).toHaveBeenCalledOnce()

    const clientDisposer = await clientApply(ctx)
    expect(remote.$mount).toHaveBeenCalledTimes(2)
    await clientDisposer()
    expect(disposeMount).toHaveBeenCalledTimes(2)
  })

  it('unmounts the Remote when Client slot registration fails', async () => {
    const ctx = new Context()
    const slots = new SlotRegistry(ctx)
    slots.register({ name: 'root', children: { 'conversation.view': { kind: 'list', scope: 'session' } } } as never, () => null)
    const locale = new LocaleRuntime(ctx)
    const disposeMount = vi.fn(async () => {})
    const remote = {
      $mount: vi.fn(async () => disposeMount),
      diorController: {},
    }
    const sessions = {
      list: { getSnapshot: () => ({ byId: {} }) },
      subagentAddress: () => undefined,
      binding: () => undefined,
      open: vi.fn(),
    }
    ctx.provide('locale', locale)
    ctx.provide('remote', remote)
    ctx.provide('remote.diorController', remote.diorController)
    ctx.provide('sessions', sessions)
    vi.spyOn(slots, 'inject').mockImplementationOnce(() => { throw new Error('slot failed') })
    await expect(mountDiorAgentUi(ctx, contribution)).rejects.toThrow('slot failed')
    expect(disposeMount).toHaveBeenCalledOnce()
  })
})
