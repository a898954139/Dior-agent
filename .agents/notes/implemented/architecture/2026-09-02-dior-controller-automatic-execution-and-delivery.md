# Agent Note: The Dior controller advances and delivers its own run

Status: implemented

English | [中文](2026-09-02-dior-controller-automatic-execution-and-delivery.zh.md)

## Problem

AC-006 and AC-019 promise a run that executes on its own: `/create-task` builds the DAG and the system runs it to a pull request, stopping only on a blocker, an exhausted budget, a question, or a Git failure. AC-020 promises the commit, push, and pull request happen automatically once every gate passes.

The product satisfied neither. Every node needed an explicit `startNode`, and delivery needed an explicit caller. The deterministic e2es passed because the test driver supplied both: it stepped nodes in graph order and called the gateway itself. That made the adjudication rows read as PASS while a person opening the Web board saw a graph full of `pending` cards and nothing moving — the driver was not part of the product, so its behavior shipped to nobody.

## Decision

**Readiness is derived from the graph, never tracked.** The continuation loop asks the current snapshot which nodes are `pending` with every `dependsOn` predecessor `completed`, and starts those. There is no queue, no cursor, and no separate readiness state to fall out of sync with the DAG. A `conditional` node is excluded: whether it belongs to this run is the graph's decision — the security trigger's — and inventing that decision here would fire a review the change never asked for (AC-014).

**Continuation is a wrapper on the operations that settle, not a background timer.** `withContinuation` wraps the five public mutations — `startNode`, `retryNode`, `approveNode`, `requestChanges`, `configureVerification` — and `continueRun` is the public entry the `/create-task` command kicks. Advancement therefore happens exactly when the run's state changed, from the operation that changed it, under the same per-root serialization. Nothing polls, and there is no interval to tune or to leak past disposal.

**One loop per root.** A `continuations` set guards re-entry, so a settlement that happens *inside* the loop does not start a second loop that races it. The loop drains its own consequences instead.

**The loop's stop condition is the promised stop set, by construction.** It advances while `runState` is `running` and returns on the first state that is not. `blocked` and `complete` are the only alternatives, and every `blocked` carries one of the five reasons the product already documented. So AC-019 is not a list this code checks — it is the shape of the state machine the loop reads.

**Delivery precedes node completion.** Under `autoContinue`, a `host_verify` node whose gates all passed commits, pushes, and opens the pull request *before* it settles as `completed`. Completing first and delivering after would allow a run to read as done while its pull request never opened, which is exactly the "pretend it finished" failure AC-020 forbids. Any failing leg fails the node and blocks the run as `git-failure`; `retryNode` redelivers, and the gateway's own probe-then-act intents make that replay single-effect (see [the gateway note](2026-08-31-dior-git-gateway-probe-then-act.md)).

**The commit states facts the gateway produced.** `Checks run:` is rendered from the full `VerificationReceipt` HostVerify re-derived, not from anything the controller restated; `expectedPaths` comes from the verification spec's artifact manifest; the conventional commit type is looked up from the workflow definition id. The subject is the run's own objective, whitespace-collapsed and bounded.

**Automatic execution is a deployment choice, and the Web layer is what makes it.** `autoContinue` defaults false. The Host `dior-agent-profile` leaves it off so keyless deterministic suites can drive one node at a time and assert each transition; the shipped `dior-agent-web-profile` — the surface a person actually opens — sets it true. `deliveryRemote`, `commitAuthorName`, and `commitAuthorEmail` resolve in `resolveConfig` alongside the numeric budgets, so the service reads one resolved value and no `??` default hides inside the constructor.

## Verification

`vitest run packages/experimental/dior-controller/tests --coverage`: 185 tests across 5 files pass, and `packages/experimental/dior-controller/src` reports no uncovered line and no threshold `ERROR`. Four tests pin the new behavior directly: a full graph driven from the create-task kick to a delivered completion with no per-node call; a three-leg delivery failure sequence (commit, push without a failure code, pull request) each blocking as `git-failure` and each healed by `retryNode`, ending at 4 commits / 3 pushes / 2 pull requests against the fake gateway's counters; a run left `running` when only conditional work remains undispatched; and a research graph that mutates no worktree delivering nothing.

Unit coverage proves the mechanism; `apps/cli/tests/dior-agent-auto-delivery.e2e.ts` proves the product. It boots a real `dsh` subprocess with the shipped Web layer's own `autoContinue: true` row over a real Git repository and bare remote, provisions one run through the real `/create-task`, and then calls nothing — no `startNode`, no gateway call. Node execution is a stub `diorNodeRunner` (the shipped row is disabled), so the run is deterministic and keyless while every controller gate still applies. The run reaches `complete` on its own: the controller started `plan → plan-audit → build → build-review`, skipped the untriggered conditional `security-review` without holding the goal, passed all three HostVerify legs plus the re-derived test receipt, then committed, pushed, and opened the pull request. The assertions read Git rather than the report — the pushed branch is checked on the bare remote with `ls-remote`, the delivered file's bytes with `git show`, and the message for its `Dior-Run:` trailer and `Checks run:` line — and confirm the target branch never moved (AC-021).

That case is load-bearing, which was checked by flipping the fixture's one row to `autoContinue: false`: the run then reported `startedByController: []` and never left `running`, which is exactly the stalled board this work existed to fix. Every other Dior e2e still passes alongside it (4 files, 16 tests). This is the gap the earlier adjudication missed: the workflow-matrix driver calls `startNode` and the git gateway itself, so it proved the services while proving nothing about what drives them.

`pnpm run typecheck` and `pnpm run lint` exit 0. `pnpm run doc-sync` reports 32 gates passed, 0 failed, which includes the regenerated `config-catalog`, `persistence-catalog`, and `cordis-catalog` artifacts and bilingual pairing across both changed READMEs. The Web overlay parity case passes with the mirrored shipped layers plus this suite's own trailing entries.

## Alternatives considered

**A background scheduler ticking the run.** Rejected: it needs a disposal story, an interval nobody can pick correctly, and it separates "the state changed" from "we noticed", which is precisely the gap a durable, crash-recoverable run should not have. Advancing from the settling operation has neither problem.

**Tracking a ready queue in durable state.** Rejected: the DAG already encodes readiness, and a second representation is one more thing a rewind, a superseding attempt, or a replay can leave stale. Deriving costs one pass over the snapshot the operation already holds.

**Delivering from the command, or from a node runner.** Rejected: only the controller knows that every gate passed and which attempt produced the worktree. Putting delivery anywhere else would mean re-deriving that, or trusting a claim.

**Turning `autoContinue` on in the Host profile.** Rejected: the deterministic keyless suites seed node completions and start HostVerify from a button, and a run that auto-dispatched real providers with no API key would block before the scenario began. The Web layer is the honest place for it, because that is the surface where automatic execution is the product.

**Letting the web e2e overlay simply diverge from the shipped patch.** Rejected: the parity case exists to catch exactly that drift. Instead the overlay mirrors both new rows and appends a documented test-only pin, and the parity assertion now checks the mirrored prefix and the trailing pin separately.

## Consequences

A run created from the Web board now runs to a pull request with no further input, and the five `blockedReason` values are the only things that stop it. That also means a misconfigured deployment fails further along: a wrong `deliveryRemote` or an unset gateway `pullRequestClientPath` no longer surfaces when someone clicks a button, but at the end of a run that already spent its model budget.

`autoContinue` being off by default keeps every existing keyless suite step-driven and unchanged, but it makes the profile wiring load-bearing in a new way: a deployment that composes only the Host layer gets a correct run that simply never advances itself, with nothing in the log saying why. The Web profile README names that pairing, and it is the first thing to check when a board looks stalled.

The delivery-before-completion ordering means a `host_verify` node can now be `failed` for a reason that has nothing to do with verification. Its summary names the failing leg, and the run's `blockedReason` distinguishes `git-failure` from `verification-failure`, so the two are readable apart — but a reader who looks only at the node status will see a HostVerify failure where the gates all passed.
