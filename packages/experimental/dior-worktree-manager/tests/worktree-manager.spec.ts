import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { execFile as execFileCallback, execFileSync } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { LocalWorktreeManager } from '../src/index.ts'
import type { Config, DiorWorktreeManager } from '../src/index.ts'
import { DiorWorktreeRunId } from '../src/types.ts'
import type {
  WorktreeCreateRequest,
  WorktreeManagerErrorCode,
} from '../src/types.ts'

const execFile = promisify(execFileCallback)
const GIT_PATH = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFile('git', args, { cwd, encoding: 'utf8' })
  return result.stdout.trim()
}

interface Fixture {
  /** Primary checkout. */
  readonly repositoryPath: string
  /** Canonical Git common directory of the primary checkout. */
  readonly repoIdentity: string
  /** Managed worktree root, a sibling of the primary checkout. */
  readonly worktreeRoot: string
  /** Base branch every create starts from. */
  readonly baseRef: string
}

/** Build a real temp repository with a fixed identity and one commit on `main`. */
async function makeFixture(): Promise<Fixture> {
  const enclosing = await mkdtemp(join(tmpdir(), 'dsh-dior-manager-'))
  roots.push(enclosing)
  const repositoryPath = await realpath(join(enclosing, 'repo'))
    .catch(async () => {
      await mkdir(join(enclosing, 'repo'))
      return realpath(join(enclosing, 'repo'))
    })
  await git(repositoryPath, 'init', '--quiet', '--initial-branch', 'main')
  await git(repositoryPath, 'config', 'user.email', 'dior@example.invalid')
  await git(repositoryPath, 'config', 'user.name', 'Dior test')
  await writeFile(join(repositoryPath, 'tracked.txt'), 'tracked\n')
  await git(repositoryPath, 'add', '--', 'tracked.txt')
  await git(repositoryPath, 'commit', '--quiet', '-m', 'fixture')
  const repoIdentity = await realpath(resolve(repositoryPath, await git(repositoryPath, 'rev-parse', '--git-common-dir')))
  const worktreeRoot = join(await realpath(enclosing), 'worktrees')
  return { repositoryPath, repoIdentity, worktreeRoot, baseRef: 'main' }
}

/** Mount the local manager over the real local subprocess runtime. */
async function makeManager(fixture: Fixture, overrides: Record<string, unknown> = {}): Promise<DiorWorktreeManager> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalWorktreeManager, {
    gitPath: GIT_PATH,
    worktreeRoot: fixture.worktreeRoot,
    ...overrides,
  })
  return ctx.diorWorktreeManager
}

function createRequest(fixture: Fixture, attemptOrdinal = 1, runId = 'run-alpha'): WorktreeCreateRequest {
  return {
    repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
    baseRef: fixture.baseRef,
    runId: DiorWorktreeRunId(runId),
    attemptOrdinal,
  }
}

/** Assert a result failed with exactly the expected closed code. */
function expectFailure(
  result: { ok: boolean; failures: readonly { code: WorktreeManagerErrorCode }[] },
  code: WorktreeManagerErrorCode,
): void {
  expect(result.ok).toBe(false)
  expect(result.failures.map(failure => failure.code)).toContain(code)
}

describe('create', () => {
  it('creates an isolated worktree on a unique task branch', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)

    const result = await manager.create(createRequest(fixture))

    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    const identity = result.identity
    expect(identity).not.toBeNull()
    expect(identity?.branch).toBe('dior/task/run-alpha/attempt-1')
    expect(identity?.worktreePath.startsWith(fixture.worktreeRoot)).toBe(true)
    expect(existsSync(join(identity?.worktreePath ?? '', 'tracked.txt'))).toBe(true)
    expect(identity?.head).toBe(await git(fixture.repositoryPath, 'rev-parse', 'main'))
    expect(identity?.baseCommit).toBe(identity?.head)
    // The primary checkout keeps its own branch; the task branch is elsewhere.
    expect(await git(fixture.repositoryPath, 'branch', '--show-current')).toBe('main')
  })

  it('gives attempt N+1 a fresh worktree rather than reusing a dirty predecessor', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)

    const first = await manager.create(createRequest(fixture, 1))
    expect(first.ok).toBe(true)
    await writeFile(join(first.identity?.worktreePath ?? '', 'scratch.txt'), 'left behind\n')

    const second = await manager.create(createRequest(fixture, 2))

    expect(second.ok).toBe(true)
    expect(second.identity?.worktreePath).not.toBe(first.identity?.worktreePath)
    expect(second.identity?.branch).toBe('dior/task/run-alpha/attempt-2')
    expect(existsSync(join(second.identity?.worktreePath ?? '', 'scratch.txt'))).toBe(false)
  })

  it('honors a configured branch prefix', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture, { branchPrefix: 'custom/lane' })

    const result = await manager.create(createRequest(fixture))

    expect(result.identity?.branch).toBe('custom/lane/run-alpha/attempt-1')
  })

  it('rejects re-creating the same attempt rather than reopening it', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    expect((await manager.create(createRequest(fixture))).ok).toBe(true)

    const again = await manager.create(createRequest(fixture))

    // Both the branch and the directory survive, so the branch check fires first.
    expectFailure(again, 'branch-already-exists')
  })

  it('rejects an attempt whose branch exists without its worktree', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    await git(fixture.repositoryPath, 'branch', 'dior/task/run-alpha/attempt-1', 'main')

    expectFailure(await manager.create(createRequest(fixture)), 'branch-already-exists')
  })

  it('rejects an attempt whose worktree directory is already occupied', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    // A crashed predecessor can leave the directory without registering a branch.
    await mkdir(join(fixture.worktreeRoot, 'run-alpha-attempt-1'), { recursive: true })

    expectFailure(await manager.create(createRequest(fixture)), 'worktree-path-occupied')
  })

  it('rejects a repository whose identity does not match the expectation', async () => {
    const fixture = await makeFixture()
    const other = await makeFixture()
    const manager = await makeManager(fixture)

    const result = await manager.create({
      ...createRequest(fixture),
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: other.repoIdentity },
    })

    expectFailure(result, 'repo-identity-mismatch')
  })

  it('rejects a path that is not a repository', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const plain = join(await realpath(tmpdir()), `dsh-dior-plain-${process.pid}`)
    await mkdir(plain, { recursive: true })
    roots.push(plain)

    const result = await manager.create({
      ...createRequest(fixture),
      repo: { repositoryPath: plain, repoIdentity: fixture.repoIdentity },
    })

    expect(result.ok).toBe(false)
    expect(result.identity).toBeNull()
  })

  it('rejects a base ref that does not resolve to a commit', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)

    expectFailure(await manager.create({ ...createRequest(fixture), baseRef: 'no-such-branch' }), 'git-failed')
  })

  it('rejects a relative repository path before touching Git', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)

    const result = await manager.create({
      ...createRequest(fixture),
      repo: { repositoryPath: 'relative/repo', repoIdentity: fixture.repoIdentity },
    })

    expectFailure(result, 'path-not-absolute')
  })

  it('rejects a repository path containing ".."', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)

    const result = await manager.create({
      ...createRequest(fixture),
      repo: { repositoryPath: `${fixture.repositoryPath}/../repo`, repoIdentity: fixture.repoIdentity },
    })

    expectFailure(result, 'path-traversal')
  })

  it('rejects a base ref carrying ref metacharacters', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)

    expectFailure(await manager.create({ ...createRequest(fixture), baseRef: '--upload-pack=evil' }), 'invalid-input')
    expectFailure(await manager.create({ ...createRequest(fixture), baseRef: 'main..other' }), 'invalid-input')
    expectFailure(await manager.create({ ...createRequest(fixture), baseRef: 'main@{1}' }), 'invalid-input')
  })

  it('rejects an out-of-range attempt ordinal and an unknown field', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)

    expectFailure(await manager.create({ ...createRequest(fixture), attemptOrdinal: 0 }), 'invalid-input')
    expectFailure(
      await manager.create({ ...createRequest(fixture), extra: true } as unknown as WorktreeCreateRequest),
      'invalid-input',
    )
  })
})

describe('status', () => {
  it('reports a clean worktree with no unexpected paths', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const created = await manager.create(createRequest(fixture))
    const worktreePath = created.identity?.worktreePath ?? ''

    const result = await manager.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath,
      expectedPaths: [],
    })

    expect(result.ok).toBe(true)
    expect(result.clean).toBe(true)
    expect(result.changedPaths).toEqual([])
    expect(result.unexpectedPaths).toEqual([])
    expect(result.identity?.branch).toBe('dior/task/run-alpha/attempt-1')
  })

  it('reports a dirty worktree whose changes are all expected', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const created = await manager.create(createRequest(fixture))
    const worktreePath = created.identity?.worktreePath ?? ''
    await writeFile(join(worktreePath, 'tracked.txt'), 'modified\n')
    await writeFile(join(worktreePath, 'added.txt'), 'new\n')

    const result = await manager.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath,
      expectedPaths: ['tracked.txt', 'added.txt'],
    })

    expect(result.ok).toBe(true)
    expect(result.clean).toBe(false)
    expect([...result.changedPaths].sort()).toEqual(['added.txt', 'tracked.txt'])
    expect(result.unexpectedPaths).toEqual([])
  })

  it('fails closed on a changed path outside the expected allowlist', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const created = await manager.create(createRequest(fixture))
    const worktreePath = created.identity?.worktreePath ?? ''
    await writeFile(join(worktreePath, 'expected.txt'), 'declared\n')
    await writeFile(join(worktreePath, 'surprise.txt'), 'undeclared\n')

    const result = await manager.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath,
      expectedPaths: ['expected.txt'],
    })

    expectFailure(result, 'unexpected-paths')
    expect(result.unexpectedPaths).toEqual(['surprise.txt'])
    expect(result.clean).toBe(false)
  })

  it('reads back a crash-interrupted worktree without recreating it', async () => {
    const fixture = await makeFixture()
    const created = await (await makeManager(fixture)).create(createRequest(fixture))
    const worktreePath = created.identity?.worktreePath ?? ''
    await writeFile(join(worktreePath, 'partial.txt'), 'half written\n')

    // A restarted process mounts a fresh manager against the same repository.
    const restarted = await makeManager(fixture)
    const result = await restarted.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath,
      expectedPaths: ['partial.txt'],
    })

    expect(result.ok).toBe(true)
    expect(result.identity?.branch).toBe('dior/task/run-alpha/attempt-1')
    expect(result.changedPaths).toEqual(['partial.txt'])
  })

  it('rejects a worktree path outside the managed root', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)

    const result = await manager.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath: fixture.repositoryPath,
      expectedPaths: [],
    })

    expectFailure(result, 'path-outside-root')
  })

  it('rejects a symlink inside the managed root that points outside it', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    await mkdir(fixture.worktreeRoot, { recursive: true })
    const escape = join(fixture.worktreeRoot, 'escape')
    await symlink(fixture.repositoryPath, escape)

    const result = await manager.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath: escape,
      expectedPaths: [],
    })

    // Lexical containment admits the link; canonical worktree registration refuses it.
    expectFailure(result, 'worktree-unmanaged')
  })

  it('rejects a worktree Git does not register for this repository', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const stray = join(fixture.worktreeRoot, 'stray')
    await mkdir(stray, { recursive: true })

    const result = await manager.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath: stray,
      expectedPaths: [],
    })

    expectFailure(result, 'worktree-not-found')
  })

  it('rejects an expected path that escapes the worktree', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const created = await manager.create(createRequest(fixture))

    const result = await manager.status({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath: created.identity?.worktreePath ?? '',
      expectedPaths: ['../outside.txt'],
    })

    expectFailure(result, 'path-traversal')
  })

  it('rejects an absolute expected path and a non-array allowlist', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const created = await manager.create(createRequest(fixture))
    const worktreePath = created.identity?.worktreePath ?? ''
    const repo = { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity }

    expectFailure(await manager.status({ repo, worktreePath, expectedPaths: ['/etc/passwd'] }), 'path-not-absolute')
    expectFailure(
      await manager.status({ repo, worktreePath, expectedPaths: 'nope' as unknown as string[] }),
      'invalid-input',
    )
  })
})

describe('cleanup', () => {
  it('removes exactly one managed worktree and leaves the primary checkout intact', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const first = await manager.create(createRequest(fixture, 1))
    const second = await manager.create(createRequest(fixture, 2))
    const removed = first.identity?.worktreePath ?? ''
    const kept = second.identity?.worktreePath ?? ''

    const result = await manager.cleanup({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath: removed,
      deleteBranch: false,
    })

    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    expect(existsSync(removed)).toBe(false)
    expect(existsSync(kept)).toBe(true)
    expect(existsSync(join(fixture.repositoryPath, 'tracked.txt'))).toBe(true)
    // The task branch survives cleanup; this package deletes no branch.
    const branches = await git(fixture.repositoryPath, 'branch', '--format=%(refname:short)')
    expect(branches.split('\n')).toContain('dior/task/run-alpha/attempt-1')
  })

  it('refuses to remove the primary checkout', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)

    const result = await manager.cleanup({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath: fixture.repositoryPath,
      deleteBranch: false,
    })

    expectFailure(result, 'path-outside-root')
    expect(existsSync(join(fixture.repositoryPath, 'tracked.txt'))).toBe(true)
  })

  it('refuses a managed root that contains the primary checkout', async () => {
    const fixture = await makeFixture()
    // A misconfigured root nesting the checkout must still not expose it to removal.
    const manager = await makeManager(fixture, { worktreeRoot: resolve(fixture.repositoryPath, '..') })

    const result = await manager.cleanup({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath: fixture.repositoryPath,
      deleteBranch: false,
    })

    expectFailure(result, 'worktree-unmanaged')
    expect(existsSync(join(fixture.repositoryPath, 'tracked.txt'))).toBe(true)
  })

  it('refuses a branch-deleting cleanup rather than silently ignoring it', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const created = await manager.create(createRequest(fixture))
    const worktreePath = created.identity?.worktreePath ?? ''

    const result = await manager.cleanup({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath,
      deleteBranch: true,
    })

    expectFailure(result, 'invalid-input')
    expect(existsSync(worktreePath)).toBe(true)
  })

  it('rejects a worktree Git does not register', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    await manager.create(createRequest(fixture))
    const stray = join(fixture.worktreeRoot, 'never-created')
    await mkdir(stray, { recursive: true })

    const result = await manager.cleanup({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath: stray,
      deleteBranch: false,
    })

    expectFailure(result, 'worktree-not-found')
    expect(existsSync(stray)).toBe(true)
  })

  it('rejects a non-boolean deleteBranch', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const created = await manager.create(createRequest(fixture))

    const result = await manager.cleanup({
      repo: { repositoryPath: fixture.repositoryPath, repoIdentity: fixture.repoIdentity },
      worktreePath: created.identity?.worktreePath ?? '',
      deleteBranch: 'yes' as unknown as boolean,
    })

    expectFailure(result, 'invalid-input')
  })
})

describe('lifecycle', () => {
  it('cancels an operation the caller aborts', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture)
    const controller = new AbortController()
    controller.abort()

    const result = await manager.create({ ...createRequest(fixture), signal: controller.signal })

    expectFailure(result, 'cancelled')
  })

  it('refuses work after disposal', async () => {
    const fixture = await makeFixture()
    const ctx = new Context()
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalWorktreeManager, { gitPath: GIT_PATH, worktreeRoot: fixture.worktreeRoot })
    const manager = ctx.diorWorktreeManager
    await ctx.fiber.dispose()

    expectFailure(await manager.create(createRequest(fixture)), 'cancelled')
  })

  it('times out an operation that outlives its budget', async () => {
    const fixture = await makeFixture()
    const manager = await makeManager(fixture, { timeoutMs: 1 })

    const result = await manager.create(createRequest(fixture))

    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toContain('timeout')
  })
})

describe('config', () => {
  /** Mount the manager with deliberately invalid config and return the rejection. */
  async function mountFailure(config: Record<string, unknown>): Promise<unknown> {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LocalSubprocessRuntime)
    return ctx.plugin(LocalWorktreeManager, config as unknown as Config).then(
      () => { throw new Error('expected the mount to be rejected') },
      (error: unknown) => error,
    )
  }

  it('rejects a relative git executable path at construction', async () => {
    const error = await mountFailure({ gitPath: 'git', worktreeRoot: '/tmp/dsh-dior-root' })

    expect(String(error)).toMatch(/absolute/)
  })

  it('rejects a git executable path that does not exist', async () => {
    const fixture = await makeFixture()

    const error = await mountFailure({
      gitPath: join(fixture.repositoryPath, 'no-such-git'),
      worktreeRoot: fixture.worktreeRoot,
    })

    expect(String(error)).toMatch(/unavailable/)
  })

  it('rejects a relative managed worktree root', async () => {
    const error = await mountFailure({ gitPath: GIT_PATH, worktreeRoot: 'worktrees' })

    expect(String(error)).toMatch(/absolute/)
  })

  it('rejects a branch prefix outside the accepted ref alphabet', async () => {
    const fixture = await makeFixture()

    const error = await mountFailure({
      gitPath: GIT_PATH,
      worktreeRoot: fixture.worktreeRoot,
      branchPrefix: '-dangerous',
    })

    expect(String(error)).toMatch(/alphabet/)
  })
})
