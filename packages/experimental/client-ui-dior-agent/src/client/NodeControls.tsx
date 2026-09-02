/** Explicit node controls with client-side affordances derived from state. */

import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { Button, IconCheckOutline16, IconPauseOutline16, IconPlayOutline16, IconRefreshOutline14, IconStopFill16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { REVIEW_NODE_KINDS } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorNodeCard } from './graph.ts'
import css from './NodeControls.module.css'

/** Supported explicit node operations. */
export type NodeControlAction = 'start' | 'retry' | 'approve' | 'requestChanges' | 'block' | 'cancel'

/** Client-derived control availability; the controller remains authoritative. */
export interface NodeControlAvailability {
  readonly start: boolean
  readonly retry: boolean
  readonly approve: boolean
  readonly requestChanges: boolean
  readonly block: boolean
  readonly cancel: boolean
}

/**
 * Derive safe button affordances from the displayed node and its graph edges.
 *
 * Request-Changes is offered on review-kind nodes only, because rejection
 * routing needs a reviewing node to attribute the rejection to.
 * @param card - node card carrying controller status and dependency facts.
 * @returns which controls the client may offer for this node.
 */
export function nodeControlAvailability(card: DiorNodeCard): NodeControlAvailability {
  const { node, task, dependenciesComplete } = card
  const reviewKind = REVIEW_NODE_KINDS.includes(node.kind)
  const start = node.status === 'pending'
    && dependenciesComplete
    && task?.status === 'pending'
    && task.ready
  const retry = node.status === 'failed'
    || node.status === 'cancelled'
    || node.status === 'changes_requested'
    || node.status === 'blocked'
  const approve = node.status === 'awaiting_approval'
  return {
    start,
    retry,
    approve,
    requestChanges: reviewKind && (approve || node.status === 'failed'),
    block: node.status === 'pending' || node.status === 'running',
    cancel: node.status === 'running',
  }
}

/** Callbacks and node facts supplied by the board owner. */
export interface NodeControlsProps extends PropsLocale<'dior-agent'> {
  readonly card: DiorNodeCard
  readonly expectedRevision: number
  readonly pending: boolean
  readonly onAction: (action: NodeControlAction, reason?: { readonly code: string; readonly message: string }) => void
}

function actionIcon(action: NodeControlAction): ReactNode {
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
export function NodeControls({
  card, expectedRevision, pending, onAction, t,
}: NodeControlsProps): ReactNode {
  const availability = nodeControlAvailability(card)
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
