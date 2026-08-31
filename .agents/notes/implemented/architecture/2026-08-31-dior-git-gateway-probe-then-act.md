# Agent Note: The Dior git gateway commits, pushes, and opens a pull request, each probe-then-act

Status: implemented

English | [中文](2026-08-31-dior-git-gateway-probe-then-act.zh.md)

## Problem

`dior-git-gateway` held one operation, `verifyTests`. The run's three externally-visible Git mutations — the auto-commit, the task-branch push, and the pull request — had no owner, and each carries a failure mode the run cannot absorb. A commit can assert a check nobody ran. A retry after a crash can commit the same work twice, push over another writer, or open a duplicate pull request, because a restart that replays its log has no way to tell "I intended this" from "this already happened". And the conditional `security_review` node needed a signal to activate on, with the obvious wrong answer — asking the node what it changed — available and cheap.

## Decision

**Every externally-visible mutation probes before acting.** Each operation writes a `dior/git` intent carrying a `RecoveryIntent`, then asks whether the mutation already landed, and acts only when the answer is no: `commit` searches the branch for a commit carrying `Dior-Run: <runId>/<attemptId>`; `push` reads the remote ref and compares it with local `HEAD`; `createPullRequest` asks the transport for an open request from this branch. Reality is the authority, not the log, so the window between the flushed intent and the act — the one AC-018 kills the process inside — resolves by observation.

The commit probe runs **before** the staging-allowlist check, deliberately. A crash after the commit can leave later, unrelated work in the tree, and a recovered commit must still be recognized rather than rejected for a dirty path it never staged. A test pins that ordering.

**A commit message can only name a check that produced a receipt.** `GateEvidence` pairs a gate name with the `VerificationReceipt` that observed it, and the `Checks run:` list is rendered from those receipts alone — the printed verdict is `receipt.outcome.passed`, not anything the caller said. There is no parameter that accepts gate text, so the impossibility is structural rather than validated. Validation rejects a gate whose receipt is missing or carries no boolean verdict.

**Staging is an allowlist, and an unexpected dirty path fails the operation.** Exactly `expectedPaths` is staged; anything else dirty in the worktree produces `unexpected-paths` rather than being swept into the commit. A commit that quietly carries a file nobody asked for is worse than no commit.

**Security triggers read the change, never the objective.** `securityTriggers` is pure over changed repository-relative paths and the *added* lines of the diff. `SecurityTriggerInput` has exactly two fields and the strict-key check rejects a caller passing objective text rather than ignoring it, so a node cannot describe its way past the review. Removed lines are not scanned: a deletion is what the change stopped doing, and scanning it would fire the review on exactly the removal it exists to catch. The seven FR-VER-2 pattern sets are validated `Config`, and a class named in config replaces its defaults outright rather than merging, so a deployment can narrow a trigger and not only widen it. The gateway reports hits; activating the conditional node stays with the controller.

**`gitPath` has no default and is nullable.** Which Git a deployment runs is not something this package may guess, and a wrong guess would surface only at the first mutation. It stays nullable rather than required at load because `verifyTests` needs no Git at all; the three Git operations reject an unconfigured path at their own entry, which is the earliest point the requirement is real. The pull-request client path works the same way, and is legitimately unset when a caller supplies its own transport.

**The pull-request transport is a seam.** `PullRequestTransport` has exactly `find` and `open`. Tests use a double, a deployment can substitute another client, and the default shells out to the exact absolute configured client with explicit argv. No merge operation exists on the seam or in the package, and `verify-dior-no-merge` is what keeps it that way — it also shaped the push argv, since a bare `'merge'` argv literal or a `push`-near-`--force` pair is a gate violation by construction.

**The gateway reports; the controller transitions.** Every operation returns a typed result with `ok` and bounded `failures` rather than throwing, so a controller reads any Git failure as `blocked{reason:'git-failure'}` without distinguishing rejection classes. The package owns no run state.

Two new log-only events, `dior/git` and `dior/worktree`, each with one declaration, an explicit payload type, description prose, and no `@mode` tag. A failed mutation writes a failure outcome rather than leaving a bare intent a reader could mistake for success.

## Verification

`vitest run packages/experimental/dior-git-gateway --coverage`: 294 tests across 11 files, per-file 100% on statements, branches, functions, and lines (742/742, 455/455, 142/142, 669/669) with no coverage violation attributable to this package. The commit, push, and divergence cases run real Git in temporary repositories against a local bare remote, so probe-then-act is proven against actual repository state: a second commit attempt with the same trailer creates nothing and returns the first commit id, a second push sends nothing, a remote moved by another writer produces `remote-diverged` rather than an overwrite, and a dirty path outside the allowlist leaves the commit count unchanged. Pull-request creation runs against both a recording double and a real fake client script. A failure-injection suite drives each operation through a caller-controlled subprocess provider — refused spawn, rejected completion, missing or inconsistent collector, a tree that never quiesces — and none produces a commit, a ref, or a URL.

`tsc -b packages/experimental/dior-git-gateway/tsconfig.json`, `verify-dior-no-merge`, `verify-persistence-catalog`, `verify-cordis-catalog`, `verify-cordis-api`, and `verify-export-jsdoc` each exit 0. `verify-translation-pairing` exits 0 across 1091 pairs. The whole-repo `vitest --coverage` invocation exits 1 on the global threshold, which other packages own; this package contributes no `ERROR` line.

## Alternatives considered

**Blind retry with an idempotency key checked by the remote.** Rejected: only the forge could enforce it, `git push` has no such key, and the commit case has no remote arbiter at all. The trailer plus a local probe needs no cooperation from anything outside the worktree.

**Force-with-lease on a diverged remote.** Rejected outright. It is a forbidden pattern under AC-021 and the no-merge gate, and it is the wrong answer regardless: a remote at another commit means another writer acted, and this run's job is to report that, not to win.

**Accepting gate names as strings and validating them against a receipt list.** Rejected: that is a check someone can forget to make exhaustive. Pairing the name with its receipt in one value makes an unbacked gate unrepresentable rather than rejected.

**Merging config pattern sets with the defaults.** Rejected: a deployment that needs a narrower trigger could then only add to it, never remove, so the defaults would become a floor nobody could lower.

**A second byte cap on transport JSON.** Removed after it proved unreachable — `runCommand` already caps the collected stream and rejects a collector that exceeded it, so the inner cap was dead code guarding a bound already enforced upstream.

## Consequences

Every Dior run now has one owner for the three externally-visible Git mutations, and that owner reports rather than decides: each operation returns `ok` plus bounded `failures`, so the controller maps any Git failure to `blocked{reason:'git-failure'}` without distinguishing rejection classes. There is no code path producing a completed run whose pull request failed.

`config.gitPath` has no default, so a deployment that mounts the gateway without setting it gets `git-executable-invalid` on its first mutation rather than a silently wrong Git. That is deliberate, but it makes the profile wiring load-bearing: `verifyTests` keeps working without it, which means a misconfiguration can pass an early smoke test and surface only at commit time.

The commit trailer `Dior-Run: <runId>/<attemptId>` is now part of the recovery contract, not decoration. Anything that rewrites history on a task branch — a squash, an amend, a filter — drops the trailer, and a probe that no longer finds it will commit the work a second time. Nothing in this package rewrites history, but a consumer that adds such a step breaks idempotency.

Security triggers report and never act, so an empty `hits` list is not a decision that no review is needed; it is the absence of a signal, and the controller's conditional `security_review` node still owns what to do about it. The default pattern sets are a starting point tuned for this repository's layout, and a deployment whose authentication does not live under an `auth`-shaped path must replace that class rather than expect the default to find it.

The package gained `@deepseek-ai/dsh-agent` and `@deepseek-ai/dsh-session` as peer and dev dependencies for the two event declarations. Both resolve through `tsconfig.base.json` paths for typecheck and tests, so no install was needed, but the lockfile's workspace-link entries will want updating on the next dependency change.
