---
description: "Private browser-safe Dior-agent contract vocabulary: the GraphSpec DAG, artifact and verification receipts, append-only attempts, and recovery intents, each with a fail-closed validator."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-contracts

English | [中文](README.zh.md)

## Summary

This private experimental package owns the types the Dior-agent Web UI, Controller, Materializer, and node Runner all speak, so none of them keeps a private copy that can drift. It exports the `GraphSpec` DAG that describes one Outer Workflow run, the `ArtifactReceipt` and `VerificationReceipt` provenance records, the append-only `Attempt` chain, and the `RecoveryIntent` records a crash replay probes against. Every type ships with a `parse*` validator that fails closed on unknown fields, over-limit input, and policy violations. The package imports only `@deepseek-ai/dsh-brand`, so the browser bundle can use it unchanged.

## Table of Contents

- [Use this package](#use-this-package)
- [GraphSpec validation](#graphspec-validation)
- [Receipts, attempts, and recovery](#receipts-attempts-and-recovery)
- [Failure codes](#failure-codes)
- [Source map](#source-map)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The package registers no Cordis service. Import the validator you need and call it at the JSON boundary where untrusted input arrives — a workflow definition read from disk, a `dior/control` payload replayed from a session log, or a receipt returned by a node.

```ts
import { parseGraphSpec } from '@deepseek-ai/dsh-experimental-dior-contracts'

declare const untrustedInput: unknown
const spec = parseGraphSpec(untrustedInput)
```

Every validator returns a normalized, detached value: text fields are trimmed, arrays are copied, and the result shares no reference with its input. A rejected input throws `DiorContractError` carrying a stable `code`; nothing partially validated is returned.

-----

<a id="graphspec-validation"></a>
## GraphSpec validation

A `GraphSpec` is a versioned bounded DAG. `parseGraphSpec` validates each node's own fields, then the graph as a whole, and rejects the first violation it finds:

| Check | Rejection |
|---|---|
| Field set | An unknown field on the spec or on any node |
| Node identity | A duplicate node id |
| Dependencies | A `dependsOn` entry naming no node in the spec |
| Acyclicity | Any dependency cycle, including a self-edge |
| Profiles | A node whose `profileId` resolves to no catalog entry |
| Mandatory review | A `mutating` node with no unconditional review-kind node downstream |
| Rejection routing | A review node with two mutating ancestors at equal distance |

Two graph rules deserve their reasons stated. A **conditional** node never discharges a mutating node's review obligation: its trigger may never fire, so a mutation reviewed only by a conditional node could reach completion unreviewed. And a review node whose two nearest mutating ancestors sit at the same distance is rejected rather than tie-broken, because the Controller derives the producer to reopen from graph edges alone — an arbitrary choice there would reopen the wrong node.

The bounds are fixed constants, not configuration: `MAX_NODES` (128), `MAX_EDGES` (1,024), `MAX_PROFILES` (64), `MAX_ID_LENGTH` (128), `MAX_TITLE_LENGTH` (512), and `MAX_INSTRUCTIONS_LENGTH` (16,384). `MAX_NODES` stays below Agent Teams' task ceiling so a valid spec always materializes.

-----

<a id="receipts-attempts-and-recovery"></a>
## Receipts, attempts, and recovery

`parseArtifactReceipt` binds one produced file to the node and attempt that produced it. Its `relativePath` is rejected when absolute, when any segment is `..`, and when any segment is empty; backslashes normalize to forward slashes first, so a Windows-style escape cannot slip through. The digest must be exactly 64 lower-case hex characters.

`parseVerificationReceipt` records what an independent verifier observed against a named worktree and head — never what the verified node claimed about itself. A `branch` of `null` records a detached head. An outcome that reports `passed: true` while carrying failure codes is rejected as self-contradictory.

`parseAttempt` enforces the append-only chain: ordinal 1 supersedes nothing, every later ordinal supersedes its predecessor, and no attempt supersedes itself. A rejected attempt keeps its own record; a retry is a new attempt pointing back at it.

`parseRecoveryIntent` validates the record flushed immediately before an externally visible mutation. Every kind except `provisioning` requires a `nodeId`, because a replay probe cannot locate the mutation to check without one.

-----

<a id="failure-codes"></a>
## Failure codes

`DiorContractError.code` is a closed union routed by callers:

| Code | Raised when |
|---|---|
| `DIOR_CONTRACT_INVALID_INPUT` | A field has the wrong type, is empty, is over its length bound, or is unknown |
| `DIOR_CONTRACT_GRAPH_CYCLE` | A dependency cycle is reachable |
| `DIOR_CONTRACT_GRAPH_MISSING_NODE` | A `dependsOn` entry names no node |
| `DIOR_CONTRACT_GRAPH_DUPLICATE_NODE` | Two nodes share an id |
| `DIOR_CONTRACT_GRAPH_UNKNOWN_PROFILE` | A `profileId` resolves to no catalog entry |
| `DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED` | A count or size crosses a `MAX_*` bound |
| `DIOR_CONTRACT_GRAPH_POLICY_VIOLATION` | An unreviewed mutation, ambiguous rejection routing, a broken attempt chain, a contradictory outcome, or a node-scoped intent with no node |
| `DIOR_CONTRACT_PATH_ESCAPE` | A relative path is absolute, escapes with `..`, or has an empty segment |
| `DIOR_CONTRACT_DIGEST_INVALID` | A digest is not 64 lower-case hex characters |

-----

<a id="source-map"></a>
## Source map

| File | Role |
|---|---|
| [`src/types.ts`](src/types.ts) | The complete type vocabulary; no runtime code |
| [`src/ids.ts`](src/ids.ts) | `DiorNodeId` and `DiorAttemptId` branded identities |
| [`src/error.ts`](src/error.ts) | `DiorContractError` and its closed code union |
| [`src/parse-helpers.ts`](src/parse-helpers.ts) | Shared bounded-text, integer, array, digest, and relative-path primitives |
| [`src/graph-spec.ts`](src/graph-spec.ts) | GraphSpec validation: cycles, dependencies, profiles, review and routing policy |
| [`src/phase-profile.ts`](src/phase-profile.ts) | Provider profile validation |
| [`src/artifact-receipt.ts`](src/artifact-receipt.ts) | Artifact provenance validation |
| [`src/verification-receipt.ts`](src/verification-receipt.ts) | Independent verification evidence validation |
| [`src/attempt.ts`](src/attempt.ts) | Append-only attempt chain validation |
| [`src/recovery.ts`](src/recovery.ts) | Durable recovery intent validation |
| [`src/invariant.ts`](src/invariant.ts) | Package invariant companion |
| [`tests/graph-spec.spec.ts`](tests/graph-spec.spec.ts) | Graph acceptance, structural rejection, bounds, and both policy rules |
| [`tests/receipts.spec.ts`](tests/receipts.spec.ts) | Artifact and verification receipt acceptance and rejection |
| [`tests/attempt-recovery.spec.ts`](tests/attempt-recovery.spec.ts) | Attempt chain and recovery intent acceptance and rejection |
| [`tests/primitives.spec.ts`](tests/primitives.spec.ts) | Parsing primitives, profiles, and the exported surface |

-----

<a id="model-experience"></a>
## Model Experience

### A vocabulary the model never reads directly

#### What the model sees

Nothing from this package reaches a model request. It registers no tool, prompt, or provider call. A node's `title` and `instructions` do become model-visible, but only after the Runner composes them into its own request; this package validates that text and its bounds, and contributes no wording of its own.

#### Token effect

No tokens are added. `MAX_INSTRUCTIONS_LENGTH` caps how much per-node text a Runner can forward, which bounds what a downstream request can spend, but the accounting belongs to that Runner.

#### KV Cache effect

None; the package assembles no provider request, so it holds no cache prefix to preserve or invalidate.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Experimental and private** — the package is excluded from official releases and carries no stability promise.
- **Bounds are constants, not configuration** — `MAX_NODES` and its siblings are fixed because they are security bounds shared across process boundaries; a deployment needing different ones needs a decision, not a config field.
- **`GraphSpec.version` accepts only `1`** — there is no migration path yet, by the pre-release stance: a format change bumps the version and rejects the old one.
- **Validation is structural, not semantic** — the package proves a graph is well-formed and policy-compliant; whether its instructions accomplish the objective is the Controller's and the reviewer's problem.
- **`conditional` carries no trigger** — the flag marks a node as possibly-skipped so review policy can exclude it; the predicate that decides lives with the workflow catalog.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Every export here crosses at least one process or wire boundary, which is why validation lives at the type rather than at each consumer. `@deepseek-ai/dsh-brand` is the only permitted import and there is no `node:` import anywhere in `src`; adding either would strand the Web UI, which imports this package directly.

</details>
