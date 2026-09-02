/** Sidebar footer action that opens the cross-session Tasks board overlay. */

import { useSyncExternalStore, type ReactNode } from 'react'
import { IconChecklistOutline14 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './TasksButton.module.css'

/** Registration-adapter-injected face for the sidebar footer action entry. */
export interface TasksButtonInjected {
  readonly isOpen: () => boolean
  readonly subscribeOpen: (fn: () => void) => () => void
  readonly toggle: () => void
}

/** Complete component props for the `sidebar.footer.action` registration. */
export type TasksButtonProps = PropsRuntime<'sidebar.footer.action'> & PropsLocale<'dior-tasks'> & TasksButtonInjected

/** Render the sidebar Tasks toggle button, icon-only in the collapsed rail. */
export function TasksButton({ wide, isOpen, subscribeOpen, toggle, t }: TasksButtonProps): ReactNode {
  const open = useSyncExternalStore(subscribeOpen, isOpen)
  return (
    <button
      type="button"
      className={css.button}
      data-testid="dior-tasks-toggle"
      data-active={open || undefined}
      aria-label={t('action.open')}
      aria-pressed={open}
      onClick={toggle}
    >
      <IconChecklistOutline14 size={wide ? 16 : 18} />
      {wide && <span className={css.label}>{t('action.open')}</span>}
    </button>
  )
}
