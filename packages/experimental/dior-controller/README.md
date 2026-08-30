---
description: "Private Dior-agent control plane coordinating the core run, Goal, Agent Teams task DAG, phase runner, bounded memory recall, and worktree verifier."
kind: "package-reference"
---

# Dior-agent controller

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-dior-controller` is the private experimental control plane for Dior-agent. It is the sole consumer that coordinates the already-owned Dior core run, Goal, Agent Teams task DAG, phase runner, bounded memory recall, and read-only worktree verifier.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The service is mounted at `ctx.diorController`. Every mutation uses the exact live Agent and a durable root-Session compare-and-set revision. The controller does not create worktrees, merge changes, mutate the core task graph, or retry implicitly.

The control surface is `view`, `updatePhaseProfile`, `configureVerification`, `startPhase`, `retryPhase`, `approvePhase`, `requestChanges`, `blockPhase`, `cancelPhase`, and CAS-based `reconcile`. A phase can start only when the core run is ready and its exact Team task is current, pending, and ready. Starting claims the task, obtains the bounded source-attributed memory recall, composes that untrusted text into the phase objective, and delegates one bounded attempt to `ctx.diorPhaseRunner`.

Only the strict result object `{ decision: 'pass' | 'changes_requested' | 'blocked', summary: string }` can advance a phase; a valid non-empty summary is truncated to the configured retention bound. A completed phase exposes a bounded result artifact digest/size and the next phase receives the predecessor summary, trace IDs, and artifact references as a durable handoff. Manual/required profiles stop at `awaiting_approval`; explicit approval completes the current Team task by CAS. A changes request stores its bounded feedback on the upstream producer and injects it into the corrected phase objective. Review reopens `execute → review`; HostVerify reopens the complete `execute → review → host_verify` path so stale review evidence cannot be skipped. Cancellation and blocking release the current task and drain the holder. `host_verify` calls `ctx.diorWorktreeVerifier` with the explicitly configured workspace, worktree, repository identity, head/branch, and artifact manifest, preserving separate worktree/artifact/host evidence. Goal completion requires all five Team tasks completed and a passed HostVerify.

-----

<a id="model-experience"></a>
## Model Experience

### Phase attempt objective

#### What the model sees

Each phase attempt receives one bounded objective, including explicitly framed untrusted memory context when configured. `providerName`, `model`, and `reasoningEffort` are copied verbatim from the current phase profile snapshot and forwarded to `ctx.diorPhaseRunner`.

#### Token effect

The controller owns no model loop, token meter, KV cache, workflow scheduler, or child-agent store. Phase execution and child accounting remain owned by the phase runner, Workflow Engine, Subagent, LLM, and Session authorities.

#### KV Cache effect

Memory recall is source-attributed context only; it grants no authorization and cannot change Team or Goal state. Each phase attempt starts a fresh leader turn, so the controller itself preserves no reusable request prefix across phases.

### Review and HostVerify candidates

#### What the model sees

Review and HostVerify may create bounded learning candidates through the controller's client-safe `list`/`create`/`accept`/`reject` wrappers. Candidates remain owned by Dior Memory and require its own CAS revision.

#### Token effect

Candidate list/create/accept/reject calls are log-only Session mutations; they add no tokens to a model request on their own.

#### KV Cache effect

A durable owner-mutation intent is written before each Team or Goal mutation; `reconcile` resumes an exact committed mutation or fails closed when the owner-side state is ambiguous. A restart never relaunches an orphan attempt.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The package assumes Dior core, Team, phase runner, memory, worktree verifier, Goal, and Session services are composed by the deployment. Missing services return a bounded business error and do not claim success.
- Controller state is durable, but live Team/Goal facts are always re-read and CAS-checked at mutation time; a stale external update must be retried with a newly read view.
- Automatic worktree creation, merge, repair, and automatic phase retries are intentionally deferred to explicit future capabilities.
- The browser Remote surface is generated at `./remote`; it omits Host-only `AbortSignal` values and returns sanitized business-error envelopes.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
