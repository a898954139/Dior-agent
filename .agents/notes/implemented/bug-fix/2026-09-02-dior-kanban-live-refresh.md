# Agent Note: Dior-agent kanban reloads on a pushed ROOT controller revision

Status: implemented

English | [中文](2026-09-02-dior-kanban-live-refresh.zh.md)

## Problem

`DiorKanban` (`packages/experimental/client-ui-dior-agent/src/client/DiorKanban.tsx`) called `refresh()` only on tab mount, the Refresh button, and inside its own mutation flows (`runLongNode`, `mutate`). Nothing subscribed to the host-pushed `diorController` Session projection. A run driven entirely by the Host (no operator clicking node controls) could reach a later revision and terminal `runState` while an open browser tab kept rendering a stale revision until a human clicked Refresh — reproduced with a server run at revision 49/Complete against a tab stuck at revision 40/Running.

A first pass read the pushed revision through the standard `useProjection` hook (`SessionStandardProps`), which is bound to whichever Session the currently open tab is. `dior/control` and node-run events append only to the ROOT session's log (`dior-controller`, `packages/experimental/dior-controller/src/index.ts`; and `dior-node-runner`), and every control call in this component was already deliberately routed to the root session (`rootSessionId()` in `mount.ts`). `DiorKanban` is mounted per opened session, including subagent (node) tabs, whose own `diorController` projection is seeded `{ run: null }` at `init` and never receives a `dior/control` frame. Reading through `useProjection` alone left every subagent tab exactly as stale as before — the live-refresh fix simply never fired there.

## Decision

Pass the component a resolver, not a resolved value: `rootProjections: () => sessionsFace(ctx).binding(root())?.session.projections` in `mount.ts`'s `inject()` closure — the same `root()`/`sessionsFace` pattern every other control call already uses. A resolver is required because `inject()`'s return value is cached per Session binding for the tab's whole lifetime (`packages/client/ui-renderer/src/client/scoped-slots.tsx`'s `cachedSessionInject`/`cachedSessionMaybeInject` `WeakMap`s never recompute it); a one-shot snapshot taken at that single evaluation would freeze `undefined` forever on a subagent tab opened before the root Session binding's own baseline arrived client-side (`service.ts`, `manager.ts`), silently reviving the exact staleness this note fixes on exactly that tab.

`DiorKanban` reads both `diorController` and `diorNodeRuns` through one helper, `useRootOrTabProjection(rootProjections, useProjection, key)`, which calls `rootProjections?.()` fresh on every render — the component's own `useSessions(...)` read already re-renders it when the sessions list changes, so a later-arriving root binding is picked up without any new subscription. The resolved face then drives one unconditional `useSyncExternalStore` call against `rootFace?.faceOf(key)` (a no-op subscribe/undefined snapshot when `rootFace` is undefined, keeping hook order stable across renders), falling back to `useProjection(key)` only when `rootFace` itself is undefined this render. On a root tab the root binding IS the current binding, so the two paths agree; on a subagent tab, only the root face ever carries a run. `diorNodeRuns` gets the identical treatment — leaving it tab-bound while `diorController` became root-bound would be the exact unexplained asymmetry between the two projection reads that the package's symmetry convention rejects, and `diorNodeRuns` has the same append-only-to-root ownership.

The revision-comparison `useEffect` from the first pass is otherwise unchanged: when the pushed `controllerProjection.run.revision` is a number strictly greater than the rendered `view.revision`, it calls `refresh()`, skipping while `pendingRef.current` is true (an in-flight node operation's own polling already owns reconciliation) or while `viewRef.current === null` (nothing rendered yet to compare against — also avoids a same-commit double-load race against the mount effect).

## Alternatives considered

**Poll on an interval.** Rejected: the Session projection system already pushes revision changes to the client; polling would duplicate that delivery path and add a tunable interval with no current owner or need.

**Compare against the whole pushed snapshot rather than its revision.** Rejected: `revision` is the authoritative monotonic ordering the rest of the component already keys `expectedRevision` off of; comparing full snapshots would require a deep-equality check for no additional correctness.

**Leave `diorNodeRuns` tab-bound and only root-bind `diorController`.** Rejected: both projections are appended only to the root session's log by their owning packages, so a tab-bound `diorNodeRuns` read would carry the identical subagent-tab staleness this note fixes for `diorController` — fixing one and not the other would be an unexplained asymmetry with no current justification.

**Pass `rootProjections` as a resolved `ProjectionsFace | undefined` value.** Implemented first, then rejected: `inject()`'s per-binding cache means that value is computed exactly once for a tab's whole lifetime, so a subagent tab opened before its root Session binding loaded client-side would stay on the `useProjection` fallback forever — the same staleness bug this note exists to fix, now silent and binding-order-dependent instead of universal. A resolver called fresh every render closes this gap using state the component already re-renders on (`useSessions`), with no new subscription.

## Consequences

A run driven without any client-side mutation (an unattended Host-only run, or another operator's browser tab) now reaches an open kanban tab within one push instead of requiring a manual Refresh — on the root tab and on every subagent (node) tab alike, including one whose root Session binding was still loading client-side when the tab first mounted. The Refresh button is unchanged and remains the only user-triggered reload. `DiorKanbanInjected` gained one new field, `rootProjections: (() => ProjectionsFace | undefined) | undefined`; no new configuration, timer, or polling loop was added.
