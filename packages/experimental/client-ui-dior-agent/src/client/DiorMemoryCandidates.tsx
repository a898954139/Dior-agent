/** Compact review surface for controller-owned learning candidates. */

import type { ReactNode } from 'react'
import {
  Button, IconCheckOutline16, IconCloseOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { DiorControllerMemoryCandidate, DiorMemoryCandidateCategory } from './controller-contract.ts'
import type { DiorAgentKey } from './locales.ts'
import css from './DiorMemoryCandidates.module.css'

/** Candidate operation accepted by the review panel. */
export type MemoryCandidateAction = 'accept' | 'reject'

/** Candidate review callbacks owned by the controller adapter. */
export interface DiorMemoryCandidatesProps extends PropsLocale<'dior-agent'> {
  readonly candidates: readonly DiorControllerMemoryCandidate[]
  readonly pendingId: string | null
  readonly onAction: (candidate: DiorControllerMemoryCandidate, action: MemoryCandidateAction) => void
}

const ORIGIN_LABELS: Record<DiorControllerMemoryCandidate['origin'], DiorAgentKey> = {
  review: 'candidate.reviewOrigin',
  host_verify: 'candidate.hostVerifyOrigin',
}

const STATUS_LABELS: Record<DiorControllerMemoryCandidate['status'], DiorAgentKey> = {
  pending: 'candidate.status.pending',
  accepting: 'candidate.status.accepting',
  accepted: 'candidate.status.accepted',
  rejected: 'candidate.status.rejected',
}

const CATEGORY_LABELS: Record<DiorMemoryCandidateCategory, DiorAgentKey> = {
  user: 'candidate.category.user',
  project: 'candidate.category.project',
  'skill-domain': 'candidate.category.skill-domain',
}

/**
 * Label one candidate's category.
 *
 * `CATEGORY_LABELS` is keyed by the closed {@link DiorMemoryCandidateCategory}
 * union, so a category the map does not cover is a compile error rather than a
 * silently unlabelled candidate.
 * @param candidate - candidate snapshot as projected by the controller.
 * @param t - bound Dior-agent translator.
 * @returns the translated category label.
 */
function categoryLabel(
  candidate: DiorControllerMemoryCandidate,
  t: DiorMemoryCandidatesProps['t'],
): string {
  return t(CATEGORY_LABELS[candidate.category])
}

/** Render pending candidates with per-candidate CAS revisions and no file access. */
export function DiorMemoryCandidates({ candidates, pendingId, onAction, t }: DiorMemoryCandidatesProps): ReactNode {
  const pending = candidates.filter(candidate => candidate.status === 'pending')
  return (
    <section className={css.root} aria-label={t('candidate.title')}>
      <h2 className={css.title}>{t('candidate.title')}</h2>
      {pending.length === 0
        ? <p className={css.empty}>{t('candidate.empty')}</p>
        : (
          <div className={css.list}>
            {pending.map(candidate => (
              <article key={candidate.id} className={css.card}>
                <p className={css.content}>{candidate.content}</p>
                <div className={css.meta}>
                  <span>{t('candidate.file', { file: candidate.file })}</span>
                  <span>{t('candidate.origin', { origin: t(ORIGIN_LABELS[candidate.origin]) })}</span>
                  <span data-testid={`dior-candidate-category-${candidate.id}`}>
                    {t('candidate.category', { category: categoryLabel(candidate, t) })}
                  </span>
                  <span>{t('candidate.revision', { revision: candidate.revision })}</span>
                </div>
                <div className={css.actions}>
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<IconCheckOutline16 size={14} />}
                    disabled={pendingId !== null}
                    aria-label={t('candidate.accept')}
                    onClick={() => { onAction(candidate, 'accept') }}
                  >
                    {t('candidate.accept')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<IconCloseOutline16 size={14} />}
                    disabled={pendingId !== null}
                    aria-label={t('candidate.reject')}
                    onClick={() => { onAction(candidate, 'reject') }}
                  >
                    {t('candidate.reject')}
                  </Button>
                </div>
              </article>
            ))}
          </div>
        )}
      {candidates.some(candidate => candidate.status !== 'pending') && (
        <span className={css.status}>
          {candidates.filter(candidate => candidate.status !== 'pending').map(candidate => t('candidate.statusLine', {
            id: candidate.id,
            status: t(STATUS_LABELS[candidate.status]),
          })).join(t('candidate.separator'))}
        </span>
      )}
    </section>
  )
}
