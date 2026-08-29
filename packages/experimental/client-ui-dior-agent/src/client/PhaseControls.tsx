/** Explicit phase controls with client-side affordances derived from state. */

import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { Button, IconCheckOutline16, IconPauseOutline16, IconPlayOutline16, IconRefreshOutline14, IconStopFill16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  DiorControllerPhaseSnapshot,
  DiorControllerTaskCurrent,
} from './controller-contract.ts'
import css from './PhaseControls.module.css'

/** Supported explicit phase operations. */
export type PhaseControlAction = 'start' | 'retry' | 'approve' | 'requestChanges' | 'block' | 'cancel'

/** Client-derived control availability; the controller remains authoritative. */
export interface PhaseControlAvailability {
  readonly start: boolean
  readonly retry: boolean
  readonly approve: boolean
  readonly requestChanges: boolean
  readonly block: boolean
  readonly cancel: boolean
}

/** Derive safe button affordances from the displayed phase and dependency facts. */
export function phaseControlAvailability(
  phase: DiorControllerPhaseSnapshot,
  task: DiorControllerTaskCurrent | undefined,
  dependencyComplete: boolean,
): PhaseControlAvailability {
  const start = phase.status === 'pending'
    && dependencyComplete
    && task?.status === 'pending'
    && task.ready
  const retry = phase.status === 'failed'
    || phase.status === 'cancelled'
    || phase.status === 'changes_requested'
    || phase.status === 'blocked'
  const approve = phase.status === 'awaiting_approval'
  const requestChanges = (approve
    && (phase.id === 'plan_audit' || phase.id === 'review' || phase.id === 'host_verify'))
    || (phase.status === 'failed' && phase.id === 'host_verify')
  return {
    start,
    retry,
    approve,
    requestChanges,
    block: phase.status === 'pending' || phase.status === 'running',
    cancel: phase.status === 'running',
  }
}

/** Callbacks and phase facts supplied by the Kanban owner. */
export interface PhaseControlsProps extends PropsLocale<'dior-agent'> {
  readonly phase: DiorControllerPhaseSnapshot
  readonly task: DiorControllerTaskCurrent | undefined
  readonly dependencyComplete: boolean
  readonly expectedRevision: number
  readonly pending: boolean
  readonly onAction: (action: PhaseControlAction, reason?: { readonly code: string; readonly message: string }) => void
}

function actionIcon(action: PhaseControlAction): ReactNode {
  switch (action) {
    case 'start': return <IconPlayOutline16 size={14} />
    case 'retry': return <IconRefreshOutline14 size={14} />
    case 'approve': return <IconCheckOutline16 size={14} />
    case 'requestChanges': return <IconPauseOutline16 size={14} />
    case 'block': return <IconStopFill16 size={14} />
    case 'cancel': return <IconStopFill16 size={14} />
  }
}

/** Render only the controls currently permitted by the displayed domain state. */
export function PhaseControls({
  phase, task, dependencyComplete, expectedRevision, pending, onAction, t,
}: PhaseControlsProps): ReactNode {
  const availability = phaseControlAvailability(phase, task, dependencyComplete)
  const [blockCode, setBlockCode] = useState('')
  const [blockMessage, setBlockMessage] = useState('')
  const [blockError, setBlockError] = useState(false)
  const submitBlock = (): void => {
    const code = blockCode.trim()
    const message = blockMessage.trim()
    if (code === '' || message === '') {
      setBlockError(true)
      return
    }
    setBlockError(false)
    onAction('block', { code, message })
  }
  const onReasonKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault()
      submitBlock()
    }
  }

  if (!availability.start && !availability.retry && !availability.approve
    && !availability.requestChanges && !availability.block && !availability.cancel) {
    return null
  }
  return (
    <div className={css.root} aria-label={t('revision.expected', { revision: expectedRevision })}>
      <span className={css.revision}>{t('revision.expected', { revision: expectedRevision })}</span>
      <div className={css.buttons}>
        {availability.start && (
          <Button variant="primary" size="sm" icon={actionIcon('start')} disabled={pending} onClick={() => { onAction('start') }}>
            {t('action.start')}
          </Button>
        )}
        {availability.retry && (
          <Button variant="outline" size="sm" icon={actionIcon('retry')} disabled={pending} onClick={() => { onAction('retry') }}>
            {t('action.retry')}
          </Button>
        )}
        {availability.approve && (
          <Button variant="primary" size="sm" icon={actionIcon('approve')} disabled={pending} onClick={() => { onAction('approve') }}>
            {t('action.approve')}
          </Button>
        )}
        {availability.requestChanges && (
          <Button variant="outline" size="sm" icon={actionIcon('requestChanges')} disabled={pending} onClick={() => { onAction('requestChanges') }}>
            {t('action.requestChanges')}
          </Button>
        )}
        {availability.cancel && (
          <Button variant="ghost" size="sm" icon={actionIcon('cancel')} disabled={pending} onClick={() => { onAction('cancel') }}>
            {t('action.cancel')}
          </Button>
        )}
      </div>
      {availability.block && (
        <div className={css.block}>
          <div className={css.blockFields}>
            <input
              type="text"
              aria-label={t('block.code')}
              placeholder={t('block.codePlaceholder')}
              value={blockCode}
              disabled={pending}
              onChange={(event) => { setBlockCode(event.target.value); setBlockError(false) }}
              onKeyDown={onReasonKeyDown}
            />
            <input
              type="text"
              aria-label={t('block.message')}
              placeholder={t('block.messagePlaceholder')}
              value={blockMessage}
              disabled={pending}
              onChange={(event) => { setBlockMessage(event.target.value); setBlockError(false) }}
              onKeyDown={onReasonKeyDown}
            />
          </div>
          <Button variant="ghost" size="sm" icon={actionIcon('block')} disabled={pending} onClick={submitBlock}>
            {t('action.block')}
          </Button>
          {blockError && <span className={css.error} role="alert">{t('block.required')}</span>}
        </div>
      )}
    </div>
  )
}
