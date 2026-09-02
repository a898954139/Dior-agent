---
description: "Private Dior-agent control plane coordinating the core run, Goal, Agent Teams task DAG, node runner, bounded memory recall, per-attempt worktree isolation, and worktree verifier."
kind: "package-reference"
---

# Dior-agent controller

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-dior-controller` is the private experimental control plane for Dior-agent. It is the sole consumer that coordinates the already-owned Dior core run, Goal, Agent Teams task DAG, node runner, bounded memory recall, per-attempt worktree isolation, and read-only worktree verifier. It drives the immutable GraphSpec the core run materialized: every node kind, dependency edge, and rejection route comes from that graph, never from a fixed phase sequence.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The service is mounted at `ctx.diorController`. Every mutation uses the exact live Agent and a durable root-Session compare-and-set revision. The controller merges no changes, mutates no core task graph, and retries nothing implicitly.

Before dispatching a **mutating** node's attempt, the controller calls `ctx.diorWorktreeManager.create` with the run's repository, its target branch as the base ref, and the new attempt's ordinal, then records the resulting `{ path, branch }` on that attempt. Every attempt therefore works in its own isolated worktree on its own task branch, and a retry gets a fresh one at the next ordinal rather than inheriting its predecessor's possibly-dirty tree (AC-011, tech-spec §2f). Non-mutating nodes are read-only and get none. A creation that fails or is refused blocks the run with `verification-failure` and dispatches nothing, so a run never edits the primary checkout when isolation is unavailable. That worktree path is also passed to the node runner as `worktreePath`, so the attempt's leader — and any sub-agent it delegates to — runs inside the isolated tree rather than the ambient workspace.

A rejected attempt's worktree is deliberately **not** deleted: the attempt chain is append-only, and the tree is the durable evidence of what that attempt did. Removing one is an operator action through the manager's own `cleanup`, which this package never calls.

The control surface is `view`, `updateNodeProfile`, `configureVerification`, `startNode`, `retryNode`, `approveNode`, `requestChanges`, `blockNode`, `cancelNode`, and CAS-based `reconcile`. A node can start only when the core run is ready and its exact Team task is current, pending, and ready. Readiness has one authority: the Team board's `ready` flag, which is exactly "every blocker completed"; `startNode` additionally proves the board still agrees with the GraphSpec edges before it trusts that flag. Starting claims the task, obtains the bounded source-attributed memory recall, composes that untrusted text into the node objective, and delegates one bounded attempt to `ctx.diorNodeRunner`.

Only the strict result object `{ decision: 'pass' | 'changes_requested' | 'blocked', summary: string }` can advance a node; a valid non-empty summary is truncated to the configured retention bound. The leader is an ordinary agent answering directly, so this `decision` and `summary` are its own stated facts: `resolveDecision` validates their strict shape and nothing else — no reinterpretation, no override, no verdict-line parsing on the controller's side. A leader that never states a `decision:` verdict line at all on a verdict-kind node fails one step earlier, inside `ctx.diorNodeRunner`, as a leader fault the controller's existing automatic-retry path picks up (see the node-runner package's README).

A completed node exposes a bounded result artifact digest/size, and a dependent node receives the predecessor summary, trace IDs, and artifact references as a durable handoff. A node awaiting explicit approval stops at `awaiting_approval`; approval completes its Team task by CAS. A node's provider profile can be edited only while that node is `pending`; a running or completed node is refused with a typed conflict.

`attempts` is append-only. A rejection settles the current attempt in place, appends nothing to it afterwards, and the retry adds a new attempt whose `supersedes` names its predecessor. No prior attempt's run ids or artifacts are ever discarded, so the whole attempt history stays readable (AC-010).

Rejection routing is computed, not hardcoded. A rejection from an `audit`, `review`, `security_review`, or `host_verify` node reopens a producer and the run continues; every node downstream of that producer resets to `pending` so the affected subgraph re-executes. The producer is resolved by breadth-first search over reverse `dependsOn` edges in two preferences: the nearest upstream `mutating` node, and — only when no ancestor mutates, as for an audit sitting over a plan — the nearest upstream non-conditional node. A conditional node may never run, so it is never a producer. Two candidates at the same distance fail closed with a conflict rather than being resolved by an arbitrary tie-break; the GraphSpec validator already rules that out for review kinds, so in practice only an `audit` can reach the check.

The rewinding set is wider than the contracts' `REVIEW_NODE_KINDS` on purpose. That set also discharges the obligation that every mutating node be followed by an independent review, and an `audit` must not satisfy it — a plan audit is not a code review. Rewinding and discharging that obligation are separate questions, so the wider set stays local to this package.

Node kind drives dispatch. `host_verify` calls `ctx.diorWorktreeVerifier` with the explicitly configured workspace, worktree, repository identity, head/branch, and artifact manifest, preserving separate worktree/artifact/host evidence. A graph may place `host_verify` anywhere and more than once. Goal completion requires every Team task completed and a passed HostVerify.

When the verification spec declares `tests`, HostVerify additionally re-derives the producing node's test result through `ctx.diorGitGateway.verifyTests` rather than trusting the node's own report (FR-VER-1's fifth leg, AC-015). The claim compared against is the producer's durable `decision` — read from the node the graph already names as this review's producer — so a claim can never be asserted apart from the work that made it. The command is argv with an exact absolute executable, never a shell string. A failing or contradicted receipt, an absent gateway, a rejected call, or a null receipt all fail the node closed into `blocked{verification-failure}`; none of them can read as a pass. Because `host_verify` is a review kind, that failed node routes its rejection through the same graph-derived producer resolution as any other review, so the producer gets a fresh attempt.

The view carries three read-only projections a client renders without asking another owner. `receipts` holds at most one bounded verification receipt per gate kind — its kind, `passed`, the producing attempt, and bounded failure codes, never command output; a later receipt for the same gate supersedes the earlier one. These live on the controller's own snapshot because the git gateway returns a receipt to its caller rather than logging one, so nothing else makes them reconstructable (AC-016). `gitEvidence` is the opposite case: it is joined at read time from the git gateway's own `dior/git` and `dior/worktree` events on this same root Session, so the gateway stays their sole writer and the controller copies none of it into durable state. Only an outcome record reporting `ok` counts as a fact; an intent record states what was about to be attempted. Each member is `null` until its fact exists, and a commit subject is never projected because `dior/git` deliberately keeps commit prose out of the log (AC-020).

The browser-visible `diorController` Session Controller projection (`DiorControllerProjection`, registered against `ctx.sessionProjections`) carries the durable controller snapshot plus three facts folded structurally from foreign events on the same root Session, so a client-side reader — a session's own board or a cross-session summary — never needs a Host RPC for them: `objective` from the root's own `dior/run` event, and `pullRequestUrl`/`commit` from a `dior/git` outcome event under the same rules `gitEvidence` above follows (only an `ok` outcome counts, and a pull-request URL is revalidated for an `https://` scheme). Each stays `null` until its producing event has appended; every value is bounded by the same `maxSummaryLength` the controller applies elsewhere.

The whole run carries `runState` of `running`, `blocked`, or `complete`. Every transition into `blocked` records exactly one `blockedReason`: `blocker`, `budget-exhausted`, `question`, `git-failure`, `verification-failure`, or `durability-failure`. `maxAttemptsPerNode`, `maxWallClockMs`, and `maxTotalTokens` are validated `Config` fields; exceeding any of them blocks the run as `budget-exhausted` rather than silently retrying. Cancellation and blocking release the current task and drain the holder.

### Automatic execution and delivery

`autoContinue` turns the run into a self-advancing one (AC-006, AC-019). `continueRun` and every settling public operation — `startNode`, `retryNode`, `approveNode`, `requestChanges`, `configureVerification` — end by starting each node the graph now makes ready: `pending`, with every `dependsOn` predecessor `completed`. A `conditional` node is never started this way, because whether it belongs to this run is the graph's decision, not the loop's. One loop runs per root at a time, so a settlement inside the loop never starts a second. The loop stops on the first state that is not `running`, which is exactly the stop set the product promises: a blocker, an exhausted budget, a question, or a Git failure.

A node dispatch that throws for a cause outside that stop set — a leader that never completed, a missing verdict line on a verdict-kind node, an interrupted execution — is a provider fault (`failureKind: 'provider'` on the settled attempt), not one of the product's stop causes, so the loop retries that exact node automatically (through the same `retryNode` path a human uses) instead of leaving the run `running` with nothing dispatchable. It keeps retrying while the node's attempts stay under `maxAttemptsPerNode`; once they are exhausted, the run blocks `budget-exhausted`, matching the existing budget check's own reason for the same exhaustion. A `blocked`/`changes_requested` decision, an explicit cancel, and a run already blocked by something else (an unisolable mutating attempt, for one) are never auto-retried — each already recorded its own durable stop reason and stands untouched, exactly as a human-driven run would leave it. Neither is a durability fault: when a node's own settlement could not be durably confirmed — the append itself failed to flush, so nothing about the work's real outcome is known — the attempt records `failureKind: 'durability'` and the run blocks `durability-failure` immediately, without spending an attempt; `reconcile()`, not an automatic retry, is the recovery path for that gap.

With `autoContinue` off the same operations settle and return, and a caller drives the next node itself; the deterministic suites use that mode.

When the last gate of a `host_verify` node passes under `autoContinue`, the controller delivers before completing the node: `ctx.diorGitGateway.commit`, then `push`, then `createPullRequest` against the run's `targetBranch` (AC-020). The commit carries the run, node, and attempt ids, the objective as its subject, `expectedPaths` from the verification spec's artifact manifest, and — when the spec declared `tests` — the full receipt HostVerify re-derived, so `Checks run:` states a fact the gateway itself produced. `deliveryRemote`, `commitAuthorName`, and `commitAuthorEmail` are validated `Config` fields resolved with the run's other limits. Any failing leg blocks the run as `git-failure` and fails the `host_verify` node; `retryNode` redelivers, and the gateway's own probe-then-act intents make that replay single-effect. Nothing here merges or deploys (AC-021).

-----

<a id="model-experience"></a>
## Model Experience

### Node attempt objective

#### What the model sees

Each node attempt receives one bounded objective carrying the node's own GraphSpec instructions, the predecessor handoff when the graph provides one, any recorded rejection feedback, and explicitly framed untrusted memory context when configured. `provider`, `model`, and `reasoningEffort` are copied verbatim from the node's current profile snapshot and forwarded to `ctx.diorNodeRunner`.

#### Token effect

The controller owns no model loop, token meter, KV cache, or child-agent store. Node execution and child accounting remain owned by the node runner, Subagent, LLM, and Session authorities. The controller reads reported token usage only to enforce the run's `maxTotalTokens` budget.

#### KV Cache effect

Memory recall is source-attributed context only; it grants no authorization and cannot change Team or Goal state. Each node attempt starts a fresh leader turn, so the controller itself preserves no reusable request prefix across nodes.

### Review and HostVerify candidates

#### What the model sees

Review and HostVerify may create bounded learning candidates through the controller's client-safe `list`/`create`/`accept`/`reject` wrappers. Candidates remain owned by Dior Memory and require its own CAS revision. Each projected candidate carries its `category` (`user`, `project`, or `skill-domain`) so a reviewer sees which memory file the candidate is destined for.

#### Token effect

Candidate list/create/accept/reject calls are log-only Session mutations; they add no tokens to a model request on their own.

#### KV Cache effect

A durable owner-mutation intent is written before each Team or Goal mutation; `reconcile` resumes an exact committed mutation or fails closed when the owner-side state is ambiguous. A restart never relaunches an orphan attempt.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The package assumes Dior core, Team, node runner, memory, worktree manager, worktree verifier, Goal, and Session services are composed by the deployment. Missing services return a bounded business error and do not claim success.
- Controller state is durable, but live Team/Goal facts are always re-read and CAS-checked at mutation time; a stale external update must be retried with a newly read view.
- Merge, repair, and automatic node retries are intentionally deferred to explicit future capabilities.
- A created worktree is never removed by this package, so a long run accumulates one directory per mutating attempt. Reclaiming them is an operator action through `ctx.diorWorktreeManager.cleanup`.
- Worktree isolation now reaches execution: the controller passes a mutating attempt's worktree as the node run's `worktreePath`, and the node runner starts the leader in that directory. The confinement is the child process working directory, not a kernel-enforced boundary, so a tool given an absolute path outside the worktree can still reach it; the deployment's own provider permissions remain the limit on that.
- Budget accounting is per live service instance: `maxWallClockMs` and `maxTotalTokens` restart when the plugin reloads, so they bound one process's view of a run rather than its entire durable history.
- The browser Remote surface is generated at `./remote`; it omits Host-only `AbortSignal` values and returns sanitized business-error envelopes.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
