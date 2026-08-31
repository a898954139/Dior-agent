# Agent Note: The Dior controller drives a graph, not a five-phase sequence

Status: implemented

English | [中文](2026-08-31-dior-controller-graph-driven-control.zh.md)

## Problem

`dior-controller` drove exactly five phases in a fixed order. Three separate hardcoded maps encoded that order: a rewind map naming which phase a rejection reopened, a duplicate of the same map further down the file, and a special case reopening `review` whenever `host_verify` rejected. Eight dispatch sites compared against the `'host_verify'` string literal in position, so a graph could not place HostVerify anywhere but last, nor place it twice. `attempts` was an integer counter, so a retry overwrote its predecessor's run ids and artifacts — the durable evidence of what a rejected attempt actually produced was destroyed by the next attempt. Retry limits lived in a `maxAttemptsPerPhase` config whose only outcome was a per-node error; the run had no whole-run state, so nothing distinguished "waiting on a person" from "out of budget" from "verification disagreed". Node profiles could be edited at any time, including while a node was running.

## Decision

**The GraphSpec is the only source of order.** The controller reads `dependsOn` edges from the immutable graph the core run materialized. `nodes` replaces `phases` throughout the durable snapshot, and every readiness, routing, and dispatch decision derives from the graph rather than from a position in a list.

**Rejection routing is computed from graph edges.** All three hardcoded rewind maps are deleted. A review node's changes request walks reverse `dependsOn` edges breadth-first to the nearest upstream `mutating` node, and every node reachable forward from that producer resets to `pending`. `dior-contracts`' `assertRejectionRoutingIsUnambiguous` has already rejected a graph where two mutating ancestors sit at equal distance, so this producer is unique and the controller needs no tie-break of its own. The `host_verify`-reopens-`review` special case disappears: HostVerify is a review kind, so it routes through the same computation, and reopening the producer resets everything downstream — including the intervening review — because those nodes are downstream of the producer, not because a map said so.

**`attempts` is an append-only `readonly Attempt[]`.** A rejection settles the current attempt in place and appends nothing to it afterwards; the retry appends a new attempt whose `supersedes` names its predecessor. `beginAttempt` no longer rebuilds the node from scratch — it spreads the existing attempt list and adds one entry, so prior run ids and artifacts stay durable and readable. The fold enforces this on replay: a later snapshot may append and may settle the live (last) attempt, but may never shorten the chain, rewrite an already-superseded entry, or change any attempt's id, ordinal, or `supersedes`.

**Node kind drives dispatch.** Every former `'host_verify'` literal in dispatch position becomes a `node.kind` comparison against the `DiorNodeKind` union. A graph may place `host_verify` anywhere and more than once; each such node runs the verifier seam and records its own evidence keyed by `nodeId`.

**The run carries `runState` and exactly one `blockedReason`.** `runState` is `running`, `blocked`, or `complete`. Every transition into `blocked` records one of `blocker`, `budget-exhausted`, `question`, `git-failure`, or `verification-failure`, and the fold rejects a snapshot carrying a reason without the state or the state without a reason. `maxAttemptsPerNode`, `maxWallClockMs`, and `maxTotalTokens` are validated `Config` fields with hard ceilings; exceeding any of them blocks the run as `budget-exhausted` rather than failing one node in isolation.

**A node's provider profile is editable only while that node is `pending`.** `updateNodeProfile` rejects a running or completed node with a typed `DIOR_CONTROLLER_CONFLICT`, and the fold independently rejects a replayed snapshot whose profile changed across a non-pending transition, so the rule holds against a forged event as well as a live call.

**Readiness has one authority: the Team board's `ready` flag,** which is exactly "every blocker completed" (`task-board.ts`). The controller does not recompute readiness from the graph. `validateDag` instead proves the board still agrees with the GraphSpec edges before a start trusts that flag, so board drift fails closed rather than being silently overridden by a second opinion.

## Verification

`vitest run packages/experimental/dior-controller`: 117 tests pass across five spec files (exit 0). `tsc -b packages/experimental/dior-controller/tsconfig.json` exits 0. `types.ts`, `validation.ts`, `error.ts`, `fold.ts`, and `invariant.ts` reach per-file 100%; `index.ts` reaches 98.91% lines and 90.74% branches, with the residual confined to cancellation-race re-checks the source annotates as single-microtask-wide defensive guards.

Added for the specific guarantees above: a rejection test asserting the prior attempt's run ids and artifacts survive verbatim and the retry's attempt carries `supersedes` pointing at it; a graph-derived-producer test on a non-linear graph where the mutating ancestor sits two edges away behind a nearer non-mutating node; a converging-ancestry test proving the traversal terminates and still resolves one producer; a graph placing two `host_verify` nodes at different positions, asserting both dispatch through the verifier and neither reaches the node runner; a diamond graph asserting the join is refused until both arms complete and that its handoff quotes the mutating arm; one test per `blockedReason`; three budget tests (attempts, tokens, wall clock); and a profile-edit rejection against a node left durably `running`.

`verify-persistence-catalog` exits 0 after regenerating `docs/persistence-catalog.md` and `packages/core/session/src/known-event-types.ts`. The `dior/control` event keeps one declaration, an explicit payload type, description prose, and no `@mode` tag (C1).

## Alternatives considered

**Keep a rewind map, but make it graph-shaped — a `Record<DiorNodeKind, DiorNodeKind>` naming which kind each review reopens.** This still fails whenever a graph places two nodes of the producer kind, because the map names a kind and not a node, and it still encodes a routing policy separately from the edges that actually express it. Computing the nearest mutating ancestor uses the graph the validator already checked, so there is no second structure to keep in sync.

**Resolve an ambiguous rejection ancestry in the controller with a tie-break (nearest by node order, or the first listed dependency).** Any tie-break here would silently pick a producer the graph author did not choose, and the choice would be invisible in the durable log. `dior-contracts` rejects the ambiguous graph at parse time instead, so an unroutable graph never reaches materialization and the controller's resolution is total.

**Keep `attempts` as a counter and store prior run ids in a parallel history array.** Two structures describing one sequence drift: nothing would force the counter and the history to agree, and the fold could not state a single append-only invariant. Making `attempts` the array itself lets one replay rule — append-only, identity-immutable, predecessor-superseding — cover the whole guarantee.

**Recompute readiness from the GraphSpec instead of reading the Team board's `ready` flag.** Two authorities for one fact disagree under concurrent Team edits, and the controller would then have to decide which wins. Reading the board's flag and separately asserting the board matches the graph keeps one authority and turns drift into an explicit `DIOR_CONTROLLER_CONFLICT` instead of a silent divergence.

**Track budgets durably in the session log rather than in memory.** Durable budget counters would need their own event and CAS discipline for a value that only gates admission. Keeping `startedAt` and `totalTokens` in a per-service map costs a reset on plugin reload, documented as a known limitation, and avoids adding a session event whose only reader is the admission check.

## Consequences

A workflow definition can now place any node kind anywhere in its DAG, including several `host_verify` nodes and several mutating nodes, and the controller routes rejections correctly without a code change. The cost is that rejection routing is only as good as the graph: a workflow author who omits `mutating` on a node that does mutate will see rejections route past it.

The durable attempt history grows with every retry and is never compacted, bounded only by `maxAttemptsPerNode` (hard ceiling 32) and the 128-attempt cap the fold enforces per node. A run that retries heavily carries that history in every subsequent `dior/control` event.

Budget accounting is per live service instance: `maxWallClockMs` and `maxTotalTokens` restart when the plugin reloads, so they bound one process's view of a run rather than its entire durable history.

`dior/control` changed payload shape — `phases` became `nodes`, the attempts counter became an array, and `runState`/`blockedReason` were added — so a session recorded before this change no longer folds. `SESSION_FORMAT_VERSION` remains `0` with no compatibility promise, consistent with the pre-release stance.

Cross-package consumers still on the phase vocabulary do not compile: `packages/experimental/client-ui-dior-agent/src/client/controller-contract.ts` imports `DiorBlockPhaseRequest`, `DiorControllerPhaseSnapshot`, `DiorControllerPhaseStatus`, `DiorPhaseControlRequest`, `DiorPhaseDecision`, `DiorPhaseId`, and `DiorUpdatePhaseProfileRequest`; `apps/web/tests/dior-agent.e2e.ts` imports `DiorPhaseId` and reads `.phases`. Both are out of this task's scope and are expected to move with their own tasks.
