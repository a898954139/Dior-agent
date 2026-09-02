---
description: "Private Dior-agent git gateway: the run's auto-commit, task-branch push, and pull request, each probe-then-act, plus independent test re-derivation and security-trigger evaluation."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-git-gateway

English | [中文](README.zh.md)

## Summary

This private experimental package owns every command Dior-agent runs against an attempt worktree. It registers `ctx.diorGitGateway` over the `subprocess` capability with five operations: `commit` creates the run's auto-commit, `push` publishes the task branch, `createPullRequest` opens a pull request, `verifyTests` re-derives a node's test result independently, and `securityTriggers` reports which review triggers a change fires. Commands are spawned with explicit argv and never through a shell, and the package contains no merge, publish, or branch-deletion operation.

Two rules run through all of it. A node's own claim never becomes evidence: a receipt's verdict comes from what this gateway observed, and a commit message's `Checks run:` list is built only from receipts handed to it. And every externally-visible mutation probes before acting, so a restart after a crash observes what actually happened rather than repeating it.

## Table of Contents

- [Why this package owns test re-derivation](#why-this-package-owns-test-re-derivation)
- [Use this package](#use-this-package)
- [The contradiction rule](#the-contradiction-rule)
- [Commit, push, and pull request](#commit-push-and-pull-request)
- [Probe-then-act recovery](#probe-then-act-recovery)
- [Security triggers](#security-triggers)
- [Durable events](#durable-events)
- [Configuration](#configuration)
- [Failure codes](#failure-codes)
- [Source map](#source-map)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="why-this-package-owns-test-re-derivation"></a>
## Why this package owns test re-derivation

HostVerify re-derives five things independently. `dior-worktree-verifier` covers four — git state, worktree state, artifact digests, and unexpected paths — and is read-only by contract, so it can never run a command. Test re-derivation is the fifth leg, and it needs command execution, so it lands here: this is the only Dior package permitted to run commands against an attempt worktree.

The separation matters for what the receipt means. A node that reports "my tests passed" has produced a claim; this package produces evidence, by running the command itself and reading the exit code.

<a id="use-this-package"></a>
## Use this package

Mount the local provider alongside a subprocess provider and call the service:

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { DiorAttemptId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type {} from '@deepseek-ai/dsh-experimental-dior-git-gateway'

declare const ctx: Context
declare const head: string
declare const attemptId: DiorAttemptId
const verified = await ctx.diorGitGateway.verifyTests({
  worktreePath: '/managed/worktrees/run-1-attempt-1',
  repoIdentity: '/repo/.git',
  branch: 'dior/task/run-1/attempt-1',
  head,
  command: ['/usr/local/bin/node', '--test'],
  attemptId,
  claim: { passed: true },
  timeoutMs: 300_000,
})
```

`command` is an argv array, never a shell string. Element 0 is an exact absolute executable path, checked for the executable bit before the spawn and again immediately before it; nothing is resolved through `PATH` and no element is ever interpreted by a shell.

The result carries `receipt`, the `observation` the gateway made, and bounded `failures`. `observation.stdout`/`stderr` are redacted the same way a failure diagnostic is, so a test command that prints a credential does not leak it. A request that never produced an observation returns `receipt: null`, so a caller can never read "could not verify" as "verified as passing".

<a id="the-contradiction-rule"></a>
## The contradiction rule

`receipt.outcome.passed` derives from one input only: the observed exit code. A process that exited non-zero, or died from a signal, never passes.

The node's `claim` is then compared against that derived result, and a disagreement fails closed in **both** directions:

| Node claims | Gateway observes | Receipt | Failure codes |
|---|---|---|---|
| passed | exit 0 | `passed: true` | — |
| passed | non-zero | `passed: false` | `test-command-failed`, `test-claim-contradiction` |
| failed | non-zero | `passed: false` | `test-command-failed` |
| failed | exit 0 | `passed: false` | `test-claim-contradiction` |

A claimed pass that this run failed is an overstated result. A claimed failure that this run passed means the node reported something its own worktree does not reproduce. Either way the node's self-report is unreliable, so the receipt does not pass.

Truncation is recorded differently, because it describes the captured output rather than the verdict: `TestObservation.truncated` always reports it, while `test-output-truncated` joins the receipt only alongside an already-failing outcome. A passing receipt may carry no failure codes at all — `parseVerificationReceipt` rejects that combination — so recording truncation on a pass would turn a valid pass into a rejected receipt.

<a id="commit-push-and-pull-request"></a>
## Commit, push, and pull request

The three mutating operations run in that order, and each returns a typed result rather than throwing. A failure at any step is terminal for the run: the controller reads it as `blocked{reason:'git-failure'}` and there is no partial-success path where the pull request failed but the run completed anyway.

**`commit`** creates the run's auto-commit in an attempt worktree. The message follows the Lore protocol:

```
feat(gateway): add the change

This change was produced by a Dior-agent node, with the prose
body wrapped to the configured column.

Checks run:
- test: passed
- typecheck: passed

Dior-Run: run-1/attempt-1
```

The `Checks run:` list is built from `gates`, and a gate cannot appear there without the `VerificationReceipt` that observed it — the request pairs the two, and validation rejects a gate whose receipt is missing or carries no verdict. There is no path that accepts gate text, so a commit message never asserts a check that produced no evidence.

Staging is an allowlist. Exactly `expectedPaths` is staged, and a dirty path outside it fails the operation with `unexpected-paths` rather than being swept into the commit.

**`push`** publishes the worktree's own branch to the configured remote. The request names the branch and head so the gateway can refuse a mismatch, not so a caller can redirect the push, and there is no force variant on this seam: a remote standing at a different commit is reported as `remote-diverged`, never overwritten.

**`createPullRequest`** opens a request from the task branch to the target branch, and the body ends with an evidence summary built from the supplied receipts. The transport is a seam, so tests use a double and a deployment can substitute another client; the default shells out to the exact absolute `pullRequestClientPath` from validated config. No implementation may add a merge operation.

<a id="probe-then-act-recovery"></a>
## Probe-then-act recovery

Each mutation writes a `dior/git` intent, then asks whether the mutation already happened, and acts only if the answer is no. That is what makes a restart safe: a crash between the flushed intent and the act leaves reality as the authority, not the log.

| Operation | Probe | Recovery when the probe finds it |
|---|---|---|
| `commit` | a commit on this branch whose parsed **trailer** is `Dior-Run: <runId>/<attemptId>` | reports it, creates nothing, `alreadyPresent: true` |
| `push` | the remote ref already standing at the local head | sends nothing, `alreadyPresent: true` |
| `createPullRequest` | an open request from this branch, via the transport | returns its URL, opens nothing |

The commit probe runs *before* the allowlist check on purpose. A crash after the commit can leave later, unrelated work in the tree, and a recovered commit must still be recognized rather than rejected for a dirty path it never staged.

The commit probe matches the trailer positionally, never as message text. `--grep` narrows the walk, but a candidate counts only when git parses `Dior-Run: <runId>/<attemptId>` as a trailer of that commit — so prose that merely spells the line cannot make an attempt skip a commit it never made. Validation closes the same gap at the writing end: a body paragraph containing a `Dior-Run:` line is rejected.

<a id="security-triggers"></a>
## Security triggers

`securityTriggers` is pure: it reads the attempt's changed repository-relative paths and the **added** lines of its diff, and reports which of the seven FR-VER-2 classes fired — `auth`, `credentials`, `filesystem-boundary`, `external-api`, `database`, `user-input`, `cryptography`.

A node's objective text is not an input, and the strict-key check rejects a caller that passes one rather than ignoring it. A node that says it is only touching documentation must not be able to talk its way past the review, and one that never mentions credentials must still trigger when it edits them.

Removed diff lines are not evidence: a deletion is what the change stopped doing, so scanning it would fire the review on exactly the removal it exists to catch.

Every pattern set is deployment-tunable through `config.securityTriggers`. A class named there replaces that class's defaults outright rather than merging with them, so a deployment can narrow a trigger and not only widen it. The gateway reports hits; activating the conditional `security_review` node belongs to the controller.

<a id="durable-events"></a>
## Durable events

Two log-only session events, appended when the caller passes an `Agent`:

- **`dior/git`** — one record per mutation phase. The `intent` record is written before acting and carries the `RecoveryIntent` whose `idempotencyKey` a restart probes against; the `outcome` record carries the observed commit id, published ref, or pull request URL, or the failure codes when it failed. A failed mutation records its failure rather than leaving a bare intent a reader could mistake for success.
- **`dior/worktree`** — what the gateway observed in the worktree: its path, branch, head, node and attempt, the dirty paths, and any falling outside the operation's allowlist.

Commit message prose, diff content, and command output are never copied into either payload.

<a id="configuration"></a>
## Configuration

| Field | Default | Meaning |
|---|---|---|
| `maxOutputBytes` | 65536 | Bytes retained from each of stdout and stderr. |
| `timeoutMs` | 300000 | Default whole-operation timeout; a request may lower it. |
| `graceMs` | 3000 | Termination and quiescence grace. |
| `maxCommandArgs` | 64 | Accepted argv element count. |
| `maxCommandBytes` | 8192 | Accepted total argv byte length. |
| `gitPath` | — | Exact absolute Git executable. No default: which Git a deployment runs is not something this package may guess. The three Git operations reject an unconfigured path at their own entry, which is the earliest point the requirement is real; `verifyTests` needs none. |
| `pullRequestClientPath` | — | Exact absolute pull-request client used by the default transport. Unset is legitimate when a caller supplies its own transport. |
| `commitBodyColumns` | 72 | Column the commit body prose is wrapped to. |
| `maxStagedPaths` | 1024 | Repository-relative paths one commit may stage. |
| `securityTriggers` | the seven default sets | Per-class path and content pattern sources; a named class replaces its defaults. |
| `maxDiffScanBytes` | 1048576 | Diff text scanned for content matches. |

<a id="failure-codes"></a>
## Failure codes

`invalid-input`, `path-not-absolute`, `path-traversal`, `worktree-not-found`, `command-not-executable`, `verification-failed`, `spawn-failed`, `output-overflow`, `host-unavailable`, `cancelled`, `timeout`, `quiescence-timeout`, `git-executable-invalid`, `git-failed`, `git-output-invalid`, `unexpected-paths`, `nothing-to-commit`, `remote-diverged`, `transport-failed`, `transport-output-invalid`.

`verification-failed` carries a receipt: the command ran and its result disagreed with the claim, or it failed. Every other code means no receipt exists.

For the three mutating operations every code above is terminal in the same way — the controller maps any of them to `blocked{reason:'git-failure'}`. The distinctions matter for a reader diagnosing the run, not for the state transition: `unexpected-paths` means the worktree carried something the commit was not allowed to stage, `nothing-to-commit` that it carried nothing at all, `remote-diverged` that another writer moved the remote branch, and `git-output-invalid` that Git answered something this gateway would not interpret rather than act on.

<a id="source-map"></a>
## Source map

| Path | Contents |
|---|---|
| `src/index.ts` | `DiorGitGateway` Service Definition, `LocalGitGateway` provider, intents, events, disposal. |
| `src/operations.ts` | Probe-then-act commit, push, and pull-request creation. |
| `src/commit-message.ts` | Lore message protocol: subject, wrapped prose, receipt-backed gate list, run trailer. |
| `src/security-triggers.ts` | Pure trigger evaluation and the seven default pattern sets. |
| `src/transport.ts` | Default client-backed pull-request transport. |
| `src/git.ts` | Bounded Git invocation, scrubbed child environment, and output parsing. |
| `src/verify-tests.ts` | Command execution, bounded output reads, and receipt derivation. |
| `src/validation.ts` | Fail-closed config and request validation; argv and executable checks. |
| `src/errors.ts` | Closed failure classes and bound-before-redact diagnostics. |
| `src/lifecycle.ts` | Cancellation classification and bounded process-tree joins. |
| `src/types.ts` | Public request, result, observation, and failure vocabulary. |

<a id="model-experience"></a>
## Model Experience

### Git evidence and verification, indirectly

#### What the model sees

This package registers no model-facing tool, prompt, or provider request of its own. A Dior-agent controller calls these operations and records what they return on a node; the model sees a run summary the controller composed — the commit, the pushed branch, the pull request URL, a verification result — never this package's raw commands or diagnostics. The commit message and pull request body are the exception worth naming: both are text this package renders and a person later reads, and both are built so a check can only appear in them when a receipt for it exists.

#### Token effect

No tokens are added by this package. Its results are small fixed records — a commit id, a ref, a URL, a receipt's verdict and bounded failure-code list. Captured command output stays in `TestObservation` and diff content stays in the trigger evidence; neither is part of a result a controller forwards, so a verbose test run or a large diff does not enlarge what a model reads.

#### KV Cache effect

None; this package neither assembles nor sends a provider request, so it has no cache prefix of its own to preserve or invalidate.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **`verifyTests` results are not logged.** The three mutating operations write `dior/git` and `dior/worktree` records, but a verification receipt is returned to the caller rather than appended here; the controller owns recording the receipt it received, alongside the node it belongs to.
- **The push probe compares only the branch head.** It answers "is the remote already at this commit", which is what recovery needs. It does not compare object contents, so a remote whose ref was rewritten to a different commit is reported as diverged rather than described further.
- **Trigger evidence is bounded per class.** A change touching hundreds of matching paths reports the first `MAX_TRIGGER_EVIDENCE` of them. The `triggered` verdict is unaffected; only the retained evidence list is cut.
- **The declared command is trusted to be the right one.** This package verifies that a command ran and what it returned, not that the command is the project's real test suite. Choosing the command belongs to the workflow definition.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The provider revalidates the executable immediately before spawning, not only during request validation: the file could have been replaced between the two moments, and a check that stale would be decoration.

Output reads reject a collector that spills to disk, reports a non-string value, or returns an offset behind its own text — a reader that inconsistent is not a trustworthy bound. A read that merely exceeded the cap is different: it is recorded as truncation, because a real test suite legitimately outproduces any cap and the exit code remains authoritative.

</details>
