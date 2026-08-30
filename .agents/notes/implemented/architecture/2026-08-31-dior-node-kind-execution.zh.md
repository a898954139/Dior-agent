# Agent Note: Dior node-kind execution replaces the fixed five-phase runner

Status: implemented

[English](2026-08-31-dior-node-kind-execution.md) | 中文

## 问题

`dior-phase-runner` 只執行五個固定 phase 之一。五個 key 的 `PHASE_CONTRACTS` map、request validation 裡的五路 `if`、replay fold 裡的另一個五路 `if`，以及本地的 `DiorPhaseId` 複本，各自重述同一份封閉清單，因此 Dior graph 既無法放置清單未列出的 node kind，也無法把同一個 kind 放兩次。這個形狀裡還藏著三個缺陷：leader 無視 node 宣告的 profile，固定以 `reasoningEffort: 'low'` 執行；durable attempt key 以 phase 為範圍，導致同一個 kind 的兩個 node 相撞；而禁止 per-child route override 的規則只寫在 leader prompt 裡，但 `agent()` 確實接受 `provider`、`model` 與 `reasoningEffort`，並在沒有 allowlist 的情況下傳給 `subagents.start`。Prompt 不是 invariant。

## 决策

**Runner 執行任意 graph node，由 `dior-contracts` 的 `nodeId` 與 `DiorNodeKind` 標識。** Request 帶著 node id、kind、profile 與可選的 bounded instructions；runner 不再編碼任何順序位置。`NODE_CONTRACTS` 是 `Record<DiorNodeKind, DiorNodeContract>`，因此在 contracts vocabulary 新增一個 kind 卻沒給它職責，會是編譯錯誤——這比 runtime 的 exhaustiveness throw 更強，也是 `isMutatingKind` 直接讀取只有兩個成員的 `duty` 欄位、而不對它做 switch 的原因。每個 contract 陳述該 kind 自身的義務：`execute` 是唯一的 `write` duty，其餘七個 kind 都是 `read-only`。

**產生的 workflow script 若寫出 `provider`、`model` 或 `reasoningEffort`，會在 parse 階段以 `DIOR_PHASE_ROUTE_OVERRIDE` 拒絕**，發生在 `workflowEngine.start` 之前，且絕不 silent strip。Script 是稍後才在 worker 內求值的 untrusted source text，因此此檢查對整段 body 做 lexical 比對：這些名稱只要出現在 object key 或 assigned property 位置就拒絕該次執行。這會拒絕一些實際上不會改變 child route 的 script；node 的 route 是 invariant，leader 沒有理由寫出這些名稱，因此接受這個 false-positive 代價並記錄於 README。Same-provider fan-out 不受影響——script 仍可啟動多個 children 並綜合其輸出，它們透過既有的 `subagentProvider`/`subagentModel`/`subagentReasoningEffort` defaults 繼承 node 的 route。

**Node 宣告的 profile 支配 leader。** Leader 的 `reasoningEffort` 現在取自 `profile.reasoningEffort`，與早已如此路由的 `profile.model` 對稱。因此被編輯過的 profile 支配整個 node，而不只是它的 children。

**Durable attempt identity 是 node，不是 kind。** `dior/phase-run` 改為 `dior/node-run`，attempt key 與 fold 的 immutable-facts 比對都以 `nodeId` 加 `kind` 為鍵。放置兩個 `host_verify` node 的 graph 現在會記錄兩條各自獨立的 attempt stream，而不會相撞。

Package、目錄與 `ctx.diorPhaseRunner` service key 刻意維持現名；重新命名它們是另一項跨切變更，涉及五個 package、三個 root config 與兩個 generator script。

## 验证

`vitest run packages/experimental/dior-phase-runner --coverage`：29 個測試通過，`src` 達成 per-file 100% coverage，package 內無任何 uncovered line。新增：每個被禁 option 各一個 rejection 測試，斷言 `route-override` 且 workflow 啟動次數為零；一個 `research` node——舊五 phase vocabulary 中不存在的 kind——走完整 leader 到 workflow 路徑，且其 instructions 出現在 prompt 中；一個 effort-follows-profile 測試取代舊的 `'low'` 斷言；以及一個 contract-map 測試，證明每個 kind 都有非空的 leader 職責且只有 `execute` 會 mutate。Route-override 規格也釘住被接受的形式——註解、散文，以及 `providers` 這類 identifier——因此此 lexical 檢查由測試而非閱讀來界定邊界。既有的 real-worker 規格繼續透過真實 worker thread 證明多個 same-provider children 加上 synthesis。

`verify-persistence-catalog` 以 0 結束，重新產生的 `docs/persistence-catalog.md` 與 `packages/core/session/src/known-event-types.ts` 都帶有 `dior/node-run`；該 event 只有一份宣告、明確 payload type、描述性散文，且沒有 `@mode` tag。`verify-translation-pairing` 在 1086 對上以 0 結束。`verify-export-jsdoc` 在此 package 內無任何違規。
