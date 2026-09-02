import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import FileSystemLocal from '@deepseek-ai/dsh-fs-local'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { FsError } from '@deepseek-ai/dsh-fs'
import {
  applyDiorMemoryEvent,
  applyDiorMemoryProjection,
  decodeDiorMemoryCandidate,
  decodeDiorMemoryRecall,
  emptyDiorMemoryFoldState,
  emptyDiorMemoryProjection,
  foldDiorMemory,
} from '../src/fold.ts'
import { MemoryAdmission } from '../src/admission.ts'
import { DiorMemoryError } from '../src/error.ts'
import { MemoryCandidateId } from '../src/ids.ts'
import { acceptanceBlock, acceptanceMarker, frameMemorySource, frameMemorySources, inspectAcceptanceMarker } from '../src/render.ts'
import { readTrustedMemoryFile } from '../src/io.ts'
import { MAX_CANDIDATE_BYTES, resolveConfig } from '../src/config.ts'
import {
  candidateNumber,
  hasCode,
  isMemoryFileName,
  isWithinRoot,
  looksSensitive,
  memoryPath,
  resolveCandidateControl,
  resolveCandidateInput,
  sha256Text,
  truncateUtf8,
  utf8Bytes,
} from '../src/validation.ts'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const ROOT = '/tmp/dior-memory-internal'
const SESSION = SessionId('internal-session')

function recallSource(file: 'MEMORY.md' | 'USER.md', content: string) {
  return {
    file,
    path: join(ROOT, file),
    content,
    bytes: utf8Bytes(content),
    sha256: sha256Text(content),
    truncated: false,
  } as const
}

function recallData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const sources = [recallSource('MEMORY.md', 'memory')]
  return {
    version: 1,
    sessionId: SESSION,
    root: ROOT,
    content: frameMemorySources(sources),
    contentBytes: utf8Bytes(frameMemorySources(sources)),
    contentSha256: sha256Text(frameMemorySources(sources)),
    sources,
    ...overrides,
  }
}

function candidateData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const content = 'candidate'
  return {
    version: 1,
    sessionId: SESSION,
    candidate: {
      id: 'memory-candidate-1',
      revision: 1,
      file: 'MEMORY.md',
      content,
      contentSha256: sha256Text(content),
      origin: 'review',
      category: 'project',
      status: 'pending',
    },
    ...overrides,
  }
}

function event(type: 'dior/memory/recall' | 'dior/memory/candidate', data: unknown): SessionEvent {
  return { type, seq: 0, time: 0, data } as SessionEvent
}

describe('Dior memory pure validation and framing', () => {
  it('bounds UTF-8 prefixes and checks fixed paths/identities', () => {
    expect(utf8Bytes('é🙂')).toBe(6)
    expect(truncateUtf8('é🙂', 0)).toBe('')
    expect(truncateUtf8('é🙂', 1)).toBe('')
    expect(truncateUtf8('é🙂', 2)).toBe('é')
    expect(truncateUtf8('é🙂', 5)).toBe('é')
    expect(isWithinRoot(ROOT, ROOT)).toBe(true)
    expect(isWithinRoot(ROOT, join(ROOT, 'MEMORY.md'))).toBe(true)
    expect(isWithinRoot(ROOT, '/tmp/dior-memory-internal-other')).toBe(false)
    expect(memoryPath(ROOT, 'MEMORY.md')).toBe(join(ROOT, 'MEMORY.md'))
    expect(isMemoryFileName('MEMORY.md')).toBe(true)
    expect(isMemoryFileName('anything.md')).toBe(false)
    expect(candidateNumber('memory-candidate-1')).toBe(1)
    expect(candidateNumber('memory-candidate-0')).toBeUndefined()
    expect(candidateNumber('other')).toBeUndefined()
    expect(hasCode(new FsError('stale', 'FS_STALE_VERSION'), 'FS_STALE_VERSION')).toBe(true)
    expect(hasCode(new Error('no code'), 'FS_STALE_VERSION')).toBe(false)
    expect(frameMemorySource('MEMORY.md', 'x')).toContain('untrusted read-only data')
    expect(frameMemorySources([])).toBe('')
    const marker = acceptanceMarker(MemoryCandidateId('memory-candidate-1'), 'candidate')
    expect(acceptanceBlock(marker, 'candidate')).toContain(marker)
    expect(inspectAcceptanceMarker('', marker, 'candidate')).toBe('absent')
    expect(inspectAcceptanceMarker(acceptanceBlock(marker, 'candidate'), marker, 'candidate')).toBe('committed')
    const crlfBlock = acceptanceBlock(marker, 'candidate').replaceAll('\n', '\r\n')
    expect(inspectAcceptanceMarker(crlfBlock, marker, 'candidate')).toBe('committed')
    expect(inspectAcceptanceMarker(acceptanceBlock(marker, 'other'), marker, 'candidate')).toBe('conflict')
    expect(inspectAcceptanceMarker(`${acceptanceBlock(marker, 'candidate')}${acceptanceBlock(marker, 'candidate')}`, marker, 'candidate')).toBe('conflict')
    expect(inspectAcceptanceMarker(`${crlfBlock}${crlfBlock}`, marker, 'candidate')).toBe('conflict')
  })

  it('validates all bounded deployment limits', () => {
    expect(resolveConfig({ root: ROOT })).toMatchObject({ root: ROOT })
    for (const field of ['maxRecallBytes', 'maxCandidateBytes', 'maxWriteBytes', 'maxCandidates']) {
      expect(() => resolveConfig({ root: ROOT, [field]: 0 })).toThrow(DiorMemoryError)
      expect(() => resolveConfig({ root: ROOT, [field]: Number.MAX_SAFE_INTEGER })).toThrow(DiorMemoryError)
    }
  })

  it('rejects every credential-shaped candidate form before publication', () => {
    const sensitive = [
      '-----BEGIN PRIVATE KEY-----',
      'OPENAI_API_KEY=abc',
      'secret: abc',
      'token=abc',
      'password: abc',
      'Bearer abcdefghijklmnop',
      'AKIA1234567890ABCDEF',
      'ghp_abcdefghijkl',
      'sk-abcdefghijklmnopqrst',
    ]
    for (const value of sensitive) expect(looksSensitive(value)).toBe(true)
    expect(looksSensitive('prefer short updates')).toBe(false)
    for (const input of [
      null,
      {},
      { content: '' },
      { content: 'x'.repeat(10), extra: true },
      { content: 'x', file: 'bad' },
      { content: 'x', target: 'bad' },
      { content: 'x', file: 'MEMORY.md', target: 'USER.md' },
      { content: 'x', origin: 'unknown' },
      { content: 'x', category: 'unknown' },
      { content: 'x', content2: 'unknown' },
    ]) {
      expect(() => resolveCandidateInput(input, 8)).toThrow(DiorMemoryError)
    }
    expect(resolveCandidateInput({ content: 'x', target: 'USER.md' }, 8)).toEqual({
      content: 'x', file: 'USER.md', origin: 'review', category: 'project',
    })
    expect(resolveCandidateInput({ content: 'x', category: 'skill-domain' }, 8)).toEqual({
      content: 'x', file: 'MEMORY.md', origin: 'review', category: 'skill-domain',
    })
    expect(() => resolveCandidateInput({ content: '123456789' }, 8)).toThrow(DiorMemoryError)
  })

  it('validates compare-and-set controls and all content limits', () => {
    for (const input of [null, {}, { id: '' }, { id: 'x', expectedRevision: 0 }, { id: 'x', expectedRevision: 1.2 }, { id: 'x', candidateId: 'y', expectedRevision: 1 }]) {
      expect(() => resolveCandidateControl(input)).toThrow(DiorMemoryError)
    }
    expect(resolveCandidateControl({ id: 'x', expectedRevision: 1 })).toEqual({ candidateId: 'x', expectedRevision: 1 })
    expect(() => memoryPath(ROOT, '../outside' as never)).toThrow(DiorMemoryError)
  })
})

describe('Dior memory strict fold', () => {
  it('decodes a valid recall and candidate lifecycle', () => {
    const recall = decodeDiorMemoryRecall(recallData())
    expect(recall.sources[0]?.file).toBe('MEMORY.md')
    const pending = decodeDiorMemoryCandidate(candidateData())
    const intent = {
      file: 'MEMORY.md',
      marker: acceptanceMarker(pending.candidate.id, pending.candidate.content),
      contentSha256: pending.candidate.contentSha256,
    }
    const accepting = event('dior/memory/candidate', candidateData({
      candidate: { ...pending.candidate, revision: 2, status: 'accepting' },
      intent,
    }))
    const accepted = event('dior/memory/candidate', candidateData({
      candidate: { ...pending.candidate, revision: 3, status: 'accepted' },
      intent,
      write: {
        file: 'MEMORY.md', marker: intent.marker, beforeSha256: 'b'.repeat(64), afterSha256: 'a'.repeat(64), bytes: 1,
      },
    }))
    const state = foldDiorMemory(SESSION, [
      event('dior/memory/candidate', candidateData()), accepting, accepted,
    ])
    expect(state.candidates.get('memory-candidate-1')?.status).toBe('accepted')
    expect(state.intents.get('memory-candidate-1')?.marker).toBe(intent.marker)
  })

  it('rejects malformed recall provenance and framing', () => {
    const valid = recallData()
    const invalids = [
      null,
      { ...valid, extra: true },
      { ...valid, version: 2 },
      { ...valid, sessionId: '' },
      { ...valid, root: 'relative' },
      { ...valid, content: 1 },
      { ...valid, contentBytes: 0 },
      { ...valid, contentSha256: '0'.repeat(64) },
      { ...valid, sources: 'bad' },
      { ...valid, content: 'tampered' },
      { ...valid, content: 'tampered', contentBytes: utf8Bytes('tampered'), contentSha256: sha256Text('tampered') },
      { ...valid, sources: [{ ...recallSource('MEMORY.md', 'memory'), path: join(ROOT, 'USER.md') }] },
      { ...valid, sources: [{ ...recallSource('MEMORY.md', 'memory'), bytes: 99 }] },
      { ...valid, sources: [{ ...recallSource('MEMORY.md', 'memory'), sha256: '0'.repeat(64) }] },
      { ...valid, sources: [{ ...recallSource('MEMORY.md', 'memory'), truncated: 'no' }] },
      { ...valid, sources: [recallSource('USER.md', 'memory')] },
      { ...valid, sources: [recallSource('MEMORY.md', 'memory'), recallSource('MEMORY.md', 'again')] },
      { ...valid, sources: [{ ...recallSource('MEMORY.md', 'memory'), file: 'unknown' }] },
    ]
    for (const invalid of invalids) expect(() => decodeDiorMemoryRecall(invalid)).toThrow()
  })

  it('rejects malformed candidate events and invalid transitions', () => {
    const valid = candidateData()
    const validCandidate = valid.candidate as Record<string, unknown>
    const validMarker = acceptanceMarker(MemoryCandidateId('memory-candidate-1'), 'candidate')
    const validIntent = { file: 'MEMORY.md', marker: validMarker, contentSha256: sha256Text('candidate') }
    const invalids = [
      null,
      { ...valid, extra: true },
      { ...valid, version: 2 },
      { ...valid, sessionId: '' },
      { ...valid, candidate: null },
      { ...valid, candidate: { ...validCandidate, id: 'other' } },
      { ...valid, candidate: { ...validCandidate, revision: 0 } },
      { ...valid, candidate: { ...validCandidate, file: 'bad' } },
      { ...valid, candidate: { ...validCandidate, content: '' } },
      { ...valid, candidate: { ...validCandidate, contentSha256: '0'.repeat(64) } },
      { ...valid, candidate: { ...validCandidate, origin: 'other' } },
      { ...valid, candidate: { ...validCandidate, category: 'other' } },
      { ...valid, candidate: (() => {
        const { category: _dropped, ...rest } = validCandidate
        return rest
      })() },
      { ...valid, candidate: { ...validCandidate, status: 'other' } },
      { ...valid, candidate: { ...validCandidate, status: 'accepting' } },
      { ...valid, candidate: { ...validCandidate, content: 'x'.repeat(MAX_CANDIDATE_BYTES + 1), contentSha256: sha256Text('x'.repeat(MAX_CANDIDATE_BYTES + 1)) } },
      { ...valid, candidate: { ...validCandidate, content: 'token=secret', contentSha256: sha256Text('token=secret') } },
      { ...valid, candidate: { ...validCandidate, revision: -1 } },
      { ...valid, candidate: { ...validCandidate, contentSha256: 'bad' } },
      { ...valid, candidate: { ...validCandidate, status: 'accepting' }, intent: validIntent, write: { file: 'MEMORY.md', marker: validMarker, afterSha256: 'a'.repeat(64), bytes: 1 } },
      { ...valid, candidate: { ...validCandidate, status: 'accepted' }, intent: validIntent },
      { ...valid, candidate: { ...validCandidate, status: 'pending' }, intent: validIntent },
      { ...valid, candidate: { ...validCandidate, status: 'accepted' }, intent: validIntent, write: { file: 'MEMORY.md', marker: 'wrong', afterSha256: 'a'.repeat(64), bytes: 1 } },
    ]
    for (const invalid of invalids) expect(() => decodeDiorMemoryCandidate(invalid)).toThrow()
    const state = emptyDiorMemoryFoldState(SESSION)
    applyDiorMemoryEvent(state, event('dior/memory/candidate', valid))
    const base = validCandidate
    const invalidInitial = emptyDiorMemoryFoldState(SESSION)
    expect(() => {
      applyDiorMemoryEvent(invalidInitial, event('dior/memory/candidate', candidateData({
        candidate: { ...base, revision: 1, status: 'accepting' }, intent: validIntent,
      })))
    }).toThrow()
    for (const next of [
      { ...base, revision: 1, status: 'pending' },
      { ...base, revision: 3, status: 'rejected' },
      { ...base, revision: 2, file: 'USER.md', status: 'rejected' },
      { ...base, revision: 2, status: 'accepted' },
    ]) {
      expect(() => {
        applyDiorMemoryEvent(state, event('dior/memory/candidate', candidateData({ candidate: next })))
      }).toThrow()
    }

    const accepting = candidateData({ candidate: { ...base, revision: 2, status: 'accepting' }, intent: validIntent })
    applyDiorMemoryEvent(state, event('dior/memory/candidate', accepting))
    expect(() => {
      applyDiorMemoryEvent(state, event('dior/memory/candidate', candidateData({
        candidate: { ...base, revision: 3, status: 'rejected' },
      })))
    }).toThrow()
    const acceptingNext = candidateData({
      candidate: { ...base, revision: 3, status: 'accepted' },
      intent: validIntent,
      write: { file: 'MEMORY.md', marker: validMarker, afterSha256: 'a'.repeat(64), bytes: 1 },
    })
    applyDiorMemoryEvent(state, event('dior/memory/candidate', acceptingNext))
    expect(() => {
      applyDiorMemoryEvent(state, event('dior/memory/candidate', acceptingNext))
    }).toThrow()
    for (const intent of [
      { ...validIntent, file: 'USER.md' },
      { ...validIntent, contentSha256: '0'.repeat(64) },
      { ...validIntent, marker: 'wrong' },
    ]) {
      expect(() => decodeDiorMemoryCandidate(candidateData({
        candidate: { ...base, revision: 2, status: 'accepting' }, intent,
      }))).toThrow()
    }
    for (const write of [
      { file: 'USER.md', marker: validMarker, afterSha256: 'a'.repeat(64), bytes: 1 },
      { file: 'MEMORY.md', marker: validMarker, afterSha256: 'bad', bytes: 1 },
      { file: 'MEMORY.md', marker: validMarker, afterSha256: 'a'.repeat(64), bytes: -1 },
    ]) {
      expect(() => decodeDiorMemoryCandidate(candidateData({
        candidate: { ...base, revision: 3, status: 'accepted' }, intent: validIntent, write,
      }))).toThrow()
    }
  })

  it('applies only same-session projection events and rejects stale revisions', () => {
    const projection = emptyDiorMemoryProjection(SESSION)
    const pending = event('dior/memory/candidate', candidateData())
    const first = applyDiorMemoryProjection(projection, pending)
    expect(first.candidates).toHaveLength(1)
    const foreign = event('dior/memory/candidate', candidateData({ sessionId: SessionId('foreign') }))
    expect(applyDiorMemoryProjection(first, foreign)).toEqual(first)
    const stale = event('dior/memory/candidate', candidateData({
      candidate: { ...(pending.data as { candidate: object }).candidate, revision: 3, status: 'rejected' },
    }))
    expect(applyDiorMemoryProjection(first, stale)).toEqual(first)
    const accepting = event('dior/memory/candidate', candidateData({
      candidate: { ...(pending.data as { candidate: object }).candidate, revision: 2, status: 'accepting' },
      intent: {
        file: 'MEMORY.md',
        marker: acceptanceMarker(MemoryCandidateId('memory-candidate-1'), 'candidate'),
        contentSha256: sha256Text('candidate'),
      },
    }))
    expect(applyDiorMemoryProjection(first, accepting).candidates[0]?.status).toBe('accepting')
    const accepted = applyDiorMemoryProjection(applyDiorMemoryProjection(first, accepting), event('dior/memory/candidate', candidateData({
      candidate: { ...(pending.data as { candidate: object }).candidate, revision: 3, status: 'accepted' },
      intent: {
        file: 'MEMORY.md',
        marker: acceptanceMarker(MemoryCandidateId('memory-candidate-1'), 'candidate'),
        contentSha256: sha256Text('candidate'),
      },
      write: {
        file: 'MEMORY.md',
        marker: acceptanceMarker(MemoryCandidateId('memory-candidate-1'), 'candidate'),
        afterSha256: 'a'.repeat(64),
        bytes: 1,
      },
    })))
    expect(accepted.candidates[0]?.status).toBe('accepted')
    const recall = applyDiorMemoryProjection(first, event('dior/memory/recall', recallData()))
    expect(applyDiorMemoryProjection(recall, event('dior/memory/candidate', candidateData({
      candidate: { ...(pending.data as { candidate: object }).candidate, revision: 2, status: 'rejected' },
    })))).toMatchObject({ lastRecall: recall.lastRecall })
    const foreignRecall = event('dior/memory/recall', recallData({ sessionId: SessionId('foreign') }))
    expect(applyDiorMemoryProjection(recall, foreignRecall)).toEqual(recall)
    expect(applyDiorMemoryProjection(recall, foreign)).toEqual(recall)
    const foreignFold = emptyDiorMemoryFoldState(SESSION)
    applyDiorMemoryEvent(foreignFold, foreign)
    expect(foreignFold.candidates).toHaveLength(0)
    expect(applyDiorMemoryProjection(first, { type: 'other' } as never)).toEqual(first)
  })
})

describe('Dior memory admission and Host filesystem reads', () => {
  it('closes admission, propagates caller abort, and drains active work', async () => {
    const admission = new MemoryAdmission()
    expect(admission.activeCount).toBe(0)
    expect(admission.closing).toBe(false)
    expect(await admission.run(async () => 'ok')).toBe('ok')
    const preAdmission = new MemoryAdmission()
    const preAborted = new AbortController()
    preAborted.abort(new Error('already canceled'))
    await expect(preAdmission.run(async (signal) => {
      signal.throwIfAborted()
      return 'no'
    }, preAborted.signal)).rejects.toThrow('already canceled')
    const caller = new AbortController()
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const pending = admission.run(async (signal) => {
      started.resolve(undefined)
      await release.promise
      signal.throwIfAborted()
      return 'never'
    }, caller.signal)
    await started.promise
    caller.abort(new Error('caller canceled'))
    release.resolve(undefined)
    await expect(pending).rejects.toThrow('caller canceled')
    const activeRelease = Promise.withResolvers<undefined>()
    const activeStarted = Promise.withResolvers<undefined>()
    const active = admission.run(async () => {
      activeStarted.resolve(undefined)
      await activeRelease.promise
      return 'drained'
    })
    await activeStarted.promise
    const draining = admission.dispose()
    const drainingAgain = admission.dispose()
    expect(admission.activeCount).toBe(1)
    activeRelease.resolve(undefined)
    await expect(active).resolves.toBe('drained')
    await draining
    await drainingAgain
    admission.close()
    expect(admission.closing).toBe(true)
    expect(() => { admission.assertOpen() }).toThrow(DiorMemoryError)
    await admission.dispose()
    await admission.dispose()
    expect(() => admission.run(async () => 'no')).toThrow(DiorMemoryError)
  })

  it('covers missing, non-regular, oversized stream, and filesystem errors', async () => {
    const root = await mkdtemp(join('/tmp', 'dsh-dior-memory-io-'))
    const ctx = new Context()
    const fsFiber = await ctx.plugin(FileSystemLocal, { cwd: root })
    try {
      await expect(readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 0)).rejects.toMatchObject({ code: 'DIOR_MEMORY_INVALID_CONFIG' })
      expect(await readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 16)).toBeUndefined()
      const missingContains = vi.spyOn(ctx.fs, 'contains').mockReturnValue(false)
      await expect(readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 16)).rejects.toMatchObject({ code: 'DIOR_MEMORY_SOURCE_REJECTED' })
      missingContains.mockRestore()
      await expect(readTrustedMemoryFile(ctx.fs, join(root, 'missing'), 'MEMORY.md', 16)).rejects.toMatchObject({ code: 'DIOR_MEMORY_SOURCE_REJECTED' })
      const rootFile = join(root, 'not-a-directory')
      await writeFile(rootFile, 'file')
      await expect(readTrustedMemoryFile(ctx.fs, rootFile, 'MEMORY.md', 16)).rejects.toMatchObject({ code: 'DIOR_MEMORY_SOURCE_REJECTED' })
      const rootStat = vi.spyOn(ctx.fs, 'stat').mockResolvedValue({ version: 'v', type: 'file' } as never)
      await expect(readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 16)).rejects.toMatchObject({ code: 'DIOR_MEMORY_SOURCE_REJECTED' })
      rootStat.mockRestore()
      await mkdir(join(root, 'MEMORY.md'))
      await expect(readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 16)).rejects.toMatchObject({ code: 'DIOR_MEMORY_SOURCE_REJECTED' })
      await rm(join(root, 'MEMORY.md'), { recursive: true })
      await writeFile(join(root, 'MEMORY.md'), 'a'.repeat(32))
      const stream = vi.spyOn(ctx.fs, 'streamText').mockResolvedValue((async function* () {
        yield 'é🙂'.repeat(20)
      })())
      const bounded = await readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 8)
      expect(bounded?.truncated).toBe(true)
      expect(bounded?.bytes).toBeLessThanOrEqual(8)
      stream.mockRestore()
      const exactStream = vi.spyOn(ctx.fs, 'streamText').mockResolvedValue((async function* () {
        yield '1234'
        yield '5678'
        yield ''
      })())
      await writeFile(join(root, 'MEMORY.md'), 'small')
      const readBytes = vi.spyOn(ctx.fs, 'readBytes').mockRejectedValueOnce(new FsError('too large', 'FS_TOO_LARGE'))
      const exact = await readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 32)
      expect(exact?.truncated).toBe(false)
      await writeFile(join(root, 'MEMORY.md'), 'a'.repeat(32))
      const boundedExact = await readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 8)
      expect(boundedExact?.truncated).toBe(true)
      readBytes.mockRestore()
      exactStream.mockRestore()
      vi.spyOn(ctx.fs, 'streamText').mockResolvedValue((async function* () {
        yield 1 as never
      })())
      await expect(readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 8)).rejects.toMatchObject({ code: 'DIOR_MEMORY_RECALL_FAILED' })
      vi.restoreAllMocks()
      vi.spyOn(ctx.fs, 'readBytes').mockRejectedValueOnce(new Error('read failed'))
      await expect(readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 64)).rejects.toMatchObject({ code: 'DIOR_MEMORY_RECALL_FAILED' })
      vi.restoreAllMocks()
      const contains = vi.spyOn(ctx.fs, 'contains').mockReturnValue(false)
      await expect(readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 64)).rejects.toMatchObject({ code: 'DIOR_MEMORY_SOURCE_REJECTED' })
      contains.mockRestore()
      const controller = new AbortController()
      expect(await readTrustedMemoryFile(ctx.fs, root, 'MEMORY.md', 64, controller.signal)).toBeDefined()
    } finally {
      await fsFiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
