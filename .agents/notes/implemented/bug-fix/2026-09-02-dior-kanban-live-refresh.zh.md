# Agent Note: Dior-agent 看板会在推送的 ROOT controller 版本上重新加载

Status: implemented

[English](2026-09-02-dior-kanban-live-refresh.md) | 中文

## 问题

`DiorKanban`（`packages/experimental/client-ui-dior-agent/src/client/DiorKanban.tsx`）只在标签页挂载、点击重新整理按钮，以及自身的变更流程（`runLongNode`、`mutate`）内部调用 `refresh()`。没有任何逻辑订阅 host 推送的 `diorController` Session 投影。一次完全由 Host 驱动的执行（没有操作者点击任何节点控制）可能已经到达更新的 revision 与终态 `runState`，而已打开的浏览器分页会一直渲染陈旧的 revision，直到有人手动点击重新整理——曾以一次服务器端执行复现：执行已到达 revision 49／已完成，而分页仍卡在 revision 40／执行中。

第一版实作透过标准的 `useProjection` hook（`SessionStandardProps`）读取推送来的 revision，而该 hook 绑定的是目前打开的分页所在的那个 Session。`dior/control` 与 node-run 事件只会附加到 ROOT session 的日志（`dior-controller`，`packages/experimental/dior-controller/src/index.ts`；以及 `dior-node-runner`），而本组件其余每一次控制调用早已刻意路由到 root session（`mount.ts` 中的 `rootSessionId()`）。`DiorKanban` 是按每个打开的 session 挂载的，包括子代理（节点）分页，而这些分页自身的 `diorController` 投影在 `init` 时被种入 `{ run: null }`，从未收到过任何 `dior/control` 帧。只透过 `useProjection` 读取，会让每个子代理分页维持和修复前完全一样的陈旧状态——即时重新整理的修复在那里根本不会触发。

## 决定

传给组件的是一个解析函数（resolver），而非已解析的值：`mount.ts` 的 `inject()` 闭包中传出 `rootProjections: () => sessionsFace(ctx).binding(root())?.session.projections`——沿用其余每一次控制调用早已使用的同一个 `root()`／`sessionsFace` 模式。之所以必须是 resolver，是因为 `inject()` 的回传值会按 Session binding 快取整个分页的生命週期（`packages/client/ui-renderer/src/client/scoped-slots.tsx` 的 `cachedSessionInject`／`cachedSessionMaybeInject` 这两个 `WeakMap` 从不重新计算）；若只在那一次求值时拍一次快照，会在子代理分页于其 root Session binding 于客户端载入之前就先打开时，永远冻结在 undefined——静默地让本笔记要修的那个陈旧问题在那个分页上重演。

`DiorKanban` 透过一个共用的辅助函数 `useRootOrTabProjection(rootProjections, useProjection, key)` 读取 `diorController` 与 `diorNodeRuns` 两者，它在每次渲染都重新呼叫 `rootProjections?.()`——组件本身既有的 `useSessions(...)` 读取，早已在 session 列表变动时让它重新渲染，因此之后才抵达的 root binding 无需任何新增的订阅即可被接住。解析出的 face 接着驱动一次无条件对 `rootFace?.faceOf(key)` 的 `useSyncExternalStore` 调用（当 `rootFace` 为 undefined 时使用空操作的 subscribe／undefined 快照，藉此在各次渲染间保持 hook 调用顺序稳定），只在本次渲染中 `rootFace` 本身为 undefined 时才回退到 `useProjection(key)`。在 root 分页上，root binding 本身就是目前的 binding，因此两条路径结果一致；在子代理分页上，只有 root face 才会带有执行数据。`diorNodeRuns` 采用完全相同的处理——若让它保持绑定分页、只把 `diorController` 改为绑定 root，会在两个投影读取之间形成本套件对称性惯例所拒绝的那种无法解释的不对称，而 `diorNodeRuns` 具有相同的「只附加到 root」归属关系。

第一版实作中比较 revision 的 `useEffect` 其余部分维持不变：当推送来的 `controllerProjection.run.revision` 是数字，且严格大于目前渲染中的 `view.revision` 时，调用 `refresh()`；当 `pendingRef.current` 为真（进行中的节点操作自身的轮询已经拥有对账的责任），或 `viewRef.current === null`（尚无已渲染内容可供比较——同时也避免与挂载 effect 之间的同一次 commit 重复加载竞态）时跳过。

## 考虑过的替代方案

**以固定间隔轮询。** 已否决：Session 投影系统已经会把 revision 变化推送到客户端；轮询会与该投递路径重复，还会新增一个没有现有归属或需求的可调间隔。

**比较整个推送快照，而非只比较 revision。** 已否决：`revision` 是组件其余部分早已用来驱动 `expectedRevision` 的权威单调排序；比较完整快照需要额外的深度相等性检查，却不会带来任何额外的正确性。

**让 `diorNodeRuns` 保持绑定分页，只把 `diorController` 改为绑定 root。** 已否决：两个投影都只会被其归属套件附加到 root session 的日志，因此保持绑定分页的 `diorNodeRuns` 读取，会带有和本笔记为 `diorController` 修复的子代理分页陈旧问题完全相同的问题——只修一个不修另一个，会是没有任何现有理由支持的不对称。

**把 `rootProjections` 以已解析的 `ProjectionsFace | undefined` 值传出。** 先实作了这个版本，随后否决：`inject()` 的按 binding 快取意味着这个值在分页的整个生命週期中只会被计算一次，因此若子代理分页在其 root Session binding 于客户端载入之前就先打开，便会永远停留在 `useProjection` 回退路径上——这正是本笔记要修的那个陈旧问题，只是变得静默、且取决于载入顺序，而非普遍发生。改为每次渲染都重新呼叫的 resolver，借助组件本身既有会重新渲染的状态（`useSessions`）弥补了这个缺口，且未新增任何订阅。

## 后果

一次未经任何客户端变更驱动的执行（无人值守的纯 Host 执行，或其他操作者的浏览器分页）现在只需一次推送即可到达已打开的看板分页，而不再需要手动点击重新整理——无论是 root 分页，还是每一个子代理（节点）分页皆是如此，即便该分页首次挂载时其 root Session binding 仍在客户端载入中。重新整理按钮行为不变，仍是唯一由使用者手动触发的重新加载方式。`DiorKanbanInjected` 新增了一个字段 `rootProjections: (() => ProjectionsFace | undefined) | undefined`；未新增任何配置项、计时器或轮询循环。
