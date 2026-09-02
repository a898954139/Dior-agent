import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { describe, expect, it, vi } from 'vitest'
import { apply as clientApply } from '../src/client/index.ts'
import { apply as nodeApply } from '../src/index.ts'
import { mountDiorTasksUi } from '../src/client/mount.ts'
import type { TasksBoardInjected } from '../src/client/TasksBoard.tsx'
import type { TasksButtonInjected } from '../src/client/TasksButton.tsx'

describe('Dior-agent Tasks board browser plugin', () => {
  it('keeps the Host half inert', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })

  it('mounts both slot entries and disposes them together (HMR-safety)', async () => {
    const ctx = new Context()
    const slots = new SlotRegistry(ctx)
    slots.register({
      name: 'root',
      children: {
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)
    const locale = new LocaleRuntime(ctx)
    const selectView = vi.fn()
    const sessions = {
      open: vi.fn(),
      scope: vi.fn((id: string) => id === 'session-1' ? { get: () => ({ selectView }) } : undefined),
    }
    ctx.provide('locale', locale)
    ctx.provide('sessions', sessions)

    const disposer = await mountDiorTasksUi(ctx)

    expect(slots.entries('sidebar.footer.action').map(entry => entry.options.id)).toEqual(['dior-tasks'])
    expect(slots.entries('shell.overlay').map(entry => entry.options.id)).toEqual(['dior-tasks'])

    const buttonEntry = slots.entries('sidebar.footer.action')[0]!
    const buttonLabel = buttonEntry.options.label as unknown as (() => string) | undefined
    expect(buttonLabel?.()).toBe('Tasks')
    const buttonActions = (buttonEntry.inject as unknown as () => TasksButtonInjected)()
    expect(buttonActions.isOpen()).toBe(false)
    const buttonListener = vi.fn()
    const unsubscribeButton = buttonActions.subscribeOpen(buttonListener)
    buttonActions.toggle()
    expect(buttonActions.isOpen()).toBe(true)
    expect(buttonListener).toHaveBeenCalled()
    unsubscribeButton()

    const overlayEntry = slots.entries('shell.overlay')[0]!
    const overlayActions = (overlayEntry.inject as unknown as () => TasksBoardInjected)()
    // Shared store: toggling from the button side is visible from the overlay side.
    expect(overlayActions.isOpen()).toBe(true)
    const overlayListener = vi.fn()
    const unsubscribeOverlay = overlayActions.subscribeOpen(overlayListener)
    overlayActions.close()
    expect(overlayListener).toHaveBeenCalled()
    unsubscribeOverlay()
    expect(buttonActions.isOpen()).toBe(false)

    overlayActions.openSession('session-1' as never)
    expect(selectView).toHaveBeenCalledWith('dior-agent')
    expect(sessions.open).toHaveBeenCalledWith('session-1')
    // A session with no `conversation` service scoped (client-ui-dior-agent
    // never mounted) is left alone rather than throwing.
    expect(() => { overlayActions.openSession('session-without-conversation' as never) }).not.toThrow()
    expect(sessions.open).toHaveBeenCalledWith('session-without-conversation')

    await disposer()
    expect(slots.entries('sidebar.footer.action')).toHaveLength(0)
    expect(slots.entries('shell.overlay')).toHaveLength(0)

    // Re-mounting after disposal (HMR) registers cleanly again.
    const secondDisposer = await mountDiorTasksUi(ctx)
    expect(slots.entries('sidebar.footer.action')).toHaveLength(1)
    expect(slots.entries('shell.overlay')).toHaveLength(1)
    await secondDisposer()
    expect(slots.entries('sidebar.footer.action')).toHaveLength(0)
    expect(slots.entries('shell.overlay')).toHaveLength(0)
  })

  it('the client apply() entry mounts through the same path', async () => {
    const ctx = new Context()
    const slots = new SlotRegistry(ctx)
    slots.register({
      name: 'root',
      children: {
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)
    const locale = new LocaleRuntime(ctx)
    const selectView = vi.fn()
    const sessions = {
      open: vi.fn(),
      scope: vi.fn((id: string) => id === 'session-1' ? { get: () => ({ selectView }) } : undefined),
    }
    ctx.provide('locale', locale)
    ctx.provide('sessions', sessions)

    const disposer = await clientApply(ctx)
    expect(slots.entries('sidebar.footer.action')).toHaveLength(1)
    await disposer()
    expect(slots.entries('sidebar.footer.action')).toHaveLength(0)
  })
})
