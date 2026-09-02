/** Private Dior-agent Host service for bounded memory recall and reviewed learning. */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FsTarget, FsVersion, FsWriteIntent } from '@deepseek-ai/dsh-fs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  DEFAULT_MAX_CANDIDATE_BYTES,
  DEFAULT_MAX_CANDIDATES,
  DEFAULT_MAX_RECALL_BYTES,
  DEFAULT_MAX_WRITE_BYTES,
  MAX_CANDIDATE_BYTES,
  MAX_CANDIDATES,
  MAX_RECALL_BYTES,
  MAX_WRITE_BYTES,
  resolveConfig,
  type Config,
  type ResolvedConfig,
} from './config.ts'
import { MemoryAdmission } from './admission.ts'
import { DiorMemoryError } from './error.ts'
import { MemoryCandidateId } from './ids.ts'
import {
  foldDiorMemory,
  projectDiorMemory,
} from './fold.ts'
import {
  acceptanceBlock,
  acceptanceMarker,
  frameMemorySource,
  inspectAcceptanceMarker,
} from './render.ts'
import { readTrustedMemoryFile, resolveTrustedMemoryTarget } from './io.ts'
import {
  hasCode,
  resolveCandidateControl,
  resolveCandidateInput,
  sha256Text,
  truncateUtf8,
  utf8Bytes,
} from './validation.ts'
import type {
  DiorMemoryCandidateEvent,
  DiorMemoryProjection,
  DiorMemoryRecallEvent,
  MemoryCandidateControlRequest,
  MemoryCandidateInput,
  MemoryCandidateIntent,
  MemoryCandidateSnapshot,
  MemoryCandidateWrite,
  MemoryFileName,
  MemoryRecallBlock,
  MemoryRecallResult,
  MemorySourceAttribution,
  MemorySourceRecord,
} from './types.ts'
import type { TrustedMemoryRead } from './io.ts'
import type { MemoryCandidateId as MemoryCandidateIdBrand } from './types.ts'

export type * from './types.ts'
export type { Config, ResolvedConfig } from './config.ts'
export {
  DEFAULT_MAX_CANDIDATE_BYTES,
  DEFAULT_MAX_CANDIDATES,
  DEFAULT_MAX_RECALL_BYTES,
  DEFAULT_MAX_WRITE_BYTES,
  MAX_CANDIDATE_BYTES,
  MAX_CANDIDATES,
  MAX_RECALL_BYTES,
  MAX_WRITE_BYTES,
  MEMORY_FILE_NAMES,
  resolveConfig,
} from './config.ts'
export { DiorMemoryError } from './error.ts'
export { MemoryCandidateId } from './ids.ts'
export {
  applyDiorMemoryEvent,
  applyDiorMemoryProjection,
  decodeDiorMemoryCandidate,
  decodeDiorMemoryEvent,
  decodeDiorMemoryRecall,
  emptyDiorMemoryFoldState,
  emptyDiorMemoryProjection,
  foldDiorMemory,
  foldMemory,
  isDiorMemoryEvent,
  projectDiorMemory,
} from './fold.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    diorMemory: DiorMemoryService
  }
}

/** Optional recall call input; callers may also pass an AbortSignal directly. */
export interface MemoryRecallRequest {
  readonly signal?: AbortSignal
}

/** Internal source plus the exact framed block emitted for that source. */
interface RenderedSource {
  readonly source: MemorySourceRecord
  readonly block: MemoryRecallBlock
}

/** File observation used by an explicit accepted candidate write. */
interface ObservedMemoryFile {
  readonly file: MemoryFileName
  readonly content: string
  readonly target: FsTarget
  readonly version?: FsVersion
  readonly present: boolean
}

/** Private Host memory service backed by the exact live Agent's Session log. */
export class DiorMemoryService extends Service {
  static inject = ['agents', 'sessions', 'fs']

  static Config: z<Config> = z.object({
    root: z.string(),
    maxRecallBytes: z.number().step(1).min(1).max(MAX_RECALL_BYTES).default(DEFAULT_MAX_RECALL_BYTES),
    maxCandidateBytes: z.number().step(1).min(1).max(MAX_CANDIDATE_BYTES).default(DEFAULT_MAX_CANDIDATE_BYTES),
    maxWriteBytes: z.number().step(1).min(1).max(MAX_WRITE_BYTES).default(DEFAULT_MAX_WRITE_BYTES),
    maxCandidates: z.number().step(1).min(1).max(MAX_CANDIDATES).default(DEFAULT_MAX_CANDIDATES),
  })

  private readonly config: ResolvedConfig
  private readonly admission = new MemoryAdmission()
  private readonly tails = new Map<SessionId, Promise<void>>()

  /**
   * @param ctx - Host context carrying live agents, Session durability, and fs.
   * @param config - absolute trusted root and bounded operation limits.
   */
  constructor(ctx: Context, config: Config = {} as Config) {
    super(ctx, 'diorMemory')
    if (ctx.get('fs') === undefined) {
      throw new DiorMemoryError(
        'Dior memory requires the Host filesystem capability',
        'DIOR_MEMORY_NOT_READY',
      )
    }
    this.config = resolveConfig(config)
    ctx.effect(() => async () => {
      await this.admission.dispose()
      this.tails.clear()
    }, 'diorMemory.admission')
    ctx.on('agent/created', ({ agent }) => {
      void this.recover(agent).catch((error: unknown) => {
        ctx.logger.warn(`Dior memory recovery for agent "${agent.id}" failed: ${String(error)}`)
      })
    })
  }

  /**
   * Prepare a bounded recall and append its exact model-visible text to the
   * log-only memory event stream. The returned message is not injected until a
   * caller explicitly passes it to {@link inject} or `agent.inject()`.
   * @param agent - exact live Agent whose Session owns the durable event.
   * @param request - optional cancellation request or direct AbortSignal.
   * @returns source-attributed untrusted blocks and the durable context message.
   */
  async recall(agent: Agent, request?: MemoryRecallRequest | AbortSignal): Promise<MemoryRecallResult> {
    return this.run(agent, recallSignal(request), signal => this.recallInternal(agent, signal))
  }

  private async recallInternal(agent: Agent, signal: AbortSignal): Promise<MemoryRecallResult> {
    signal.throwIfAborted()
    const files = await this.readSources(signal)
    const rendered = renderSources(files, this.config.maxRecallBytes)
    const blocks = rendered.map(item => item.block)
    const sources = rendered.map(item => item.source)
    const content = blocks.map(block => block.text).join('\n')
    const source = {
      kind: 'dior-memory' as const,
      form: 'recall' as const,
      version: 1 as const,
      root: this.config.root,
      contentBytes: utf8Bytes(content),
      contentSha256: sha256Text(content),
      sources: sources.map(toAttribution),
    }
    const message = createUserMessage({
      content: [{ type: 'text', text: content }],
      source,
    })
    const event: DiorMemoryRecallEvent = {
      version: 1,
      sessionId: agent.id,
      root: this.config.root,
      content,
      contentBytes: utf8Bytes(content),
      contentSha256: sha256Text(content),
      sources: structuredClone(sources),
    }
    this.assertLive(agent)
    await this.appendAndFlush(agent, 'dior/memory/recall', event, signal)
    return { blocks, content, message, sources, event: structuredClone(event) }
  }

  /**
   * Prepare and explicitly queue recall context for the next Agent step.
   * @param agent - exact live Agent receiving the context.
   * @param request - optional cancellation request or direct AbortSignal.
   * @returns the same durable recall result queued to the Agent when non-empty.
   */
  async inject(agent: Agent, request?: MemoryRecallRequest | AbortSignal): Promise<MemoryRecallResult> {
    const result = await this.recall(agent, request)
    this.admission.assertOpen()
    if (result.blocks.length > 0) {
      this.assertLive(agent)
      agent.inject(result.message)
    }
    return result
  }

  /**
   * Create one pending learning candidate. Creation never writes a memory file.
   * @param agent - exact live Agent authorizing the candidate.
   * @param input - bounded candidate text, fixed destination, and review origin.
   * @param signal - optional cancellation boundary.
   * @returns the pending snapshot after Session durability succeeds.
   */
  async createCandidate(
    agent: Agent,
    input: MemoryCandidateInput,
    signal?: AbortSignal,
  ): Promise<MemoryCandidateSnapshot> {
    return this.run(agent, signal, async (operationSignal) => {
      operationSignal.throwIfAborted()
      const candidateInput = resolveCandidateInput(input, this.config.maxCandidateBytes)
      return this.transact(agent.id, async () => {
        this.assertLive(agent)
        operationSignal.throwIfAborted()
        const state = foldDiorMemory(agent.id, agent.session.events)
        if (state.candidates.size >= this.config.maxCandidates) {
          throw new DiorMemoryError('Dior memory candidate limit reached', 'DIOR_MEMORY_CANDIDATE_LIMIT')
        }
        const id = this.nextCandidateId(state.nextCandidateNumber, state.candidates)
        const candidate: MemoryCandidateSnapshot = {
          id,
          revision: 1,
          file: candidateInput.file,
          content: candidateInput.content,
          contentSha256: sha256Text(candidateInput.content),
          origin: candidateInput.origin,
          category: candidateInput.category,
          status: 'pending',
        }
        await this.appendAndFlush(agent, 'dior/memory/candidate', {
          version: 1,
          sessionId: agent.id,
          candidate,
        }, operationSignal)
        return structuredClone(candidate)
      })
    })
  }

  /**
   * List all candidate snapshots, including terminal values retained for replay.
   * @param agent - Exact live Agent whose Session owns the candidates.
   * @returns Detached candidate snapshots in durable replay order.
   */
  listCandidates(agent: Agent): MemoryCandidateSnapshot[] {
    this.admission.assertOpen()
    this.assertLive(agent)
    const state = foldDiorMemory(agent.id, agent.session.events)
    return [...state.candidates.values()].map(candidate => structuredClone(candidate))
  }

  /**
   * Return the current candidate or a typed not-found error.
   * @param agent - Exact live Agent whose Session owns the candidate.
   * @param request - Candidate identity or compare-and-set request containing it.
   * @returns A detached current candidate snapshot.
   */
  getCandidate(agent: Agent, request: MemoryCandidateControlRequest | MemoryCandidateIdBrand): MemoryCandidateSnapshot {
    this.admission.assertOpen()
    this.assertLive(agent)
    const id = typeof request === 'string' ? request : resolveCandidateControl(request).candidateId
    const candidate = foldDiorMemory(agent.id, agent.session.events).candidates.get(id)
    if (candidate === undefined) {
      throw new DiorMemoryError(`memory candidate "${id}" was not found`, 'DIOR_MEMORY_CANDIDATE_NOT_FOUND')
    }
    return structuredClone(candidate)
  }

  /**
   * Explicitly accept one pending or interrupted accepting candidate. The first
   * durable edge is `accepting`; only after marker publication does `accepted`
   * become durable. Retries and recovery inspect the marker before any write.
   * @param agent - exact live Agent authorizing the acceptance.
   * @param request - candidate identity and expected revision.
   * @param signal - optional cancellation boundary.
   * @returns the accepted snapshot after its state event is flushed.
   */
  async acceptCandidate(
    agent: Agent,
    request: MemoryCandidateControlRequest,
    signal?: AbortSignal,
  ): Promise<MemoryCandidateSnapshot> {
    return this.run(agent, signal, operationSignal => this.transact(agent.id, async () => {
      this.assertLive(agent)
      operationSignal.throwIfAborted()
      const control = resolveCandidateControl(request)
      const state = foldDiorMemory(agent.id, agent.session.events)
      const current = state.candidates.get(control.candidateId)
      if (current === undefined) {
        throw new DiorMemoryError(
          `memory candidate "${control.candidateId}" was not found`,
          'DIOR_MEMORY_CANDIDATE_NOT_FOUND',
        )
      }
      if (current.revision !== control.expectedRevision) {
        throw new DiorMemoryError(
          `memory candidate "${current.id}" is at revision ${current.revision}, not ${control.expectedRevision}`,
          'DIOR_MEMORY_STALE_REVISION',
        )
      }
      if (current.status === 'pending') {
        const intent = this.intentFor(current)
        const accepting: MemoryCandidateSnapshot = {
          ...current,
          revision: current.revision + 1,
          status: 'accepting',
        }
        await this.appendAndFlush(agent, 'dior/memory/candidate', {
          version: 1,
          sessionId: agent.id,
          candidate: accepting,
          intent,
        }, operationSignal)
        return this.finishAccept(agent, accepting, intent, operationSignal)
      }
      if (current.status === 'accepting') {
        const intent = state.intents.get(current.id)
        /* v8 ignore next -- strict fold requires an intent for every accepting snapshot. */
        if (intent === undefined) throw new DiorMemoryError('accepting candidate intent is missing', 'DIOR_MEMORY_INVALID_EVENT')
        return this.finishAccept(agent, current, intent, operationSignal)
      }
      throw new DiorMemoryError(
        `memory candidate "${current.id}" is already ${current.status}`,
        'DIOR_MEMORY_CANDIDATE_TERMINAL',
      )
    }))
  }

  /**
   * Explicitly reject one pending candidate without touching either memory file.
   * An interrupted accepting or accepted candidate cannot be rejected.
   * @param agent - exact live Agent authorizing the rejection.
   * @param request - candidate identity and expected revision.
   * @param signal - optional cancellation boundary.
   * @returns the rejected snapshot after its state event is flushed.
   */
  async rejectCandidate(
    agent: Agent,
    request: MemoryCandidateControlRequest,
    signal?: AbortSignal,
  ): Promise<MemoryCandidateSnapshot> {
    return this.run(agent, signal, operationSignal => this.transact(agent.id, async () => {
      this.assertLive(agent)
      operationSignal.throwIfAborted()
      const control = resolveCandidateControl(request)
      const state = foldDiorMemory(agent.id, agent.session.events)
      const current = state.candidates.get(control.candidateId)
      if (current === undefined) {
        throw new DiorMemoryError(
          `memory candidate "${control.candidateId}" was not found`,
          'DIOR_MEMORY_CANDIDATE_NOT_FOUND',
        )
      }
      if (current.revision !== control.expectedRevision) {
        throw new DiorMemoryError(
          `memory candidate "${current.id}" is at revision ${current.revision}, not ${control.expectedRevision}`,
          'DIOR_MEMORY_STALE_REVISION',
        )
      }
      if (current.status !== 'pending') {
        throw new DiorMemoryError(
          `memory candidate "${current.id}" is already ${current.status}`,
          'DIOR_MEMORY_CANDIDATE_TERMINAL',
        )
      }
      const rejected: MemoryCandidateSnapshot = { ...current, revision: current.revision + 1, status: 'rejected' }
      await this.appendAndFlush(agent, 'dior/memory/candidate', {
        version: 1,
        sessionId: agent.id,
        candidate: rejected,
      }, operationSignal)
      return structuredClone(rejected)
    }))
  }

  /**
   * Recover all durable accepting intents for one exact live Agent.
   * @param agent - Exact live Agent whose interrupted writes are recovered.
   * @param signal - Optional cancellation boundary for the recovery pass.
   * @returns All current candidate snapshots after recovery completes.
   */
  async recover(agent: Agent, signal?: AbortSignal): Promise<MemoryCandidateSnapshot[]> {
    return this.run(agent, signal, operationSignal => this.transact(agent.id, async () => {
      this.assertLive(agent)
      operationSignal.throwIfAborted()
      const state = foldDiorMemory(agent.id, agent.session.events)
      for (const candidate of state.candidates.values()) {
        if (candidate.status !== 'accepting') continue
        const intent = state.intents.get(candidate.id)
        /* v8 ignore next -- strict fold requires an intent for every accepting snapshot. */
        if (intent === undefined) throw new DiorMemoryError('accepting candidate intent is missing', 'DIOR_MEMORY_INVALID_EVENT')
        await this.finishAccept(agent, candidate, intent, operationSignal)
      }
      return this.currentCandidates(agent)
    }))
  }

  /**
   * Build a detached client projection for one exact live Agent.
   * @param agent - Exact live Agent whose memory events are projected.
   * @returns Current candidates and bounded last-recall metadata.
   */
  projection(agent: Agent): DiorMemoryProjection {
    this.admission.assertOpen()
    this.assertLive(agent)
    return projectDiorMemory(foldDiorMemory(agent.id, agent.session.events))
  }

  private async finishAccept(
    agent: Agent,
    candidate: MemoryCandidateSnapshot,
    intent: MemoryCandidateIntent,
    signal: AbortSignal,
  ): Promise<MemoryCandidateSnapshot> {
    signal.throwIfAborted()
    const observed = await this.readForWrite(candidate.file, signal)
    const markerState = inspectAcceptanceMarker(observed.content, intent.marker, candidate.content)
    if (markerState === 'conflict') {
      throw new DiorMemoryError(
        `Dior memory ${candidate.file} contains a conflicting candidate marker`,
        'DIOR_MEMORY_WRITE_CONFLICT',
      )
    }
    let after = observed.content
    if (markerState === 'absent') {
      after = appendAcceptance(observed.content, intent.marker, candidate.content)
      if (utf8Bytes(after) > this.config.maxWriteBytes) {
        throw new DiorMemoryError(
          `Dior memory ${candidate.file} would exceed ${this.config.maxWriteBytes} UTF-8 bytes`,
          'DIOR_MEMORY_WRITE_FAILED',
        )
      }
      const expected: FsWriteIntent = observed.version === undefined
        ? { kind: 'createIfAbsent' }
        : { kind: 'replaceIfVersion', version: observed.version }
      try {
        const outcome = await this.ctx.fs.writeText(observed.target, after, expected, signal)
        after = outcome.after
      } catch (error: unknown) {
        if (hasCode(error, 'FS_STALE_VERSION') || hasCode(error, 'FS_NOT_OBSERVED')) {
          throw new DiorMemoryError(
            `Dior memory ${candidate.file} changed before the accepted append`,
            'DIOR_MEMORY_WRITE_CONFLICT',
            { cause: error },
          )
        }
        throw new DiorMemoryError(
          `Dior memory ${candidate.file} could not be updated`,
          'DIOR_MEMORY_WRITE_FAILED',
          { cause: error },
        )
      }
      if (inspectAcceptanceMarker(after, intent.marker, candidate.content) !== 'committed') {
        throw new DiorMemoryError('Dior memory write did not publish its stable marker', 'DIOR_MEMORY_WRITE_FAILED')
      }
    }
    const write = writeEvidence(candidate.file, intent.marker, observed, after)
    const accepted: MemoryCandidateSnapshot = { ...candidate, revision: candidate.revision + 1, status: 'accepted' }
    await this.appendAndFlush(agent, 'dior/memory/candidate', {
      version: 1,
      sessionId: agent.id,
      candidate: accepted,
      intent,
      write,
    }, signal)
    return structuredClone(accepted)
  }

  private async readForWrite(file: MemoryFileName, signal: AbortSignal): Promise<ObservedMemoryFile> {
    const read = await readTrustedMemoryFile(this.ctx.fs, this.config.root, file, this.config.maxWriteBytes, signal)
    if (read !== undefined) {
      if (read.truncated) {
        throw new DiorMemoryError(
          `Dior memory ${file} is too large for a conflict-aware append`,
          'DIOR_MEMORY_WRITE_FAILED',
        )
      }
      return {
        file,
        content: read.content,
        target: read.target,
        /* v8 ignore next -- present FileSystem reads always provide a version token. */
        ...read.version === undefined ? {} : { version: read.version },
        present: true,
      }
    }
    const target = await resolveTrustedMemoryTarget(this.ctx.fs, this.config.root, file, signal)
    /* v8 ignore next 2 -- the fixed-path resolver always returns a target, including absent files. */
    if (target === undefined) {
      throw new DiorMemoryError('Dior memory target could not be resolved', 'DIOR_MEMORY_WRITE_UNAVAILABLE')
    }
    return {
      file,
      content: '',
      target: target.target,
      /* v8 ignore next -- a FileSystem observation always supplies a version for present files. */
      ...target.version === undefined ? {} : { version: target.version },
      present: false,
    }
  }

  private async readSources(signal: AbortSignal): Promise<TrustedMemoryRead[]> {
    const result: TrustedMemoryRead[] = []
    for (const file of ['MEMORY.md', 'USER.md'] as const) {
      const read = await readTrustedMemoryFile(
        this.ctx.fs,
        this.config.root,
        file,
        this.config.maxRecallBytes,
        signal,
      )
      if (read !== undefined) result.push(read)
    }
    return result
  }

  private intentFor(candidate: MemoryCandidateSnapshot): MemoryCandidateIntent {
    return {
      file: candidate.file,
      marker: acceptanceMarker(candidate.id, candidate.content),
      contentSha256: candidate.contentSha256,
    }
  }

  private currentCandidates(agent: Agent): MemoryCandidateSnapshot[] {
    return [...foldDiorMemory(agent.id, agent.session.events).candidates.values()]
      .map(candidate => structuredClone(candidate))
  }

  private nextCandidateId(
    nextNumber: number,
    candidates: ReadonlyMap<string, MemoryCandidateSnapshot>,
  ): ReturnType<typeof MemoryCandidateId> {
    if (!Number.isSafeInteger(nextNumber) || nextNumber < 1 || nextNumber >= Number.MAX_SAFE_INTEGER) {
      throw new DiorMemoryError('Dior memory candidate identity space is exhausted', 'DIOR_MEMORY_CANDIDATE_LIMIT')
    }
    let number = nextNumber
    while (candidates.has(`memory-candidate-${number}`)) {
      number += 1
      /* v8 ignore next 2 -- this branch is terminal safe-integer exhaustion. */
      if (!Number.isSafeInteger(number) || number >= Number.MAX_SAFE_INTEGER) {
        throw new DiorMemoryError('Dior memory candidate identity space is exhausted', 'DIOR_MEMORY_CANDIDATE_LIMIT')
      }
    }
    return MemoryCandidateId(`memory-candidate-${number}`)
  }

  private async appendAndFlush<T extends 'dior/memory/recall' | 'dior/memory/candidate'>(
    agent: Agent,
    type: T,
    data: T extends 'dior/memory/recall' ? DiorMemoryRecallEvent : DiorMemoryCandidateEvent,
    signal: AbortSignal,
  ): Promise<void> {
    this.assertLive(agent)
    signal.throwIfAborted()
    const append = agent.session.append.bind(agent.session) as unknown as (
      eventType: T,
      eventData: T extends 'dior/memory/recall' ? DiorMemoryRecallEvent : DiorMemoryCandidateEvent,
    ) => void
    append(type, data)
    try {
      const flushed: unknown = await this.ctx.sessions.flush(agent.session)
      if (flushed !== true) {
        throw new DiorMemoryError(
          `Dior memory event ${type} did not reach durable storage`,
          'DIOR_MEMORY_DURABILITY_FAILED',
        )
      }
    } catch (error: unknown) {
      if (error instanceof DiorMemoryError) throw error
      throw new DiorMemoryError(
        `Dior memory event ${type} could not be durably flushed`,
        'DIOR_MEMORY_DURABILITY_FAILED',
        { cause: error },
      )
    }
  }

  private async run<T>(
    agent: Agent,
    callerSignal: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.admission.assertOpen()
    this.assertLive(agent)
    const result = this.admission.run(async (signal) => {
      this.assertLive(agent)
      return operation(signal)
    }, callerSignal)
    return result.catch((error: unknown) => {
      if (this.admission.closing) {
        throw new DiorMemoryError('Dior memory service is disposed', 'DIOR_MEMORY_DISPOSED', { cause: error })
      }
      throw error
    })
  }

  private async transact<T>(sessionId: SessionId, operation: () => Promise<T>): Promise<T> {
    const prior = this.tails.get(sessionId) ?? Promise.resolve()
    const run = prior.then(operation, operation)
    const tail = run.then(() => undefined, () => undefined)
    this.tails.set(sessionId, tail)
    try {
      return await run
    } finally {
      if (this.tails.get(sessionId) === tail) this.tails.delete(sessionId)
    }
  }

  private assertLive(agent: Agent): void {
    if (this.ctx.agents.get(agent.id) !== agent) {
      throw new DiorMemoryError(
        `agent "${agent.id}" is not live in this registry`,
        'DIOR_MEMORY_AGENT_NOT_LIVE',
      )
    }
  }
}

/** Render all sources under one complete model-visible UTF-8 budget. */
function renderSources(reads: readonly TrustedMemoryRead[], maxBytes: number): RenderedSource[] {
  const rendered: RenderedSource[] = []
  let used = 0
  for (const read of reads) {
    const separator = rendered.length === 0 ? '' : '\n'
    const framingBytes = utf8Bytes(separator + frameMemorySource(read.file, ''))
    if (used + framingBytes > maxBytes) break
    const available = maxBytes - used - framingBytes
    const content = truncateUtf8(read.content, available)
    const blockText = frameMemorySource(read.file, content)
    const emitted = sourceRecord(read, content, read.truncated || content !== read.content)
    rendered.push({
      source: emitted,
      block: {
        type: 'text',
        text: blockText,
        trust: 'untrusted',
        provenance: toAttribution(emitted),
      },
    })
    used += utf8Bytes(separator + blockText)
    if (content !== read.content) break
  }
  return rendered
}

function sourceRecord(read: TrustedMemoryRead, content: string, truncated: boolean): MemorySourceRecord {
  return {
    file: read.file,
    path: read.path,
    content,
    bytes: utf8Bytes(content),
    sha256: sha256Text(content),
    truncated,
  }
}

function toAttribution(source: MemorySourceRecord): MemorySourceAttribution {
  return {
    file: source.file,
    path: source.path,
    bytes: source.bytes,
    sha256: source.sha256,
    truncated: source.truncated,
  }
}

function appendAcceptance(existing: string, marker: string, content: string): string {
  const separator = existing.length === 0 || existing.endsWith('\n') ? '' : '\n'
  return `${existing}${separator}${acceptanceBlock(marker, content)}`
}

function writeEvidence(
  file: MemoryFileName,
  marker: string,
  observed: ObservedMemoryFile,
  after: string,
): MemoryCandidateWrite {
  return {
    file,
    marker,
    ...observed.present ? { beforeSha256: sha256Text(observed.content) } : {},
    afterSha256: sha256Text(after),
    bytes: utf8Bytes(after),
  }
}

function recallSignal(request: MemoryRecallRequest | AbortSignal | undefined): AbortSignal | undefined {
  return request instanceof AbortSignal ? request : request?.signal
}

/** Public alias of the Loader schema owned by {@link DiorMemoryService}. */
export const ConfigSchema = DiorMemoryService.Config

export default DiorMemoryService
