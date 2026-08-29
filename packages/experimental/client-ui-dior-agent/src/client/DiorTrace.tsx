/** Calling trace over the controller's existing Session-correlated ids. */

import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  DiorControllerPhaseSnapshot,
  DiorPhaseRunSnapshot,
  DiorPhaseId,
} from './controller-contract.ts'
import type { DiorAgentKey } from './locales.ts'
import css from './DiorTrace.module.css'

/** Session navigation and translated copy supplied by the board owner. */
export interface DiorTraceInjected {
  readonly openSession: (id: string) => void
  readonly hasSession: (id: string) => boolean
}

/** Props for the trace component. */
export interface DiorTraceProps extends PropsLocale<'dior-agent'>, DiorTraceInjected {
  readonly phases: readonly DiorControllerPhaseSnapshot[]
  /** All attempts from the root `diorPhaseRuns` projection, when available. */
  readonly phaseRuns?: readonly DiorPhaseRunSnapshot[]
}

function valueOrFallback(value: string | undefined, t: DiorTraceProps['t']): string {
  return value === undefined || value === '' ? t('trace.notRecorded') : value
}

function leaderValue(value: string | undefined, props: Pick<DiorTraceProps, 't' | 'openSession' | 'hasSession'>): ReactNode {
  const display = valueOrFallback(value, props.t)
  if (value === undefined || value === '' || !props.hasSession(value)) {
    return <span className={css.value}>{display}</span>
  }
  return (
    <button
      type="button"
      className={css.sessionLink}
      onClick={() => { props.openSession(value) }}
      aria-label={props.t('trace.openSession', { id: value })}
    >
      <span className={css.value}>{display}</span>
      <span className={css.linkLabel}>{props.t('trace.leader')}</span>
    </button>
  )
}

interface TraceRecord {
  readonly phase: DiorPhaseId
  readonly attemptId?: string
  readonly taskId: string
  readonly phaseRunId?: string
  readonly leaderRunId?: string
  readonly workflowRunId?: string
}

const PHASE_LABELS: Record<DiorPhaseId, DiorAgentKey> = {
  plan: 'phase.plan',
  plan_audit: 'phase.plan_audit',
  execute: 'phase.execute',
  review: 'phase.review',
  host_verify: 'phase.host_verify',
}

function traceRecords(
  phases: readonly DiorControllerPhaseSnapshot[],
  phaseRuns: readonly DiorPhaseRunSnapshot[] | undefined,
): readonly TraceRecord[] {
  return phases.flatMap((phase) => {
    const runs = phaseRuns?.filter(run => run.phase === phase.id && run.taskId === phase.taskId) ?? []
    if (runs.length > 0) return runs.map(run => ({
      phase: phase.id,
      attemptId: run.attemptId,
      taskId: String(run.taskId),
      phaseRunId: String(run.id),
      ...run.leaderRunId === undefined ? {} : { leaderRunId: String(run.leaderRunId) },
      ...run.workflowRunId === undefined ? {} : { workflowRunId: run.workflowRunId },
    }))
    return [{
      phase: phase.id,
      taskId: String(phase.taskId),
      ...phase.currentAttemptId === undefined ? {} : { attemptId: String(phase.currentAttemptId) },
      ...phase.phaseRunId === undefined ? {} : { phaseRunId: phase.phaseRunId },
      ...phase.leaderRunId === undefined ? {} : { leaderRunId: phase.leaderRunId },
      ...phase.workflowRunId === undefined ? {} : { workflowRunId: phase.workflowRunId },
    }]
  })
}

/** Render one phase's Task → phaseRun → leader → workflow relationship. */
export function DiorTrace({ phases, phaseRuns, ...props }: DiorTraceProps): ReactNode {
  const records = traceRecords(phases, phaseRuns)
  return (
    <section className={css.root} aria-label={props.t('trace.aria')}>
      <h2 className={css.title}>{props.t('trace.title')}</h2>
      {records.length === 0
        ? <p className={css.empty}>{props.t('trace.notRecorded')}</p>
        : (
          <ol className={css.list}>
            {records.map((record, index) => (
              <li key={`${record.phase}-${record.attemptId ?? String(index)}`} className={css.row}>
                <span className={css.phase}>{record.attemptId === undefined
                  ? props.t(PHASE_LABELS[record.phase])
                  : props.t('trace.phaseAttempt', {
                    phase: props.t(PHASE_LABELS[record.phase]),
                    attempt: record.attemptId,
                  })}</span>
                <div className={css.chain}>
                  <span className={css.segment}>
                    <span className={css.label}>{props.t('trace.task')}</span>
                    <span className={css.value}>{record.taskId}</span>
                  </span>
                  <span className={css.separator} aria-hidden="true">{props.t('trace.chainSeparator')}</span>
                  <span className={css.segment}>
                    <span className={css.label}>{props.t('trace.phaseRun')}</span>
                    <span className={css.value}>{valueOrFallback(record.phaseRunId, props.t)}</span>
                  </span>
                  <span className={css.separator} aria-hidden="true">{props.t('trace.chainSeparator')}</span>
                  <span className={css.segment}>
                    <span className={css.label}>{props.t('trace.leader')}</span>
                    {leaderValue(record.leaderRunId, props)}
                  </span>
                  <span className={css.separator} aria-hidden="true">{props.t('trace.chainSeparator')}</span>
                  <span className={css.segment}>
                    <span className={css.label}>{props.t('trace.workflow')}</span>
                    <span className={css.value}>{valueOrFallback(record.workflowRunId, props.t)}</span>
                  </span>
                </div>
              </li>
            ))}
          </ol>
        )}
    </section>
  )
}
