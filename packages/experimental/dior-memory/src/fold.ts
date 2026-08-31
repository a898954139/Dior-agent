/** Strict replay fold and client projection for Dior-agent memory events. */

import { isAbsolute, join, resolve } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { MEMORY_FILE_NAMES, MAX_CANDIDATE_BYTES, MAX_RECALL_BYTES, MAX_WRITE_BYTES } from './config.ts'
import { MemoryCandidateId } from './ids.ts'
import {
  acceptanceMarker,
  frameMemorySources,
} from './render.ts'
import { candidateNumber, isMemoryCandidateCategory, isMemoryFileName, looksSensitive, sha256Text, utf8Bytes } from './validation.ts'
import type {
  DiorMemoryCandidateEvent,
  DiorMemoryProjection,
  DiorMemoryRecallEvent,
  MemoryCandidateIntent,
  MemoryCandidateSnapshot,
  MemoryCandidateWrite,
  MemoryFileName,
  MemorySourceRecord,
} from './types.ts'

const SHA256_PATTERN = /^[a-f0-9]{64}$/u
const CANDIDATE_ID_PATTERN = /^memory-candidate-[1-9]\d*$/u

/** Events owned by the Dior memory package. */
export type DiorMemoryEventType = 'dior/memory/recall' | 'dior/memory/candidate'

/** Union of Session events owned by this package. */
export type DiorMemorySessionEvent =
  | SessionEvent<'dior/memory/recall'>
  | SessionEvent<'dior/memory/candidate'>

/** Mutable state used only while replaying one root Session. */
export interface DiorMemoryFoldState {
  readonly rootSessionId: SessionId
  readonly candidates: Map<string, MemoryCandidateSnapshot>
  readonly intents: Map<string, MemoryCandidateIntent>
  readonly recalls: DiorMemoryRecallEvent[]
  nextCandidateNumber: number
}

/**
 * Construct an empty memory fold for one root Session.
 * @param rootSessionId - root Session whose memory events are accepted.
 * @returns mutable memory fold accumulator.
 */
export function emptyDiorMemoryFoldState(rootSessionId: SessionId): DiorMemoryFoldState {
  return {
    rootSessionId,
    candidates: new Map(),
    intents: new Map(),
    recalls: [],
    nextCandidateNumber: 1,
  }
}

/**
 * Construct an empty client projection selected for one root Session.
 * @param rootSessionId - root Session whose projection is shown.
 * @returns empty browser-safe memory projection.
 */
export function emptyDiorMemoryProjection(rootSessionId: SessionId): DiorMemoryProjection {
  return { sessionId: rootSessionId, candidates: [] }
}

/**
 * Narrow an arbitrary Session event to this package's event family.
 * @param event - arbitrary persisted Session event.
 * @returns true when the event belongs to Dior memory.
 */
export function isDiorMemoryEvent(event: SessionEvent): event is DiorMemorySessionEvent {
  return event.type === 'dior/memory/recall' || event.type === 'dior/memory/candidate'
}

/**
 * Decode one persisted memory recall event with strict field and hash checks.
 * @param value - untrusted recall payload.
 * @returns validated recall event data.
 */
export function decodeDiorMemoryRecall(value: unknown): DiorMemoryRecallEvent {
  const record = requiredRecord(value, 'recall')
  exactKeys(record, ['content', 'contentBytes', 'contentSha256', 'root', 'sessionId', 'sources', 'version'], 'recall')
  if (record.version !== 1) throw invalid(`unsupported recall event version ${String(record.version)}`)
  const sessionId = requiredString(record.sessionId, 'recall.sessionId')
  const root = requiredString(record.root, 'recall.root')
  if (!isAbsolute(root)) throw invalid('recall.root must be absolute')
  const content = textValue(record.content, 'recall.content')
  const contentBytes = boundedInteger(record.contentBytes, 'recall.contentBytes', MAX_RECALL_BYTES)
  if (contentBytes !== utf8Bytes(content)) throw invalid('recall.contentBytes does not match content')
  const contentSha256 = digest(record.contentSha256, 'recall.contentSha256')
  if (contentSha256 !== sha256Text(content)) throw invalid('recall.contentSha256 does not match content')
  if (!Array.isArray(record.sources)) throw invalid('recall.sources must be an array')
  const sources = record.sources.map((source, index) => decodeSource(source, root, index))
  const files = sources.map(source => source.file)
  if (new Set(files).size !== files.length) throw invalid('recall sources repeat a fixed file')
  if (files.some((file, index) => file !== MEMORY_FILE_NAMES[index])) {
    throw invalid('recall sources must use fixed MEMORY.md then USER.md order')
  }
  if (content !== frameMemorySources(sources)) {
    throw invalid('recall content does not reconstruct its ordered framed sources')
  }
  return {
    version: 1,
    sessionId: SessionId(sessionId),
    root,
    content,
    contentBytes,
    contentSha256,
    sources,
  }
}

/**
 * Decode one persisted candidate event with strict lifecycle fields.
 * @param value - untrusted candidate payload.
 * @returns validated candidate event data.
 */
export function decodeDiorMemoryCandidate(value: unknown): DiorMemoryCandidateEvent {
  const record = requiredRecord(value, 'candidate')
  exactKeys(record, ['candidate', 'sessionId', 'version'], 'candidate', ['intent', 'write'])
  if (record.version !== 1) throw invalid(`unsupported candidate event version ${String(record.version)}`)
  const sessionId = requiredString(record.sessionId, 'candidate.sessionId')
  const candidate = decodeCandidate(record.candidate)
  const intent = record.intent === undefined ? undefined : decodeIntent(record.intent, candidate)
  const write = record.write === undefined ? undefined : decodeWrite(record.write, candidate.file)
  if (candidate.status === 'accepting' && intent === undefined) throw invalid('accepting candidate requires intent')
  if (candidate.status === 'accepting' && write !== undefined) throw invalid('accepting candidate cannot carry write evidence')
  if (candidate.status === 'accepted' && (intent === undefined || write === undefined)) {
    throw invalid('accepted candidate requires intent and write evidence')
  }
  if ((candidate.status === 'pending' || candidate.status === 'rejected')
    && (intent !== undefined || write !== undefined)) {
    throw invalid(`${candidate.status} candidate cannot carry accepting or write evidence`)
  }
  if (intent !== undefined && write !== undefined && write.marker !== intent.marker) {
    throw invalid('candidate write evidence marker differs from intent')
  }
  return {
    version: 1,
    sessionId: SessionId(sessionId),
    candidate,
    ...intent === undefined ? {} : { intent },
    ...write === undefined ? {} : { write },
  }
}

/**
 * Decode either owned event type while preserving the discriminant.
 * @param event - persisted Dior memory event.
 * @returns event with validated data.
 */
export function decodeDiorMemoryEvent(event: DiorMemorySessionEvent): DiorMemorySessionEvent {
  return event.type === 'dior/memory/recall'
    ? { ...event, data: decodeDiorMemoryRecall(event.data) }
    : { ...event, data: decodeDiorMemoryCandidate(event.data) }
}

/**
 * Apply one valid memory event to a root-specific replay state.
 * @param state - mutable memory replay accumulator.
 * @param event - arbitrary persisted Session event.
 */
export function applyDiorMemoryEvent(state: DiorMemoryFoldState, event: SessionEvent): void {
  if (!isDiorMemoryEvent(event)) return
  const sessionId = eventSessionId(event.data)
  if (sessionId !== state.rootSessionId) return
  const decoded = decodeDiorMemoryEvent(event)
  switch (decoded.type) {
    case 'dior/memory/recall':
      state.recalls.push(structuredClone(decoded.data))
      return
    case 'dior/memory/candidate': {
      const next = decoded.data.candidate
      const prior = state.candidates.get(next.id)
      if (prior === undefined) {
        if (next.revision !== 1 || next.status !== 'pending') {
          throw invalid(`candidate "${next.id}" must begin at revision 1 with pending status`)
        }
      } else {
        if (next.revision !== prior.revision + 1) {
          throw invalid(`candidate "${next.id}" revision is not contiguous`)
        }
        if (next.file !== prior.file || next.content !== prior.content
          || next.contentSha256 !== prior.contentSha256 || next.origin !== prior.origin) {
          throw invalid(`candidate "${next.id}" changed immutable fields`)
        }
        if (!validCandidateTransition(prior.status, next.status)) {
          throw invalid(`candidate "${next.id}" has an invalid ${prior.status} -> ${next.status} transition`)
        }
      }
      state.candidates.set(next.id, structuredClone(next))
      if (decoded.data.intent === undefined) state.intents.delete(next.id)
      else state.intents.set(next.id, structuredClone(decoded.data.intent))
      const number = candidateNumber(next.id)
      /* v8 ignore next 6 -- numeric id exhaustion is a defensive terminal path. */
      if (number !== undefined && number < Number.MAX_SAFE_INTEGER) {
        state.nextCandidateNumber = Math.max(state.nextCandidateNumber, number + 1)
      } else if (number === Number.MAX_SAFE_INTEGER) {
        state.nextCandidateNumber = Number.MAX_SAFE_INTEGER
      }
      return
    }
    /* v8 ignore next 2 -- DiorMemoryEventType is closed and both variants are handled above. */
    default:
      return
  }
}

/**
 * Replay all memory events for one exact root Session.
 * @param rootSessionId - root Session whose events are accepted.
 * @param events - ordered Session events to replay.
 * @returns folded memory state.
 */
export function foldDiorMemory(rootSessionId: SessionId, events: readonly SessionEvent[]): DiorMemoryFoldState {
  const state = emptyDiorMemoryFoldState(rootSessionId)
  for (const event of events) applyDiorMemoryEvent(state, event)
  return state
}

/**
 * Project a replay state into detached browser-safe values.
 * @param state - replay state to expose.
 * @returns browser-safe memory projection.
 */
export function projectDiorMemory(state: DiorMemoryFoldState): DiorMemoryProjection {
  const latest = state.recalls.at(-1)
  return {
    sessionId: state.rootSessionId,
    candidates: [...state.candidates.values()].map(candidate => structuredClone(candidate)),
    ...latest === undefined ? {} : {
      lastRecall: {
        version: latest.version,
        sessionId: latest.sessionId,
        root: latest.root,
        contentBytes: latest.contentBytes,
        contentSha256: latest.contentSha256,
        sourceFiles: latest.sources.map(source => source.file),
      },
    },
  }
}

/**
 * Apply one memory event through the same fold transition rules as replay.
 * Foreign-session events are ignored without changing the selected projection.
 * @param state - prior browser-safe projection.
 * @param event - arbitrary persisted Session event.
 * @returns updated projection, or original state for malformed or foreign events.
 */
export function applyDiorMemoryProjection(
  state: DiorMemoryProjection,
  event: SessionEvent,
): DiorMemoryProjection {
  if (!isDiorMemoryEvent(event)) return state
  try {
    if (eventSessionId(event.data) !== state.sessionId) return state
    const replay = emptyDiorMemoryFoldState(state.sessionId)
    for (const candidate of state.candidates) {
      replay.candidates.set(candidate.id, structuredClone(candidate))
      if (candidate.status === 'accepting' || candidate.status === 'accepted') {
        replay.intents.set(candidate.id, {
          file: candidate.file,
          marker: acceptanceMarker(candidate.id, candidate.content),
          contentSha256: candidate.contentSha256,
        })
      }
    }
    const priorNumber = [...replay.candidates.keys()]
      .map(candidateNumber)
      .filter((number): number is number => number !== undefined)
      .reduce((maximum, number) => Math.max(maximum, number + 1), 1)
    replay.nextCandidateNumber = priorNumber
    applyDiorMemoryEvent(replay, event)
    const projected = projectDiorMemory(replay)
    return event.type === 'dior/memory/candidate' && state.lastRecall !== undefined
      ? { ...projected, lastRecall: structuredClone(state.lastRecall) }
      : projected
  } catch (_invalidProjectionEvent) {
    return state
  }
}

/** Alias used by callers that name the package after its shorter memory term. */
export const foldMemory = foldDiorMemory

function decodeSource(value: unknown, root: string, index: number): MemorySourceRecord {
  const record = requiredRecord(value, `recall.sources[${index}]`)
  exactKeys(record, ['bytes', 'content', 'file', 'path', 'sha256', 'truncated'], `recall.sources[${index}]`)
  const fileValue = requiredString(record.file, `recall.sources[${index}].file`)
  if (!isMemoryFileName(fileValue)) throw invalid(`recall source ${JSON.stringify(fileValue)} is not fixed memory file`)
  const path = requiredString(record.path, `recall.sources[${index}].path`)
  if (!isAbsolute(path) || resolve(path) !== resolve(join(root, fileValue))) {
    throw invalid(`recall source ${fileValue} is outside its trusted root`)
  }
  const content = textValue(record.content, `recall.sources[${index}].content`)
  const bytes = boundedInteger(record.bytes, `recall.sources[${index}].bytes`, MAX_RECALL_BYTES)
  if (bytes !== utf8Bytes(content)) throw invalid(`recall source ${fileValue} bytes do not match content`)
  const sha256 = digest(record.sha256, `recall.sources[${index}].sha256`)
  if (sha256 !== sha256Text(content)) throw invalid(`recall source ${fileValue} hash does not match content`)
  if (typeof record.truncated !== 'boolean') throw invalid(`recall source ${fileValue}.truncated must be boolean`)
  return {
    file: fileValue,
    path,
    content,
    bytes,
    sha256,
    truncated: record.truncated,
  }
}

function decodeCandidate(value: unknown): MemoryCandidateSnapshot {
  const record = requiredRecord(value, 'candidate.candidate')
  exactKeys(record, ['category', 'content', 'contentSha256', 'file', 'id', 'origin', 'revision', 'status'], 'candidate.candidate')
  const id = requiredString(record.id, 'candidate.id')
  if (!CANDIDATE_ID_PATTERN.test(id) || candidateNumber(id) === undefined) {
    throw invalid(`candidate id "${id}" is invalid`)
  }
  const revision = boundedInteger(record.revision, 'candidate.revision', Number.MAX_SAFE_INTEGER)
  if (revision < 1) throw invalid('candidate.revision must be positive')
  const file = requiredString(record.file, 'candidate.file')
  if (!isMemoryFileName(file)) throw invalid('candidate.file is not fixed')
  const content = requiredString(record.content, 'candidate.content')
  if (utf8Bytes(content) < 1 || utf8Bytes(content) > MAX_CANDIDATE_BYTES) {
    throw invalid('candidate content exceeds its hard byte bound')
  }
  if (looksSensitive(content)) throw invalid('candidate content resembles a secret')
  const contentSha256 = digest(record.contentSha256, 'candidate.contentSha256')
  if (contentSha256 !== sha256Text(content)) throw invalid('candidate.contentSha256 does not match content')
  const origin = record.origin
  if (origin !== 'review' && origin !== 'host_verify') throw invalid('candidate.origin is invalid')
  const category = record.category
  if (!isMemoryCandidateCategory(category)) throw invalid('candidate.category is invalid')
  const status = record.status
  if (status !== 'pending' && status !== 'accepting' && status !== 'accepted' && status !== 'rejected') {
    throw invalid('candidate.status is invalid')
  }
  return {
    id: MemoryCandidateId(id),
    revision,
    file,
    content,
    contentSha256,
    origin,
    category,
    status,
  }
}

function decodeIntent(value: unknown, candidate: MemoryCandidateSnapshot): MemoryCandidateIntent {
  const record = requiredRecord(value, 'candidate.intent')
  exactKeys(record, ['contentSha256', 'file', 'marker'], 'candidate.intent')
  if (record.file !== candidate.file) throw invalid('candidate intent names a different file')
  const contentSha256 = digest(record.contentSha256, 'candidate.intent.contentSha256')
  if (contentSha256 !== candidate.contentSha256) throw invalid('candidate intent hash differs from content')
  const marker = requiredString(record.marker, 'candidate.intent.marker')
  if (marker !== acceptanceMarker(candidate.id, candidate.content)) {
    throw invalid('candidate intent marker does not match candidate identity and content')
  }
  return { file: candidate.file, marker, contentSha256 }
}

function decodeWrite(value: unknown, file: MemoryFileName): MemoryCandidateWrite {
  const record = requiredRecord(value, 'candidate.write')
  exactKeys(record, ['afterSha256', 'bytes', 'file', 'marker'], 'candidate.write', ['beforeSha256'])
  if (record.file !== file) throw invalid('candidate write evidence names a different file')
  const marker = requiredString(record.marker, 'candidate.write.marker')
  const afterSha256 = digest(record.afterSha256, 'candidate.write.afterSha256')
  const beforeSha256 = record.beforeSha256 === undefined
    ? undefined
    : digest(record.beforeSha256, 'candidate.write.beforeSha256')
  const bytes = boundedInteger(record.bytes, 'candidate.write.bytes', MAX_WRITE_BYTES)
  return {
    file,
    marker,
    afterSha256,
    bytes,
    ...beforeSha256 === undefined ? {} : { beforeSha256 },
  }
}

function validCandidateTransition(
  prior: MemoryCandidateSnapshot['status'],
  next: MemoryCandidateSnapshot['status'],
): boolean {
  return (prior === 'pending' && (next === 'accepting' || next === 'rejected'))
    || (prior === 'accepting' && next === 'accepted')
}

function eventSessionId(value: unknown): SessionId {
  const record = requiredRecord(value, 'memory event')
  return SessionId(requiredString(record.sessionId, 'memory event.sessionId'))
}

function requiredRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(`${label} must be a record`)
  return value as Record<string, unknown>
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  label: string,
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...required, ...optional])
  const keys = Object.keys(value)
  if (keys.some(key => !allowed.has(key)) || required.some(key => !(key in value))) {
    throw invalid(`${label} has invalid fields`)
  }
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw invalid(`${label} must be non-empty text`)
  return value
}

function textValue(value: unknown, label: string): string {
  if (typeof value !== 'string') throw invalid(`${label} must be text`)
  return value
}

function boundedInteger(value: unknown, label: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum) {
    throw invalid(`${label} must be a bounded safe integer`)
  }
  return value as number
}

function digest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) throw invalid(`${label} must be a SHA-256 digest`)
  return value
}

function invalid(message: string): Error {
  return new Error(`persisted Dior memory event is invalid: ${message}`)
}
