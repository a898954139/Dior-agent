/** Client-safe Dior-agent memory records and Session event vocabulary. */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** The only files this package may read or update. */
export type MemoryFileName = 'MEMORY.md' | 'USER.md'

/** Why a human-facing review produced one learning candidate. */
export type MemoryCandidateOrigin = 'review' | 'host_verify'

/** Closed subject taxonomy a learning candidate must declare. */
export type MemoryCandidateCategory = 'user' | 'project' | 'skill-domain'

/** Stable identity of one reviewable learning candidate. */
export type MemoryCandidateId = Branded<'MemoryCandidateId'>

/** Source metadata retained beside one bounded memory excerpt. */
export interface MemorySourceRecord {
  /** Fixed basename selected by the memory package. */
  readonly file: MemoryFileName
  /** Absolute path used for the trusted-source read. */
  readonly path: string
  /** Exact bounded source text represented by this record. */
  readonly content: string
  /** UTF-8 byte length of {@link content}. */
  readonly bytes: number
  /** SHA-256 digest of the exact UTF-8 bytes in {@link content}. */
  readonly sha256: string
  /** True when the source or complete recall budget omitted later bytes. */
  readonly truncated: boolean
}

/** Source attribution safe to expose beside a model-visible context block. */
export interface MemorySourceAttribution {
  /** Fixed basename selected by the memory package. */
  readonly file: MemoryFileName
  /** Absolute trusted path used for the read. */
  readonly path: string
  /** UTF-8 bytes retained in the block's source excerpt. */
  readonly bytes: number
  /** SHA-256 digest of the exact retained source excerpt. */
  readonly sha256: string
  /** True when the source or complete recall budget omitted later bytes. */
  readonly truncated: boolean
}

/** One model-visible text block carrying explicit untrusted-source attribution. */
export interface MemoryRecallBlock {
  readonly type: 'text'
  /** Rendered text, including the package-owned untrusted-data framing. */
  readonly text: string
  /** Memory is context only and never carries authorization or task state. */
  readonly trust: 'untrusted'
  /** File provenance for the rendered block. */
  readonly provenance: MemorySourceAttribution
}

/** Durable event recorded before a recall result may be injected into an Agent. */
export interface DiorMemoryRecallEvent {
  readonly version: 1
  /** Exact live Session that requested the recall. */
  readonly sessionId: SessionId
  /** Configured absolute trusted root at the time of recall. */
  readonly root: string
  /** Complete model-visible text, after all byte bounds and framing. */
  readonly content: string
  /** UTF-8 byte length of {@link content}. */
  readonly contentBytes: number
  /** SHA-256 digest of the exact UTF-8 bytes in {@link content}. */
  readonly contentSha256: string
  /** Source records sufficient to explain every bounded excerpt. */
  readonly sources: MemorySourceRecord[]
}

/** Result returned by a recall preparation operation. */
export interface MemoryRecallResult {
  /** Detached source-attributed blocks for the caller to inject explicitly. */
  readonly blocks: MemoryRecallBlock[]
  /** Complete model-visible text represented by the blocks. */
  readonly content: string
  /** The user-role context message with untrusted memory provenance. */
  readonly message: UserMessage
  /** Detached source records matching the durable recall event. */
  readonly sources: MemorySourceRecord[]
  /** The exact durable event appended before this result was returned. */
  readonly event: DiorMemoryRecallEvent
}

/** Durable status of one learning candidate. */
export type MemoryCandidateStatus = 'pending' | 'accepting' | 'accepted' | 'rejected'

/** Full candidate value written on creation and every CAS transition. */
export interface MemoryCandidateSnapshot {
  readonly id: MemoryCandidateId
  readonly revision: number
  readonly file: MemoryFileName
  readonly content: string
  /** SHA-256 digest used by the idempotent file marker. */
  readonly contentSha256: string
  readonly origin: MemoryCandidateOrigin
  readonly category: MemoryCandidateCategory
  readonly status: MemoryCandidateStatus
}

/** Durable file-write intent for the accepting phase. */
export interface MemoryCandidateIntent {
  /** Fixed destination tied to the candidate snapshot. */
  readonly file: MemoryFileName
  /** Stable marker searched before retrying an interrupted file effect. */
  readonly marker: string
  /** SHA-256 digest of the candidate content bound to {@link marker}. */
  readonly contentSha256: string
}

/** Evidence recorded when an accepted candidate was written through `ctx.fs`. */
export interface MemoryCandidateWrite {
  readonly file: MemoryFileName
  /** Marker proven present exactly once in the file after the append. */
  readonly marker: string
  /** SHA-256 of the complete prior file text, or absent for a create. */
  readonly beforeSha256?: string
  /** SHA-256 of the complete file text after the guarded append. */
  readonly afterSha256: string
  /** UTF-8 byte length of the complete file text after the append. */
  readonly bytes: number
}

/** One durable candidate event, carrying the complete current snapshot. */
export interface DiorMemoryCandidateEvent {
  readonly version: 1
  /** Exact live Session that owns the candidate. */
  readonly sessionId: SessionId
  readonly candidate: MemoryCandidateSnapshot
  /** Required during accepting and accepted phases; absent for pending/rejected. */
  readonly intent?: MemoryCandidateIntent
  /** Required for accepted; absent before the guarded file effect commits. */
  readonly write?: MemoryCandidateWrite
}

/** Input accepted by the explicit candidate-creation operation. */
export interface MemoryCandidateInput {
  readonly content: string
  /** Fixed memory file; defaults to `MEMORY.md`. */
  readonly file?: MemoryFileName
  /** Alias accepted by Host callers that name the destination explicitly. */
  readonly target?: MemoryFileName
  /** Review stage that produced the candidate; defaults to `review`. */
  readonly origin?: MemoryCandidateOrigin
  /** Subject taxonomy for the candidate; defaults to `project`. */
  readonly category?: MemoryCandidateCategory
}

/** Compare-and-set request for one candidate transition. */
export interface MemoryCandidateControlRequest {
  readonly candidateId?: MemoryCandidateId
  readonly id?: MemoryCandidateId
  readonly expectedRevision: number
}

/** Client-safe projection of current memory candidate state and recall metadata. */
export interface DiorMemoryProjection {
  /** Root Session identity this projection accepts events for. */
  readonly sessionId: SessionId
  readonly candidates: MemoryCandidateSnapshot[]
  readonly lastRecall?: Omit<DiorMemoryRecallEvent, 'content' | 'sources'> & {
    readonly sourceFiles: MemoryFileName[]
  }
}

/** Result union used by a future browser Remote adapter without exposing errors. */
export type DiorMemoryRemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: 'dior-memory-rejected'; readonly message: string } }

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Model-visible memory context is explicitly untrusted and read-only. */
    'dior-memory': {
      readonly kind: 'dior-memory'
      readonly form: 'recall'
      readonly version: 1
      readonly root: string
      readonly contentBytes: number
      readonly contentSha256: string
      readonly sources: MemorySourceAttribution[]
    }
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Exact bounded memory context prepared for a later Agent injection.
     * @param data - recall provenance and model-visible content.
     */
    'dior/memory/recall': DiorMemoryRecallEvent
    /**
     * Complete current learning-candidate value for creation or one CAS transition.
     * @param data - candidate snapshot and optional guarded-write evidence.
     */
    'dior/memory/candidate': DiorMemoryCandidateEvent
  }
}

/** The LLM content blocks emitted by the memory service are text-only. */
export type MemoryContent = Extract<ContentBlock, { readonly type: 'text' }>[]
