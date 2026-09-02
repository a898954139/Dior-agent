/** Client-safe types for the cross-session Dior-agent Tasks board. */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-controller/types'

/** Fixed Tasks board column, one per {@link DiorRunState} member. */
export type TaskColumnId = 'running' | 'paused' | 'complete'

/** One card's current-node summary: the node the reader should look at next. */
export interface TaskCardCurrentNode {
  readonly id: DiorNodeId
  readonly status: 'running' | 'pending'
}

/** One session's run reduced to what the board card displays. */
export interface TaskCard {
  readonly sessionId: SessionId
  readonly displayTitle: string
  readonly cwd?: string
  /**
   * The run's caller objective, folded from the root session's `dior/run`
   * event (`DiorControllerProjection.objective`) — absent until that event
   * has appended, which for an already-started run is effectively always.
   */
  readonly objective?: string
  readonly workflowDefinitionId: string
  readonly revision: number
  readonly updatedAt: number
  readonly currentNode?: TaskCardCurrentNode
  readonly nodesCompleted: number
  readonly nodesTotal: number
  /** Present only on a `paused` card (the run's `blockedReason`). */
  readonly blockedReason?: string
  /** `https://` pull-request URL folded from a `dior/git` outcome, when the gateway has recorded one. */
  readonly pullRequestUrl?: string
  /** Commit sha folded from a `dior/git` outcome, when the gateway has recorded one. */
  readonly commit?: string
}

/** Board cards grouped by column, each already sorted by `updatedAt` desc. */
export type TaskColumns = Readonly<Record<TaskColumnId, readonly TaskCard[]>>
