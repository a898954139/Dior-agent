---
description: "Private Dior-agent managed Git worktree provisioning: one isolated worktree and unique task branch per run attempt, created, inspected, and removed through the subprocess seam with no shell."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-worktree-manager

English | [中文](README.zh.md)

## Summary

This private experimental package gives every Dior-agent run attempt its own Git worktree on its own task branch, so a node's work is isolated from the primary checkout and from every other attempt. It registers `ctx.diorWorktreeManager` with three operations — `create`, `status`, and `cleanup` — implemented over the `subprocess` capability. Git is invoked with explicit argv and a scrubbed environment, never through a shell, and the package contains no merge, publish, or branch-deletion operation.

## Table of Contents

- [Use this package](#use-this-package)
- [Create](#create)
- [Status](#status)
- [Cleanup](#cleanup)
- [Configuration](#configuration)
- [Failure codes](#failure-codes)
- [Source map](#source-map)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the local provider alongside a subprocess provider and call the service:

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { DiorWorktreeRunId } from '@deepseek-ai/dsh-experimental-dior-worktree-manager'

declare const ctx: Context
declare const repositoryPath: string
declare const repoIdentity: string
declare const runId: DiorWorktreeRunId
const created = await ctx.diorWorktreeManager.create({
  repo: { repositoryPath, repoIdentity },
  baseRef: 'main',
  runId,
  attemptOrdinal: 1,
})
```

No operation throws for an expected failure. Each returns a result carrying `ok` and a `failures` array of closed `{ code, message }` pairs, so a caller branches on data instead of distinguishing exception classes. Invalid input is rejected before any filesystem or subprocess work, so a rejected request leaves nothing behind.

Every request names the repository it expects: `repositoryPath` is the primary checkout, and `repoIdentity` is that checkout's canonical Git common directory. Each operation re-reads both from Git and refuses to proceed when they disagree, so a caller pointing at a different clone, a nested repository, or a symlink to an unrelated tree is rejected rather than acted upon.

-----

<a id="create"></a>
## Create

`create` derives a branch and a directory from the run identity and attempt ordinal:

| Derived | Value |
|---|---|
| Branch | `<branchPrefix>/<runId>/attempt-<n>` |
| Directory | `<worktreeRoot>/<runId with "/" replaced by "-">-attempt-<n>` |

Because both carry the attempt ordinal, **attempt N+1 always gets a fresh worktree**. A retry never inherits its predecessor's working tree, so a half-finished edit or a stray build artifact from a failed attempt cannot be mistaken for the new attempt's work.

**Re-creating the same attempt is rejected, not reopened.** This is the deliberate choice between the two available semantics. An idempotent reopen would hand the node a directory whose contents no caller has verified — the previous attempt may have died mid-write, and adopting its tree silently would make an unverified state look like a fresh start. Rejecting instead forces the caller to make the recovery decision explicitly: inspect the survivor with `status`, remove it with `cleanup`, or move on to the next attempt ordinal. A crashed run therefore recovers by reading, never by assuming.

Creation fails closed when the branch already exists, when the target directory already exists in any form, when the base ref does not resolve to a commit, when the repository identity does not match, and when the derived path would contain the primary checkout. After `git worktree add` returns, the manager reads the new worktree's branch and head back from Git and rejects the result if either disagrees with what it asked for.

-----

<a id="status"></a>
## Status

`status` reports what Git observes in one managed worktree: its identity, whether the tree is clean, the changed and untracked paths, and — the load-bearing part — which of those paths the caller did **not** declare.

The caller supplies `expectedPaths`, a relative-path allowlist. Any changed or untracked path outside it lands in `unexpectedPaths` and makes the result `ok: false` with an `unexpected-paths` failure. A dirty tree is not itself an error: a node that declares what it will touch and touches only that passes. What fails is undeclared change, because that is the signal that something other than the declared work happened in the worktree.

Status refuses a path outside the managed root, a path Git does not register as a linked worktree of this repository, the primary checkout, and a worktree left on a detached HEAD.

-----

<a id="cleanup"></a>
## Cleanup

`cleanup` removes exactly one managed worktree through `git worktree remove`, followed by `git worktree prune`. It performs no recursive filesystem delete of its own, so a misidentified path cannot destroy an unrelated tree — Git itself refuses a path it does not know as a linked worktree, and refuses the primary checkout.

The primary checkout is refused three times over: by the managed-root containment check, by an explicit refusal of any target that contains the checkout, and by Git's own removal rules.

**`deleteBranch: true` is validated and then refused.** The request field exists so the intent is expressible and answered rather than silently dropped, but this package deletes no branch. `verify-dior-no-merge` forbids branch-deleting Git invocations anywhere in the Dior product tree ([the gate](../../../scripts/verify-dior-no-merge.ts)), and that prohibition is correct here: a task branch is the only durable record of an attempt's work, and the run that created it is not the right actor to decide it is disposable. Branch lifecycle belongs to whoever integrates the work.

-----

<a id="configuration"></a>
## Configuration

| Field | Meaning |
|---|---|
| `gitPath` | Exact absolute Git executable path; required. PATH lookup is never used |
| `worktreeRoot` | Exact absolute directory managed worktrees are created under; required |
| `branchPrefix` | Task-branch prefix, default `dior/task` |
| `maxOutputBytes` | Per-stream Git output cap, default 65,536 |
| `maxStatusPaths` | Changed-path cap for one status response, default 256 |
| `timeoutMs` | Whole-operation timeout, default 60,000 |
| `graceMs` | Termination and quiescence grace, default 3,000 |

`gitPath` must be an absolute, normalized, canonical path to a regular executable file, and it is revalidated before every invocation — a relative path, a symlink, a directory, or a file that disappears after load all fail loudly at mount or at call. Requiring the exact path removes `PATH` from the trust set entirely.

Git runs with hooks, fsmonitor, external diff, and the pager disabled through fixed argv guards, and with an environment that tombstones every variable able to redirect Git, invoke a helper program, or inject configuration — including the open-ended `GIT_CONFIG*` family, swept by prefix because `GIT_CONFIG_PARAMETERS` alone can set `core.hooksPath`.

-----

<a id="failure-codes"></a>
## Failure codes

`WorktreeManagerFailure.code` is a closed union. Messages are bounded to `maxOutputBytes` **before** any redaction pattern runs, so a hostile provider cannot force an unbounded allocation inside the redaction regexes; credentials and absolute host paths are then removed from what remains.

| Group | Codes |
|---|---|
| Input | `invalid-input`, `path-not-absolute`, `path-traversal`, `path-outside-root` |
| Repository | `git-executable-invalid`, `not-repository`, `repo-identity-mismatch` |
| Base ref | `base-ref-unavailable`, `base-ref-mismatch` |
| Worktree | `branch-already-exists`, `worktree-already-exists`, `worktree-path-occupied`, `worktree-not-found`, `worktree-unmanaged`, `worktree-dirty`, `unexpected-paths` |
| Execution | `git-failed`, `git-spawn-failed`, `output-overflow`, `git-output-invalid`, `host-unavailable` |
| Lifecycle | `cancelled`, `timeout`, `quiescence-timeout` |

-----

<a id="source-map"></a>
## Source map

| File | Role |
|---|---|
| [`src/types.ts`](src/types.ts) | Request, result, and failure vocabulary; no runtime code |
| [`src/errors.ts`](src/errors.ts) | Failure classes plus bound-before-redact diagnostics |
| [`src/validation.ts`](src/validation.ts) | Fail-closed config and request validation, and name derivation |
| [`src/git.ts`](src/git.ts) | Bounded Git invocation, environment scrub, and output parsing |
| [`src/operations.ts`](src/operations.ts) | Create, status, and cleanup against a real repository |
| [`src/lifecycle.ts`](src/lifecycle.ts) | Cancellation and subprocess-tree quiescence helpers |
| [`src/index.ts`](src/index.ts) | `DiorWorktreeManager` Service Definition and `LocalWorktreeManager` provider |
| [`src/invariant.ts`](src/invariant.ts) | Package invariant companion |
| [`tests/worktree-manager.spec.ts`](tests/worktree-manager.spec.ts) | Create, status, and cleanup against real temp repositories |
| [`tests/helpers.spec.ts`](tests/helpers.spec.ts) | Validation, diagnostics, output parsing, environment, and lifecycle |
| [`tests/provider-faults.spec.ts`](tests/provider-faults.spec.ts) | Fail-closed behavior against a misbehaving provider or malformed Git output |

-----

<a id="model-experience"></a>
## Model Experience

### A workspace the model works in but never reads about

#### What the model sees

Nothing from this package reaches a model request. It registers no tool and no prompt. Its effect on a model is indirect but real: the worktree it creates is the directory a node's file and shell tools operate in, so it determines what the model can reach. A failure here is surfaced by the Controller as a blocked node, in that component's wording, not this one's.

#### Token effect

No tokens are added. Diagnostics are bounded by `maxOutputBytes` before they leave the package, so a failure that a caller chooses to forward cannot grow a request without that caller's own bound being crossed first.

#### KV Cache effect

None; the package assembles no provider request, so it holds no cache prefix to preserve or invalidate.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Experimental and private** — the package is excluded from official releases and carries no stability promise.
- **Branch deletion is out of scope** — `deleteBranch: true` is refused rather than honored; see [Cleanup](#cleanup) for why, and expect branch lifecycle to be owned by whoever integrates the work.
- **`create` rejects rather than reopens** — a caller recovering from a crash must inspect and remove a surviving worktree explicitly. This is deliberate; an idempotent reopen would adopt unverified on-disk state.
- **No worktree enumeration** — a caller that has lost track of which worktrees a run created cannot ask this package to list them. The operations are per-worktree by design; run-level bookkeeping belongs to the Controller, which owns the attempt chain.
- **`status` compares paths, not content** — it reports which paths changed against the allowlist. Digest-level artifact verification is `dior-worktree-verifier`'s job, and stays there because that package is read-only.
- **Lexical containment admits a symlink** — a link inside the managed root pointing outside it passes the path check and is refused later, by the canonical worktree-registration check. The refusal holds, but it comes from Git rather than from the path validator.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The ordering in `errors.ts` is load-bearing: `failureFor` bounds the diagnostic **before** handing it to the redaction regexes, because those patterns are backtracking-prone and a provider-controlled megabyte-scale message reaching them is a denial-of-service path. Keep the bound first if you touch that function.

`git.ts` deliberately duplicates the argv guards, environment scrub, and collector validation from `dior-worktree-verifier`. The two packages sit on opposite sides of a read-only boundary — the verifier must never gain a mutating operation, and this package must never become something a verifier depends on — so sharing the code would couple them in the one direction the architecture forbids.

</details>
