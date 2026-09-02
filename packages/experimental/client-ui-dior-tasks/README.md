---
description: "Private cross-session Dior-agent Tasks board that derives every run in progress from the existing Session list projections."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-dior-tasks

English | [中文](README.zh.md)

## Summary

This private experimental package adds a central Tasks board to the DSH Web Client: a sidebar toggle opens a full-page overlay listing every Dior-agent run across every session, grouped into Running, Paused, and Complete columns. It derives every card purely client-side from the existing Session list projections — no new Host remote, RPC, or durable state of its own. Clicking a card opens that run's root session and closes the overlay.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the package in the opt-in Dior-agent Web profile alongside `client-ui-dior-agent`. It registers one `sidebar.footer.action` entry (the toggle button) and one `shell.overlay` entry (the board itself), and removes both registrations with its Cordis fiber.

The board is derived from `useSessions`' `byId` map on every render: every session whose `diorController` projection value carries a non-null `run` becomes one card, grouped by `run.runState` into Running, Paused, or Complete, and sorted by the session's `updatedAt` descending within its column. A session with no run — including one whose `diorController` projection has not arrived yet — is excluded entirely. Because the Session Controller seeds every listed session's projection values from the host baseline regardless of whether that session is open in this browser, the board includes runs the user has never opened; a stale persisted row left behind by a `stateVersion` bump re-folds from the session's own log instead of dropping the run (`packages/api/session-controller/src/list.ts`'s `summarizeCold`), so a run never silently vanishes.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`board.ts` holds the one pure function, `deriveTaskCards`, that both the board component and its unit tests exercise directly. It maps each of the three `DiorRunState` members to exactly one of three fixed columns through an `assertNever`-backed switch, so the mapping cannot silently drop a state that a future run of `dior-controller` might add. A card's current node is the first `running` node, else the first `pending` node, else absent; its node-count fields are `completed` nodes over the total.

`open-state.ts` creates one `SnapshotStore<boolean>` (from `@deepseek-ai/dsh-client-store`) per Cordis mount, shared by closure between the two slot registrations in `mount.ts` — both `sidebar.footer.action` and `shell.overlay` are `scope: 'root'`, so one Cordis mount is one store instance, with no cross-tab or cross-session state to reconcile. `TasksButton` toggles it; `TasksBoard` reads and closes it, and also closes it on Escape or a card click.

`TasksBoard` is registered into `shell.overlay`, a click-through **list** slot whose every entry is always mounted by the host frame (see the Agent Note for why this means the registrant itself must gate open/closed rendering: it renders `null` while closed and a full-page opaque board while open).

`Card`'s title is the run's `objective`, folding to the session's display title until the root's `dior/run` event has arrived. `dior-controller`'s `diorController` projection now folds `objective` from `dior/run` and `pullRequestUrl`/`commit` from `dior/git` outcome events directly (structurally, the same way its own `view()`'s `gitEvidence()` already read them), so this board reads them straight off `projectionValues.diorController` — no per-card Host RPC (see Known Limitations for what still requires drilling into the session board).

`board.ts`'s current-node line never resolves a node for a `complete` card: `complete` never forces every node to a terminal status, so a `conditional` node the graph never activated stays `pending` forever, and would otherwise misreport as the run's still-in-progress node. `TasksBoard.tsx` shows a dedicated "all nodes complete" message for that column instead of reusing the "no node in progress" text a genuinely stuck running or paused card would show.

Card click calls `ctx.conversation.selectView('dior-agent')` (scoped to the target session) before `sessions.open()`, using the minimal public method this fix added to `ui-conversation`'s `IConversation` face (see Known Limitations for the exact reach of that call).

</details>

-----

<a id="model-experience"></a>
## Model Experience

None, as this package never sends, renders into, or reads from a model request; it is a pure browser presentation over existing Session Controller and Dior controller state.

#### KV Cache effect

None. No package-owned state feeds a model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Card click selects the Dior-agent tab only for a session not already live-mounted in this browser tab.** `IConversation.selectView` writes the persisted view selection; a session's own React-rendered store instance, once it has been viewed in this browser tab and its scope is still live, does not observe that write (the renderer caches one in-memory instance per live session scope, private to `ui-renderer`) — that session keeps showing whichever tab was last active there until the user switches manually. The common case (a session opened for the first time from this board) works correctly.
- **No Cancelled column.** `DiorRunState` (`packages/experimental/dior-controller/src/types.ts`) has exactly three members — `running`, `blocked`, `complete` — and no cancelled state exists to populate a fourth column.
- Live updates ride the existing Session Controller list subscription; there is no independent polling or refresh control of this package's own.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
