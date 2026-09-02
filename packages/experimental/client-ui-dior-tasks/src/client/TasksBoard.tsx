/** Full-page cross-session Tasks board rendered into `shell.overlay`. */

import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { Button, IconCloseOutline16, StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { DiorBlockedReason } from '@deepseek-ai/dsh-experimental-dior-controller/types'
import { deriveTaskCards, TASK_COLUMNS } from './board.ts'
import type { TaskCard, TaskColumnId } from '../types.ts'
import type { DiorTasksKey } from './locales.ts'
import css from './TasksBoard.module.css'

/** Registration-adapter-injected face for the overlay entry. */
export interface TasksBoardInjected {
  readonly isOpen: () => boolean
  readonly subscribeOpen: (fn: () => void) => () => void
  readonly close: () => void
  readonly openSession: (id: SessionId) => void
}

/** Complete component props for the `shell.overlay` registration. */
export type TasksBoardProps = PropsRuntime<'shell.overlay'> & PropsLocale<'dior-tasks'> & TasksBoardInjected

const COLUMN_LABELS: Record<TaskColumnId, DiorTasksKey> = {
  running: 'column.running',
  paused: 'column.paused',
  complete: 'column.complete',
}

const COLUMN_DOT_STATE: Record<TaskColumnId, StateDotState> = {
  running: 'ongoing',
  paused: 'warning',
  complete: 'done',
}

const BLOCKED_REASON_LABELS: Record<DiorBlockedReason, DiorTasksKey> = {
  blocker: 'blocked.blocker',
  'budget-exhausted': 'blocked.budget-exhausted',
  question: 'blocked.question',
  'git-failure': 'blocked.git-failure',
  'verification-failure': 'blocked.verification-failure',
  'durability-failure': 'blocked.durability-failure',
}

/**
 * The current-node line's text. `board.ts`'s `currentNodeOf` never resolves a
 * node for a `complete` card (a `conditional` node that never triggered
 * would otherwise misreport as "still pending"), so a complete card gets its
 * own message rather than the "no node in progress" text a stuck running or
 * paused card would show for the same absent value.
 */
function currentNodeText(card: TaskCard, columnId: TaskColumnId, t: TasksBoardProps['t']): string {
  if (card.currentNode === undefined) return columnId === 'complete' ? t('card.allNodesComplete') : t('card.noCurrentNode')
  const status = t(card.currentNode.status === 'running' ? 'card.currentNodeStatus.running' : 'card.currentNodeStatus.pending')
  return t('card.currentNode', { id: card.currentNode.id, status })
}

function Card({ card, columnId, onOpen, t }: {
  readonly card: TaskCard
  readonly columnId: TaskColumnId
  readonly onOpen: (sessionId: SessionId) => void
  readonly t: TasksBoardProps['t']
}): ReactNode {
  return (
    <article
      className={css.card}
      data-testid={`dior-task-card-${card.sessionId}`}
      role="button"
      tabIndex={0}
      onClick={() => { onOpen(card.sessionId) }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') onOpen(card.sessionId)
      }}
    >
      <h3>{card.objective ?? card.displayTitle}</h3>
      <p className={css.detail}>{t('card.session', { title: card.displayTitle })}</p>
      {card.cwd !== undefined && <p className={css.detail}>{t('card.workspace', { cwd: card.cwd })}</p>}
      <p className={css.detail}>{t('card.workflow', { id: card.workflowDefinitionId })}</p>
      <p className={css.detail}>{t('card.revision', { revision: card.revision })}</p>
      <p className={css.detail}>{t('card.progress', { completed: card.nodesCompleted, total: card.nodesTotal })}</p>
      <p className={css.detail}>{currentNodeText(card, columnId, t)}</p>
      {card.blockedReason !== undefined && (
        <p className={css.blocked}>
          {t('card.blockedReason', { reason: t(BLOCKED_REASON_LABELS[card.blockedReason as DiorBlockedReason]) })}
        </p>
      )}
      {card.pullRequestUrl !== undefined && (
        <p className={css.detail}>
          <a
            className={css.prLink}
            href={card.pullRequestUrl}
            target="_blank"
            rel="noreferrer"
            aria-label={t('card.pullRequest')}
            onClick={(event) => { event.stopPropagation() }}
          >
            {t('card.pullRequestUrl', { url: card.pullRequestUrl })}
          </a>
        </p>
      )}
      {card.commit !== undefined && <p className={css.detail}>{t('card.commit', { sha: card.commit })}</p>}
    </article>
  )
}

function Column({ columnId, cards, onOpen, t }: {
  readonly columnId: TaskColumnId
  readonly cards: readonly TaskCard[]
  readonly onOpen: (sessionId: SessionId) => void
  readonly t: TasksBoardProps['t']
}): ReactNode {
  return (
    <section className={css.column} aria-label={t(COLUMN_LABELS[columnId])} data-testid={`dior-task-column-${columnId}`}>
      <div className={css.columnHeading}>
        <StateDot state={COLUMN_DOT_STATE[columnId]} />
        <h2>{t(COLUMN_LABELS[columnId])}</h2>
        <span className={css.count}>{t('column.count', { count: cards.length })}</span>
      </div>
      <div className={css.cards}>
        {cards.length === 0
          ? <p className={css.empty}>{t('column.empty')}</p>
          : cards.map(card => <Card key={card.sessionId} card={card} columnId={columnId} onOpen={onOpen} t={t} />)}
      </div>
    </section>
  )
}

/**
 * Render the cross-session Tasks board. Registered into `shell.overlay`, a
 * click-through list slot whose every entry is always mounted (see this
 * package's Agent Note): this component paints nothing while closed and a
 * full-page opaque board while open, rather than relying on the host to
 * conditionally render it.
 */
export function TasksBoard({
  useSessions, isOpen, subscribeOpen, close, openSession, t,
}: TasksBoardProps): ReactNode {
  const open = useOpenState(isOpen, subscribeOpen)
  const byId = useSessions((state: SessionListState) => state.byId)
  const closeButtonWrapper = useRef<HTMLDivElement | null>(null)
  const restoreFocusTo = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [open, close])

  // Baseline focus management: entering the dialog lands on the close
  // button (mirrors SettingsRoot.tsx); leaving it returns focus to whatever
  // triggered the open (in practice always the sidebar Tasks button, the
  // overlay's one opener) rather than letting focus fall back to `body`.
  // `Button` is not `forwardRef`-wrapped, so the ref sits on the close
  // button's own wrapper element and queries into it.
  useEffect(() => {
    if (!open) return
    restoreFocusTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeButtonWrapper.current?.querySelector('button')?.focus()
    return () => { restoreFocusTo.current?.focus() }
  }, [open])

  // Scroll-lock: the board paints as a full-viewport overlay, so the page
  // behind it must not scroll while it is open.
  useEffect(() => {
    if (!open) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previousOverflow }
  }, [open])

  if (!open) return null

  const columns = deriveTaskCards(byId)
  const handleOpen = (sessionId: SessionId): void => {
    openSession(sessionId)
    close()
  }

  return (
    <div className={css.root} role="dialog" aria-modal="true" aria-label={t('view.aria')}>
      <header className={css.header}>
        <h1>{t('view.title')}</h1>
        <div data-testid="dior-tasks-close" ref={closeButtonWrapper}>
          <Button
            variant="outline"
            size="sm"
            icon={<IconCloseOutline16 />}
            aria-label={t('action.close')}
            onClick={close}
          >
            {t('action.close')}
          </Button>
        </div>
      </header>
      <div className={css.board}>
        {TASK_COLUMNS.map(columnId => (
          <Column key={columnId} columnId={columnId} cards={columns[columnId]} onOpen={handleOpen} t={t} />
        ))}
      </div>
    </div>
  )
}

/** Bridge the shared open/closed store into React through `useSyncExternalStore`. */
function useOpenState(isOpen: () => boolean, subscribe: (fn: () => void) => () => void): boolean {
  return useSyncExternalStore(subscribe, isOpen)
}
