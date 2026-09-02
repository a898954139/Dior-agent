/** Strict replay fold and root-scoped projection for controller events. */

import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import { DiorNodeId, parseAttempt, parseGraphSpec } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { GraphSpec, GraphSpecNode } from '@deepseek-ai/dsh-experimental-dior-contracts'
import { DiorControllerError } from './error.ts'
import type {
  DiorBlockedReason,
  DiorControllerChange,
  DiorControllerArtifactRef,
  DiorControllerAttempt,
  DiorControllerAttemptWorktree,
  DiorControllerHandoff,
  DiorControllerNodeSnapshot,
  DiorControllerProjection,
  DiorControllerReceipt,
  DiorControllerSnapshot,
  DiorProviderProfileSnapshot,
  DiorRunState,
  DiorVerificationSpec,
} from './types.ts'

const NODE_STATUSES: readonly DiorControllerNodeSnapshot['status'][] = ['pending', 'running', 'awaiting_approval', 'completed', 'changes_requested', 'blocked', 'failed', 'cancelled']
const VERIFICATION_KINDS: readonly DiorControllerReceipt['kind'][] = ['host_verify', 'security_review', 'test', 'build', 'lint', 'typecheck']
const RUN_STATES: readonly DiorRunState[] = ['running', 'blocked', 'complete']
const BLOCKED_REASONS: readonly DiorBlockedReason[] = ['blocker', 'budget-exhausted', 'question', 'git-failure', 'verification-failure', 'durability-failure']

function record(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${label} is invalid`)
  return value as Record<string, unknown>
}

function text(value: unknown, label: string, max = 256): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || value.length > max) throw new Error(`${label} is invalid`)
  return value
}

function positive(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${label} is invalid`)
  return value as number
}

function profile(value: unknown): DiorProviderProfileSnapshot {
  const item = record(value, ['model', 'provider', 'reasoningEffort'], 'profile')
  const provider = item['provider']
  if (provider !== 'claude-code' && provider !== 'codex' && provider !== 'deepseek') throw new Error('profile.provider is invalid')
  return {
    provider,
    model: text(item['model'], 'profile.model'),
    reasoningEffort: text(item['reasoningEffort'], 'profile.reasoningEffort'),
  }
}

function testCommand(value: unknown): DiorVerificationSpec['tests'] {
  if (value === undefined) return undefined
  const item = record(value, ['command', 'timeoutMs'], 'verification.tests')
  const command = item['command']
  if (!Array.isArray(command) || command.length === 0 || command.length > 64) throw new Error('verification.tests.command is invalid')
  const argv = command.map((argument, index) => text(argument, `verification.tests.command[${index}]`, 4_096))
  /* v8 ignore next -- the length check above guarantees element 0 exists. */
  if (argv[0]?.startsWith('/') !== true) throw new Error('verification.tests.command[0] must be absolute')
  return {
    command: argv,
    ...item['timeoutMs'] === undefined ? {} : { timeoutMs: positive(item['timeoutMs'], 'verification.tests.timeoutMs') },
  }
}

function verification(value: unknown): DiorVerificationSpec {
  const item = record(value, ['artifacts', 'expected', 'tests', 'worktreePath', 'workspacePath'], 'verification')
  const tests = testCommand(item['tests'])
  const expected = record(item['expected'], ['branch', 'head', 'repoIdentity'], 'verification.expected')
  const rawArtifacts = item['artifacts']
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length > 256) throw new Error('verification.artifacts is invalid')
  return {
    ...tests === undefined ? {} : { tests },
    workspacePath: text(item['workspacePath'], 'verification.workspacePath', 4_096),
    worktreePath: text(item['worktreePath'], 'verification.worktreePath', 4_096),
    expected: {
      repoIdentity: text(expected['repoIdentity'], 'verification.repoIdentity', 4_096),
      head: text(expected['head'], 'verification.head', 128),
      branch: expected['branch'] === null ? null : text(expected['branch'], 'verification.branch', 256),
    },
    artifacts: rawArtifacts.map((artifact, index) => {
      const item = record(artifact, ['relativePath', 'sha256', 'size'], `verification.artifacts[${index}]`)
      return { relativePath: text(item['relativePath'], 'artifact.relativePath', 1_024), size: positive(item['size'], 'artifact.size'), sha256: text(item['sha256'], 'artifact.sha256', 256) }
    }),
  }
}

/**
 * Decode one durable attempt: the contracts' append-only {@link Attempt} record
 * plus the run ids and artifacts that attempt produced.
 */
function attempt(value: unknown, index: number): DiorControllerAttempt {
  const item = record(value, ['decision', 'decisionSource', 'failureKind', 'id', 'leaderRunId', 'nodeId', 'nodeRunId', 'ordinal', 'outputArtifacts', 'rejectionFeedback', 'status', 'summary', 'supersedes', 'workflowRunId', 'worktree'], `attempt[${index}]`)
  const base = parseAttempt({
    id: item['id'],
    nodeId: item['nodeId'],
    ordinal: item['ordinal'],
    supersedes: item['supersedes'] ?? null,
    status: item['status'],
    rejectionFeedback: item['rejectionFeedback'] ?? null,
  })
  const decision = item['decision']
  if (decision !== undefined && decision !== 'pass' && decision !== 'changes_requested' && decision !== 'blocked') throw new Error(`attempt[${index}].decision is invalid`)
  const decisionSource = item['decisionSource']
  if (decisionSource !== undefined && decisionSource !== 'result' && decisionSource !== 'summary') throw new Error(`attempt[${index}].decisionSource is invalid`)
  if (decisionSource !== undefined && decision === undefined) throw new Error(`attempt[${index}].decisionSource requires a decision`)
  const failureKind = item['failureKind']
  if (failureKind !== undefined && failureKind !== 'provider' && failureKind !== 'durability') throw new Error(`attempt[${index}].failureKind is invalid`)
  if (failureKind !== undefined && base.status !== 'failed') throw new Error(`attempt[${index}].failureKind requires status failed`)
  const optionalText = (key: string, max = 256): string | undefined => item[key] === undefined ? undefined : text(item[key], `attempt[${index}].${key}`, max)
  const nodeRunId = optionalText('nodeRunId')
  const leaderRunId = optionalText('leaderRunId')
  const workflowRunId = optionalText('workflowRunId')
  const summary = optionalText('summary', 4_096)
  const outputArtifacts = artifactRefs(item['outputArtifacts'], `attempt[${index}].outputArtifacts`)
  const worktree = attemptWorktree(item['worktree'], index)
  return {
    ...base,
    ...nodeRunId === undefined ? {} : { nodeRunId },
    ...leaderRunId === undefined ? {} : { leaderRunId },
    ...workflowRunId === undefined ? {} : { workflowRunId },
    ...decision === undefined ? {} : { decision },
    ...decisionSource === undefined ? {} : { decisionSource },
    ...failureKind === undefined ? {} : { failureKind },
    ...summary === undefined ? {} : { summary },
    ...outputArtifacts === undefined ? {} : { outputArtifacts },
    ...worktree === undefined ? {} : { worktree },
  }
}

/** Decode the isolated worktree recorded on one mutating node's attempt (AC-011). */
function attemptWorktree(value: unknown, index: number): DiorControllerAttemptWorktree | undefined {
  if (value === undefined) return undefined
  const item = record(value, ['branch', 'path'], `attempt[${index}].worktree`)
  return {
    path: text(item['path'], `attempt[${index}].worktree.path`, 4_096),
    branch: text(item['branch'], `attempt[${index}].worktree.branch`, 256),
  }
}

function node(value: unknown, spec: GraphSpecNode): DiorControllerNodeSnapshot {
  const item = record(value, ['attempts', 'currentAttemptId', 'decision', 'handoff', 'id', 'kind', 'memoryEventSeq', 'outputArtifacts', 'profile', 'status', 'summary', 'taskId'], 'node')
  const id = text(item['id'], 'node.id', 128)
  if (id !== spec.id) throw new Error('node.id does not match its GraphSpec node')
  if (item['kind'] !== spec.kind) throw new Error('node.kind does not match its GraphSpec node')
  const status = item['status']
  if (!(NODE_STATUSES as readonly unknown[]).includes(status)) throw new Error('node.status is invalid')
  const decision = item['decision']
  if (decision !== undefined && decision !== 'pass' && decision !== 'changes_requested' && decision !== 'blocked') throw new Error('node.decision is invalid')
  const rawAttempts = item['attempts']
  if (!Array.isArray(rawAttempts) || rawAttempts.length > 128) throw new Error('node.attempts is invalid')
  const attempts = rawAttempts.map((raw, index) => attempt(raw, index))
  assertAttemptChain(attempts, DiorNodeId(id))
  const summary = item['summary'] === undefined ? undefined : text(item['summary'], 'node.summary', 4_096)
  const outputArtifacts = artifactRefs(item['outputArtifacts'], 'node.outputArtifacts')
  const handoff = item['handoff'] === undefined ? undefined : parseHandoff(item['handoff'])
  return {
    id: DiorNodeId(id),
    kind: spec.kind,
    taskId: TeamTaskId(text(item['taskId'], 'node.taskId')),
    profile: profile(item['profile']),
    status: status as DiorControllerNodeSnapshot['status'],
    attempts,
    ...item['currentAttemptId'] === undefined ? {} : { currentAttemptId: text(item['currentAttemptId'], 'node.currentAttemptId') as NonNullable<DiorControllerNodeSnapshot['currentAttemptId']> },
    ...item['memoryEventSeq'] === undefined ? {} : { memoryEventSeq: positive(item['memoryEventSeq'], 'node.memoryEventSeq') },
    ...decision === undefined ? {} : { decision },
    ...summary === undefined ? {} : { summary },
    ...outputArtifacts === undefined ? {} : { outputArtifacts },
    ...handoff === undefined ? {} : { handoff },
  }
}

/**
 * Enforce the append-only attempt chain: ordinals ascend from 1 without gaps,
 * every attempt belongs to its node, and each attempt after the first
 * supersedes exactly its immediate predecessor.
 */
function assertAttemptChain(attempts: readonly DiorControllerAttempt[], nodeId: DiorNodeId): void {
  for (const [index, item] of attempts.entries()) {
    if (item.nodeId !== nodeId) throw new Error('node.attempts carries an attempt from another node')
    if (item.ordinal !== index + 1) throw new Error('node.attempts ordinals must ascend from one without gaps')
    const predecessor = attempts[index - 1]
    if (predecessor === undefined) continue
    if (item.supersedes !== predecessor.id) throw new Error('node.attempts must supersede their immediate predecessor')
  }
  if (new Set(attempts.map(item => item.id)).size !== attempts.length) throw new Error('node.attempts ids must be unique')
}

function artifactRefs(value: unknown, label: string): readonly DiorControllerArtifactRef[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 256) throw new Error(`${label} is invalid`)
  return value.map((raw, index) => {
    const item = record(raw, ['digest', 'id', 'size'], `${label}[${index}]`)
    return {
      id: text(item['id'], `${label}[${index}].id`),
      digest: text(item['digest'], `${label}[${index}].digest`),
      size: positive(item['size'], `${label}[${index}].size`),
    }
  })
}

function parseHandoff(value: unknown): DiorControllerHandoff {
  const item = record(value, ['artifacts', 'leaderRunId', 'nodeRunId', 'sourceNodeId', 'summary', 'workflowRunId'], 'node.handoff')
  if (!Array.isArray(item['artifacts'])) throw new Error('node.handoff.artifacts is invalid')
  const nodeRunId = item['nodeRunId'] === undefined ? undefined : text(item['nodeRunId'], 'node.handoff.nodeRunId')
  const leaderRunId = item['leaderRunId'] === undefined ? undefined : text(item['leaderRunId'], 'node.handoff.leaderRunId')
  const workflowRunId = item['workflowRunId'] === undefined ? undefined : text(item['workflowRunId'], 'node.handoff.workflowRunId')
  return {
    sourceNodeId: DiorNodeId(text(item['sourceNodeId'], 'node.handoff.sourceNodeId', 128)),
    summary: text(item['summary'], 'node.handoff.summary', 4_096),
    /* v8 ignore next -- the array check above guarantees artifactRefs never returns undefined here. */
    artifacts: artifactRefs(item['artifacts'], 'node.handoff.artifacts') ?? [],
    ...nodeRunId === undefined ? {} : { nodeRunId },
    ...leaderRunId === undefined ? {} : { leaderRunId },
    ...workflowRunId === undefined ? {} : { workflowRunId },
  }
}

/**
 * Decode the bounded per-kind receipt list. At most one receipt per
 * {@link VerificationKind} may be present, so a reader never has to choose
 * between two verdicts for the same gate.
 */
function receipts(value: unknown, attemptIds: ReadonlySet<string>): readonly DiorControllerReceipt[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > VERIFICATION_KINDS.length) throw new Error('controller.receipts is invalid')
  const decoded = value.map((raw, index) => {
    const item = record(raw, ['failureCodes', 'kind', 'passed', 'producingAttemptId'], `controller.receipts[${index}]`)
    const kind = item['kind']
    if (!(VERIFICATION_KINDS as readonly unknown[]).includes(kind)) throw new Error(`controller.receipts[${index}].kind is invalid`)
    const producingAttemptId = text(item['producingAttemptId'], `controller.receipts[${index}].producingAttemptId`)
    if (!attemptIds.has(producingAttemptId)) throw new Error(`controller.receipts[${index}].producingAttemptId names no attempt of this run`)
    const codes = item['failureCodes']
    if (!Array.isArray(codes) || codes.length > 64) throw new Error(`controller.receipts[${index}].failureCodes is invalid`)
    return {
      kind: kind as DiorControllerReceipt['kind'],
      passed: item['passed'] === true,
      producingAttemptId: producingAttemptId as DiorControllerReceipt['producingAttemptId'],
      failureCodes: codes.map((code, codeIndex) => text(code, `controller.receipts[${index}].failureCodes[${codeIndex}]`, 64)),
    }
  })
  if (new Set(decoded.map(item => item.kind)).size !== decoded.length) throw new Error('controller.receipts carries two receipts for one kind')
  return decoded
}

function graphSpec(value: unknown): GraphSpec {
  try {
    return parseGraphSpec(value)
  } catch (error: unknown) {
    // parseGraphSpec rejects only with DiorContractError, an Error subclass.
    throw new Error(`controller.graphSpec is invalid: ${(error as Error).message}`)
  }
}

function snapshot(value: unknown): DiorControllerSnapshot {
  const item = record(value, ['blockedReason', 'goalCompleted', 'goalRef', 'graphSpec', 'hostEvidence', 'id', 'nodes', 'pendingIntent', 'receipts', 'revision', 'rootSessionId', 'runState', 'verification'], 'controller')
  const spec = graphSpec(item['graphSpec'])
  const rawNodes = item['nodes']
  if (!Array.isArray(rawNodes) || rawNodes.length !== spec.nodes.length) throw new Error('controller.nodes is invalid')
  const nodes = rawNodes.map((raw, index) => {
    const specNode = spec.nodes[index]
    /* v8 ignore next -- the length check above pairs every entry with its GraphSpec node. */
    if (specNode === undefined) throw new Error('controller.nodes is invalid')
    return node(raw, specNode)
  })
  if (new Set(nodes.map(item => item.taskId)).size !== nodes.length) throw new Error('controller task ids must be unique')
  assertHandoffsMatchProducers(nodes, spec)
  const decodedReceipts = receipts(item['receipts'], new Set(nodes.flatMap(node => node.attempts.map(attempt => String(attempt.id)))))

  const runState = item['runState']
  if (!(RUN_STATES as readonly unknown[]).includes(runState)) throw new Error('controller.runState is invalid')
  const blockedReason = item['blockedReason']
  if (blockedReason !== undefined && !(BLOCKED_REASONS as readonly unknown[]).includes(blockedReason)) throw new Error('controller.blockedReason is invalid')
  if ((runState === 'blocked') !== (blockedReason !== undefined)) {
    throw new Error('controller.blockedReason is required exactly when runState is blocked')
  }

  const goal = record(item['goalRef'], ['id', 'initialRevision'], 'controller.goalRef')
  const evidence = item['hostEvidence']
  let hostEvidence: DiorControllerSnapshot['hostEvidence']
  if (evidence !== undefined) {
    const item = record(evidence, ['artifactPassed', 'failureCodes', 'hostPassed', 'nodeId', 'worktreePassed'], 'controller.hostEvidence')
    if (!Array.isArray(item['failureCodes']) || item['failureCodes'].length > 64) throw new Error('controller.hostEvidence.failureCodes is invalid')
    const nodeId = DiorNodeId(text(item['nodeId'], 'controller.hostEvidence.nodeId', 128))
    if (!nodes.some(candidate => candidate.id === nodeId && candidate.kind === 'host_verify')) {
      throw new Error('controller.hostEvidence.nodeId must name a host_verify node')
    }
    hostEvidence = {
      nodeId,
      worktreePassed: item['worktreePassed'] === true,
      artifactPassed: item['artifactPassed'] === true,
      hostPassed: item['hostPassed'] === true,
      failureCodes: item['failureCodes'].map((code, index) => text(code, `failureCodes[${index}]`, 64)),
    }
  }
  const rawIntent = item['pendingIntent']
  let pendingIntent: DiorControllerSnapshot['pendingIntent']
  if (rawIntent !== undefined) {
    const intent = record(rawIntent, ['expectedRevision', 'goalRevision', 'nodeId', 'operation', 'taskId'], 'controller.pendingIntent')
    const operation = intent['operation']
    if (!['claim', 'release', 'complete', 'reopen', 'goal-block', 'goal-pause', 'goal-resume', 'goal-complete'].includes(operation as string)) throw new Error('controller.pendingIntent.operation is invalid')
    const rawNodeId = intent['nodeId']
    if (rawNodeId !== undefined && !nodes.some(candidate => candidate.id === rawNodeId)) throw new Error('controller.pendingIntent.nodeId is invalid')
    const needsTask = operation === 'claim' || operation === 'release' || operation === 'complete' || operation === 'reopen'
    const needsGoal = operation === 'goal-block' || operation === 'goal-pause' || operation === 'goal-resume' || operation === 'goal-complete'
    if (needsTask && (rawNodeId === undefined || intent['taskId'] === undefined || intent['expectedRevision'] === undefined)) throw new Error('controller.pendingIntent.task fields are invalid')
    if (needsGoal && (intent['goalRevision'] === undefined || rawNodeId !== undefined || intent['taskId'] !== undefined)) throw new Error('controller.pendingIntent.goal fields are invalid')
    pendingIntent = {
      operation: operation as NonNullable<DiorControllerSnapshot['pendingIntent']>['operation'],
      ...rawNodeId === undefined ? {} : { nodeId: DiorNodeId(rawNodeId as string) },
      ...intent['taskId'] === undefined ? {} : { taskId: TeamTaskId(text(intent['taskId'], 'pendingIntent.taskId')) },
      ...intent['expectedRevision'] === undefined ? {} : { expectedRevision: positive(intent['expectedRevision'], 'pendingIntent.expectedRevision') },
      ...intent['goalRevision'] === undefined ? {} : { goalRevision: positive(intent['goalRevision'], 'pendingIntent.goalRevision') },
    }
  }
  return {
    id: text(item['id'], 'controller.id'),
    revision: positive(item['revision'], 'controller.revision'),
    rootSessionId: SessionId(text(item['rootSessionId'], 'controller.rootSessionId')),
    goalRef: { id: goal['id'] as DiorControllerSnapshot['goalRef']['id'], initialRevision: positive(goal['initialRevision'], 'goalRef.initialRevision') },
    graphSpec: spec,
    nodes,
    runState: runState as DiorRunState,
    ...blockedReason === undefined ? {} : { blockedReason: blockedReason as DiorBlockedReason },
    ...item['verification'] === undefined ? {} : { verification: verification(item['verification']) },
    ...hostEvidence === undefined ? {} : { hostEvidence },
    ...decodedReceipts === undefined ? {} : { receipts: decodedReceipts },
    ...pendingIntent === undefined ? {} : { pendingIntent },
    goalCompleted: item['goalCompleted'] === true,
  }
}

/**
 * A handoff must quote a real dependency of the consuming node and reproduce
 * that producer's recorded summary, run ids, and artifacts exactly.
 */
function assertHandoffsMatchProducers(nodes: readonly DiorControllerNodeSnapshot[], spec: GraphSpec): void {
  const byId = new Map(nodes.map(item => [item.id, item] as const))
  const specById = new Map(spec.nodes.map(item => [item.id, item] as const))
  for (const item of nodes) {
    const handoff = item.handoff
    if (handoff === undefined) continue
    if (specById.get(item.id)?.dependsOn.includes(handoff.sourceNodeId) !== true) {
      throw new Error('node.handoff.sourceNodeId is not a dependency of the node')
    }
    const producer = byId.get(handoff.sourceNodeId)
    /* v8 ignore next -- the dependsOn check above only accepts an id present in the validated GraphSpec node set. */
    if (producer === undefined) throw new Error('node.handoff.sourceNodeId is unknown')
    if (handoff.summary !== (producer.summary ?? 'No predecessor summary was recorded')
      || handoff.nodeRunId !== latestAttemptField(producer, 'nodeRunId')
      || handoff.leaderRunId !== latestAttemptField(producer, 'leaderRunId')
      || handoff.workflowRunId !== latestAttemptField(producer, 'workflowRunId')
      || JSON.stringify(handoff.artifacts) !== JSON.stringify(producer.outputArtifacts ?? [])) {
      throw new Error('node.handoff does not match its producer')
    }
  }
}

/** Read one run-id field from a node's latest attempt. */
function latestAttemptField(node: DiorControllerNodeSnapshot, key: 'nodeRunId' | 'leaderRunId' | 'workflowRunId'): string | undefined {
  return node.attempts.at(-1)?.[key]
}

/** Strict state with the root identity outside the mutable run value. */
export interface DiorControllerFoldState {
  readonly rootSessionId: SessionId
  run: DiorControllerSnapshot | undefined
}

/**
 * Construct an empty controller fold scoped to one root Session.
 * @param rootSessionId - root Session whose controller events are accepted.
 * @returns mutable fold accumulator for replay.
 */
export function emptyDiorControllerFoldState(rootSessionId: SessionId): DiorControllerFoldState {
  return { rootSessionId, run: undefined }
}

/**
 * Narrow a Session event to the controller event family.
 * @param event - arbitrary persisted Session event.
 * @returns true when the event is a Dior controller control event.
 */
export function isDiorControllerEvent(event: SessionEvent): event is SessionEvent<'dior/control'> {
  return event.type === 'dior/control'
}

/**
 * Decode one persisted controller payload with strict snapshot validation.
 * @param value - untrusted persisted event payload.
 * @returns validated controller change.
 */
export function decodeDiorControllerChange(value: unknown): DiorControllerChange {
  try {
    const item = record(value, ['run', 'version'], 'controller change')
    if (item['version'] !== 1) throw new Error('version')
    return { version: 1, run: snapshot(item['run']) }
  } catch (error: unknown) {
    throw new DiorControllerError('Dior controller event is invalid', 'DIOR_CONTROLLER_INVALID_EVENT', { cause: error })
  }
}

function sameRefs(left: DiorControllerSnapshot, right: DiorControllerSnapshot): boolean {
  return left.id === right.id && left.rootSessionId === right.rootSessionId
    && left.goalRef.id === right.goalRef.id
    && left.goalRef.initialRevision === right.goalRef.initialRevision
    && JSON.stringify(left.graphSpec) === JSON.stringify(right.graphSpec)
    && left.nodes.every((node, index) => {
      const counterpart = right.nodes[index]
      return counterpart !== undefined && node.id === counterpart.id && node.taskId === counterpart.taskId
    })
}

/**
 * A superseded attempt is immutable: a later snapshot may append attempts and
 * settle the last one, but may never shorten the chain or rewrite an entry that
 * a successor already supersedes (AC-010).
 */
function assertAttemptsAppendOnly(before: DiorControllerNodeSnapshot, after: DiorControllerNodeSnapshot): void {
  if (after.attempts.length < before.attempts.length) {
    throw new DiorControllerError('Dior controller attempts cannot be removed', 'DIOR_CONTROLLER_INVALID_EVENT')
  }
  for (const [index, prior] of before.attempts.entries()) {
    const next = after.attempts[index]
    /* v8 ignore next -- the length check above guarantees every prior index is present. */
    if (next === undefined) throw new DiorControllerError('Dior controller attempts cannot be removed', 'DIOR_CONTROLLER_INVALID_EVENT')
    const superseded = index < before.attempts.length - 1
    if (superseded && JSON.stringify(prior) !== JSON.stringify(next)) {
      throw new DiorControllerError('a superseded Dior attempt cannot change', 'DIOR_CONTROLLER_INVALID_EVENT')
    }
    if (prior.id !== next.id || prior.ordinal !== next.ordinal || prior.supersedes !== next.supersedes) {
      throw new DiorControllerError('Dior attempt identity cannot change', 'DIOR_CONTROLLER_INVALID_EVENT')
    }
  }
}

function applyProgression(previous: DiorControllerSnapshot, next: DiorControllerSnapshot): void {
  if (!sameRefs(previous, next)) throw new DiorControllerError('Dior controller references changed', 'DIOR_CONTROLLER_INVALID_EVENT')
  if (next.revision !== previous.revision + 1) throw new DiorControllerError('Dior controller revision is stale', 'DIOR_CONTROLLER_STALE_REVISION')
  if (previous.goalCompleted && !next.goalCompleted) throw new DiorControllerError('completed Goal cannot reopen in controller state', 'DIOR_CONTROLLER_INVALID_EVENT')
  if (previous.runState === 'complete' && next.runState !== 'complete') throw new DiorControllerError('a complete Dior run cannot reopen', 'DIOR_CONTROLLER_INVALID_EVENT')
  for (const [index, before] of previous.nodes.entries()) {
    const after = next.nodes[index]
    /* v8 ignore next -- sameRefs() already pairs both node arrays index for index. */
    if (after === undefined) throw new DiorControllerError('Dior controller node is missing', 'DIOR_CONTROLLER_INVALID_EVENT')
    if (!nodeTransitionAllowed(before.status, after.status)) throw new DiorControllerError('Dior controller node transition is invalid', 'DIOR_CONTROLLER_INVALID_EVENT')
    assertAttemptsAppendOnly(before, after)
    if (JSON.stringify(before.profile) !== JSON.stringify(after.profile)
      && (before.status !== 'pending' || after.status !== 'pending')) {
      throw new DiorControllerError('node profile cannot change after activation', 'DIOR_CONTROLLER_CONFLICT')
    }
  }
  if (JSON.stringify({ ...previous, revision: 0 }) === JSON.stringify({ ...next, revision: 0 })) {
    throw new DiorControllerError('Dior controller event does not advance state', 'DIOR_CONTROLLER_INVALID_EVENT')
  }
}

function nodeTransitionAllowed(before: DiorControllerNodeSnapshot['status'], after: DiorControllerNodeSnapshot['status']): boolean {
  if (before === after) return true
  if (before === 'pending') return after === 'running' || after === 'blocked' || after === 'cancelled'
  if (before === 'running') return after === 'awaiting_approval' || after === 'completed' || after === 'changes_requested' || after === 'blocked' || after === 'failed' || after === 'cancelled' || after === 'pending'
  if (before === 'awaiting_approval') return after === 'completed' || after === 'pending' || after === 'changes_requested'
  if (before === 'completed') return after === 'pending'
  /* v8 ignore next -- the status union is closed: after excluding the five prior branches, `before` is always one of these four. */
  if (before === 'changes_requested' || before === 'blocked' || before === 'failed' || before === 'cancelled') return after === 'running' || after === 'pending' // oxlint-disable-line typescript/no-unnecessary-condition -- replay input is validated separately.
  /* v8 ignore next -- the status union is closed and strict decoding rejects unknown values. */
  return false
}

/**
 * Apply one controller event to a replay accumulator.
 * @param state - mutable fold accumulator.
 * @param event - arbitrary persisted Session event.
 */
export function applyDiorControllerEvent(state: DiorControllerFoldState, event: SessionEvent): void {
  if (!isDiorControllerEvent(event)) return
  const change = decodeDiorControllerChange(event.data)
  if (change.run.rootSessionId !== state.rootSessionId) return
  if (state.run === undefined) {
    if (change.run.revision !== 1) throw new DiorControllerError('controller stream must begin at revision one', 'DIOR_CONTROLLER_INVALID_EVENT')
    state.run = structuredClone(change.run)
    return
  }
  applyProgression(state.run, change.run)
  state.run = structuredClone(change.run)
}

/**
 * Fold controller events for one root Session.
 * @param rootSessionId - root Session whose events are accepted.
 * @param events - ordered Session events to replay.
 * @returns latest controller snapshot, or undefined before creation.
 */
export function foldDiorController(rootSessionId: SessionId, events: readonly SessionEvent[]): DiorControllerSnapshot | undefined {
  const state = emptyDiorControllerFoldState(rootSessionId)
  for (const event of events) applyDiorControllerEvent(state, event)
  return state.run === undefined ? undefined : structuredClone(state.run)
}

/** Narrow an untrusted value to a plain, non-array object before any property read. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Bound and trim one structurally-read text field, or leave the prior
 * projection value untouched when the field is absent (latest-wins on
 * presence, not overwritten by every unrelated event on the same root).
 * @param value - untrusted field pulled from a foreign package's event data.
 * @param previous - the projection's current value for this field.
 * @param maxLength - the controller's own `maxSummaryLength` bound.
 * @returns the bounded new value, or `previous` when the field was absent.
 */
function boundedOrPrevious(value: unknown, previous: string | null, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length === 0) return previous
  return value.slice(0, maxLength)
}

/**
 * Read the root's own objective from a `dior/run` event, structurally: the
 * dior-agent package that owns this event is not a dependency of this one
 * (same rule `readGitFact` below follows for the git gateway). Every read
 * validates its own container before the next property access, so no shape
 * of `event.data` — `null`, a primitive, an array, a record missing `run` —
 * can throw; an untrusted or malformed value simply fails to match and
 * `previous` carries forward.
 * @param event - arbitrary persisted Session event.
 * @param rootSessionId - projection's root; a foreign root is ignored.
 * @param previous - the projection's current objective.
 * @param maxLength - the controller's own `maxSummaryLength` bound.
 * @returns the bounded objective, or `previous` when the event does not apply.
 */
function readObjective(
  event: SessionEvent,
  rootSessionId: SessionId,
  previous: string | null,
  maxLength: number,
): string | null {
  // Read structurally: dior-agent (the package that owns `dior/run`) is not a
  // dependency of this one, so its event type is invisible to SessionEventMap
  // here, exactly like `dior/git` below.
  const foreign = event as unknown as { type: unknown; data: unknown }
  if (foreign.type !== 'dior/run' || !isPlainRecord(foreign.data)) return previous
  const run = foreign.data['run']
  if (!isPlainRecord(run) || run['rootSessionId'] !== rootSessionId) return previous
  return boundedOrPrevious(run['objective'], previous, maxLength)
}

/** Structurally-read `dior/git` outcome fact folded into the projection. */
interface GitFact {
  readonly pullRequestUrl: string | null
  readonly commit: string | null
}

/**
 * Read one `dior/git` event's outcome facts, structurally (mirrors `view()`'s
 * `gitEvidence()` join rules: only an `outcome` record that reports `ok`
 * counts, and a pull-request URL is revalidated for an `https://` scheme
 * before the client ever renders it as a link `href`). Every read validates
 * its own container first, the same defensive shape {@link readObjective}
 * uses, so a malformed `event.data` cannot throw.
 * @param event - arbitrary persisted Session event.
 * @param previous - the projection's current git facts.
 * @param maxLength - the controller's own `maxSummaryLength` bound.
 * @returns the bounded git facts, or `previous` when the event does not apply.
 */
function readGitFact(event: SessionEvent, previous: GitFact, maxLength: number): GitFact {
  // Read structurally: the git gateway is not a dependency of this package
  // (same rule `readObjective` above follows for dior-agent).
  const foreign = event as unknown as { type: unknown; data: unknown }
  if (foreign.type !== 'dior/git' || !isPlainRecord(foreign.data)) return previous
  const data = foreign.data
  if (data['phase'] !== 'outcome' || data['ok'] !== true) return previous
  const commit = boundedOrPrevious(data['commit'], previous.commit, maxLength)
  const url = typeof data['url'] === 'string' && data['url'].startsWith('https://')
    ? boundedOrPrevious(data['url'], previous.pullRequestUrl, maxLength)
    : previous.pullRequestUrl
  return { commit, pullRequestUrl: url }
}

/**
 * Apply one controller, run, or git event to a browser-safe projection.
 * `dior/control` progresses the controller snapshot under its own strict
 * replay rules; `dior/run` and `dior/git` are read structurally (see
 * {@link readObjective} and {@link readGitFact}) and can never invalidate the
 * projection — an unrelated or malformed foreign event leaves the affected
 * field untouched rather than discarding the whole state.
 * @param state - prior browser projection.
 * @param event - arbitrary persisted Session event.
 * @param maxTextLength - bound applied to `objective`, `pullRequestUrl`, and `commit`.
 * @returns updated projection, or original state for invalid or foreign `dior/control` events.
 */
export function applyDiorControllerProjection(
  state: DiorControllerProjection,
  event: SessionEvent,
  maxTextLength: number,
): DiorControllerProjection {
  if (!isDiorControllerEvent(event)) {
    // readObjective/readGitFact validate every container before each property
    // read and cannot throw on a well-formed SessionEvent, but this still
    // matches the sibling dior/control branch's own contract: any error here
    // returns `previous` rather than surface — never let a malformed foreign
    // event break projection restore for the whole session.
    try {
      const objective = readObjective(event, state.rootSessionId, state.objective, maxTextLength)
      const git = readGitFact(event, { pullRequestUrl: state.pullRequestUrl, commit: state.commit }, maxTextLength)
      if (objective === state.objective && git.pullRequestUrl === state.pullRequestUrl && git.commit === state.commit) return state
      return { ...state, objective, pullRequestUrl: git.pullRequestUrl, commit: git.commit }
    } catch {
      /* v8 ignore next -- defensive: readObjective/readGitFact validate every
       * container before each property read and cannot throw; kept so a future
       * edit to either cannot silently drop this branch's own never-surface
       * contract, matching the sibling dior/control branch's identical shape. */
      return state
    }
  }
  try {
    const folded = emptyDiorControllerFoldState(state.rootSessionId)
    if (state.run !== null) folded.run = structuredClone(state.run)
    applyDiorControllerEvent(folded, event)
    return {
      rootSessionId: state.rootSessionId,
      run: folded.run === undefined ? null : structuredClone(folded.run),
      objective: state.objective,
      pullRequestUrl: state.pullRequestUrl,
      commit: state.commit,
    }
  } catch {
    return state
  }
}
