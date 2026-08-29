---
description: "Private Dior-agent package that records one run as a durable five-phase plan over the existing Goal and Agent Teams services."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-agent

English | [中文](README.zh.md)

## Summary

This private experimental package records one Dior-agent run as a durable five-phase plan: `plan`, `plan_audit`, `execute`, `review`, and `host_verify`. It composes the existing Goal and Agent Teams services, keeps provider profiles as per-run snapshots, and uses the root Session as the replay authority.

The first slice only provisions state. It does not start model turns, execute tasks, or perform host verification.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

`DiorOrchestrationService` is available as `ctx.diorOrchestration`. `start(agent, request)` requires the exact live Agent, a non-empty objective, and one provider profile for every fixed phase. It first appends and flushes a recoverable provisioning intent, then creates one Goal and five linear Team tasks, checkpoints each immutable reference, appends a complete `ready` snapshot, flushes the root Session, and returns the joined view.

`view(agent)` folds the current run from the Agent's Session events and joins current Goal/Team owner views without duplicating their mutable facts. Goal and Team ownership is tied to bounded run-id markers, and recovery validates the exact phase marker and predecessor dependency; it scans historical Team task events, including deleted tombstones, so an uncheckpointed deleted task is never recreated. An unrelated task or same-objective Goal is never adopted. Invalid requests, duplicate runs, stale Agent objects, missing services, and provisioning failures are rejected. If a later Team task fails after the Goal or earlier tasks commit, a sanitized failed snapshot is durably recorded before the call rejects. An interrupted or failed run can be resumed only with an explicit `{ id, revision }` compare-and-set reference; recovery reuses the exact committed task prefix and never creates a second run.

### Profile snapshots

Each phase profile records `providerName`, `model`, and `reasoningEffort`. Optional `bounds` accepts positive `maxTurns`, `maxTokens`, or `timeoutMs` limits; optional `approvalPolicy` records an explicit manual, automatic, required, or not-required policy. Input values are normalized and detached before provisioning.

Failure records and Remote errors use bounded stable text; raw provider or persistence causes stay in Host diagnostics and are never copied into the durable run snapshot.

### Composition

The package is private and belongs only in an explicit experimental composition. Mount Goal, Agent Teams, Session, and Agent services beside it. A Session projection registration is added automatically when `ctx.sessionProjections` is present; its state retains the root Session identity so inherited foreign events are ignored. Headless compositions remain valid without that optional service.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The `./invariant` companion validates every Dior event against its committed prefix.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Run provisioning

#### What the model sees

This package registers no model-facing tool or prompt of its own. `start()` and `view()` are Host-side service calls that provision or read durable Goal/Team/Session state; no model turn is opened by this slice. Provider profiles recorded via `providerName`, `model`, and `reasoningEffort` are stored as durable snapshots for a later phase-execution consumer to read.

#### Token effect

None. This package provisions durable state and consumes no model tokens; provider resolution and phase execution remain owned by later consumers such as `ctx.diorPhaseRunner`.

#### KV Cache effect

None; this package assembles no model request and therefore has no cache prefix of its own to preserve or invalidate.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Experimental and private** — the package is excluded from official releases and carries no stability promise.
- **Provisioning only** — the package provisions durable Goal and Team state but does not drive any phase, open a model turn, execute a task, or perform host verification.
- **One current run per root Session** — retries and controls beyond explicit compare-and-set resume are deferred to a later slice.
- **No automatic worktree management** — worktree creation, merge, repair, and cleanup remain explicit future capabilities outside this package.
- **No automatic retry** — an interrupted or failed run resumes only through an explicit `{ id, revision }` compare-and-set reference; there is no implicit retry.
- **Provider profiles for replay only** — profiles are recorded for durable replay; provider resolution and model execution remain owned by later consumers.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
