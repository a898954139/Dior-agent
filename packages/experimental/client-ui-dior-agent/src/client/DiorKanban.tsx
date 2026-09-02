/** Session-scoped Dior-agent board, graph, controls, trace, and settings view. */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  Button, IconRefreshOutline14, StateDot, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ProjectionsFace, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { DiorNodeId, DiorNodeKind } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {
  DiorBlockNodeRemoteRequest,
  DiorConfigureVerificationRequest,
  DiorControllerNodeSnapshot,
  DiorControllerProjection,
  DiorControllerReceipt,
  DiorControllerRemoteResult,
  DiorControllerMemoryCandidate,
  DiorControllerMemoryCandidateControl,
  DiorControllerMemoryCandidateInput,
  DiorControllerView,
  DiorNodeControlRemoteRequest,
  DiorNodeRunProjection,
  DiorUpdateNodeProfileRequest,
} from './controller-contract.ts'
import { buildNodeCards, groupNodeCards, DIOR_LANES, type DiorLaneId, type DiorNodeCard } from './graph.ts'
import { DiorGraph } from './DiorGraph.tsx'
import { DiorAttempts } from './DiorAttempts.tsx'
import { DiorTrace } from './DiorTrace.tsx'
import { NodeControls, type NodeControlAction } from './NodeControls.tsx'
import { NodeProfileSettings } from './NodeProfileSettings.tsx'
import { DiorMemoryCandidates, type MemoryCandidateAction } from './DiorMemoryCandidates.tsx'
import type { DiorAgentKey } from './locales.ts'
import css from './DiorKanban.module.css'

const NODE_POLL_MS = 250

/** Controller operations bound to one Session by the registration adapter. */
export interface DiorKanbanInjected {
  /**
   * Resolves the ROOT session's current projection face. `dior/control` and
   * node-run events append only to the root session's log, so a subagent-tab
   * component reads live `diorController`/`diorNodeRuns` pushes through this
   * rather than `useProjection`, which is bound to whichever session the tab
   * currently is. A resolver, not a resolved value, because the registration
   * adapter's `inject()` output is cached per Session binding for its whole
   * lifetime (`packages/client/ui-renderer/src/client/scoped-slots.tsx`):
   * calling this fresh every render is what lets a tab whose root binding was
   * not yet loaded at mount time pick it up once it arrives. Returns undefined
   * while the root Session binding is not yet loaded client-side; the
   * component falls back to `useProjection` in that case (identical on a root tab).
   */
  readonly rootProjections?: (() => ProjectionsFace | undefined) | undefined
  readonly load: () => Promise<DiorControllerRemoteResult<DiorControllerView | undefined>>
  readonly updateNodeProfile: (request: DiorUpdateNodeProfileRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly configureVerification: (request: DiorConfigureVerificationRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly startNode: (request: DiorNodeControlRemoteRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly retryNode: (request: DiorNodeControlRemoteRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly approveNode: (request: DiorNodeControlRemoteRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly requestChanges: (request: DiorNodeControlRemoteRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly blockNode: (request: DiorBlockNodeRemoteRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
  readonly cancelNode: (request: DiorNodeControlRemoteRequest) => Promise<DiorControllerRemoteResult<DiorControllerView>>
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

const LANE_LABELS: Record<DiorLaneId, DiorAgentKey> = {
  pending: 'lane.pending',
  ready: 'lane.ready',
  running: 'lane.running',
  blocked: 'lane.blocked',
  completed: 'lane.completed',
}

/** The one node-kind label map; node titles stay GraphSpec content, not copy. */
const KIND_LABELS: Record<DiorNodeKind, DiorAgentKey> = {
  plan: 'kind.plan',
  audit: 'kind.audit',
  execute: 'kind.execute',
  review: 'kind.review',
  security_review: 'kind.security_review',
  host_verify: 'kind.host_verify',
  research: 'kind.research',
  synthesis: 'kind.synthesis',
}

const STATUS_LABELS: Record<DiorControllerNodeSnapshot['status'], DiorAgentKey> = {
  pending: 'status.pending',
  running: 'status.running',
  awaiting_approval: 'status.awaiting_approval',
  completed: 'status.completed',
  changes_requested: 'status.changes_requested',
  blocked: 'status.blocked',
  failed: 'status.failed',
  cancelled: 'status.cancelled',
}

const RECEIPT_KIND_LABELS: Record<DiorControllerReceipt['kind'], DiorAgentKey> = {
  host_verify: 'receipt.kind.host_verify',
  security_review: 'receipt.kind.security_review',
  test: 'receipt.kind.test',
  build: 'receipt.kind.build',
  lint: 'receipt.kind.lint',
  typecheck: 'receipt.kind.typecheck',
}

const RUN_STATE_LABELS: Record<DiorControllerView['runState'], DiorAgentKey> = {
  running: 'runState.running',
  blocked: 'runState.blocked',
  complete: 'runState.complete',
}

const BLOCKED_REASON_LABELS: Record<NonNullable<DiorControllerView['blockedReason']>, DiorAgentKey> = {
  blocker: 'blocked.blocker',
  'budget-exhausted': 'blocked.budget-exhausted',
  question: 'blocked.question',
  'git-failure': 'blocked.git-failure',
  'verification-failure': 'blocked.verification-failure',
  'durability-failure': 'blocked.durability-failure',
}

function dotState(status: DiorControllerNodeSnapshot['status']): StateDotState {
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

function evidenceLabel(value: boolean, t: DiorKanbanProps['t']): string {
  return value ? t('evidence.pass') : t('evidence.fail')
}

/**
 * Render per-kind verification receipts. The controller already keeps only the
 * latest receipt per kind, so each row is one gate's current verdict.
 */
function Receipts({ receipts, t }: {
  readonly receipts: readonly DiorControllerReceipt[] | undefined
  readonly t: DiorKanbanProps['t']
}): ReactNode {
  return (
    <section className={css.evidence} aria-label={t('receipt.title')}>
      <h2>{t('receipt.title')}</h2>
      {receipts === undefined || receipts.length === 0
        ? <p className={css.detail}>{t('receipt.empty')}</p>
        : (
          <ul className={css.receipts}>
            {receipts.map(receipt => (
              <li key={receipt.kind} className={css.receipt} data-testid={`dior-receipt-${receipt.kind}`}>
                <span className={css.receiptKind}>{t(RECEIPT_KIND_LABELS[receipt.kind])}</span>
                <span className={css.status}>{evidenceLabel(receipt.passed, t)}</span>
                <span className={css.detail}>{t('receipt.attempt', { id: receipt.producingAttemptId })}</span>
                {receipt.failureCodes.map(code => (
                  <span key={code} className={css.chip}>{code}</span>
                ))}
              </li>
            ))}
          </ul>
        )}
    </section>
  )
}

/** Render the git facts the run has produced; each stays absent until it exists. */
function GitEvidence({ evidence, t }: {
  readonly evidence: DiorControllerView['gitEvidence']
  readonly t: DiorKanbanProps['t']
}): ReactNode {
  const { worktree, commit, push, pullRequest } = evidence
  return (
    <section className={css.evidence} aria-label={t('git.title')}>
      <h2>{t('git.title')}</h2>
      {worktree === null
        ? <p className={css.detail}>{t('git.worktreeUnavailable')}</p>
        : (
          <p className={css.detail} data-testid="dior-git-worktree">
            <span>{t('git.worktree', { path: worktree.path })}</span>
            <span className={css.gitField}>
              {worktree.branch === null
                ? t('git.branchDetached')
                : t('git.branch', { branch: worktree.branch })}
            </span>
          </p>
        )}
      {commit === null
        ? <p className={css.detail}>{t('git.commitUnavailable')}</p>
        : (
          <p className={css.detail} data-testid="dior-git-commit">
            <span>{t('git.commit', { sha: commit.sha })}</span>
            {commit.alreadyPresent && <span className={css.chip}>{t('git.commitAlreadyPresent')}</span>}
          </p>
        )}
      {push === null
        ? <p className={css.detail}>{t('git.pushUnavailable')}</p>
        : (
          <p className={css.detail} data-testid="dior-git-push">
            <span>{t('git.push', { ref: push.ref })}</span>
            <span className={css.gitField}>
              {push.remoteHead === null
                ? t('git.remoteHeadUnavailable')
                : t('git.remoteHead', { head: push.remoteHead })}
            </span>
          </p>
        )}
      {pullRequest === null
        ? <p className={css.detail}>{t('git.pullRequestUnavailable')}</p>
        : (
          <p className={css.detail} data-testid="dior-git-pr">
            <a
              className={css.prLink}
              href={pullRequest.url}
              target="_blank"
              rel="noreferrer"
              aria-label={t('git.pullRequest')}
            >
              {t('git.pullRequestUrl', { url: pullRequest.url })}
            </a>
          </p>
        )}
    </section>
  )
}

/** Render independent Host evidence for a completed or failed HostVerify run. */
function Evidence({ view, t }: { readonly view: DiorControllerView; readonly t: DiorKanbanProps['t'] }): ReactNode {
  const evidence = view.hostEvidence
  return (
    <>
      {evidence !== undefined && (
        <section className={css.evidence} aria-label={t('evidence.title')}>
          <h2>{t('evidence.title')}</h2>
          <p className={css.detail}>{t('evidence.node', { id: evidence.nodeId })}</p>
          <dl>
            <div><dt>{t('evidence.worktree')}</dt><dd>{evidenceLabel(evidence.worktreePassed, t)}</dd></div>
            <div><dt>{t('evidence.artifact')}</dt><dd>{evidenceLabel(evidence.artifactPassed, t)}</dd></div>
            <div><dt>{t('evidence.host')}</dt><dd>{evidenceLabel(evidence.hostPassed, t)}</dd></div>
          </dl>
          {evidence.failureCodes.length > 0 && (
            <p>{t('evidence.failureCodes', { codes: evidence.failureCodes.join(', ') })}</p>
          )}
        </section>
      )}
      <Receipts receipts={view.receipts} t={t} />
      <GitEvidence evidence={view.gitEvidence} t={t} />
    </>
  )
}

function Card({
  card, expectedRevision, pending, onAction, onCreateCandidate, t,
}: {
  readonly card: DiorNodeCard
  readonly expectedRevision: number
  readonly pending: boolean
  readonly onCreateCandidate?: (card: DiorNodeCard) => void
  readonly onAction: (
    action: NodeControlAction,
    card: DiorNodeCard,
    reason?: { readonly code: string; readonly message: string },
  ) => void
  readonly t: DiorKanbanProps['t']
}): ReactNode {
  const { node, spec, task } = card
  const ready = task?.ready ?? false
  return (
    <article className={css.card} data-testid={`dior-card-${node.id}`}>
      <div className={css.cardHeading}>
        <StateDot state={dotState(node.status)} />
        <h3>{spec.title}</h3>
        <span className={css.status}>{t(STATUS_LABELS[node.status])}</span>
      </div>
      <p className={css.detail}>{t('node.kind', { kind: t(KIND_LABELS[node.kind]) })}</p>
      <p className={css.detail}>
        {spec.dependsOn.length === 0
          ? t('node.dependsOnNone')
          : t('node.dependsOn', { nodes: spec.dependsOn.join(', ') })}
      </p>
      {spec.mutating && <span className={css.flag}>{t('node.mutating')}</span>}
      {spec.conditional && <span className={css.flag}>{t('node.conditional')}</span>}
      <dl className={css.cardMeta}>
        <div><dt>{t('task.id', { id: node.taskId })}</dt><dd>{t('task.revision', { revision: task?.revision ?? expectedRevision })}</dd></div>
        <div><dt>{ready ? t('status.ready') : t('status.notReady')}</dt><dd>{t('revision.expected', { revision: expectedRevision })}</dd></div>
        <div><dt>{card.dependenciesComplete ? t('task.dependency') : t('task.dependencyPending')}</dt><dd>{t('profile.provider', { provider: node.profile.provider })}</dd></div>
      </dl>
      <p className={css.detail}>{t('profile.model', { model: node.profile.model })}</p>
      <p className={css.detail}>{t('profile.reasoning', { effort: node.profile.reasoningEffort })}</p>
      {node.currentAttemptId !== undefined && <p className={css.detail}>{t('task.attemptId', { id: node.currentAttemptId })}</p>}
      {node.decision !== undefined && <p className={css.detail}>{t('task.decision', { decision: node.decision })}</p>}
      <p className={css.summary}>{node.summary === undefined ? t('task.noSummary') : t('task.summary', { summary: node.summary })}</p>
      <DiorAttempts node={node} t={t} />
      <NodeControls
        card={card}
        expectedRevision={expectedRevision}
        pending={pending}
        onAction={(action, reason) => { onAction(action, card, reason) }}
        t={t}
      />
      {onCreateCandidate !== undefined
        && (node.kind === 'review' || node.kind === 'host_verify')
        && node.summary !== undefined
        && node.summary.trim() !== '' && (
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

function Board({
  lanes, expectedRevision, pendingNode, onAction, onCreateCandidate, t,
}: {
  readonly lanes: Readonly<Record<DiorLaneId, readonly DiorNodeCard[]>>
  readonly expectedRevision: number
  readonly pendingNode: DiorNodeId | null
  readonly onAction: (
    action: NodeControlAction,
    card: DiorNodeCard,
    reason?: { readonly code: string; readonly message: string },
  ) => void
  readonly onCreateCandidate?: (card: DiorNodeCard) => void
  readonly t: DiorKanbanProps['t']
}): ReactNode {
  return (
    <section className={css.board} aria-label={t('board.title')}>
      {DIOR_LANES.map(lane => (
        <section key={lane} className={css.column} aria-label={t(LANE_LABELS[lane])} data-testid={`dior-lane-${lane}`}>
          <h2>{t(LANE_LABELS[lane])}</h2>
          <span className={css.laneCount}>{t('lane.count', { count: lanes[lane].length })}</span>
          <div className={css.cards}>
            {lanes[lane].map(card => (
              <Card
                key={card.node.id}
                card={card}
                expectedRevision={expectedRevision}
                pending={pendingNode === card.node.id}
                onAction={onAction}
                {...onCreateCandidate === undefined ? {} : { onCreateCandidate }}
                t={t}
              />
            ))}
          </div>
        </section>
      ))}
    </section>
  )
}

/** No-op face for `useSyncExternalStore` while no root binding is resolved yet. */
const NO_ROOT_FACE_SNAPSHOT: unknown = undefined
function subscribeNever(): () => void {
  return () => {}
}
function getNoRootFaceSnapshot(): unknown {
  return NO_ROOT_FACE_SNAPSHOT
}

/**
 * Read one Session projection key from the ROOT session, falling back to the
 * current tab's `useProjection` only while `rootProjections` resolves to
 * undefined this render (see `DiorKanbanInjected.rootProjections` for why).
 * One unconditional `useSyncExternalStore` call keeps hook order stable
 * regardless of whether a root face is resolved this render.
 * @param rootProjections - resolves the root session's projection face, when the host supplies it.
 * @param useProjection - the current tab's standard projection hook, when the host supplies one.
 * @param key - projection key to read.
 * @returns the projection value, or undefined while neither source has it.
 */
function useRootOrTabProjection(
  rootProjections: DiorKanbanProps['rootProjections'],
  useProjection: DiorKanbanProps['useProjection'] | undefined,
  key: string,
): unknown {
  const rootFace = rootProjections?.()
  const face = rootFace?.faceOf(key)
  const rootValue = useSyncExternalStore<unknown>(
    fn => face?.subscribe(fn) ?? subscribeNever(),
    () => face?.getSnapshot() ?? getNoRootFaceSnapshot(),
  )
  const readTab: (key: string) => unknown = typeof useProjection === 'function' ? useProjection : () => undefined
  const tabValue: unknown = readTab(key)
  return rootFace !== undefined ? rootValue : tabValue
}

/** Render and refresh the authoritative controller view for one Session. */
export function DiorKanban({
  sessionId, useSessions, useProjection, rootProjections, load, updateNodeProfile, configureVerification,
  startNode, retryNode, approveNode, requestChanges, blockNode, cancelNode, openSession, t,
  loadCandidates, createMemoryCandidate, acceptMemoryCandidate, rejectMemoryCandidate,
  sessionExists,
}: DiorKanbanProps): ReactNode {
  const [view, setView] = useState<DiorControllerView | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingNode, setPendingNode] = useState<DiorNodeId | null>(null)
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

  const nodeRunsProjection = useRootOrTabProjection(rootProjections, useProjection, 'diorNodeRuns') as
    DiorNodeRunProjection | undefined
  const controllerProjection = useRootOrTabProjection(rootProjections, useProjection, 'diorController') as
    DiorControllerProjection | undefined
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
    setPendingNode(null)
    setSettingsPending(false)
    candidateGeneration.current += 1
    setCandidates([])
    setCandidatePending(null)
    pendingRef.current = false
    viewRef.current = null
    void refresh()
    void refreshCandidates()
  }, [refresh, refreshCandidates, sessionId])

  const pushedRevision = controllerProjection?.run?.revision
  useEffect(() => {
    if (typeof pushedRevision !== 'number' || pendingRef.current) return
    // viewRef.current === null means either no session load has landed yet (the
    // mount effect above already owns that first load) or the controller has no
    // run at all (nothing to compare the pushed revision against) — skip both.
    if (viewRef.current === null || pushedRevision <= viewRef.current.revision) return
    void refresh()
  }, [pushedRevision, refresh])

  const waitForNodePoll = useCallback((): Promise<void> => new Promise((resolve) => {
    setTimeout(resolve, NODE_POLL_MS)
  }), [])

  const runLongNode = useCallback(async (
    action: 'start' | 'retry',
    card: DiorNodeCard,
  ): Promise<void> => {
    const current = viewRef.current
    /* v8 ignore next -- mutate, the only caller, enforces the identical view/pending guard synchronously before delegating. */
    if (current === null || pendingRef.current) return
    const requestedSession = sessionId
    const requestedSessionGeneration = sessionGeneration.current
    const token = ++operationGeneration.current
    const request: DiorNodeControlRemoteRequest = {
      nodeId: card.node.id,
      expectedRevision: current.revision,
    }
    pendingRef.current = true
    setPendingNode(card.node.id)
    setError(null)
    const operation = action === 'start' ? startNode(request) : retryNode(request)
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
        observedRunning = viewRef.current?.nodes.some(node => node.id === card.node.id && node.status === 'running') === true
        if (observedRunning) {
          pendingRef.current = false
          /* v8 ignore next -- token equality was established by the synchronous generation guard above; no await separates them. */
          if (operationGeneration.current === token) setPendingNode(null)
          break
        }
        const winner = await Promise.race([
          settledOperation,
          waitForNodePoll().then(() => null),
        ])
        if (winner !== null) {
          completion = winner
          break
        }
      }
      const settled = completion ?? await settledOperation
      const operationFailure = settled.kind === 'failed'
        ? { code: 'node-operation', message: String(settled.error) }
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
      if (sessionRef.current === requestedSession && operationGeneration.current === token) setPendingNode(null)
    }
  }, [refresh, refreshCandidates, retryNode, sessionId, startNode, t, waitForNodePoll])

  const mutate = useCallback(async (
    action: NodeControlAction,
    card: DiorNodeCard,
    reason?: { readonly code: string; readonly message: string },
  ): Promise<void> => {
    const current = viewRef.current
    if (current === null || pendingRef.current) return
    if (action === 'start' || action === 'retry') {
      await runLongNode(action, card)
      return
    }
    const requestedSession = sessionId
    const expectedRevision = current.revision
    const nodeId = card.node.id
    const token = ++operationGeneration.current
    pendingRef.current = true
    setPendingNode(nodeId)
    setError(null)
    const request: DiorNodeControlRemoteRequest = { nodeId, expectedRevision }
    try {
      let result: DiorControllerRemoteResult<DiorControllerView>
      switch (action) {
        case 'approve': result = await approveNode(request); break
        case 'requestChanges': result = await requestChanges(request); break
        case 'cancel': result = await cancelNode(request); break
        case 'block': {
          /* v8 ignore next -- NodeControls only submits a block with a non-empty reason; the Host rejects an absent one. */
          if (reason === undefined) return
          const blockRequest: DiorBlockNodeRemoteRequest = { ...request, reason }
          result = await blockNode(blockRequest)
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
      if (sessionRef.current === requestedSession && operationGeneration.current === token) setPendingNode(null)
    }
  }, [approveNode, blockNode, cancelNode, refresh, refreshCandidates, requestChanges, runLongNode, sessionId, t])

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

  const createCandidate = useCallback(async (card: DiorNodeCard): Promise<void> => {
    /* v8 ignore next -- the create-candidate button renders only when this identical compound condition holds. */
    if (createMemoryCandidate === undefined || card.node.summary === undefined || card.node.summary.trim() === '') return
    const requestedSession = sessionId
    const token = ++candidateGeneration.current
    setCandidatePending('create')
    try {
      const input: DiorControllerMemoryCandidateInput = {
        content: card.node.summary.trim(),
        file: 'MEMORY.md',
        origin: card.node.kind === 'host_verify' ? 'host_verify' : 'review',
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

  const cards = view === null ? undefined : buildNodeCards(view)
  const lanes = cards === undefined ? undefined : groupNodeCards(cards)
  const titles = useMemo(
    () => new Map((view?.graphSpec.nodes ?? []).map(spec => [spec.id, spec.title])),
    [view],
  )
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
            <p className={css.objective}>{t('run.objectiveValue', { objective: view.objective })}</p>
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
      {view !== null && lanes !== undefined && cards !== undefined && (
        <>
          <section className={css.runMeta} aria-label={t('run.id', { id: view.id })}>
            <span>{t('run.id', { id: view.id })}</span>
            <span>{t('run.revision', { revision: view.revision })}</span>
            <span>{t('run.goal', { id: view.goalRef.id })}</span>
            <span>{t('run.goalStatus', { status: goalStatus(view, t) })}</span>
            <span>{t('run.coreStatus', { status: coreStatus(view.coreStatus, t) })}</span>
            <span>{t('run.workflow', { id: view.graphSpec.workflowDefinitionId })}</span>
            <span>{t('run.selectionReason', { reason: view.graphSpec.selectionReason })}</span>
            <span>{t('run.state', { state: t(RUN_STATE_LABELS[view.runState]) })}</span>
            {view.blockedReason !== undefined && (
              <span>{t('run.blockedReason', { reason: t(BLOCKED_REASON_LABELS[view.blockedReason]) })}</span>
            )}
          </section>
          <DiorGraph cards={cards} t={t} />
          <Board
            lanes={lanes}
            expectedRevision={view.revision}
            pendingNode={pendingNode}
            onAction={(action, card, reason) => { void mutate(action, card, reason) }}
            {...createMemoryCandidate === undefined
              ? {}
              : { onCreateCandidate: (card: DiorNodeCard) => { void createCandidate(card) } }}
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
              nodes={view.nodes}
              titles={titles}
              {...nodeRunsProjection === undefined ? {} : { nodeRuns: nodeRunsProjection.runs }}
              openSession={openSession}
              hasSession={hasSession}
              t={t}
            />
          </details>
          <details className={css.disclosure} open>
            <summary>{t('settings.title')}</summary>
            <NodeProfileSettings
              view={view}
              expectedRevision={view.revision}
              pending={pendingNode !== null || settingsPending}
              onSaveProfile={request => runSettingsMutation(() => updateNodeProfile(request))}
              onSaveVerification={request => runSettingsMutation(() => configureVerification(request))}
              t={t}
            />
          </details>
        </>
      )}
    </main>
  )
}
