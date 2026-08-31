/**
 * Durable `dior/git` and `dior/worktree` records, and the default client transport.
 *
 * Model-visible facts must be reconstructable from the session log, so each
 * mutation writes its intent before acting and its outcome after observing
 * one. A failed mutation records the failure rather than leaving a bare intent
 * that a reader could mistake for a success.
 */

import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { LocalGitGateway } from '../src/index.ts'
import type {
  Config,
  DiorGitChange,
  DiorGitGateway,
  DiorWorktreeChange,
  GitCommitRequest,
  PullRequestCreateRequest,
  PullRequestTransport,
} from '../src/index.ts'

const roots: string[] = []
const contexts: Context[] = []
let gitPath = ''

beforeAll(() => {
  gitPath = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
})

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** One appended session event, captured without a real Session. */
interface Appended {
  readonly type: string
  readonly payload: DiorGitChange | DiorWorktreeChange
}

/**
 * An Agent double exposing only the `session.append` the gateway uses.
 *
 * The gateway touches nothing else on the Agent, so a narrower double proves
 * more than a full Session would: it shows exactly which surface is required.
 */
function recordingAgent(): { readonly appended: Appended[]; readonly agent: Parameters<DiorGitGateway['commit']>[1] } {
  const appended: Appended[] = []
  const agent = {
    session: {
      append: (type: string, payload: DiorGitChange | DiorWorktreeChange) => {
        appended.push({ type, payload })
      },
    },
  } as unknown as Parameters<DiorGitGateway['commit']>[1]
  return { appended, agent }
}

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

async function tempDir(prefix: string): Promise<string> {
  // macOS resolves `os.tmpdir()` through a symlink, and the gateway requires an
  // exact canonical executable path, so canonicalize the fixture root here.
  const root = realpathSync(await mkdtemp(join(tmpdir(), prefix)))
  roots.push(root)
  return root
}

/** A real work repository on a task branch with a bare remote. */
async function makeRepo(): Promise<{ readonly work: string; readonly branch: string }> {
  const root = await tempDir('dsh-dior-events-')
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
  return { work, branch }
}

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

function commitRequest(work: string, overrides: Partial<GitCommitRequest> = {}): GitCommitRequest {
  return {
    worktreePath: work,
    runId: 'run-1',
    nodeId: 'implement' as GitCommitRequest['nodeId'],
    attemptId: 'attempt-1' as GitCommitRequest['attemptId'],
    commitType: 'feat',
    commitScope: null,
    subject: 'add the change',
    bodyParagraphs: ['Prose.'],
    gates: [],
    expectedPaths: ['change.txt'],
    authorName: 'Dior Agent',
    authorEmail: 'dior@example.invalid',
    ...overrides,
  }
}

/** Read the git records of one recorded stream. */
function gitRecords(appended: readonly Appended[]): readonly DiorGitChange[] {
  return appended.filter(entry => entry.type === 'dior/git').map(entry => entry.payload as DiorGitChange)
}

describe('commit records its intent before acting and its outcome after', () => {
  it('writes an intent then a successful outcome carrying the commit', async () => {
    const { work } = await makeRepo()
    await writeFile(join(work, 'change.txt'), 'x\n')
    const gateway = await makeGateway()
    const { appended, agent } = recordingAgent()

    const result = await gateway.commit(commitRequest(work), agent)

    const records = gitRecords(appended)
    expect(records).toHaveLength(2)
    expect(records[0]?.phase).toBe('intent')
    expect(records[0]?.ok).toBe(false)
    expect(records[0]?.intent.kind).toBe('git_commit')
    expect(records[0]?.intent.idempotencyKey).toBe('run-1:commit')
    expect(records[1]?.phase).toBe('outcome')
    expect(records[1]?.ok).toBe(true)
    expect(records[1]?.commit).toBe(result.commit)
    expect(records[1]?.alreadyPresent).toBe(false)
  })

  it('records the worktree it observed, with its dirty paths', async () => {
    const { work, branch } = await makeRepo()
    await writeFile(join(work, 'change.txt'), 'x\n')
    const gateway = await makeGateway()
    const { appended, agent } = recordingAgent()

    await gateway.commit(commitRequest(work), agent)

    const worktree = appended.find(entry => entry.type === 'dior/worktree')?.payload as DiorWorktreeChange
    expect(worktree.worktreePath).toBe(work)
    expect(worktree.branch).toBe(branch)
    expect(worktree.changedPaths).toEqual(['change.txt'])
    expect(worktree.unexpectedPaths).toEqual([])
    expect(worktree.nodeId).toBe('implement')
    expect(worktree.attemptId).toBe('attempt-1')
  })

  it('records a failed outcome rather than leaving a bare intent', async () => {
    const { work } = await makeRepo()
    await writeFile(join(work, 'change.txt'), 'x\n')
    await writeFile(join(work, 'surprise.txt'), 'x\n')
    const gateway = await makeGateway()
    const { appended, agent } = recordingAgent()

    await gateway.commit(commitRequest(work), agent)

    const records = gitRecords(appended)
    expect(records[1]?.phase).toBe('outcome')
    expect(records[1]?.ok).toBe(false)
    expect(records[1]?.failureCodes).toEqual(['unexpected-paths'])
    expect(records[1]?.commit).toBeUndefined()
  })

  it('records the already-present outcome of a recovered commit', async () => {
    const { work } = await makeRepo()
    await writeFile(join(work, 'change.txt'), 'x\n')
    const gateway = await makeGateway()
    await gateway.commit(commitRequest(work))
    const { appended, agent } = recordingAgent()

    await gateway.commit(commitRequest(work), agent)

    expect(gitRecords(appended)[1]?.alreadyPresent).toBe(true)
  })

  it('writes no intent for a request rejected during validation', async () => {
    const { work } = await makeRepo()
    const gateway = await makeGateway()
    const { appended, agent } = recordingAgent()

    const result = await gateway.commit(commitRequest(work, { subject: 'a\nb' }), agent)

    expect(result.ok).toBe(false)
    expect(appended).toEqual([])
  })

  it('appends nothing when no Agent is supplied', async () => {
    const { work } = await makeRepo()
    await writeFile(join(work, 'change.txt'), 'x\n')
    const gateway = await makeGateway()

    const result = await gateway.commit(commitRequest(work))

    expect(result.ok).toBe(true)
  })
})

describe('push and pull request record their own intents', () => {
  it('records a push intent and outcome carrying the published ref', async () => {
    const { work, branch } = await makeRepo()
    await writeFile(join(work, 'change.txt'), 'x\n')
    const gateway = await makeGateway()
    const committed = await gateway.commit(commitRequest(work))
    const { appended, agent } = recordingAgent()

    await gateway.push({
      worktreePath: work,
      nodeId: 'implement' as GitCommitRequest['nodeId'],
      remote: 'origin',
      branch,
      head: committed.commit ?? '',
    }, agent)

    const records = gitRecords(appended)
    expect(records[0]?.intent.kind).toBe('git_push')
    expect(records[1]?.ok).toBe(true)
    expect(records[1]?.ref).toBe(`refs/heads/${branch}`)
  })

  it('records a pull request intent and outcome carrying the URL', async () => {
    const { work, branch } = await makeRepo()
    const gateway = await makeGateway({}, {
      find: () => Promise.resolve(null),
      open: () => Promise.resolve('https://forge.invalid/pull/4'),
    })
    const { appended, agent } = recordingAgent()

    await gateway.createPullRequest({
      worktreePath: work,
      nodeId: 'implement' as PullRequestCreateRequest['nodeId'],
      branch,
      targetBranch: 'main',
      title: 'feat: change',
      bodyParagraphs: ['Prose.'],
      evidence: [],
    }, agent)

    const records = gitRecords(appended)
    expect(records[0]?.intent.kind).toBe('pr_create')
    expect(records[1]?.url).toBe('https://forge.invalid/pull/4')
  })

  it('records a failed push outcome with its failure code', async () => {
    const { work, branch } = await makeRepo()
    await writeFile(join(work, 'change.txt'), 'x\n')
    const gateway = await makeGateway()
    await gateway.commit(commitRequest(work))
    const { appended, agent } = recordingAgent()

    await gateway.push({
      worktreePath: work,
      nodeId: 'implement' as GitCommitRequest['nodeId'],
      remote: 'absent',
      branch,
      head: git(work, 'rev-parse', 'HEAD').trim(),
    }, agent)

    expect(gitRecords(appended)[1]?.failureCodes).toEqual(['git-failed'])
  })

  it('records a failed pull request outcome with its failure code', async () => {
    const { work, branch } = await makeRepo()
    const gateway = await makeGateway({}, {
      find: () => Promise.resolve('not-a-url'),
      open: () => Promise.resolve('https://forge.invalid/pull/1'),
    })
    const { appended, agent } = recordingAgent()

    await gateway.createPullRequest({
      worktreePath: work,
      nodeId: 'implement' as PullRequestCreateRequest['nodeId'],
      branch,
      targetBranch: 'main',
      title: 'feat: change',
      bodyParagraphs: [],
      evidence: [],
    }, agent)

    expect(gitRecords(appended)[1]?.failureCodes).toEqual(['transport-output-invalid'])
  })
})

describe('bounded operation lifecycle', () => {
  it('refuses every operation once disposed', async () => {
    const { work, branch } = await makeRepo()
    const ctx = new Context()
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalGitGateway, { gitPath })
    const gateway = ctx.diorGitGateway
    await ctx.fiber.dispose()

    const committed = await gateway.commit(commitRequest(work))
    const pushed = await gateway.push({
      worktreePath: work,
      nodeId: 'implement' as GitCommitRequest['nodeId'],
      remote: 'origin',
      branch,
      head: 'a'.repeat(40),
    })
    const opened = await gateway.createPullRequest({
      worktreePath: work,
      nodeId: 'implement' as PullRequestCreateRequest['nodeId'],
      branch,
      targetBranch: 'main',
      title: 'feat: x',
      bodyParagraphs: [],
      evidence: [],
    })

    for (const result of [committed, pushed, opened]) {
      expect(result.ok).toBe(false)
      expect(result.failures.map(failure => failure.code)).toEqual(['cancelled'])
    }
  })

  it('honours caller cancellation of a pull request', async () => {
    const { work, branch } = await makeRepo()
    const controller = new AbortController()
    const gateway = await makeGateway({}, {
      find: query => new Promise((_resolve, reject) => {
        query.signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      }),
      open: () => Promise.resolve('https://forge.invalid/pull/1'),
    })
    setTimeout(() => { controller.abort() }, 50)

    const result = await gateway.createPullRequest({
      worktreePath: work,
      nodeId: 'implement' as PullRequestCreateRequest['nodeId'],
      branch,
      targetBranch: 'main',
      title: 'feat: x',
      bodyParagraphs: [],
      evidence: [],
      signal: controller.signal,
    })

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['cancelled'])
  })

  it('refuses a request whose signal is already aborted', async () => {
    const { work, branch } = await makeRepo()
    const gateway = await makeGateway({}, {
      find: () => Promise.resolve(null),
      open: () => Promise.resolve('https://forge.invalid/pull/1'),
    })

    const result = await gateway.createPullRequest({
      worktreePath: work,
      nodeId: 'implement' as PullRequestCreateRequest['nodeId'],
      branch,
      targetBranch: 'main',
      title: 'feat: x',
      bodyParagraphs: [],
      evidence: [],
      signal: AbortSignal.abort(),
    })

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['cancelled'])
  })

  it('times out an operation that never settles', async () => {
    const { work, branch } = await makeRepo()
    const gateway = await makeGateway({}, {
      find: () => new Promise(() => {}),
      open: () => Promise.resolve('https://forge.invalid/pull/1'),
    })

    const result = await gateway.createPullRequest({
      worktreePath: work,
      nodeId: 'implement' as PullRequestCreateRequest['nodeId'],
      branch,
      targetBranch: 'main',
      title: 'feat: x',
      bodyParagraphs: [],
      evidence: [],
      timeoutMs: 100,
    })

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['timeout'])
  })
})

describe('the default client transport', () => {
  /** A fake client script standing in for the real forge client. */
  async function fakeClient(body: string): Promise<string> {
    const dir = await tempDir('dsh-dior-client-')
    const path = join(dir, 'client')
    await writeFile(path, `#!/bin/sh\n${body}\n`)
    await chmod(path, 0o755)
    return path
  }

  const prRequest = (work: string, branch: string): PullRequestCreateRequest => ({
    worktreePath: work,
    nodeId: 'implement' as PullRequestCreateRequest['nodeId'],
    branch,
    targetBranch: 'main',
    title: 'feat: change',
    bodyParagraphs: ['Prose.'],
    evidence: [],
  })

  it('reports the URL an existing open request carries', async () => {
    const { work, branch } = await makeRepo()
    const client = await fakeClient('echo \'[{"url":"https://forge.invalid/pull/2"}]\'')
    const gateway = await makeGateway({ pullRequestClientPath: client })

    const result = await gateway.createPullRequest(prRequest(work, branch))

    expect(result.ok).toBe(true)
    expect(result.alreadyPresent).toBe(true)
    expect(result.url).toBe('https://forge.invalid/pull/2')
  })

  it('opens a request when the listing is empty and returns the printed URL', async () => {
    const { work, branch } = await makeRepo()
    const client = await fakeClient(
      'case "$2" in list) echo "[]";; create) echo "https://forge.invalid/pull/3";; esac',
    )
    const gateway = await makeGateway({ pullRequestClientPath: client })

    const result = await gateway.createPullRequest(prRequest(work, branch))

    expect(result.ok).toBe(true)
    expect(result.alreadyPresent).toBe(false)
    expect(result.url).toBe('https://forge.invalid/pull/3')
  })

  it('treats empty listing output as no open request', async () => {
    const { work, branch } = await makeRepo()
    const client = await fakeClient(
      'case "$2" in list) true;; create) echo "https://forge.invalid/pull/5";; esac',
    )
    const gateway = await makeGateway({ pullRequestClientPath: client })

    expect((await gateway.createPullRequest(prRequest(work, branch))).url)
      .toBe('https://forge.invalid/pull/5')
  })

  it('rejects listing output that is not JSON', async () => {
    const { work, branch } = await makeRepo()
    const client = await fakeClient('echo not-json')
    const gateway = await makeGateway({ pullRequestClientPath: client })

    const result = await gateway.createPullRequest(prRequest(work, branch))

    expect(result.failures.map(failure => failure.code)).toEqual(['transport-output-invalid'])
  })

  it('rejects listing output that is not a JSON array', async () => {
    const { work, branch } = await makeRepo()
    const client = await fakeClient('echo \'{"url":"https://forge.invalid/1"}\'')
    const gateway = await makeGateway({ pullRequestClientPath: client })

    expect((await gateway.createPullRequest(prRequest(work, branch))).failures.map(f => f.code))
      .toEqual(['transport-output-invalid'])
  })

  it('rejects a listing entry that is not an object', async () => {
    const { work, branch } = await makeRepo()
    const client = await fakeClient('echo \'["https://forge.invalid/1"]\'')
    const gateway = await makeGateway({ pullRequestClientPath: client })

    expect((await gateway.createPullRequest(prRequest(work, branch))).failures.map(f => f.code))
      .toEqual(['transport-output-invalid'])
  })

  it('rejects a listing entry carrying no URL', async () => {
    const { work, branch } = await makeRepo()
    const client = await fakeClient('echo \'[{"number":1}]\'')
    const gateway = await makeGateway({ pullRequestClientPath: client })

    expect((await gateway.createPullRequest(prRequest(work, branch))).failures.map(f => f.code))
      .toEqual(['transport-output-invalid'])
  })

  it('rejects a creation that prints nothing', async () => {
    const { work, branch } = await makeRepo()
    const client = await fakeClient('case "$2" in list) echo "[]";; create) true;; esac')
    const gateway = await makeGateway({ pullRequestClientPath: client })

    expect((await gateway.createPullRequest(prRequest(work, branch))).failures.map(f => f.code))
      .toEqual(['transport-output-invalid'])
  })

  it('reports a git failure when the client exits non-zero', async () => {
    const { work, branch } = await makeRepo()
    const client = await fakeClient('exit 7')
    const gateway = await makeGateway({ pullRequestClientPath: client })

    expect((await gateway.createPullRequest(prRequest(work, branch))).failures.map(f => f.code))
      .toEqual(['git-failed'])
  })

  it('rejects a listing that overran the configured output bound', async () => {
    const { work, branch } = await makeRepo()
    const client = await fakeClient('printf \'[\'; for i in $(seq 1 400); do printf \'{"url":"https://forge.invalid/%s"},\' "$i"; done; printf \'{"url":"https://forge.invalid/x"}]\'')
    const gateway = await makeGateway({ pullRequestClientPath: client, maxOutputBytes: 512 })

    // The stream cap truncates the listing, which then fails to parse as JSON;
    // a truncated listing is never read as "no open request".
    expect((await gateway.createPullRequest(prRequest(work, branch))).failures).toHaveLength(1)
  })

  it('refuses when the configured client is not executable', async () => {
    const { work, branch } = await makeRepo()
    const dir = await tempDir('dsh-dior-noexec-')
    const path = join(dir, 'client')
    await writeFile(path, 'not executable')
    const gateway = await makeGateway({ pullRequestClientPath: path })

    expect((await gateway.createPullRequest(prRequest(work, branch))).failures.map(f => f.code))
      .toEqual(['git-executable-invalid'])
  })
})
