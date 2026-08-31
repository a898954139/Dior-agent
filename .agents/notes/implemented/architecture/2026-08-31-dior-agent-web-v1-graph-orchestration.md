# Agent Note: Dior Agent Web V1 — catalog-driven graph orchestration with automatic Git delivery

Status: implemented

English | [中文](2026-08-31-dior-agent-web-v1-graph-orchestration.zh.md)

## Problem

The Dior-agent MVP ran exactly one workflow: five ordered phases provisioned as a linear Agent Teams chain, controlled by phase-literal dispatch in `dior-agent`, `dior-controller`, `dior-phase-runner`, `command-dior-agent`, and the client UI, with a hardcoded review-rewinds-execute map and a human commit gate. The product specification (`.omc/autopilot/spec.md`, AC-001–AC-024) requires six reusable workflow definitions plus bounded custom composition, arbitrary linear/parallel DAG materialization, append-only attempt history, isolated per-run worktrees, independent HostVerify including test re-derivation, a graph-driven Web UI, and automatic commit, push, and pull-request creation to a user-specified target branch — never merging, and never faking completion past a Git failure.

## Decision

**One canonical vocabulary package, consumed by every plane.** `dior-contracts` owns `GraphSpec`, `PhaseProfile`, `ArtifactReceipt`, `VerificationReceipt`, `Attempt`, and the recovery-intent vocabulary as browser-safe types with fail-closed parsers; UI, controller, materializer, runner, catalog, and gateway import it rather than copying shapes. Graph policy lives in the parser: cycles, unknown profiles, bounds, path escapes, mutating nodes without an unconditional downstream review, and ambiguous rejection-routing ancestry all reject before any side effect.

**Generalize in place; the five-phase path is not preserved.** `dior-agent` materializes any validated GraphSpec into one Goal plus one Agent Teams task per node with exact `blockedBy` predecessor sets, validating before the first side effect and resuming idempotently by node identity. `dior-controller` dispatches on `DiorNodeKind`, records append-only `Attempt` chains whose `supersedes` links survive rejection, computes the rejection producer as the nearest upstream mutating node from graph edges, and exposes a discriminated `runState`/`blockedReason` machine whose only stop causes are blocker, budget exhaustion, question, git failure, and verification failure.

**Workflow selection is deterministic data, not a model call.** `dior-workflow-catalog` ships six pure-data definitions with distinct graph shapes plus a bounded composer that structurally cannot drop review, HostVerify, or security nodes; the selector records a bounded `selectionReason`, and an unmatched objective falls back explicitly rather than guessing. Every mutating definition carries a `conditional: true` `security_review` node, present in every run with a not-triggered receipt when its path/diff triggers miss — runtime graph mutation is forbidden, so conditionality lives in the definition.

**Git delivery is a gateway capability with receipt-backed honesty.** `dior-git-gateway` commits with a Conventional-Commit subject and a `Checks run:` list that can only name gates backed by a real `VerificationReceipt`, pushes the task branch, and opens a PR through an abstract transport; it never merges (a repo gate, `verify-dior-no-merge`, rejects merge/deploy/force-push operations and retired naming across the Dior tree). Every mutation records a durable intent before acting and recovery probes before re-acting — a commit trailer, a remote ref comparison, an open-PR query — so a crash between intent and act replays to exactly one effect. Independent test re-derivation also lives here, because the read-only worktree verifier must not gain command execution: HostVerify with a declared test command re-runs it in the attempt worktree and fails closed on any contradiction with the producing node's claim.

**The UI renders the graph, not a fixed board.** Kanban lanes derive from node state with dynamic membership, a DAG view renders `dependsOn` edges with the execution frontier, attempts render their supersedes chains, git evidence and per-kind receipts render from controller projections (git facts join at read time from `dior/git`/`dior/worktree` events; receipts are controller-recorded because the gateway logs none), and absent provider metrics render an explicit unavailable state, never zero.

**One deliberate deferral.** A `snapshots/session` recorded case for `/create-task` is architecturally unreachable: ACP is the automation-only surface and has no command-execution method, and the snapshot corpus forbids scenario driver plugins. The command's user-visible behavior is covered by the CLI headless E2E, the six-workflow matrix, and the Web lane; the two legitimate unblock paths are an ACP command RPC as a product decision or a Web-lane snapshot harness.

## Verification

Repo-wide `typecheck` and `lint` exit 0; focused vitest over the experimental tree passes 2322 tests with per-file 100% coverage on every new and generalized package. The four-window crash/replay E2E SIGKILLs a real `dsh` subprocess after the `git_commit`, `git_push`, and `pr_create` intent flushes and around a durably-running node, asserting single-effect recovery, fresh superseding attempts, and reject-not-reopen worktrees against the repository and bare-remote state rather than process claims. The workflow-matrix E2E drives all six definitions plus a custom composition keylessly, asserting selection reasons, exact `blockedBy` sets, terminal states, mutating-path git evidence, and the AC-015 contradiction (claimed pass, derived failure, `test-claim-contradiction` recorded, HostVerify does not pass). `verify-persistence-catalog`, `verify-cordis-catalog`, `verify-cordis-api`, `verify-cordis-config`, `verify-package-invariants`, `verify-export-jsdoc`, `verify-client-ui-i18n`, `verify-client-packages`, `verify-dior-no-merge`, translation pairing (1092 pairs), and `test:docs` all exit 0 at the wave-6 checkpoint.

## Alternatives considered

**Parallel graph-native services beside the five-phase ones.** Rejected: the CAS/recovery/Team-claim machinery was already phase-agnostic, the fixed shape was a handful of declaration sites, and a five-phase twin would be a dead control plane maintained alongside its replacement — against the pre-release foundation-over-blast-radius stance.

**Runtime insertion of the security-review node when triggers hit.** Rejected: the spec forbids adding nodes or edges to a running DAG. A conditional node shipped in every mutating definition keeps the graph immutable while making the security outcome — triggered review or not-triggered receipt — visible in every run.

**Test re-derivation inside `dior-worktree-verifier`.** Rejected: the verifier's contract is read-only observation, and giving it subprocess execution would collapse the one boundary that makes its evidence independent. The gateway already owns bounded command execution against worktrees.

**A human commit gate, as in the MVP.** Rejected by the product specification: delivery is automatic through commit, push, and PR once every gate passes, with any Git failure producing a durable `blocked` state instead of a completion claim; merge and deploy remain structurally absent.

## Consequences

Adding a workflow is now a catalog definition plus tests — no controller, materializer, runner, or UI change — and adding a node kind is a contracts-union member plus a `NODE_CONTRACTS` entry, with compile errors at every incomplete site. The durable event vocabulary changed shape (`dior/run`, `dior/control`) and gained `dior/git` and `dior/worktree`; pre-round session logs no longer fold, which the pre-release stance accepts. Every externally visible Git effect is idempotent under replay, so crash recovery and retries are safe by construction rather than by operator care. The `Checks run:` commit line is only as honest as the receipts feeding it; a gate that never produces a `VerificationReceipt` cannot appear in a Dior commit message.
