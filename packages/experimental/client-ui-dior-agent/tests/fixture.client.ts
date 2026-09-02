/** Shared graph/controller fixtures for the Dior-agent Client tests. */

import { vi } from 'vitest'
import type { GraphSpec, GraphSpecNode } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorKanbanProps } from '../src/client/DiorKanban.tsx'
import type {
  DiorControllerAttempt,
  DiorControllerMemoryCandidate,
  DiorControllerNodeSnapshot,
  DiorControllerView,
} from '../src/client/controller-contract.ts'
import { zh } from '../src/client/locales.ts'

/** Translate through the Chinese source dictionary, substituting placeholders. */
export const t: DiorKanbanProps['t'] = (key, values) => {
  let text: string = zh[key as keyof typeof zh] ?? key
  for (const [name, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

/** Build one GraphSpec node with linear-chain defaults. */
export function specNode(value: Partial<GraphSpecNode> & Pick<GraphSpecNode, 'id'>): GraphSpecNode {
  return {
    kind: 'plan',
    dependsOn: [],
    profileId: 'default',
    mutating: false,
    conditional: false,
    title: `Node ${value.id}`,
    instructions: 'do the work',
    ...value,
  }
}

/** Build one controller node snapshot bound to the task id `task-<id>`. */
export function node(value: Partial<DiorControllerNodeSnapshot> & Pick<DiorControllerNodeSnapshot, 'id'>): DiorControllerNodeSnapshot {
  return {
    kind: 'plan',
    taskId: `task-${value.id}` as DiorControllerNodeSnapshot['taskId'],
    profile: { provider: 'claude-code', model: 'model', reasoningEffort: 'high' },
    status: 'pending',
    attempts: [],
    ...value,
  }
}

/**
 * Build one projected learning candidate.
 *
 * `id` is branded by the memory package, which exports its brand constructor
 * only from the Host entry; a browser test brands the literal directly rather
 * than pulling a Host module into the Client program.
 * @param value - fields overriding the pending-review defaults.
 * @returns one candidate snapshot as the controller projects it.
 */
export function candidate(
  value: Omit<Partial<DiorControllerMemoryCandidate>, 'id'> & { readonly id?: string } = {},
): DiorControllerMemoryCandidate {
  const { id = 'candidate-1', ...rest } = value
  return {
    id: id as DiorControllerMemoryCandidate['id'],
    revision: 2,
    file: 'MEMORY.md',
    content: 'prefer the graph view',
    contentSha256: 'a'.repeat(64),
    origin: 'review',
    category: 'project',
    status: 'pending',
    ...rest,
  }
}

/** Build one attempt record; ordinal 1 supersedes nothing. */
export function attempt(value: Partial<DiorControllerAttempt> & Pick<DiorControllerAttempt, 'id' | 'nodeId'>): DiorControllerAttempt {
  return {
    ordinal: 1,
    supersedes: null,
    status: 'completed',
    rejectionFeedback: null,
    ...value,
  }
}

/** Assemble a controller view over the given graph and node set. */
export function view(
  nodes: readonly DiorControllerNodeSnapshot[],
  specNodes: readonly GraphSpecNode[],
  overrides: Partial<DiorControllerView> = {},
): DiorControllerView {
  const graphSpec: GraphSpec = {
    version: 1,
    workflowDefinitionId: 'bug-fix',
    selectionReason: 'defect keywords matched',
    profiles: { default: { provider: 'claude-code', model: 'model', reasoningEffort: 'high' } },
    nodes: specNodes,
  }
  return {
    id: 'run-1',
    revision: 4,
    rootSessionId: 'session-1' as DiorControllerView['rootSessionId'],
    objective: 'Ship feature',
    goalRef: { id: 'goal-1' as DiorControllerView['goalRef']['id'], initialRevision: 1 },
    graphSpec,
    nodes,
    runState: 'running',
    gitEvidence: { worktree: null, commit: null, push: null, pullRequest: null },
    goalCompleted: false,
    coreStatus: 'ready',
    taskCurrent: nodes.map((entry, index) => ({
      id: entry.taskId,
      revision: index + 1,
      status: entry.status === 'completed' ? 'completed' as const : 'pending' as const,
      ready: entry.status === 'pending',
    })),
    ...overrides,
  }
}

/** A linear plan → execute → review chain. */
export function linearView(overrides: Partial<DiorControllerView> = {}): DiorControllerView {
  return view(
    [
      node({ id: 'plan' as never, kind: 'plan', status: 'completed' }),
      node({ id: 'execute' as never, kind: 'execute', status: 'pending' }),
      node({ id: 'review' as never, kind: 'review', status: 'pending' }),
    ],
    [
      specNode({ id: 'plan' as never, kind: 'plan', title: 'Plan the fix' }),
      specNode({ id: 'execute' as never, kind: 'execute', mutating: true, dependsOn: ['plan'] as never, title: 'Apply the fix' }),
      specNode({ id: 'review' as never, kind: 'review', dependsOn: ['execute'] as never, title: 'Review the fix' }),
    ],
    overrides,
  )
}

/**
 * A diamond graph: `plan` fans out to two parallel branches that `review`
 * joins, so lane membership and DAG columns exercise real parallelism.
 */
export function diamondView(overrides: Partial<DiorControllerView> = {}): DiorControllerView {
  return view(
    [
      node({ id: 'plan' as never, kind: 'plan', status: 'completed' }),
      node({ id: 'left' as never, kind: 'execute', status: 'running' }),
      node({ id: 'right' as never, kind: 'research', status: 'pending' }),
      node({ id: 'review' as never, kind: 'review', status: 'pending' }),
    ],
    [
      specNode({ id: 'plan' as never, kind: 'plan', title: 'Plan' }),
      specNode({ id: 'left' as never, kind: 'execute', mutating: true, dependsOn: ['plan'] as never, title: 'Left branch' }),
      specNode({ id: 'right' as never, kind: 'research', dependsOn: ['plan'] as never, title: 'Right branch' }),
      specNode({ id: 'review' as never, kind: 'review', dependsOn: ['left', 'right'] as never, title: 'Join review' }),
    ],
    overrides,
  )
}

/** Build complete board props around one view, with call-recording controls. */
export function props(value: DiorControllerView, overrides: Partial<DiorKanbanProps> = {}): DiorKanbanProps {
  const ok = async (): Promise<{ readonly ok: true; readonly value: DiorControllerView }> => ({ ok: true as const, value })
  return {
    sessionId: value.rootSessionId,
    useSession: (() => ({ blank: false })) as never,
    useSessions: ((selector?: (state: unknown) => unknown) => selector?.({
      ids: [], byId: {}, current: value.rootSessionId,
    }) ?? { ids: [], byId: {}, current: value.rootSessionId }) as never,
    useProjection: (() => undefined) as never,
    load: vi.fn(async () => ({ ok: true as const, value })),
    updateNodeProfile: vi.fn(ok),
    configureVerification: vi.fn(ok),
    startNode: vi.fn(ok),
    retryNode: vi.fn(ok),
    approveNode: vi.fn(ok),
    requestChanges: vi.fn(ok),
    blockNode: vi.fn(ok),
    cancelNode: vi.fn(ok),
    openSession: vi.fn(),
    t,
    viewRequest: null,
    openView: vi.fn(),
    completeViewRequest: vi.fn(),
    renderSlot: vi.fn(() => null),
    SessionProvider: (({ children }: { readonly children: unknown }) => children) as never,
    ...overrides,
  } as unknown as DiorKanbanProps
}
