# Agent Note: Dior-agent orchestration MVP

Status: implemented

English | [中文](2026-08-29-dior-agent-orchestration.zh.md)

## Problem

Dior-agent needed one reviewable execution path for a user task, but the pinned DSH distribution already owned the individual capabilities needed to provide it. Goal owns long-running objectives, Agent Teams owns a durable task DAG, Workflow Engine and `ctx.subagents` own delegated execution, Agent Presets and Creator Mode own per-session composition, the Session log owns durable history, and Session Query owns relationship traces. A thin product policy was missing to connect those capabilities without moving their authority into another runtime.

The missing product layer also needed a human-startable task command, explicit phase controls, selectable provider and model settings, independent verification of the worktree and produced artifacts, bounded memory recall, and a browser projection that lets a user inspect progress and causal calls. Without one policy, each surface could invent a second lifecycle, a second task store, or a different meaning for approval, retry, and completion.

The product had to remain identifiable as Dior-agent. User-facing labels, commands, copy, and UI titles must not expose internal orchestration names such as `jarvis-orchestration` or `/dev`. The first distribution had to stay desktop-ready through the existing DSH Web UI without introducing a native Electron or Tauri shell.

## Decision

Dior-agent ships as ten private `packages/experimental/dior-*` packages that split provisioning, phase control, memory recall, phase execution, and Host verification into five services, each with one owned durable fact. [`docs/subsystems/dior.md`](../../../../docs/subsystems/dior.md) is the current service-split and package map authority; this note keeps the product rationale that reference does not carry.

### Distribution and ownership

Dior-agent is a private, pinned DSH-based distribution. Its baseline is the repository's pinned DSH release and lockfile; the MVP does not fork or rewrite DSH kernels, replace the Agent loop, or change the meaning of existing core services. The product policy packages live under `packages/experimental/`, use the required `@deepseek-ai/dsh-experimental-*` prefix, `private: true`, and no `publishConfig`.

The MVP reuses these existing authorities:

- [Goal](../../../../packages/goal/goal/README.md) and [Goal command](../../../../packages/goal/command-goal/README.md) provide objective lifecycle and completion coordination.
- [Agent Teams](../../../../packages/experimental/agent-team/README.md) provides the durable task DAG, compare-and-set revisions, task ownership, and derived task views.
- [Workflow Engine](../../../../packages/workflow/workflow/README.md), [Workflow tools](../../../../packages/workflow/tool-workflow/README.md), and `ctx.subagents` provide phase execution and child-agent lifecycle.
- [Agent Presets](../../../../packages/preset/agent-presets/README.md) and Creator Mode provide per-session composition; [`dior-agent-presets`](../../../../packages/experimental/dior-agent-presets/README.md) contributes six role-scoped presets to that existing roster as data only.
- [Session](../../../../docs/subsystems/session.md) remains the append-only source for model-visible and lifecycle records.
- [Session Query](../../../../packages/session-query/session-query/README.md) and [Session Query tools](../../../../packages/session-query/tool-session-query/README.md) provide event, lineage, and calling traces.
- The existing [Agent Teams Web UI](../../../../packages/experimental/client-ui-agent-team/README.md) task-board and teammate navigation are the starting point for the Dior-agent Kanban projection.

Dior policy code calls these services through their public faces. It does not introduce a second task database, duplicate workflow scheduler, or parallel trace authority.

### Fixed Dior task lifecycle

`/create-task <objective>` is the human entry point, registered by [`command-dior-agent`](../../../../packages/experimental/command-dior-agent/README.md) through the generic command registry. It validates the objective, supplies five explicitly configured phase profiles, and starts one Dior-agent run through `ctx.diorOrchestration` without opening a model turn:

```text
Plan → PlanAudit → Execute → Review → HostVerify
```

Each stage has one Team task, one immutable position in this graph, and one explicit dependency on the preceding stage. The Team task status remains the durable task status; `ctx.diorOrchestration` provisions the run, Goal, and five linear Team task references, and `ctx.diorController` adds the phase-attempt, approval, block, and verification facts needed to interpret that status. A stage cannot start until its dependency is complete and any required approval has been recorded. A retry creates a new phase attempt under the same run and never silently reuses a prior attempt's result. A block requires a reason and prevents downstream execution until a new explicit control changes the state.

The command registry owns parsing and command lifecycle records. `ctx.diorOrchestration` owns run/Goal/Team provisioning; `ctx.diorController` owns every phase mutation, using an exact live Agent and a durable root-Session compare-and-set revision for each write. Direct service callers receive the same denials as the command and UI; prompt wording and client affordances are not enforcement.

### Provider profiles and per-run configuration

The Dior run records a named provider profile for each phase and the effective provider, model, and reasoning setting used by that attempt. Defaults are validated configuration fields owned by the Dior composition, not hidden fallbacks inside execution. `ctx.diorController.updatePhaseProfile` edits a pending phase's immutable provider profile snapshot by CAS; the existing DSH Web settings and model-selection surfaces provide the desktop-ready configuration path.

Each phase profile records `providerName`, `model`, and `reasoningEffort`, with optional `bounds` (`maxTurns`, `maxTokens`, `timeoutMs`) and an optional `approvalPolicy`. A profile snapshot is an observation of one run, not a second durable task store and not permission to rerun an old side effect.

### Safe controls and verification

The user-facing controls are `start`, `retry`, `approve`, `requestChanges`, `block`, and `cancel`, exposed by `ctx.diorController` and its generated Remote face. They are explicit CAS operations against the displayed controller revision; a stale control returns a conflict and leaves the authoritative state unchanged. No phase retries automatically after a provider, workflow, or verification failure. `requestChanges` routes a review gate's rejection to its exact upstream producer's task instead of only blocking the current one; `cancel` releases the current Team task and drains holder-owned execution.

Host verification is an independent read-only check performed by [`dior-worktree-verifier`](../../../../packages/experimental/dior-worktree-verifier/README.md)'s abstract `ctx.diorWorktreeVerifier` seam, called by the controller during `host_verify` with the explicitly configured workspace, worktree, repository identity, head/branch, and artifact manifest. It verifies the expected worktree identity, branch or revision, allowed diff/artifact set, artifact presence and digest, and host readiness required for the run, and reports worktree, artifact, and host results separately so a process that exits successfully cannot hide a failed verification. The MVP does not create, switch, merge, repair, or delete worktrees implicitly; a deployment prepares an explicit worktree, while Dior verifies the one it was given.

Verification runs through the real Host path and reads the world independently of model prose. Path traversal, symlink or junction substitution, unowned paths, missing artifacts, stale digests, and unavailable host state fail closed without mutating the checked world.

### Memory recall and learning candidates

[`dior-memory`](../../../../packages/experimental/dior-memory/README.md)'s `ctx.diorMemory` reads bounded, explicitly configured `MEMORY.md` and `USER.md` sources through the existing Host filesystem and instruction mechanisms. `recall` appends its exact model-visible text to a log-only memory event stream and is not injected until a caller explicitly passes it to `inject`; the controller composes that source-attributed, untrusted text into the phase objective it hands to the phase runner. Memory text is context, not an authorization grant, a task status, or a substitute for verification.

During Review and HostVerify, the controller may create a bounded learning candidate through `ctx.diorMemory`'s client-safe wrappers (`createMemoryCandidate`, `listMemoryCandidates`, `acceptMemoryCandidate`, `rejectMemoryCandidate`), each requiring `ctx.diorMemory`'s own CAS revision. Creation never writes a memory file. Only an explicit `acceptCandidate` writes through the existing file capability to the configured memory source; the MVP never silently edits `MEMORY.md` or `USER.md`, promotes arbitrary model prose, or stores secrets as a learning candidate.

### Kanban and calling trace

[`client-ui-dior-agent`](../../../../packages/experimental/client-ui-dior-agent/README.md) adds a Dior-agent Kanban board, phase controls, calling trace, and Host evidence view to the existing DSH Web composition. Kanban derives columns, dependency state, owner, attempt, approval, block, and verification indicators from the Team task DAG plus `ctx.diorOrchestration`/`ctx.diorController` records. Calling trace derives stage-to-workflow-to-subagent-to-tool and verification relationships from the Session log and Session Query; it does not maintain a parallel event graph.

The UI uses existing Client Remote, store, slot, locale, and settings patterns. It treats Host results as authoritative, ignores stale refreshes, displays conflicts and failed reloads, and disposes every registration. Product copy, accessibility names, statuses, formatters, and tooltips are locale-owned. All user-facing strings say `Dior-agent`; neither `jarvis-orchestration` nor `/dev` appears in UI, command, or user documentation.

### Package boundaries

The ten shipped private package roles are recorded in [`docs/subsystems/dior.md`](../../../../docs/subsystems/dior.md): [`dior-agent`](../../../../packages/experimental/dior-agent/README.md) (run/Goal/Team provisioning), [`command-dior-agent`](../../../../packages/experimental/command-dior-agent/README.md) (`/create-task`), [`dior-controller`](../../../../packages/experimental/dior-controller/README.md) (phase control plane and Remote surface), [`client-ui-dior-agent`](../../../../packages/experimental/client-ui-dior-agent/README.md) (browser board, controls, trace, Host evidence), [`dior-memory`](../../../../packages/experimental/dior-memory/README.md) (recall and learning candidates), [`dior-phase-runner`](../../../../packages/experimental/dior-phase-runner/README.md) (authorized phase attempt execution), [`dior-worktree-verifier`](../../../../packages/experimental/dior-worktree-verifier/README.md) (local read-only HostVerify evidence), [`dior-agent-presets`](../../../../packages/experimental/dior-agent-presets/README.md) (static role-scoped preset tree), [`dior-agent-profile`](../../../../packages/experimental/dior-agent-profile/README.md) (ordered Host composition), and [`dior-agent-web-profile`](../../../../packages/experimental/dior-agent-web-profile/README.md) (static Web composition for the Dior Client UI).

These are implementation package names required by the repository's experimental namespace. Product-facing text and entrypoints use Dior-agent. Release packages and apps do not depend on experimental packages; the explicit Dior profile loads them as an opt-in composition.

### Durable records and replay

The Dior services add only the typed Session event vocabulary needed to reconstruct a run, phase attempt, control decision, verification result, and accepted learning candidate. Existing `team/task`, `command/run`, `command/done`, workflow, and Session Query records remain authoritative for the facts they already own. Any new model-visible input is logged before it reaches a model request, and any changed `SessionEventMap` member is required-on-read.

Keyless replay owns the product scenario. The scenario records the five-stage task graph, the safe control paths, provider/profile selection, per-run profile snapshot metadata, memory recall provenance, verification results, the Kanban projection input, and a calling trace. The Web rendering references that canonical session, while UI-only ARIA expected output remains owner-local under `apps/web/tests/expected/`.

## Alternatives considered

**Rewrite the DSH kernels or Agent loop.** Rejected because Goal, Team task DAG, Workflow Engine, Agent Presets, Session, and Session Query already provide the required ownership boundaries. A kernel rewrite would enlarge the blast radius and make Dior behavior impossible to distinguish from a new DSH contract.

**Create a second Kanban database.** Rejected because Team task events and Dior run/controller records already provide durable facts, while a second database would introduce reconciliation, recovery, and stale-read races. Kanban remains a derived Client projection.

**Ship a native Electron or Tauri shell now.** Rejected because the existing DSH Web UI already supplies the browser, settings, Remote, and slot surfaces needed for a desktop-ready MVP. A native shell would add packaging, permissions, update, and platform verification work before the product workflow is stable; the Web profile stays the reusable Client surface for a later desktop host.

**Wholesale upstream rebrand.** Rejected because the DSH packages and their public contracts are shared infrastructure. Dior-agent uses a thin policy and private composition; it does not rename upstream package APIs or user-facing DSH contracts outside its own surfaces.

**Automatically create and manage Git worktrees for every run.** Rejected because worktree creation, branch naming, ignored files, merge policy, and cleanup are deployment choices, and the existing Agent Teams decision explicitly keeps shared-checkout behavior honest. Dior verifies an explicit worktree and reports mismatches without pretending that verification is isolation; worktree creation, merge, repair, cleanup, automatic retry, and promotion remain explicit future capabilities outside the current service split.

**Let prompt policy enforce phase permissions.** Rejected because commands, Remote callers, and Host services can bypass prompt text. `ctx.diorController` enforces authorization, revision, dependency, approval, and block rules on every mutation; prompts explain the workflow only.

**Write every recalled memory or model lesson automatically.** Rejected because memory files can contain stale instructions, private data, or malicious text, and automatic writes would make learning an unreviewed side effect. Recall is bounded and attributed; learning candidates require an explicit `acceptCandidate` call.

**Fold controls into `ctx.diorOrchestration` instead of a separate controller.** Rejected during implementation because provisioning and mutation have different CAS lifetimes and failure modes: `ctx.diorOrchestration` runs once per run to establish Goal/Team state, while `ctx.diorController` performs many CAS-serialized mutations across the run's lifetime, including recovering an owner-side mutation left incomplete by a crash. Splitting them keeps each service's `view` reconstructable from one exact event prefix.

## Consequences

Dior-agent ships as five services across ten packages instead of the two originally sketched (`dior-agent`, `command-dior-agent`) plus generically named UI/profile packages: `dior-controller` and `dior-memory` became independent packages because their CAS revision and recovery semantics differ from `ctx.diorOrchestration`'s one-shot provisioning, and `dior-agent-presets` shipped as a standalone data package rather than folded into `dior-agent`. The control surface grew from the four originally planned controls (`start`, `retry`, `approve`, `block`) to six (`start`, `retry`, `approve`, `requestChanges`, `block`, `cancel`), because a review rejection needs to route to its exact upstream producer rather than only halting the current stage, and holder-owned execution needs an explicit release path distinct from a reason-bearing block.

Every mutation on the shipped controller uses an exact live Agent and a durable root-Session CAS revision, including a `reconcile` operation that resumes an exact committed owner-side intent after a crash rather than leaving ambiguous state. This buys crash recovery without inventing a second owner-mutation authority, at the cost of every phase control call needing the caller to carry a current revision.

The service split keeps Goal/Team ownership, phase mutation, memory recall, phase execution mechanics, and Host verification as five independently testable, independently evolvable services, matching [`docs/subsystems/dior.md`](../../../../docs/subsystems/dior.md)'s current architecture description. The MVP still defers worktree creation/merge/repair, automatic retry, and a native desktop shell, keeping the shipped surface reviewable without pretending those capabilities exist.
