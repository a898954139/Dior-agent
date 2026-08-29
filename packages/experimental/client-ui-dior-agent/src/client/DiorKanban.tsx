/** Session-scoped Dior-agent Kanban, controls, trace, and settings view. */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button, IconRefreshOutline14, StateDot, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {
  DiorBlockPhaseRequest,
  DiorConfigureVerificationRequest,
  DiorControllerPhaseSnapshot,
  DiorControllerRemoteResult,
  DiorControllerMemoryCandidate,
  DiorControllerMemoryCandidateControl,
  DiorControllerMemoryCandidateInput,
  DiorControllerTaskCurrent,
  DiorControllerView,
  DiorPhaseControlRequest,
  DiorPhaseId,
  DiorUpdatePhaseProfileRequest,
} from './controller-contract.ts'
import { groupKanbanCards, type DiorColumnId, type DiorKanbanCard } from './kanban.ts'
import { DiorTrace } from './DiorTrace.tsx'
import { PhaseControls, type PhaseControlAction } from './PhaseControls.tsx'
import { PhaseProfileSettings } from './PhaseProfileSettings.tsx'
import { DiorMemoryCandidates, type MemoryCandidateAction } from './DiorMemoryCandidates.tsx'
import type { DiorAgentKey } from './locales.ts'
import css from './DiorKanban.module.css'

const PHASE_POLL_MS = 250

/** Controller operations bound to one Session by the registration adapter. */
export interface DiorKanbanInjected {
  readonly load: () => Promise<DiorControllerRemoteResult<DiorControllerView | undefined>>
  readonly updatePhaseProfile: (request: DiorUpdatePhaseProfileRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly configureVerification: (request: DiorConfigureVerificationRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly startPhase: (request: DiorPhaseControlRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly retryPhase: (request: DiorPhaseControlRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly approvePhase: (request: DiorPhaseControlRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly requestChanges: (request: DiorPhaseControlRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly blockPhase: (request: DiorBlockPhaseRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly cancelPhase: (request: DiorPhaseControlRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly loadCandidates?: () => Promise<DiorControllerRemoteResult<readonly DiorControllerMemoryCandidate[]>>
  readonly createMemoryCandidate?: (input: DiorControllerMemoryCandidateInput) =>
  Promise<DiorControllerRemoteResult<DiorControllerMemoryCandidate>>
  readonly acceptMemoryCandidate?: (request: DiorControllerMemoryCandidateControl) =>
  Promise<DiorControllerRemoteResult<DiorControllerMemoryCandidate>>
  readonly rejectMemoryCandidate?: (request: DiorControllerMemoryCandidateControl) =>
  Promise<DiorControllerRemoteResult<DiorControllerMemoryCandidate>>
  readonly openSession: (id: string) => void
  readonly sessionExists?: (id: string) => boolean
}

/** Complete props for the registered conversation view. */
export type DiorKanbanProps = PropsRuntime<'conversation.view'> & PropsLocale<'dior-agent'> & DiorKanbanInjected

const COLUMN_LABELS: Record<DiorColumnId, DiorAgentKey> = {
  inbox: 'column.inbox',
  planning: 'column.planning',
  executing: 'column.executing',
  review: 'column.review',
  blocked: 'column.blocked',
  done: 'column.done',
}

const PHASE_LABELS: Record<DiorPhaseId, DiorAgentKey> = {
  plan: 'phase.plan',
  plan_audit: 'phase.plan_audit',
  execute: 'phase.execute',
  review: 'phase.review',
  host_verify: 'phase.host_verify',
}

const STATUS_LABELS: Record<DiorControllerPhaseSnapshot['status'], DiorAgentKey> = {
  pending: 'status.pending',
  running: 'status.running',
  awaiting_approval: 'status.awaiting_approval',
  completed: 'status.completed',
  changes_requested: 'status.changes_requested',
  blocked: 'status.blocked',
  failed: 'status.failed',
  cancelled: 'status.cancelled',
}

function dotState(status: DiorControllerPhaseSnapshot['status']): StateDotState {
  switch (status) {
    case 'pending': return 'warning'
    case 'running': return 'ongoing'
    case 'awaiting_approval':
    case 'changes_requested': return 'warning'
    case 'completed': return 'done'
    case 'blocked':
    case 'failed': return 'error'
    case 'cancelled': return 'warning'
  }
}

function remoteErrorText(
  error: { readonly code: string; readonly message: string },
  t: DiorKanbanProps['t'],
): string {
  return t('error.remote', { code: error.code, message: error.message })
}

function isConflict(error: { readonly code: string; readonly message: string }): boolean {
  return /conflict|stale|revision|cas/iu.test(`${error.code} ${error.message}`)
}

function currentTask(card: DiorKanbanCard): DiorControllerTaskCurrent | undefined {
  return card.task
}

function displayObjective(view: DiorControllerView): string {
  return view.objective
}

function goalStatus(view: DiorControllerView, t: DiorKanbanProps['t']): string {
  const phase = view.goalCurrent?.phase
  if (phase === 'active') return t('goal.active')
  if (phase === 'paused') return t('goal.paused')
  if (phase === 'blocked') return t('goal.blocked')
  if (phase === 'complete' || view.goalCompleted) return t('goal.complete')
  return t('goal.notAvailable')
}

function coreStatus(status: DiorControllerView['coreStatus'], t: DiorKanbanProps['t']): string {
  switch (status) {
    case 'provisioning': return t('core.provisioning')
    case 'ready': return t('core.ready')
    case 'failed': return t('core.failed')
    case 'interrupted': return t('core.interrupted')
  }
}

function phaseLabel(phase: DiorPhaseId, t: DiorKanbanProps['t']): string {
  return t(PHASE_LABELS[phase])
}

function statusLabel(status: DiorControllerPhaseSnapshot['status'], t: DiorKanbanProps['t']): string {
  return t(STATUS_LABELS[status])
}

function evidenceLabel(value: boolean, t: DiorKanbanProps['t']): string {
  return value ? t('evidence.pass') : t('evidence.fail')
}

function Evidence({ view, t }: { readonly view: DiorControllerView; readonly t: DiorKanbanProps['t'] }): ReactNode {
  const evidence = view.hostEvidence
  if (evidence === undefined) return null
  return (
    <section className={css.evidence} aria-label={t('evidence.title')}>
      <h2>{t('evidence.title')}</h2>
      <dl>
        <div><dt>{t('evidence.worktree')}</dt><dd>{evidenceLabel(evidence.worktreePassed, t)}</dd></div>
        <div><dt>{t('evidence.artifact')}</dt><dd>{evidenceLabel(evidence.artifactPassed, t)}</dd></div>
        <div><dt>{t('evidence.host')}</dt><dd>{evidenceLabel(evidence.hostPassed, t)}</dd></div>
      </dl>
      {evidence.failureCodes.length > 0 && (
        <p>{t('evidence.failureCodes', { codes: evidence.failureCodes.join(', ') })}</p>
      )}
    </section>
  )
}

function Card({
  card, expectedRevision, pending, onAction, onCreateCandidate, t,
}: {
  readonly card: DiorKanbanCard
  readonly expectedRevision: number
  readonly pending: boolean
  readonly onCreateCandidate?: (card: DiorKanbanCard) => void
  readonly onAction: (
    action: PhaseControlAction,
    card: DiorKanbanCard,
    reason?: { readonly code: string; readonly message: string },
  ) => void
  readonly t: DiorKanbanProps['t']
}): ReactNode {
  const task = currentTask(card)
  const status = statusLabel(card.phase.status, t)
  const ready = task?.ready ?? false
  return (
    <article className={css.card}>
      <div className={css.cardHeading}>
        <StateDot state={dotState(card.phase.status)} />
        <h3>{phaseLabel(card.phase.id, t)}</h3>
        <span className={css.status}>{status}</span>
      </div>
      <dl className={css.cardMeta}>
        <div><dt>{t('task.id', { id: card.phase.taskId })}</dt><dd>{t('task.revision', { revision: task?.revision ?? expectedRevision })}</dd></div>
        <div><dt>{t('task.attempts', { attempts: card.phase.attempts })}</dt><dd>{ready ? t('status.ready') : t('status.notReady')}</dd></div>
        <div><dt>{card.dependencyComplete ? t('task.dependency') : t('task.dependencyPending')}</dt><dd>{t('revision.expected', { revision: expectedRevision })}</dd></div>
      </dl>
      {card.phase.currentAttemptId !== undefined && <p className={css.detail}>{t('task.attemptId', { id: card.phase.currentAttemptId })}</p>}
      {card.phase.decision !== undefined && <p className={css.detail}>{t('task.decision', { decision: card.phase.decision })}</p>}
      <p className={css.summary}>{card.phase.summary === undefined ? t('task.noSummary') : t('task.summary', { summary: card.phase.summary })}</p>
      <PhaseControls
        phase={card.phase}
        task={task}
        dependencyComplete={card.dependencyComplete}
        expectedRevision={expectedRevision}
        pending={pending}
        onAction={(action, reason) => { onAction(action, card, reason) }}
        t={t}
      />
      {onCreateCandidate !== undefined
        && (card.phase.id === 'review' || card.phase.id === 'host_verify')
        && card.phase.summary !== undefined
        && card.phase.summary.trim() !== '' && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => { onCreateCandidate(card) }}
        >
          {t('action.createCandidate')}
        </Button>
      )}
    </article>
  )
}

/** Render independent Host evidence for a completed or failed HostVerify run. */
function Board({
  columns, expectedRevision, pendingPhase, onAction, onCreateCandidate, t,
}: {
  readonly columns: Readonly<Record<DiorColumnId, readonly DiorKanbanCard[]>>
  readonly expectedRevision: number
  readonly pendingPhase: DiorPhaseId | null
  readonly onAction: (
    action: PhaseControlAction,
    card: DiorKanbanCard,
    reason?: { readonly code: string; readonly message: string },
  ) => void
  readonly onCreateCandidate?: (card: DiorKanbanCard) => void
  readonly t: DiorKanbanProps['t']
}): ReactNode {
  return (
    <section className={css.board} aria-label={t('view.aria')}>
      {Object.keys(COLUMN_LABELS).map((column) => {
        const id = column as DiorColumnId
        return (
          <section key={id} className={css.column} aria-label={t(COLUMN_LABELS[id])}>
            <h2>{t(COLUMN_LABELS[id])}</h2>
            <div className={css.cards}>
              {columns[id].map(card => (
                <Card
                  key={card.phase.id}
                  card={card}
                  expectedRevision={expectedRevision}
                  pending={pendingPhase === card.phase.id}
                  onAction={onAction}
                  {...onCreateCandidate === undefined ? {} : { onCreateCandidate }}
                  t={t}
                />
              ))}
            </div>
          </section>
        )
      })}
    </section>
  )
}

/** Render and refresh the authoritative controller view for one Session. */
export function DiorKanban({
  sessionId, useSessions, useProjection, load, updatePhaseProfile, configureVerification,
  startPhase, retryPhase, approvePhase, requestChanges, blockPhase, cancelPhase, openSession, t,
  loadCandidates, createMemoryCandidate, acceptMemoryCandidate, rejectMemoryCandidate,
  sessionExists,
}: DiorKanbanProps): ReactNode {
  const [view, setView] = useState<DiorControllerView | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingPhase, setPendingPhase] = useState<DiorPhaseId | null>(null)
  const [settingsPending, setSettingsPending] = useState(false)
  const [candidates, setCandidates] = useState<readonly DiorControllerMemoryCandidate[]>([])
  const [candidatePending, setCandidatePending] = useState<string | null>(null)
  const refreshGeneration = useRef(0)
  const operationGeneration = useRef(0)
  const sessionGeneration = useRef(0)
  const candidateGeneration = useRef(0)
  const sessionRef = useRef(sessionId)
  const viewRef = useRef<DiorControllerView | null>(null)
  const pendingRef = useRef(false)
  sessionRef.current = sessionId
  viewRef.current = view

  const phaseRunsProjection = typeof useProjection === 'function'
    ? useProjection('diorPhaseRuns')
    : undefined
  const sessions = useSessions((state: SessionListState) => state)
  const availableSessions = useMemo(() => new Set(Object.keys(sessions.byId)), [sessions.byId])

  const refresh = useCallback(async (): Promise<boolean> => {
    const requestedSession = sessionId
    const requestGeneration = ++refreshGeneration.current
    setLoading(true)
    try {
      const result = await load()
      if (sessionRef.current !== requestedSession || refreshGeneration.current !== requestGeneration) return false
      if (!result.ok) {
        setError(remoteErrorText(result.error, t))
        setLoading(false)
        return false
      }
      viewRef.current = result.value ?? null
      setView(result.value ?? null)
      setError(null)
      setLoading(false)
      return true
    } catch (reason: unknown) {
      if (sessionRef.current !== requestedSession || refreshGeneration.current !== requestGeneration) return false
      setError(String(reason))
      setLoading(false)
      return false
    }
  }, [load, sessionId, t])

  const refreshCandidates = useCallback(async (): Promise<boolean> => {
    if (loadCandidates === undefined) return true
    const requestedSession = sessionId
    const requestGeneration = ++candidateGeneration.current
    try {
      const result = await loadCandidates()
      if (sessionRef.current !== requestedSession || candidateGeneration.current !== requestGeneration) return false
      if (!result.ok) {
        setError(remoteErrorText(result.error, t))
        return false
      }
      setCandidates([...result.value])
      return true
    } catch (reason: unknown) {
      if (sessionRef.current !== requestedSession || candidateGeneration.current !== requestGeneration) return false
      setError(String(reason))
      return false
    }
  }, [loadCandidates, sessionId, t])

  useEffect(() => {
    sessionGeneration.current += 1
    refreshGeneration.current += 1
    operationGeneration.current += 1
    setView(null)
    setError(null)
    setPendingPhase(null)
    setSettingsPending(false)
    candidateGeneration.current += 1
    setCandidates([])
    setCandidatePending(null)
    pendingRef.current = false
    viewRef.current = null
    void refresh()
    void refreshCandidates()
  }, [refresh, refreshCandidates, sessionId])

  const waitForPhasePoll = useCallback((): Promise<void> => new Promise((resolve) => {
    setTimeout(resolve, PHASE_POLL_MS)
  }), [])

  const runLongPhase = useCallback(async (
    action: 'start' | 'retry',
    card: DiorKanbanCard,
  ): Promise<void> => {
    const current = viewRef.current
    /* v8 ignore next -- mutate, the only caller, enforces the identical view/pending guard synchronously before delegating. */
    if (current === null || pendingRef.current) return
    const requestedSession = sessionId
    const requestedSessionGeneration = sessionGeneration.current
    const token = ++operationGeneration.current
    const request: DiorPhaseControlRequest = {
      phase: card.phase.id,
      expectedRevision: current.revision,
    }
    pendingRef.current = true
    setPendingPhase(card.phase.id)
    setError(null)
    const operation = action === 'start' ? startPhase(request) : retryPhase(request)
    const settledOperation = operation.then(
      value => ({ kind: 'settled' as const, value }),
      (error: unknown) => ({ kind: 'failed' as const, error }),
    )
    let completion: Awaited<typeof settledOperation> | null = null
    let observedRunning = false
    try {
      while (true) {
        await refresh()
        if (sessionRef.current !== requestedSession || sessionGeneration.current !== requestedSessionGeneration
          || operationGeneration.current !== token) return
        observedRunning = viewRef.current?.phases.some(phase => phase.id === card.phase.id && phase.status === 'running') === true
        if (observedRunning) {
          pendingRef.current = false
          /* v8 ignore next -- token equality was established by the synchronous generation guard above; no await separates them. */
          if (operationGeneration.current === token) setPendingPhase(null)
          break
        }
        const winner = await Promise.race([
          settledOperation,
          waitForPhasePoll().then(() => null),
        ])
        if (winner !== null) {
          completion = winner
          break
        }
      }
      const settled = completion ?? await settledOperation
      const operationFailure = settled.kind === 'failed'
        ? { code: 'phase-operation', message: String(settled.error) }
        : settled.value.ok ? undefined : settled.value.error
      if (sessionRef.current !== requestedSession || sessionGeneration.current !== requestedSessionGeneration
        || operationGeneration.current !== token) return
      const reloaded = await refresh()
      if (sessionRef.current !== requestedSession || sessionGeneration.current !== requestedSessionGeneration) return
      if (operationFailure !== undefined) {
        setError(isConflict(operationFailure)
          ? (reloaded ? t('error.conflict') : t('error.reload', { message: operationFailure.message }))
          : remoteErrorText(operationFailure, t))
      } else if (!reloaded) {
        setError(t('error.reload', { message: t('action.loading') }))
      }
      await refreshCandidates()
    } finally {
      if (operationGeneration.current === token) pendingRef.current = false
      if (sessionRef.current === requestedSession && operationGeneration.current === token) setPendingPhase(null)
    }
  }, [refresh, refreshCandidates, retryPhase, sessionId, startPhase, t, waitForPhasePoll])

  const mutate = useCallback(async (
    action: PhaseControlAction,
    card: DiorKanbanCard,
    reason?: { readonly code: string; readonly message: string },
  ): Promise<void> => {
    const current = viewRef.current
    if (current === null || pendingRef.current) return
    if (action === 'start' || action === 'retry') {
      await runLongPhase(action, card)
      return
    }
    const requestedSession = sessionId
    const expectedRevision = current.revision
    const phase = card.phase.id
    const token = ++operationGeneration.current
    pendingRef.current = true
    setPendingPhase(phase)
    setError(null)
    const request: DiorPhaseControlRequest = { phase, expectedRevision }
    try {
      let result: DiorControllerRemoteResult<DiorControllerView>
      switch (action) {
        case 'approve': result = await approvePhase(request); break
        case 'requestChanges': result = await requestChanges(request); break
        case 'cancel': result = await cancelPhase(request); break
        case 'block': {
          /* v8 ignore next -- PhaseControls only submits a block with a non-empty reason; the Host rejects an absent one. */
          if (reason === undefined) return
          const blockRequest: DiorBlockPhaseRequest = { ...request, reason }
          result = await blockPhase(blockRequest)
          break
        }
      }
      if (sessionRef.current !== requestedSession || operationGeneration.current !== token) return
      if (!result.ok) {
        if (isConflict(result.error)) {
          const reloaded = await refresh()
          if (sessionRef.current !== requestedSession) return
          setError(reloaded ? t('error.conflict') : t('error.reload', { message: result.error.message }))
        } else {
          setError(remoteErrorText(result.error, t))
        }
        return
      }
      const reloaded = await refresh()
      if (sessionRef.current !== requestedSession) return
      if (!reloaded) setError(t('error.reload', { message: t('action.loading') }))
      await refreshCandidates()
    } catch (reason: unknown) {
      if (sessionRef.current === requestedSession && operationGeneration.current === token) setError(String(reason))
    } finally {
      if (operationGeneration.current === token) pendingRef.current = false
      if (sessionRef.current === requestedSession && operationGeneration.current === token) setPendingPhase(null)
    }
  }, [approvePhase, blockPhase, cancelPhase, refresh, refreshCandidates, requestChanges, runLongPhase, sessionId, startPhase, t])

  const runSettingsMutation = useCallback(async (
    operation: () => Promise<DiorControllerRemoteResult<DiorControllerView>>,
  ): Promise<void> => {
    /* v8 ignore next -- the settings Save buttons are disabled under this identical condition; a disabled button receives no click. */
    if (pendingRef.current || viewRef.current === null) throw new Error(t('error.busy'))
    const requestedSession = sessionId
    const requestedSessionGeneration = sessionGeneration.current
    const token = ++operationGeneration.current
    pendingRef.current = true
    setSettingsPending(true)
    setError(null)
    let remoteErrorDisplayed = false
    try {
      const result = await operation()
      if (sessionRef.current !== requestedSession || sessionGeneration.current !== requestedSessionGeneration
        || operationGeneration.current !== token) return
      if (!result.ok) {
        remoteErrorDisplayed = true
        if (isConflict(result.error)) {
          const reloaded = await refresh()
          if (sessionRef.current !== requestedSession || sessionGeneration.current !== requestedSessionGeneration
            || operationGeneration.current !== token) return
          setError(reloaded ? t('error.conflict') : t('error.reload', { message: result.error.message }))
        } else {
          setError(remoteErrorText(result.error, t))
        }
        throw new Error(result.error.message)
      }
      const reloaded = await refresh()
      if (sessionRef.current !== requestedSession || sessionGeneration.current !== requestedSessionGeneration
        || operationGeneration.current !== token) return
      if (!reloaded) throw new Error(t('error.reload', { message: t('action.loading') }))
      await refreshCandidates()
    } catch (reason: unknown) {
      if (sessionRef.current === requestedSession && sessionGeneration.current === requestedSessionGeneration
        && operationGeneration.current === token) {
        if (!remoteErrorDisplayed && reason instanceof Error && reason.message !== '') setError(reason.message)
      }
      throw reason
    } finally {
      if (operationGeneration.current === token) pendingRef.current = false
      if (sessionRef.current === requestedSession && sessionGeneration.current === requestedSessionGeneration
        && operationGeneration.current === token) setSettingsPending(false)
    }
  }, [refresh, refreshCandidates, sessionId, t])

  const createCandidate = useCallback(async (card: DiorKanbanCard): Promise<void> => {
    /* v8 ignore next -- the create-candidate button renders only when this identical compound condition holds. */
    if (createMemoryCandidate === undefined || card.phase.summary === undefined || card.phase.summary.trim() === '') return
    const requestedSession = sessionId
    const token = ++candidateGeneration.current
    setCandidatePending('create')
    try {
      const input: DiorControllerMemoryCandidateInput = {
        content: card.phase.summary.trim(),
        file: 'MEMORY.md',
        origin: card.phase.id === 'host_verify' ? 'host_verify' : 'review',
      }
      const result = await createMemoryCandidate(input)
      if (sessionRef.current !== requestedSession || candidateGeneration.current !== token) return
      if (!result.ok) {
        setError(remoteErrorText(result.error, t))
        return
      }
      await refreshCandidates()
    } catch (reason: unknown) {
      if (sessionRef.current === requestedSession && candidateGeneration.current === token) setError(String(reason))
    } finally {
      if (sessionRef.current === requestedSession) setCandidatePending(null)
    }
  }, [createMemoryCandidate, refreshCandidates, sessionId, t])

  const mutateCandidate = useCallback(async (
    candidate: DiorControllerMemoryCandidate,
    action: MemoryCandidateAction,
  ): Promise<void> => {
    const operation = action === 'accept' ? acceptMemoryCandidate : rejectMemoryCandidate
    if (operation === undefined || candidatePending !== null) return
    const requestedSession = sessionId
    const token = ++candidateGeneration.current
    setCandidatePending(String(candidate.id))
    setError(null)
    try {
      const request: DiorControllerMemoryCandidateControl = {
        candidateId: String(candidate.id),
        expectedRevision: candidate.revision,
      }
      const result = await operation(request)
      if (sessionRef.current !== requestedSession || candidateGeneration.current !== token) return
      if (!result.ok) {
        if (isConflict(result.error)) {
          const reloaded = await refreshCandidates()
          if (sessionRef.current !== requestedSession) return
          setError(reloaded ? t('error.conflict') : t('error.reload', { message: result.error.message }))
        } else {
          setError(remoteErrorText(result.error, t))
        }
        return
      }
      const reloaded = await refreshCandidates()
      if (sessionRef.current !== requestedSession) return
      if (!reloaded) setError(t('error.reload', { message: t('action.loading') }))
    } catch (reason: unknown) {
      if (sessionRef.current === requestedSession && candidateGeneration.current === token) setError(String(reason))
    } finally {
      if (sessionRef.current === requestedSession) setCandidatePending(null)
    }
  }, [acceptMemoryCandidate, candidatePending, refreshCandidates, rejectMemoryCandidate, sessionId, t])

  const columns = view === null ? undefined : groupKanbanCards(view)
  const hasSession = useCallback(
    (id: string): boolean => sessionExists?.(id) ?? availableSessions.has(id),
    [availableSessions, sessionExists],
  )

  return (
    <main className={css.root} aria-label={t('view.aria')}>
      <header className={css.header}>
        <div>
          <h1>{t('view.title')}</h1>
          {view !== null && (
            <p className={css.objective}>{t('run.objectiveValue', { objective: displayObjective(view) })}</p>
          )}
        </div>
        <Button
          variant="outline"
          size="sm"
          icon={<IconRefreshOutline14 />}
          disabled={loading}
          aria-label={loading ? t('action.loading') : t('action.refresh')}
          onClick={() => { void refresh() }}
        >
          {loading ? t('action.loading') : t('action.refresh')}
        </Button>
      </header>
      {error !== null && <p className={css.error} role="alert">{error}</p>}
      {loading && view === null && <p className={css.notice}>{t('action.loading')}</p>}
      {view === null && !loading && error === null && <p className={css.notice}>{t('empty.noRun')}</p>}
      {view !== null && columns !== undefined && (
        <>
          <section className={css.runMeta} aria-label={t('run.id', { id: view.id })}>
            <span>{t('run.id', { id: view.id })}</span>
            <span>{t('run.revision', { revision: view.revision })}</span>
            <span>{t('run.goal', { id: view.goalRef.id })}</span>
            <span>{t('run.goalStatus', { status: goalStatus(view, t) })}</span>
            <span>{t('run.coreStatus', { status: coreStatus(view.coreStatus, t) })}</span>
          </section>
          <Board
            columns={columns}
            expectedRevision={view.revision}
            pendingPhase={pendingPhase}
            onAction={(action, card, reason) => { void mutate(action, card, reason) }}
            {...createMemoryCandidate === undefined
              ? {}
              : { onCreateCandidate: (card: DiorKanbanCard) => { void createCandidate(card) } }}
            t={t}
          />
          <Evidence view={view} t={t} />
          {loadCandidates !== undefined && (
            <DiorMemoryCandidates
              candidates={candidates}
              pendingId={candidatePending}
              onAction={(candidate, action) => { void mutateCandidate(candidate, action) }}
              t={t}
            />
          )}
          <details className={css.disclosure} open>
            <summary>{t('trace.title')}</summary>
            <DiorTrace
              phases={view.phases}
              {...phaseRunsProjection === undefined ? {} : { phaseRuns: phaseRunsProjection.runs }}
              openSession={openSession}
              hasSession={hasSession}
              t={t}
            />
          </details>
          <details className={css.disclosure} open>
            <summary>{t('settings.title')}</summary>
            <PhaseProfileSettings
              view={view}
              expectedRevision={view.revision}
              pending={pendingPhase !== null || settingsPending}
              onSaveProfile={request => runSettingsMutation(() => updatePhaseProfile(request))}
              onSaveVerification={request => runSettingsMutation(() => configureVerification(request))}
              t={t}
            />
          </details>
        </>
      )}
    </main>
  )
}
