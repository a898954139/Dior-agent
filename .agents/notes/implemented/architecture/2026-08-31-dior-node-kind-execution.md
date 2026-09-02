# Agent Note: Dior node-kind execution replaces the fixed five-phase runner

Status: implemented

English | [中文](2026-08-31-dior-node-kind-execution.zh.md)

## Problem

`dior-phase-runner` executed one of exactly five phases. A five-key `PHASE_CONTRACTS` map, a five-way `if` in request validation, another in the replay fold, and a local `DiorPhaseId` copy each restated the same closed list, so the Dior graph could not place a node kind that list did not name, nor place one kind twice. Three further defects sat inside that shape: the leader ran at a hardcoded `reasoningEffort: 'low'` regardless of the node's declared profile; the durable attempt key was scoped by phase, so two nodes of one kind collided; and the ban on per-child route overrides lived only in the leader prompt, while `agent()` genuinely accepts `provider`, `model`, and `reasoningEffort` and passes them to `subagents.start` with no allowlist. A prompt is not an invariant.

## Decision

**The runner executes an arbitrary graph node, identified by `nodeId` and `DiorNodeKind` from `dior-contracts`.** The request carries the node id, kind, profile, and optional bounded instructions; nothing in the runner encodes a position in a sequence. `NODE_CONTRACTS` is a `Record<DiorNodeKind, DiorNodeContract>`, so adding a kind to the contracts vocabulary without giving it duties is a compile error — a stronger guarantee than a runtime exhaustiveness throw, and the reason `isMutatingKind` reads its two-member `duty` field directly instead of switching on it. Each contract states the kind's own obligations: `execute` is the single `write` duty, and the other seven kinds are `read-only`.

**A generated workflow script may never give a child a `provider`, `model`, or `reasoningEffort`,** and the run fails closed when one tries — never a silent strip. The guarantee lives in the worker, where the options exist as values: the runner starts every workflow with `childRouteLocked`, and the engine rejects any of those three keys found in the *resolved* `agent()` options object with a fatal `UNSUPPORTED_OPTION`, failing that call and the run. Because the check reads the materialized object, a computed key, unicode escape, or spread presents there exactly as a literal does. The original parse-time `DIOR_PHASE_ROUTE_OVERRIDE` rejection remains as a fast-path courtesy that refuses an obviously non-conforming leader output before a worker is spawned: it is lexical over the whole body, so it rejects some scripts which would not in fact reroute a child, and — the reason it cannot be the guarantee — it reads source text and therefore cannot see a key the script builds at runtime. Same-provider fan-out is unaffected — a script may start several children and synthesize their outputs, and they inherit the node's route through the existing `subagentProvider`/`subagentModel`/`subagentReasoningEffort` defaults.

**The node's declared profile governs the leader.** The leader's `reasoningEffort` now comes from `profile.reasoningEffort`, symmetric with `profile.model`, which was already routed that way. An edited profile therefore governs the whole node rather than only its children.

**The durable attempt identity is the node, not the kind.** `dior/phase-run` becomes `dior/node-run`, and the attempt key and fold's immutable-facts comparison key on `nodeId` plus `kind`. A graph placing two `host_verify` nodes now records two distinct attempt streams instead of colliding.

The package, directory, and `ctx.diorPhaseRunner` service key deliberately kept their names at this point, since renaming them was a separate cross-cutting change spanning five packages, three root configs, and two generator scripts; that rename landed next as `dior-node-runner` and `ctx.diorNodeRunner`.

## Verification

`vitest run packages/experimental/dior-node-runner --coverage`: 29 tests pass with per-file 100% coverage on `src` and no uncovered line in the package. Added: one rejection test per forbidden option asserting `route-override` and zero workflow starts; a `research` node — a kind absent from the former five-phase vocabulary — running the full leader-to-workflow path with its instructions in the prompt; an effort-follows-profile test replacing the former `'low'` assertion; and a contract-map test proving every kind has non-empty leader duties and that only `execute` mutates. The route-override spec pins accepted forms too — comments, prose, and identifiers such as `providers` — so the lexical check is bounded by tests rather than by reading. The worker-level guarantee is pinned separately: `session.spec.ts` proves a `childRouteLocked` run rejects a route option written as a computed key, a unicode escape, or a spread and starts no child, that the rejection is fatal through a combinator, and that an unlocked run keeps its existing behavior; `real-worker.spec.ts` runs a leader whose script reroutes a child through a computed key and asserts one provider start — the leader itself — with the run failing `workflow-failed`. The pre-existing real-worker spec continues to prove multiple same-provider children plus synthesis through a real worker thread.

`verify-persistence-catalog` exits 0 with the regenerated `docs/persistence-catalog.md` and `packages/core/session/src/known-event-types.ts` carrying `dior/node-run`; the event has one declaration, an explicit payload type, description prose, and no `@mode` tag. `verify-translation-pairing` exits 0 across 1086 pairs. `verify-export-jsdoc` reports no violation in this package.

## Alternatives considered

**Add a sixth `PHASE_CONTRACTS` entry per new phase, keeping the fixed five-way shape.** This would have covered `research` alone and left the same closed vocabulary blocking the next kind, the same per-phase attempt-key collision for two nodes of one kind, and the same unenforced route-override ban living only in a prompt. The graph would still be unable to place a kind twice or in an order the five-way `if`s did not anticipate.

**Runtime-exhaustiveness check instead of a `Record<DiorNodeKind, DiorNodeContract>`.** A `switch` with a default `assertNever` catches a missing kind at the first execution that reaches it, not at compile time, and an unexercised kind could ship silently. The `Record` type makes an incomplete contracts map a compile error, so `isMutatingKind` can also read the two-member `duty` field directly instead of adding a second switch.

**Enforce the route-override ban with a runtime `subagents.start` allowlist instead of parse-time rejection.** Checking at `subagents.start` would let a rejected script still execute up to that point, and would need the allowlist duplicated at every call site that can reach `agent()`. Parse-time lexical rejection refuses the whole script before `workflowEngine.start`, at the cost of some false positives on scripts that mention the names without actually rerouting a child — accepted and documented in the README. It was, however, taken as the whole guarantee, which it is not: a runtime-built key carries no matching source text. The enforcement now sits at `agent()` option resolution inside the worker — one place, upstream of `subagents.start`, where the value exists and no caller can route around it — rather than at each `subagents.start` call site.

**Key the durable attempt identity by kind alone, deduplicating same-kind nodes by ordinal instead of `nodeId`.** This would still require every caller to track and pass a synthetic ordinal, reintroducing a collision if two nodes computed the same ordinal, and would not let the fold distinguish two `host_verify` nodes' immutable facts by their actual graph identity. Keying by `nodeId` plus `kind` uses an identity the graph already assigns.

**Rename the package, directory, and `ctx.diorPhaseRunner` service key in this same change.** The rename spans five packages, three root configs, and two generator scripts — a separable, purely mechanical change with its own blast radius. Keeping the old names here let this change stay scoped to execution semantics; the rename landed next as `dior-node-runner` and `ctx.diorNodeRunner`.

## Consequences

The runner accepts any `DiorNodeKind` the contracts map declares, so adding a node kind to the Dior graph vocabulary is now a `NODE_CONTRACTS` entry plus a compile error everywhere the map is incomplete, rather than a fourth site to update alongside `PHASE_CONTRACTS`, request validation, and the replay fold.

The lexical route-override check still trades completeness for a bound the tests can pin: a leader script that mentions `provider`, `model`, or `reasoningEffort` in object-key or assigned-property position is rejected even when the mention would not have rerouted a child. Leaders have no legitimate reason to write those names, so the false-positive cost is accepted rather than building a real evaluator to disambiguate intent. Its false *negatives* are no longer a hole: a script that evades the source-text scan reaches the worker and is rejected there under `childRouteLocked`, so the two checks differ in when they fire and in their false-positive cost, not in what they ultimately permit.

`dior/phase-run` became `dior/node-run` as a structural session-log change, so any durable session recorded before this change carries the old event name; replay and tooling that key off event names must handle both if they read pre-migration logs.
