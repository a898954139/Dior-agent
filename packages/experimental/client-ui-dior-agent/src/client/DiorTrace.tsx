/** Calling trace over the controller's existing Session-correlated ids. */

import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type {
  DiorControllerNodeSnapshot,
  DiorNodeRunSnapshot,
} from './controller-contract.ts'
import css from './DiorTrace.module.css'

/** Session navigation and translated copy supplied by the board owner. */
export interface DiorTraceInjected {
  readonly openSession: (id: string) => void
  readonly hasSession: (id: string) => boolean
}

/** Props for the trace component. */
export interface DiorTraceProps extends PropsLocale<'dior-agent'>, DiorTraceInjected {
  readonly nodes: readonly DiorControllerNodeSnapshot[]
  /** Node title per node id, taken from the GraphSpec; titles are data, not copy. */
  readonly titles: ReadonlyMap<DiorNodeId, string>
  /** All attempts from the root `diorNodeRuns` projection, when available. */
  readonly nodeRuns?: readonly DiorNodeRunSnapshot[]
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
  readonly nodeId: DiorNodeId
  readonly title: string
  readonly attemptId?: string
  readonly taskId: string
  readonly nodeRunId?: string
  readonly leaderRunId?: string
  readonly workflowRunId?: string
}

function traceRecords(
  nodes: readonly DiorControllerNodeSnapshot[],
  titles: ReadonlyMap<DiorNodeId, string>,
  nodeRuns: readonly DiorNodeRunSnapshot[] | undefined,
): readonly TraceRecord[] {
  return nodes.flatMap((node) => {
    const title = titles.get(node.id) ?? node.id
    const runs = nodeRuns?.filter(run => run.nodeId === node.id && run.taskId === node.taskId) ?? []
    if (runs.length > 0) return runs.map(run => ({
      nodeId: node.id,
      title,
      attemptId: run.attemptId,
      taskId: String(run.taskId),
      nodeRunId: String(run.id),
      ...run.leaderRunId === undefined ? {} : { leaderRunId: String(run.leaderRunId) },
      ...run.workflowRunId === undefined ? {} : { workflowRunId: run.workflowRunId },
    }))
    const attempt = node.attempts.at(-1)
    return [{
      nodeId: node.id,
      title,
      taskId: String(node.taskId),
      ...node.currentAttemptId === undefined ? {} : { attemptId: String(node.currentAttemptId) },
      ...attempt?.nodeRunId === undefined ? {} : { nodeRunId: attempt.nodeRunId },
      ...attempt?.leaderRunId === undefined ? {} : { leaderRunId: attempt.leaderRunId },
      ...attempt?.workflowRunId === undefined ? {} : { workflowRunId: attempt.workflowRunId },
    }]
  })
}

/** Render each node's Task → nodeRun → leader → workflow relationship. */
export function DiorTrace({ nodes, titles, nodeRuns, ...props }: DiorTraceProps): ReactNode {
  const records = traceRecords(nodes, titles, nodeRuns)
  return (
    <section className={css.root} aria-label={props.t('trace.aria')}>
      <h2 className={css.title}>{props.t('trace.title')}</h2>
      {records.length === 0
        ? <p className={css.empty}>{props.t('trace.notRecorded')}</p>
        : (
          <ol className={css.list}>
            {records.map((record, index) => (
              <li key={`${record.nodeId}-${record.attemptId ?? String(index)}`} className={css.row}>
                <span className={css.phase}>{record.attemptId === undefined
                  ? record.title
                  : props.t('trace.nodeAttempt', { node: record.title, attempt: record.attemptId })}</span>
                <div className={css.chain}>
                  <span className={css.segment}>
                    <span className={css.label}>{props.t('trace.task')}</span>
                    <span className={css.value}>{record.taskId}</span>
                  </span>
                  <span className={css.separator} aria-hidden="true">{props.t('trace.chainSeparator')}</span>
                  <span className={css.segment}>
                    <span className={css.label}>{props.t('trace.nodeRun')}</span>
                    <span className={css.value}>{valueOrFallback(record.nodeRunId, props.t)}</span>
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
                <div className={css.metrics}>
                  <span className={css.metric}>{props.t('metric.tokens', { value: props.t('metric.unavailable') })}</span>
                  <span className={css.metric}>{props.t('metric.tools', { value: props.t('metric.unavailable') })}</span>
                </div>
              </li>
            ))}
          </ol>
        )}
    </section>
  )
}
