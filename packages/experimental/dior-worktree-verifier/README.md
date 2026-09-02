---
description: "Private Host capability for Dior-agent: independently verifies an explicit Git worktree, bounded diff, and artifact bytes without mutating the checkout."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-worktree-verifier

English | [中文](README.zh.md)

## Summary

This private experimental Host package verifies one explicitly supplied absolute workspace/worktree path. It checks Git identity, detached HEAD and branch, clean/dirty status, an artifact-manifest allow-list, and each artifact's regular-file status, size, and SHA-256 digest. Worktree, artifact, and Host outcomes are returned independently. The package never creates, switches, merges, deletes, or repairs a worktree.

## Table of Contents

- [Use this package](#use-this-package)
- [Configuration](#configuration)
- [Result contract](#result-contract)
- [Source map](#source-map)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `@deepseek-ai/dsh-subprocess-local` and this package in a Host composition. The default export is `LocalWorktreeVerifier`, which registers `ctx.diorWorktreeVerifier`. The composition must provide the exact absolute executable path in `gitPath`; PATH lookup is rejected.

```yaml
- name: '@deepseek-ai/dsh-subprocess-local'
- name: '@deepseek-ai/dsh-experimental-dior-worktree-verifier'
```

Call `ctx.diorWorktreeVerifier.verify(request)` with an exact absolute `workspacePath`, an exact absolute `worktreePath` inside it, expected repository facts, and a bounded artifact manifest. Artifact paths are normalized relative paths; relative, traversal, outside-root, symlink, missing, and non-regular targets fail closed before bytes are accepted.

Git is handed to `ctx.subprocess.spawn()` as an argv array with a fixed cwd. The configured binary is checked as a canonical regular executable at load and before each call. The subprocess seam supplies the ambient credential/`DSH_*` environment scrub, while this package tombstones Git redirection/helper variables, uses an empty per-process config home, disables system/global config, hooks, fsmonitor, external diff, pager, and optional locks, and supplies bounded stdout/stderr collection. No shell string is constructed.

-----

<a id="configuration"></a>
## Configuration

All limits are positive safe integers and are validated at service load. Defaults are:

| Field | Default | Meaning |
|---|---:|---|
| `gitPath` | required | Canonical absolute regular executable used for every Git call |
| `maxArtifacts` | `128` | Maximum manifest entries per request |
| `maxArtifactBytes` | `16,777,216` | Maximum bytes read from one artifact |
| `maxOutputBytes` | `65,536` | Maximum retained Git stdout/stderr bytes per command |
| `maxStatusPaths` | `256` | Maximum changed paths accepted from Git status |
| `timeoutMs` | `30,000` | Whole verification deadline |
| `graceMs` | `3,000` | Git termination and quiescence grace |

The generated configuration catalog is the exhaustive source for the accepted fields and their JSDoc.

-----

<a id="result-contract"></a>
## Result contract

`verify()` returns `{ ok, readOnly: true, worktree, artifact, host }`. `worktree.identity` contains canonical `topLevel`, `repoIdentity`, `gitDir`, `head`, `branch`, and `detached` facts. `worktree.clean` reports the observed dirty state, and `worktree.diff` reports all changed paths plus paths outside the manifest and the separate `git diff --check --` result. `artifact.entries` reports each relative path, observed byte size, observed SHA-256, and pass/fail. Each category owns its `failures` array with a closed error code; a Git failure cannot hide a successful artifact read, and an artifact failure cannot hide a worktree mismatch.

The local provider admits only the local subprocess implementation, so Host filesystem reads and Git execute in one proven execution world. It captures workspace/worktree realpath plus device/inode identity before and after all checks, and opens artifacts with `O_NOFOLLOW`; Windows and providers without no-follow support fail closed. Cancellation and the configured timeout abort the owned subprocess and wait for tree quiescence within `graceMs`. Service disposal closes admission, aborts active requests, and awaits their settlement. A failure to observe quiescence is reported as `quiescence-timeout`.

-----

<a id="source-map"></a>
## Source map

| File | Role |
|---|---|
| [`src/types.ts`](src/types.ts) | Request, result, config, and failure vocabulary |
| [`src/validation.ts`](src/validation.ts) | Strict input/path validation and configuration defaults |
| [`src/index.ts`](src/index.ts) | Service definition, local-provider admission, lifecycle, and result assembly |
| [`src/host.ts`](src/host.ts) | Workspace/worktree pre/post identity and containment checks |
| [`src/git.ts`](src/git.ts) | Absolute Git executable validation, safe argv/environment, and diff checks |
| [`src/artifacts.ts`](src/artifacts.ts) | O_NOFOLLOW artifact fd identity, bounded reads, and hashing |
| [`src/errors.ts`](src/errors.ts) / [`src/lifecycle.ts`](src/lifecycle.ts) | Bounded diagnostics and cancellation/quiescence helpers |
| [`src/invariant.ts`](src/invariant.ts) | Package invariant companion |
| [`tests/host-verify.spec.ts`](tests/host-verify.spec.ts) | Real Git, fail-closed, cancellation, and bounds coverage |
| [`tests/loader-composition.spec.ts`](tests/loader-composition.spec.ts) | Real Loader composition and disposal coverage |

-----

<a id="model-experience"></a>
## Model Experience

### HostVerify evidence, indirectly

#### What the model sees

This package registers no model-facing tool, prompt, or provider request of its own. A Dior-agent controller calls `ctx.diorWorktreeVerifier.verify(request)` and renders the returned `{ ok, readOnly: true, worktree, artifact, host }` result as part of its own phase outcome; the model never receives a raw Git command or filesystem path from this package directly.

#### Token effect

No tokens are added by this package. Any model-visible summary of the verification result is composed and accounted for by the calling Dior-agent controller.

#### KV Cache effect

None; this package neither assembles nor sends a provider request, so it has no cache prefix of its own to preserve or invalidate.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Experimental and private** — the package is excluded from official releases and carries no stability promise.
- **Explicit worktree only** — deployment or a separate workflow must prepare the worktree; this package verifies the path it receives and does not isolate concurrent writers.
- **Manifest allow-list** — diff checking compares `git status` paths with the supplied artifact paths; a caller that needs a broader allowed set must include those paths in a future contract.
- **Local subprocess provider** — the reference implementation admits only `LocalSubprocessRuntime`; remote or unknown providers are rejected before Host evidence is read.
- **Read-only by construction** — repair, merge, worktree creation, and cleanup of caller-owned paths require a separate capability and are intentionally out of scope.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The package is a Dior-agent HostVerify building block. Its result is an observation of one explicit worktree, not proof that external writers cannot change that worktree after verification.

</details>
