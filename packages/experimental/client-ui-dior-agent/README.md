---
description: "Private Web UI for inspecting and controlling one Dior-agent run through the existing DSH Client composition."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-dior-agent

English | [中文](README.zh.md)

## Summary

This private experimental package adds a session-scoped Dior-agent tab to the DSH Web Client. It derives a five-lane node board, a dependency DAG view, calling trace, node controls, provider/model/reasoning settings, read-only Host evidence, attempt history, and reviewed memory candidates from the Dior controller Remote and Session projections. It owns no task database, trace store, scheduler, or native Electron/Tauri shell.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the package in the opt-in Dior-agent Web profile after the stable DSH Web composition and the Dior controller Host profile. The package mounts the generated controller Remote, registers one `conversation.view` entry, and removes both registrations with its Cordis fiber.

The mount also tracks the currently open session's root `diorController` projection and selects the Dior-agent tab, exactly once per session, the first time a run appears on it.

The board loads the complete controller view whenever the session tab mounts, the user presses Refresh, or the root session's `diorController` Session projection reports a revision past the one currently rendered — reading the root projection rather than the current tab's own keeps a subagent (node) tab's board live too, since controller and node-run events append only to the root session's log. The displayed run revision is sent as `expectedRevision` for every node control or settings write. A successful mutation reloads the complete authoritative view; stale responses are ignored when a newer refresh or session selection wins.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`graph.ts` holds the pure projection both views share. A node's lane comes from its own state — `pending`, `ready`, `running`, `blocked`, or `completed` — never from its identity or position, so the lane set is fixed while membership is dynamic. `ready` is derived the way the controller derives it: a pending node whose `dependsOn` predecessors all completed and whose Team task reports ready. Dependency completion and DAG edges are read from `GraphSpec.dependsOn`, so a diamond graph renders its parallel branches as such.

`DiorGraph` lays nodes out in one column per longest-path depth and draws one SVG line per declared edge, marking frontier nodes and the edges feeding them. `DiorKanban` renders the lanes and, per node, its kind, profile, declared dependencies, and mutating/conditional flags. `DiorAttempts` renders the append-only attempt chain, including superseded attempts and their rejection feedback, plus artifact receipts and any handoff. `DiorTrace` renders Task → nodeRun → leader → workflow and opens a leader Session only when the Session Controller knows it. `NodeControls` exposes only state-permitted operations, offering Request-Changes on review-kind nodes alone. `NodeProfileSettings` enables a profile edit only while its node is `pending`; the controller refuses a later edit regardless, so the client gate is an affordance rather than the enforcement point.

The evidence area renders three panels. Host evidence shows the HostVerify node's worktree/artifact/host verdicts. `view.receipts` becomes one row per verification kind — the controller keeps only the latest receipt per kind — carrying the verdict, producing attempt, and failure codes as bounded chips. `view.gitEvidence` renders the observed worktree and branch, commit sha, pushed ref and remote head, and the pull request as a link; each of the four fields keeps its own unavailable state until its fact exists, and `alreadyPresent` marks a commit that probe-then-act recovery found already applied.

Node titles come from `GraphSpec` and render as content; only node *kinds* are translated, through one `DiorNodeKind`-keyed map. Token and tool figures render `metric.unavailable` because no provider supplies them today — never `0`. Remote failures remain visible, conflicts trigger a full reload, and a failed reload is not replaced with optimistic state. All product copy and accessibility labels are owned by the typed `dior-agent` dictionaries.

</details>

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the phase provider profile a later phase attempt starts its leader and workflow children with; the stored profile owns every model-facing effect, and this browser surface registers no model-visible input of its own.

#### KV Cache effect

None. Controller state, Team task facts, workflow records, and verification results remain owned by their Host domains.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The board refreshes on tab mount, explicit Refresh, mutations, and a pushed `diorController` projection revision past the rendered one; Refresh remains the only reload a user can trigger by hand.
- **No token or tool-call figure is reachable.** The controller view carries `maxTotalTokens` as a budget, and neither it nor `DiorNodeRunSnapshot` records consumed tokens or tool-call counts. The trace therefore renders `metric.unavailable` for both. Surfacing real figures needs the runner to record them per attempt first.
- **A commit subject is not reachable, by design.** `view.gitEvidence` carries the worktree, commit sha, pushed ref, and PR URL, but `dior/git` never copies commit message prose into the log, so no subject is reconstructable and the panel renders none.
- **Receipts carry no command output.** `view.receipts` projects each gate's kind, verdict, producing attempt, and bounded failure codes; command output, diff content, and paths are deliberately never projected (AC-016).
- Node attempts render from the controller's own append-only chain, supplemented by the root `diorNodeRuns` projection; the UI creates no second attempt history.
- The objective is displayed from the authoritative controller view; the UI does not infer or edit it.
- The UI observes the explicitly configured worktree and verification result; it does not create, switch, merge, or delete worktrees.
- The real Web browser replay and assembled profile belong to the parent Dior-agent integration task.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
