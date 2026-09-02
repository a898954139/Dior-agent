---
description: "Private Dior-agent package that materializes one validated GraphSpec into a durable Goal and one Agent Teams task per node."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-agent

English | [中文](README.zh.md)

## Summary

This private experimental package materializes one Dior-agent run from a validated `GraphSpec`: one Goal, and one Agent Teams task per graph node whose `blockedBy` set is the node's `dependsOn` predecessors. It composes the existing Goal and Agent Teams services, carries the run's GraphSpec (including its profile catalog) as an immutable snapshot, and uses the root Session as the replay authority.

The graph shape is data, not code: the node kinds, their dependencies, and their profiles all come from the GraphSpec, so a linear five-node chain and a parallel diamond materialize through the same path.

This slice only provisions state. It does not start model turns, execute nodes, or perform host verification.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

`DiorOrchestrationService` is available as `ctx.diorOrchestration`. `start(agent, request)` requires the exact live Agent, a non-empty objective, a `graphSpec`, a `repository`, and a `targetBranch`.

The GraphSpec is validated through `parseGraphSpec` from `@deepseek-ai/dsh-experimental-dior-contracts` **before any side effect**, so a rejected graph creates no Goal, no Team task, and no Session event. After validation, `start` appends and flushes a recoverable provisioning intent, creates one Goal, then creates one Team task per node in topological order, checkpointing each immutable reference. Each node's `blockedBy` is the set of task ids its `dependsOn` nodes resolved to, so independent branches carry no ordering between them and every zero-dependency node is claimable the moment the run reaches `ready`. There is no approval gate between materialization and that first dispatchable node.

`view(agent)` folds the current run from the Agent's Session events and joins current Goal/Team owner views without duplicating their mutable facts. Each joined task reports `ready`, which the Team board defines as "every blocking predecessor has completed".

### Idempotent replay

Goal and Team ownership is tied to bounded run-id markers. Each node's Team task description embeds the node id, making it that node's idempotency key: a resumed provisioning recognizes its own committed task regardless of creation order and never creates a second one. Recovery validates the exact node marker and its expected blocker set, and it scans historical Team task events including deleted tombstones, so an uncheckpointed deleted task is never recreated. An unrelated task or a same-objective Goal is never adopted.

Invalid requests, duplicate runs, stale Agent objects, missing services, and provisioning failures are rejected. If a later Team task fails after the Goal or earlier tasks commit, a sanitized failed snapshot is durably recorded before the call rejects. An interrupted or failed run can be resumed only with an explicit `{ id, revision }` compare-and-set reference.

### Run snapshot fields

The durable `dior/run` snapshot carries `graphSpec`, `nodes` (one `{ nodeId, taskId? }` entry per graph node, in materialization order), `repository`, `targetBranch`, and an optional `worktree`. The GraphSpec, repository, and target branch are immutable after the intent; the Goal and worktree references are immutable once recorded. Node profiles live in the GraphSpec's own profile catalog, which every node's `profileId` resolves against.

Failure records and Remote errors use bounded stable text; raw provider or persistence causes stay in Host diagnostics and are never copied into the durable run snapshot.

### Composition

The package is private and belongs only in an explicit experimental composition. Mount Goal, Agent Teams, Session, and Agent services beside it. A Session projection registration is added automatically when `ctx.sessionProjections` is present; its state retains the root Session identity so inherited foreign events are ignored. Headless compositions remain valid without that optional service.

The Session Controller registration also uses `ctx.inject`, the same declared, order-independent pattern as the projection registration above — Cordis composition order across profiles is not guaranteed, so the constructor never assumes `ctx.sessionController` is already mounted. `ctx.inject(['sessionController'], ...)` registers `dior/run` as list-summary content (`registerContentEvent`) once the Session Controller becomes available, so a session whose only conversation content is a completed Dior-agent run leaves the session-list `blank` state without a model turn ever running — the product rule the Web hero and "New Session" both depend on. Whether a deployment lacking the Session Controller entirely is a misconfiguration is enforced by the real profile composition test, not a constructor throw.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The `./invariant` companion validates every Dior event against its committed prefix.

The replay fold re-runs `parseGraphSpec` over the persisted graph, so a log carrying a graph a live `start` would have rejected fails to fold rather than replaying into a state the validator never admitted.

`MAX_NODES` (128) sits below Agent Teams' default `maxTasks` (256), so no graph that validates can exhaust the team's task budget. The relationship is asserted in `tests/real-team.spec.ts` against both real constants rather than assumed.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Run provisioning

#### What the model sees

This package registers no model-facing tool or prompt of its own. `start()` and `view()` are Host-side service calls that provision or read durable Goal/Team/Session state; no model turn is opened by this slice. Node titles and instructions are GraphSpec data carried for a later node-execution consumer to read, and the GraphSpec profile catalog records each node's `provider`, `model`, and `reasoningEffort`.

#### Token effect

None. This package provisions durable state and consumes no model tokens; provider resolution and node execution remain owned by later consumers such as `ctx.diorNodeRunner`.

#### KV Cache effect

None; this package assembles no model request and therefore has no cache prefix of its own to preserve or invalidate.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Experimental and private** — the package is excluded from official releases and carries no stability promise.
- **Provisioning only** — the package materializes durable Goal and Team state but does not drive any node, open a model turn, execute a task, or perform host verification.
- **One current run per root Session** — retries and controls beyond explicit compare-and-set resume belong to the controller.
- **The worktree field is written by another owner** — this package carries `worktree` in the durable snapshot and holds it immutable once set, but creates, repairs, and cleans up no worktree itself.
- **No automatic retry** — an interrupted or failed run resumes only through an explicit `{ id, revision }` compare-and-set reference; there is no implicit retry.
- **Graph immutability is not re-negotiable** — the GraphSpec is fixed at the provisioning intent; a different graph requires a different run.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
