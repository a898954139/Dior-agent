# Agent Note: Dior node-kind execution replaces the fixed five-phase runner

Status: implemented

English | [中文](2026-08-31-dior-node-kind-execution.zh.md)

## Problem

`dior-phase-runner` executed one of exactly five phases. A five-key `PHASE_CONTRACTS` map, a five-way `if` in request validation, another in the replay fold, and a local `DiorPhaseId` copy each restated the same closed list, so the Dior graph could not place a node kind that list did not name, nor place one kind twice. Three further defects sat inside that shape: the leader ran at a hardcoded `reasoningEffort: 'low'` regardless of the node's declared profile; the durable attempt key was scoped by phase, so two nodes of one kind collided; and the ban on per-child route overrides lived only in the leader prompt, while `agent()` genuinely accepts `provider`, `model`, and `reasoningEffort` and passes them to `subagents.start` with no allowlist. A prompt is not an invariant.

## Decision

**The runner executes an arbitrary graph node, identified by `nodeId` and `DiorNodeKind` from `dior-contracts`.** The request carries the node id, kind, profile, and optional bounded instructions; nothing in the runner encodes a position in a sequence. `NODE_CONTRACTS` is a `Record<DiorNodeKind, DiorNodeContract>`, so adding a kind to the contracts vocabulary without giving it duties is a compile error — a stronger guarantee than a runtime exhaustiveness throw, and the reason `isMutatingKind` reads its two-member `duty` field directly instead of switching on it. Each contract states the kind's own obligations: `execute` is the single `write` duty, and the other seven kinds are `read-only`.

**A generated workflow script naming `provider`, `model`, or `reasoningEffort` is rejected at parse time** with `DIOR_PHASE_ROUTE_OVERRIDE`, before `workflowEngine.start`, and never silently stripped. The script is untrusted source text evaluated later inside the worker, so the check is lexical over the whole body: any occurrence of one of those names in object-key or assigned-property position rejects the run. That refuses some scripts which would not in fact reroute a child; the node's route is an invariant and a leader has no reason to write those names, so the false-positive cost is accepted and documented in the README. Same-provider fan-out is unaffected — a script may start several children and synthesize their outputs, and they inherit the node's route through the existing `subagentProvider`/`subagentModel`/`subagentReasoningEffort` defaults.

**The node's declared profile governs the leader.** The leader's `reasoningEffort` now comes from `profile.reasoningEffort`, symmetric with `profile.model`, which was already routed that way. An edited profile therefore governs the whole node rather than only its children.

**The durable attempt identity is the node, not the kind.** `dior/phase-run` becomes `dior/node-run`, and the attempt key and fold's immutable-facts comparison key on `nodeId` plus `kind`. A graph placing two `host_verify` nodes now records two distinct attempt streams instead of colliding.

The package, directory, and `ctx.diorPhaseRunner` service key deliberately keep their current names; renaming them is a separate cross-cutting change spanning five packages, three root configs, and two generator scripts.

## Verification

`vitest run packages/experimental/dior-phase-runner --coverage`: 29 tests pass with per-file 100% coverage on `src` and no uncovered line in the package. Added: one rejection test per forbidden option asserting `route-override` and zero workflow starts; a `research` node — a kind absent from the former five-phase vocabulary — running the full leader-to-workflow path with its instructions in the prompt; an effort-follows-profile test replacing the former `'low'` assertion; and a contract-map test proving every kind has non-empty leader duties and that only `execute` mutates. The route-override spec pins accepted forms too — comments, prose, and identifiers such as `providers` — so the lexical check is bounded by tests rather than by reading. The pre-existing real-worker spec continues to prove multiple same-provider children plus synthesis through a real worker thread.

`verify-persistence-catalog` exits 0 with the regenerated `docs/persistence-catalog.md` and `packages/core/session/src/known-event-types.ts` carrying `dior/node-run`; the event has one declaration, an explicit payload type, description prose, and no `@mode` tag. `verify-translation-pairing` exits 0 across 1086 pairs. `verify-export-jsdoc` reports no violation in this package.
