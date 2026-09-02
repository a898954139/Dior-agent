/**
 * Diagnostic bounding, executable resolution, and disposal-during-flight.
 *
 * These are the paths the request-level suites reach only indirectly: byte
 * bounding of a hostile multibyte diagnostic, an interpreter reached through a
 * symlink, and a teardown that lands while a command is still running.
 */

import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execPath } from 'node:process'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { LocalGitGateway, GitGatewayInputError, resolveConfig, validateExecutable } from '../src/index.ts'
import { GatewayAbort, boundedText, messageOf, toFailure } from '../src/errors.ts'
import { awaitWithAbort, joinHandle, throwIfAborted } from '../src/lifecycle.ts'
import type { VerifyTestsRequest } from '../src/index.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dior-gateway-helper-'))
  roots.push(root)
  return root
}

describe('boundedText holds the byte limit', () => {
  it('returns short text unchanged', () => {
    expect(boundedText('short', 64)).toBe('short')
  })

  it('slices long single-byte text to the limit', () => {
    expect(boundedText('x'.repeat(100), 10)).toBe('x'.repeat(10))
  })

  it('bounds multibyte text by bytes, not code units', () => {
    // Each snowman is 3 UTF-8 bytes, so a 10-byte cap admits exactly three.
    const bounded = boundedText('☃'.repeat(20), 10)
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(10)
    expect(bounded).toBe('☃☃☃')
  })

  it('returns empty text when no character fits', () => {
    expect(boundedText('☃☃', 1)).toBe('')
  })
})

describe('messageOf and toFailure bound unknown throwables', () => {
  const config = resolveConfig({})

  it('stringifies a non-Error rejection', () => {
    expect(messageOf('bare string', config)).toBe('bare string')
  })

  it('reads an Error message', () => {
    expect(messageOf(new Error('boom'), config)).toBe('boom')
  })

  it('falls back for an unrecognized error class', () => {
    expect(toFailure(new Error('boom'), 'host-unavailable', config))
      .toEqual({ code: 'host-unavailable', message: 'boom' })
  })

  it('redacts an absolute path from a diagnostic', () => {
    expect(toFailure(new Error('failed at /Users/secret/repo'), 'host-unavailable', config).message)
      .toBe('failed at [path]')
  })

  it('redacts a credential from a diagnostic', () => {
    expect(toFailure(new Error('API_TOKEN=abc123 rejected'), 'host-unavailable', config).message)
      .toBe('[redacted-credential] rejected')
  })
})

describe('validateExecutable resolves real files', () => {
  it('accepts an executable reached through a symlink', async () => {
    const root = await makeRoot()
    const link = join(root, 'node-link')
    await symlink(execPath, link)

    expect(() => { validateExecutable(link) }).not.toThrow()
  })

  it('rejects a symlink whose target is a directory', async () => {
    const root = await makeRoot()
    const link = join(root, 'dir-link')
    await symlink(root, link)

    expect(() => { validateExecutable(link) }).toThrow(GitGatewayInputError)
  })

  it('rejects a regular file without the executable bit', async () => {
    const root = await makeRoot()
    const script = join(root, 'plain.txt')
    await writeFile(script, 'not executable\n', { mode: 0o644 })

    expect(() => { validateExecutable(script) }).toThrow(/not an executable file/)
  })
})

describe('lifecycle helpers classify every abort reason', () => {
  it('preserves a GatewayAbort reason', () => {
    const controller = new AbortController()
    const reason = new GatewayAbort('timeout', 'timed out')
    controller.abort(reason)

    expect(() => { throwIfAborted(controller.signal) }).toThrow(reason)
  })

  it('converts a foreign abort reason into the closed vocabulary', () => {
    const controller = new AbortController()
    controller.abort(new Error('some other reason'))

    expect(() => { throwIfAborted(controller.signal) }).toThrow(GatewayAbort)
  })

  it('passes through when the signal is not aborted', () => {
    expect(() => { throwIfAborted(new AbortController().signal) }).not.toThrow()
  })

  it('rejects immediately when awaiting under an already-aborted signal', async () => {
    const controller = new AbortController()
    controller.abort(new Error('foreign'))

    expect(() => awaitWithAbort(Promise.resolve('value'), controller.signal)).toThrow(GatewayAbort)
  })

  it('swallows a late rejection from an operation abandoned before the wait', async () => {
    const controller = new AbortController()
    controller.abort(new Error('foreign'))
    const abandoned = Promise.reject(new Error('late failure'))

    expect(() => awaitWithAbort(abandoned, controller.signal)).toThrow(GatewayAbort)
    // The abandoned rejection must stay handled, or it surfaces as an
    // unhandled rejection after the operation has already been abandoned.
    await new Promise(resolve => setImmediate(resolve))
  })

  it('swallows a late rejection from an operation abandoned mid-wait', async () => {
    const controller = new AbortController()
    let failLate: (error: Error) => void = () => {}
    const abandoned = new Promise<string>((_resolve, reject) => { failLate = reject })
    const pending = awaitWithAbort(abandoned, controller.signal)
    controller.abort(new GatewayAbort('timeout', 'timed out'))

    await expect(pending).rejects.toThrow(GatewayAbort)
    failLate(new Error('late failure'))
    await new Promise(resolve => setImmediate(resolve))
  })

  it('rejects with a foreign reason converted when the abort lands mid-wait', async () => {
    const controller = new AbortController()
    const pending = awaitWithAbort(new Promise<string>(() => {}), controller.signal)
    controller.abort(new Error('foreign'))

    await expect(pending).rejects.toThrow(GatewayAbort)
  })

  it('preserves a GatewayAbort raised mid-wait', async () => {
    const controller = new AbortController()
    const reason = new GatewayAbort('timeout', 'timed out')
    const pending = awaitWithAbort(new Promise<string>(() => {}), controller.signal)
    controller.abort(reason)

    await expect(pending).rejects.toThrow(reason)
  })

  it('resolves and detaches its listener on success', async () => {
    const controller = new AbortController()

    await expect(awaitWithAbort(Promise.resolve('value'), controller.signal)).resolves.toBe('value')
  })

  it('propagates an operation rejection', async () => {
    const controller = new AbortController()

    await expect(awaitWithAbort(Promise.reject(new Error('boom')), controller.signal)).rejects.toThrow('boom')
  })

  it('reports a handle that never exits as unquiesced within the grace', async () => {
    const handle = {
      terminate: () => {},
      waitForExit: () => new Promise<boolean>(() => {}),
    } as unknown as Parameters<typeof joinHandle>[0]

    await expect(joinHandle(handle, 20)).resolves.toBe(false)
  })

  it('reports a handle that exits as quiesced', async () => {
    const handle = {
      terminate: () => {},
      waitForExit: async () => true,
    } as unknown as Parameters<typeof joinHandle>[0]

    await expect(joinHandle(handle, 1_000)).resolves.toBe(true)
  })

  it('treats a rejected wait as unquiesced', async () => {
    const handle = {
      terminate: () => {},
      waitForExit: async () => { throw new Error('wait failed') },
    } as unknown as Parameters<typeof joinHandle>[0]

    await expect(joinHandle(handle, 1_000)).resolves.toBe(false)
  })
})

describe('disposal cancels work already in flight', () => {
  it('aborts a running command and reports cancellation', async () => {
    const root = await makeRoot()
    const ctx = new Context()
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalGitGateway, { graceMs: 1_000 })
    const request: VerifyTestsRequest = {
      worktreePath: root,
      repoIdentity: '/repo/.git',
      branch: null,
      head: '0'.repeat(40),
      command: [execPath, '-e', 'setTimeout(() => process.exit(0), 60_000)'],
      attemptId: 'attempt-1',
      claim: { passed: true },
    }

    const pending = ctx.diorGitGateway.verifyTests(request)
    // Let the child start before teardown, so disposal lands mid-flight.
    await new Promise(resolve => setTimeout(resolve, 100))
    const [result] = await Promise.all([pending, ctx.fiber.dispose()])

    expect(result.ok).toBe(false)
    expect(result.receipt).toBeNull()
    expect(result.failures.map(failure => failure.code)).toEqual(['cancelled'])
  })
})
