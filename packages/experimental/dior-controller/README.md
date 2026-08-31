---
description: "Private Dior-agent control plane coordinating the core run, Goal, Agent Teams task DAG, node runner, bounded memory recall, and worktree verifier."
kind: "package-reference"
---

# Dior-agent controller

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-dior-controller` is the private experimental control plane for Dior-agent. It is the sole consumer that coordinates the already-owned Dior core run, Goal, Agent Teams task DAG, node runner, bounded memory recall, and read-only worktree verifier. It drives the immutable GraphSpec the core run materialized: every node kind, dependency edge, and rejection route comes from that graph, never from a fixed phase sequence.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The service is mounted at `ctx.diorController`. Every mutation uses the exact live Agent and a durable root-Session compare-and-set revision. The controller does not create worktrees, merge changes, mutate the core task graph, or retry implicitly.

The control surface is `view`, `updateNodeProfile`, `configureVerification`, `startNode`, `retryNode`, `approveNode`, `requestChanges`, `blockNode`, `cancelNode`, and CAS-based `reconcile`. A node can start only when the core run is ready and its exact Team task is current, pending, and ready. Readiness has one authority: the Team board's `ready` flag, which is exactly "every blocker completed"; `startNode` additionally proves the board still agrees with the GraphSpec edges before it trusts that flag. Starting claims the task, obtains the bounded source-attributed memory recall, composes that untrusted text into the node objective, and delegates one bounded attempt to `ctx.diorNodeRunner`.

Only the strict result object `{ decision: 'pass' | 'changes_requested' | 'blocked', summary: string }` can advance a node; a valid non-empty summary is truncated to the configured retention bound. A completed node exposes a bounded result artifact digest/size, and a dependent node receives the predecessor summary, trace IDs, and artifact references as a durable handoff. A node awaiting explicit approval stops at `awaiting_approval`; approval completes its Team task by CAS. A node's provider profile can be edited only while that node is `pending`; a running or completed node is refused with a typed conflict.

`attempts` is append-only. A rejection settles the current attempt in place, appends nothing to it afterwards, and the retry adds a new attempt whose `supersedes` names its predecessor. No prior attempt's run ids or artifacts are ever discarded, so the whole attempt history stays readable (AC-010).

Rejection routing is computed, not hardcoded: a review node's changes request reopens the nearest upstream `mutating` node over `dependsOn` edges, and every node downstream of that producer resets to `pending` so the affected subgraph re-executes. The GraphSpec validator has already rejected an ambiguous ancestry, so this producer is unique.

Node kind drives dispatch. `host_verify` calls `ctx.diorWorktreeVerifier` with the explicitly configured workspace, worktree, repository identity, head/branch, and artifact manifest, preserving separate worktree/artifact/host evidence. A graph may place `host_verify` anywhere and more than once. Goal completion requires every Team task completed and a passed HostVerify.

When the verification spec declares `tests`, HostVerify additionally re-derives the producing node's test result through `ctx.diorGitGateway.verifyTests` rather than trusting the node's own report (FR-VER-1's fifth leg, AC-015). The claim compared against is the producer's durable `decision` — read from the node the graph already names as this review's producer — so a claim can never be asserted apart from the work that made it. The command is argv with an exact absolute executable, never a shell string. A failing or contradicted receipt, an absent gateway, a rejected call, or a null receipt all fail the node closed into `blocked{verification-failure}`; none of them can read as a pass. Because `host_verify` is a review kind, that failed node routes its rejection through the same graph-derived producer resolution as any other review, so the producer gets a fresh attempt.

The view carries three read-only projections a client renders without asking another owner. `receipts` holds at most one bounded verification receipt per gate kind — its kind, `passed`, the producing attempt, and bounded failure codes, never command output; a later receipt for the same gate supersedes the earlier one. These live on the controller's own snapshot because the git gateway returns a receipt to its caller rather than logging one, so nothing else makes them reconstructable (AC-016). `gitEvidence` is the opposite case: it is joined at read time from the git gateway's own `dior/git` and `dior/worktree` events on this same root Session, so the gateway stays their sole writer and the controller copies none of it into durable state. Only an outcome record reporting `ok` counts as a fact; an intent record states what was about to be attempted. Each member is `null` until its fact exists, and a commit subject is never projected because `dior/git` deliberately keeps commit prose out of the log (AC-020).

The whole run carries `runState` of `running`, `blocked`, or `complete`. Every transition into `blocked` records exactly one `blockedReason`: `blocker`, `budget-exhausted`, `question`, `git-failure`, or `verification-failure`. `maxAttemptsPerNode`, `maxWallClockMs`, and `maxTotalTokens` are validated `Config` fields; exceeding any of them blocks the run as `budget-exhausted` rather than silently retrying. Cancellation and blocking release the current task and drain the holder.

-----

<a id="model-experience"></a>
## Model Experience

### Node attempt objective

#### What the model sees

Each node attempt receives one bounded objective carrying the node's own GraphSpec instructions, the predecessor handoff when the graph provides one, any recorded rejection feedback, and explicitly framed untrusted memory context when configured. `provider`, `model`, and `reasoningEffort` are copied verbatim from the node's current profile snapshot and forwarded to `ctx.diorNodeRunner`.

#### Token effect

The controller owns no model loop, token meter, KV cache, workflow scheduler, or child-agent store. Node execution and child accounting remain owned by the node runner, Workflow Engine, Subagent, LLM, and Session authorities. The controller reads reported token usage only to enforce the run's `maxTotalTokens` budget.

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

- The package assumes Dior core, Team, node runner, memory, worktree verifier, Goal, and Session services are composed by the deployment. Missing services return a bounded business error and do not claim success.
- Controller state is durable, but live Team/Goal facts are always re-read and CAS-checked at mutation time; a stale external update must be retried with a newly read view.
- Automatic worktree creation, merge, repair, and automatic node retries are intentionally deferred to explicit future capabilities.
- Budget accounting is per live service instance: `maxWallClockMs` and `maxTotalTokens` restart when the plugin reloads, so they bound one process's view of a run rather than its entire durable history.
- The browser Remote surface is generated at `./remote`; it omits Host-only `AbortSignal` values and returns sanitized business-error envelopes.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
