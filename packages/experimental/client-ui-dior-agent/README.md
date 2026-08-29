---
description: "Private Web UI for inspecting and controlling one Dior-agent run through the existing DSH Client composition."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-dior-agent

English | [中文](README.zh.md)

## Summary

This private experimental package adds a session-scoped Dior-agent tab to the DSH Web Client. It derives a six-column Kanban board, calling trace, phase controls, provider/model/reasoning settings, read-only Host evidence, and reviewed memory candidates from the Dior controller Remote and Session projections. It owns no task database, trace store, scheduler, or native Electron/Tauri shell.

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

The board loads the complete controller view whenever the session tab mounts or the user presses Refresh. The displayed run revision is sent as `expectedRevision` for every phase control or settings write. A successful mutation reloads the complete authoritative view; stale responses are ignored when a newer refresh or session selection wins.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`DiorKanban` derives the six columns from controller phase status, Team task readiness, and fixed phase order. `DiorTrace` renders every attempt from the root `diorPhaseRuns` projection as Task → phaseRun → leader → workflow and offers an open-session action only when the Session Controller currently knows the leader identity. `PhaseControls` exposes only state-permitted operations. `PhaseProfileSettings` edits the controller-owned profile and verification values; it never mutates a Team task or child Session directly. `DiorMemoryCandidates` shows bounded review or HostVerify candidates and sends their own candidate revision for accept/reject CAS operations.

The browser adapter keeps Remote and projection vocabulary in one type-only module while the controller package export is finalized. Remote failures remain visible, conflicts trigger a full reload, and a failed reload is not replaced with optimistic state. All product copy and accessibility labels are owned by the typed `dior-agent` dictionaries.

</details>

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the phase provider profile a later phase attempt starts its leader and workflow children with; the stored profile owns every model-facing effect, and this browser surface registers no model-visible input of its own.

#### KV Cache effect

None. Controller state, Team task facts, workflow records, and verification results remain owned by their Host domains.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The board refreshes on tab mount, explicit Refresh, and mutations; it does not subscribe to a live controller event stream.
- Phase attempts remain visible only while the root `diorPhaseRuns` projection retains them; the UI does not create a second attempt history.
- The objective is displayed from the authoritative controller view; the UI does not infer or edit it.
- The UI observes the explicitly configured worktree and verification result; it does not create, switch, merge, or delete worktrees.
- The real Web browser replay and assembled profile belong to the parent Dior-agent integration task.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
