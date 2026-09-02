/**
 * Commit, push, and pull-request creation against real repositories.
 *
 * These run real Git in temporary directories with a local bare remote, so the
 * probe-then-act behavior is proven against actual repository state rather
 * than against a mock's recollection of what was asked of it.
 */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { VerificationReceipt } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import { LocalGitGateway, RUN_TRAILER_KEY } from '../src/index.ts'
import type {
  Config,
  DiorGitGateway,
  GateEvidence,
  GitCommitRequest,
  GitPushRequest,
  PullRequestCreateRequest,
  PullRequestOpen,
  PullRequestQuery,
  PullRequestTransport,
} from '../src/index.ts'

const roots: string[] = []
const contexts: Context[] = []
let gitPath = ''

/** Locate the host Git once; every test needs its exact absolute path. */
beforeAll(() => {
  gitPath = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
})

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** Run Git directly in a fixture, outside the gateway, to set up or inspect state. */
function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync(gitPath, [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: cwd,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  })
}

/** One temp directory registered for cleanup. */
async function tempDir(prefix: string): Promise<string> {
  // macOS resolves `os.tmpdir()` through a symlink, and the gateway requires an
  // exact canonical executable path, so canonicalize the fixture root here.
  const root = realpathSync(await mkdtemp(join(tmpdir(), prefix)))
  roots.push(root)
  return root
}

/** A real work repository on a task branch, with a bare remote named `origin`. */
async function makeRepo(): Promise<{ readonly work: string; readonly remote: string; readonly branch: string }> {
  const root = await tempDir('dsh-dior-git-')
  const work = join(root, 'work')
  const remote = join(root, 'remote.git')
  await mkdir(work, { recursive: true })
  git(work, 'init', '--initial-branch=main')
  git(work, 'config', 'user.name', 'Fixture')
  git(work, 'config', 'user.email', 'fixture@example.invalid')
  await writeFile(join(work, 'seed.txt'), 'seed\n')
  git(work, 'add', 'seed.txt')
  git(work, 'commit', '--message', 'chore: seed')
  git(root, 'init', '--bare', '--initial-branch=main', remote)
  git(work, 'remote', 'add', 'origin', remote)
  git(work, 'push', 'origin', 'main')
  const branch = 'dior/task/run-1/attempt-1'
  git(work, 'checkout', '-b', branch)
  return { work, remote, branch }
}

/** Mount the gateway over the real local subprocess runtime. */
async function makeGateway(config: Config = {}, transport?: PullRequestTransport): Promise<DiorGitGateway> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(class extends LocalGitGateway {
    constructor(pluginCtx: Context, pluginConfig?: Config) {
      super(pluginCtx, pluginConfig, transport)
    }
  }, { gitPath, ...config })
  return ctx.diorGitGateway
}

/** One passing receipt for a named gate. */
function gate(name: string, passed = true): GateEvidence {
  const receipt: VerificationReceipt = {
    kind: 'test',
    target: { worktreePath: '/w', repoIdentity: '/repo/.git', branch: null, head: 'b'.repeat(40) },
    outcome: { passed, failureCodes: passed ? [] : ['test-command-failed'] },
    producingAttemptId: 'attempt-1' as VerificationReceipt['producingAttemptId'],
    timestamp: '2026-01-01T00:00:00.000Z',
  }
  return { name, receipt }
}

/** A commit request against one worktree, defaulting every field. */
function commitRequest(work: string, overrides: Partial<GitCommitRequest> = {}): GitCommitRequest {
  return {
    worktreePath: work,
    runId: 'run-1',
    nodeId: 'implement' as GitCommitRequest['nodeId'],
    attemptId: 'attempt-1' as GitCommitRequest['attemptId'],
    commitType: 'feat',
    commitScope: 'gateway',
    subject: 'add the change',
    bodyParagraphs: ['This change was produced by a Dior-agent node.'],
    gates: [gate('test')],
    expectedPaths: ['change.txt'],
    authorName: 'Dior Agent',
    authorEmail: 'dior@example.invalid',
    ...overrides,
  }
}

/** Write one expected file so the worktree has something to commit. */
async function stageableChange(work: string, name = 'change.txt'): Promise<void> {
  await writeFile(join(work, name), `${name} content\n`)
}

describe('commit follows the Lore protocol and stages only the allowlist', () => {
  it('creates a commit whose message carries the subject, body, checks, and trailer', async () => {
    const { work } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()

    const result = await gateway.commit(commitRequest(work))

    expect(result.failures).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.alreadyPresent).toBe(false)
    expect(result.commit).toMatch(/^[0-9a-f]{40,64}$/)
    const message = result.message ?? ''
    expect(message.split('\n')[0]).toBe('feat(gateway): add the change')
    expect(message).toContain('This change was produced by a Dior-agent node.')
    expect(message).toContain('Checks run:\n- test: passed')
    expect(message).toContain(`${RUN_TRAILER_KEY}: run-1/attempt-1`)
  })

  it('lists only gates backed by a receipt, in the order supplied', async () => {
    const { work } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()

    const result = await gateway.commit(commitRequest(work, {
      gates: [gate('typecheck'), gate('test', false)],
    }))

    expect(result.message).toContain('Checks run:\n- typecheck: passed\n- test: failed')
  })

  it('commits with no checks when no receipt was supplied', async () => {
    const { work } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()

    const result = await gateway.commit(commitRequest(work, { gates: [] }))

    expect(result.ok).toBe(true)
    expect(result.message).toContain('Checks run:\n- none')
  })

  it('stages exactly the allowlisted paths', async () => {
    const { work } = await makeRepo()
    await stageableChange(work, 'change.txt')
    await stageableChange(work, 'second.txt')
    const gateway = await makeGateway()

    const result = await gateway.commit(commitRequest(work, { expectedPaths: ['change.txt', 'second.txt'] }))

    expect(result.ok).toBe(true)
    const files = git(work, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort()
    expect(files).toEqual(['change.txt', 'second.txt'])
  })

  it('refuses when the worktree carries a dirty path outside the allowlist', async () => {
    const { work } = await makeRepo()
    await stageableChange(work, 'change.txt')
    await stageableChange(work, 'unexpected.txt')
    const gateway = await makeGateway()

    const result = await gateway.commit(commitRequest(work, { expectedPaths: ['change.txt'] }))

    expect(result.ok).toBe(false)
    expect(result.commit).toBeNull()
    expect(result.failures.map(failure => failure.code)).toEqual(['unexpected-paths'])
    expect(git(work, 'rev-list', '--count', 'HEAD').trim()).toBe('1')
  })

  it('refuses when the worktree has nothing to commit', async () => {
    const { work } = await makeRepo()
    const gateway = await makeGateway()

    const result = await gateway.commit(commitRequest(work))

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['nothing-to-commit'])
  })

  it('reports a git failure when the worktree is not a repository', async () => {
    const empty = await tempDir('dsh-dior-empty-')
    const gateway = await makeGateway()

    const result = await gateway.commit(commitRequest(empty))

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['git-failed'])
  })

  it('refuses every Git operation when no Git executable is configured', async () => {
    const { work } = await makeRepo()
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalGitGateway)

    const result = await ctx.diorGitGateway.commit(commitRequest(work))

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['git-executable-invalid'])
  })
})

describe('commit is probe-then-act, never blind retry', () => {
  it('makes a second attempt with the same trailer a no-op', async () => {
    const { work } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()

    const first = await gateway.commit(commitRequest(work))
    const second = await gateway.commit(commitRequest(work))

    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(second.alreadyPresent).toBe(true)
    expect(second.commit).toBe(first.commit)
    expect(git(work, 'rev-list', '--count', 'HEAD').trim()).toBe('2')
  })

  it('probes before the allowlist check, so a recovered commit succeeds on a dirtied worktree', async () => {
    const { work } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()
    const first = await gateway.commit(commitRequest(work))
    // A crash after the commit could leave later, unrelated work in the tree.
    await stageableChange(work, 'unexpected.txt')

    const recovered = await gateway.commit(commitRequest(work))

    expect(recovered.ok).toBe(true)
    expect(recovered.alreadyPresent).toBe(true)
    expect(recovered.commit).toBe(first.commit)
  })

  it('a commit whose BODY spells another attempt trailer does not satisfy that attempt probe', async () => {
    const { work } = await makeRepo()
    const gateway = await makeGateway()
    // A commit the gateway did not render, whose prose body carries a line
    // reading as attempt-2's trailer while its real trailer names attempt-1.
    await writeFile(join(work, 'forged.txt'), 'forged\n')
    git(work, 'add', 'forged.txt')
    git(work, 'commit', '--message', [
      'feat(gateway): forged body',
      '',
      `body prose\n${RUN_TRAILER_KEY}: run-1/attempt-2\nmore prose`,
      '',
      `${RUN_TRAILER_KEY}: run-1/attempt-1`,
    ].join('\n'))
    const forged = git(work, 'rev-parse', 'HEAD').trim()
    await stageableChange(work)

    const result = await gateway.commit(commitRequest(work, {
      attemptId: 'attempt-2' as GitCommitRequest['attemptId'],
    }))

    expect(result.ok).toBe(true)
    expect(result.alreadyPresent).toBe(false)
    expect(result.commit).not.toBe(forged)
    expect(result.message ?? '').toContain(`${RUN_TRAILER_KEY}: run-1/attempt-2`)
  })

  it('a genuine trailer still satisfies the probe on a commit that also names an attempt mid-body', async () => {
    const { work } = await makeRepo()
    const gateway = await makeGateway()
    await writeFile(join(work, 'forged.txt'), 'forged\n')
    git(work, 'add', 'forged.txt')
    git(work, 'commit', '--message', [
      'feat(gateway): forged body',
      '',
      `body prose\n${RUN_TRAILER_KEY}: run-1/attempt-2\nmore prose`,
      '',
      `${RUN_TRAILER_KEY}: run-1/attempt-1`,
    ].join('\n'))
    const genuine = git(work, 'rev-parse', 'HEAD').trim()
    await stageableChange(work)

    const result = await gateway.commit(commitRequest(work))

    expect(result.ok).toBe(true)
    expect(result.alreadyPresent).toBe(true)
    expect(result.commit).toBe(genuine)
  })

  it('treats a different attempt as a different mutation', async () => {
    const { work } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()

    const first = await gateway.commit(commitRequest(work))
    await stageableChange(work, 'second.txt')
    const second = await gateway.commit(commitRequest(work, {
      attemptId: 'attempt-2' as GitCommitRequest['attemptId'],
      expectedPaths: ['second.txt'],
    }))

    expect(second.ok).toBe(true)
    expect(second.alreadyPresent).toBe(false)
    expect(second.commit).not.toBe(first.commit)
  })
})

describe('push publishes the task branch and never forces', () => {
  /** Build a push request naming the worktree's current branch and head. */
  function pushRequest(work: string, branch: string, overrides: Partial<GitPushRequest> = {}): GitPushRequest {
    return {
      worktreePath: work,
      nodeId: 'implement' as GitPushRequest['nodeId'],
      remote: 'origin',
      branch,
      head: git(work, 'rev-parse', 'HEAD').trim(),
      ...overrides,
    }
  }

  it('publishes the branch to the bare remote', async () => {
    const { work, remote, branch } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()
    await gateway.commit(commitRequest(work))

    const result = await gateway.push(pushRequest(work, branch))

    expect(result.failures).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.ref).toBe(`refs/heads/${branch}`)
    expect(result.alreadyPresent).toBe(false)
    expect(git(remote, 'rev-parse', branch).trim()).toBe(result.remoteHead)
  })

  it('makes a second push a no-op once the remote already stands at this head', async () => {
    const { work, branch } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()
    await gateway.commit(commitRequest(work))
    const first = await gateway.push(pushRequest(work, branch))

    const second = await gateway.push(pushRequest(work, branch))

    expect(second.ok).toBe(true)
    expect(second.alreadyPresent).toBe(true)
    expect(second.remoteHead).toBe(first.remoteHead)
  })

  it('fails closed when the remote branch moved to another commit', async () => {
    const { work, remote, branch } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()
    await gateway.commit(commitRequest(work))
    await gateway.push(pushRequest(work, branch))
    // Another writer advances the remote branch behind this run's back.
    const other = await tempDir('dsh-dior-other-')
    git(other, 'clone', remote, join(other, 'clone'))
    const clone = join(other, 'clone')
    git(clone, 'config', 'user.name', 'Other')
    git(clone, 'config', 'user.email', 'other@example.invalid')
    git(clone, 'checkout', branch)
    await writeFile(join(clone, 'other.txt'), 'other\n')
    git(clone, 'add', 'other.txt')
    git(clone, 'commit', '--message', 'chore: other')
    git(clone, 'push', 'origin', branch)

    await stageableChange(work, 'second.txt')
    const advanced = await gateway.commit(commitRequest(work, {
      attemptId: 'attempt-2' as GitCommitRequest['attemptId'],
      expectedPaths: ['second.txt'],
    }))
    const result = await gateway.push(pushRequest(work, branch, { head: advanced.commit ?? '' }))

    expect(result.ok).toBe(false)
    expect(result.ref).toBeNull()
    expect(result.failures.map(failure => failure.code)).toEqual(['remote-diverged'])
  })

  it('refuses a push naming a branch the worktree is not on', async () => {
    const { work, branch } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()
    await gateway.commit(commitRequest(work))

    const result = await gateway.push(pushRequest(work, branch, { branch: 'some-other-branch' }))

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['git-failed'])
  })

  it('refuses a push naming a commit the worktree head is not at', async () => {
    const { work, branch } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()
    await gateway.commit(commitRequest(work))

    const result = await gateway.push(pushRequest(work, branch, { head: 'c'.repeat(40) }))

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['git-failed'])
  })

  it('reports a git failure when the remote does not exist', async () => {
    const { work, branch } = await makeRepo()
    await stageableChange(work)
    const gateway = await makeGateway()
    await gateway.commit(commitRequest(work))

    const result = await gateway.push(pushRequest(work, branch, { remote: 'absent' }))

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['git-failed'])
  })
})

describe('pull request creation probes the transport first', () => {
  /** A transport double recording every call it received. */
  function recordingTransport(existing: string | null = null): PullRequestTransport & {
    readonly finds: PullRequestQuery[]
    readonly opens: PullRequestOpen[]
  } {
    const finds: PullRequestQuery[] = []
    const opens: PullRequestOpen[] = []
    return {
      finds,
      opens,
      find: (query: PullRequestQuery) => {
        finds.push(query)
        return Promise.resolve(existing)
      },
      open: (request: PullRequestOpen) => {
        opens.push(request)
        return Promise.resolve('https://forge.invalid/pull/1')
      },
    }
  }

  /** A pull request request against one worktree. */
  function prRequest(work: string, branch: string, overrides: Partial<PullRequestCreateRequest> = {}): PullRequestCreateRequest {
    return {
      worktreePath: work,
      nodeId: 'implement' as PullRequestCreateRequest['nodeId'],
      branch,
      targetBranch: 'main',
      title: 'feat(gateway): add the change',
      bodyParagraphs: ['What this run produced.'],
      evidence: [gate('test')],
      ...overrides,
    }
  }

  it('opens a request and ends its body with the evidence summary', async () => {
    const { work, branch } = await makeRepo()
    const transport = recordingTransport()
    const gateway = await makeGateway({}, transport)

    const result = await gateway.createPullRequest(prRequest(work, branch))

    expect(result.failures).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.url).toBe('https://forge.invalid/pull/1')
    expect(result.alreadyPresent).toBe(false)
    expect(transport.opens).toHaveLength(1)
    const body = transport.opens[0]?.body ?? ''
    expect(body).toContain('What this run produced.')
    expect(body.trimEnd().split('\n').at(-1)).toContain('- test (test): passed')
  })

  it('opens nothing when a request from this branch is already open', async () => {
    const { work, branch } = await makeRepo()
    const transport = recordingTransport('https://forge.invalid/pull/9')
    const gateway = await makeGateway({}, transport)

    const result = await gateway.createPullRequest(prRequest(work, branch))

    expect(result.ok).toBe(true)
    expect(result.alreadyPresent).toBe(true)
    expect(result.url).toBe('https://forge.invalid/pull/9')
    expect(transport.opens).toEqual([])
  })

  it('passes the branch and target branch to the probe', async () => {
    const { work, branch } = await makeRepo()
    const transport = recordingTransport()
    const gateway = await makeGateway({}, transport)

    await gateway.createPullRequest(prRequest(work, branch))

    expect(transport.finds[0]?.branch).toBe(branch)
    expect(transport.finds[0]?.targetBranch).toBe('main')
  })

  it('reports a transport failure rather than claiming a request exists', async () => {
    const { work, branch } = await makeRepo()
    const gateway = await makeGateway({}, {
      find: () => Promise.resolve(null),
      open: () => Promise.reject(new Error('forge refused')),
    })

    const result = await gateway.createPullRequest(prRequest(work, branch))

    expect(result.ok).toBe(false)
    expect(result.url).toBeNull()
    expect(result.failures).toHaveLength(1)
  })

  it('rejects a transport returning something that is not an https URL', async () => {
    const { work, branch } = await makeRepo()
    const gateway = await makeGateway({}, {
      find: () => Promise.resolve(null),
      open: () => Promise.resolve('not-a-url'),
    })

    const result = await gateway.createPullRequest(prRequest(work, branch))

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['transport-output-invalid'])
  })

  it('rejects a probe returning an invalid URL', async () => {
    const { work, branch } = await makeRepo()
    const gateway = await makeGateway({}, {
      find: () => Promise.resolve('http://insecure.invalid/1'),
      open: () => Promise.resolve('https://forge.invalid/pull/1'),
    })

    const result = await gateway.createPullRequest(prRequest(work, branch))

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['transport-output-invalid'])
  })

  it('refuses when no transport and no client are configured', async () => {
    const { work, branch } = await makeRepo()
    const gateway = await makeGateway()

    const result = await gateway.createPullRequest(prRequest(work, branch))

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['git-executable-invalid'])
  })
})

describe('the package holds no branch-integration operation', () => {
  it('exposes exactly the four operations plus security triggers', async () => {
    const gateway = await makeGateway()
    const names = new Set<string>()
    let proto: object | null = Object.getPrototypeOf(gateway) as object | null
    while (proto !== null && proto !== Object.prototype) {
      for (const key of Object.getOwnPropertyNames(proto)) names.add(key)
      proto = Object.getPrototypeOf(proto) as object | null
    }

    for (const forbidden of ['integrate', 'publish', 'deleteBranch', 'release']) {
      expect(names.has(forbidden)).toBe(false)
    }
    expect(names.has('commit')).toBe(true)
    expect(names.has('push')).toBe(true)
    expect(names.has('createPullRequest')).toBe(true)
    expect(names.has('securityTriggers')).toBe(true)
  })
})
