/** Append-only attempt history and artifact receipts for one node. */

import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  DiorControllerArtifactRef,
  DiorControllerAttempt,
  DiorControllerNodeSnapshot,
} from './controller-contract.ts'
import type { DiorAgentKey } from './locales.ts'
import css from './DiorAttempts.module.css'

/** Attempt chain and receipts supplied by the card that owns the node. */
export interface DiorAttemptsProps extends PropsLocale<'dior-agent'> {
  readonly node: DiorControllerNodeSnapshot
}

const ATTEMPT_STATUS_LABELS: Record<DiorControllerAttempt['status'], DiorAgentKey> = {
  running: 'attempt.status.running',
  completed: 'attempt.status.completed',
  rejected: 'attempt.status.rejected',
  failed: 'attempt.status.failed',
  cancelled: 'attempt.status.cancelled',
  interrupted: 'attempt.status.interrupted',
}

function Receipts({ artifacts, t }: {
  readonly artifacts: readonly DiorControllerArtifactRef[]
  readonly t: DiorAttemptsProps['t']
}): ReactNode {
  if (artifacts.length === 0) return <p className={css.empty}>{t('artifact.empty')}</p>
  return (
    <ul className={css.receipts}>
      {artifacts.map(artifact => (
        <li key={artifact.id} className={css.receipt} data-testid={`dior-artifact-${artifact.id}`}>
          <span>{t('artifact.entry', { id: artifact.id, size: artifact.size })}</span>
          <span className={css.digest}>{t('artifact.digest', { digest: artifact.digest })}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Render every attempt in ordinal order with its supersedes link, status, and
 * rejection feedback. A superseded attempt stays visible: the controller keeps
 * it and the retry path is only legible when its predecessor is shown too.
 */
export function DiorAttempts({ node, t }: DiorAttemptsProps): ReactNode {
  return (
    <section className={css.root} aria-label={t('attempt.title')}>
      <h4 className={css.title}>{t('attempt.title')}</h4>
      {node.attempts.length === 0
        ? <p className={css.empty}>{t('attempt.empty')}</p>
        : (
          <ol className={css.list}>
            {node.attempts.map(attempt => (
              <li key={attempt.id} className={css.attempt} data-testid={`dior-attempt-${attempt.id}`}>
                <div className={css.attemptHeading}>
                  <span className={css.ordinal}>{t('attempt.ordinal', { ordinal: attempt.ordinal })}</span>
                  <span className={css.status}>{t('attempt.status', { status: t(ATTEMPT_STATUS_LABELS[attempt.status]) })}</span>
                </div>
                <span className={css.supersedes}>
                  {attempt.supersedes === null
                    ? t('attempt.first')
                    : t('attempt.supersedes', { id: attempt.supersedes })}
                </span>
                {attempt.rejectionFeedback !== null && (
                  <p className={css.feedback}>{t('attempt.feedback', { feedback: attempt.rejectionFeedback })}</p>
                )}
                {attempt.summary !== undefined && <p className={css.summary}>{t('task.summary', { summary: attempt.summary })}</p>}
              </li>
            ))}
          </ol>
        )}
      <h4 className={css.title}>{t('artifact.title')}</h4>
      <Receipts artifacts={node.outputArtifacts ?? []} t={t} />
      {node.handoff !== undefined && (
        <div className={css.handoff}>
          <h4 className={css.title}>{t('handoff.title')}</h4>
          <span>{t('handoff.source', { id: node.handoff.sourceNodeId })}</span>
          <p className={css.summary}>{t('task.summary', { summary: node.handoff.summary })}</p>
        </div>
      )}
    </section>
  )
}
