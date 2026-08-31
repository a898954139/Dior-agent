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

Package、目錄與 `ctx.diorPhaseRunner` service key 在這個階段刻意維持現名，因為重新命名它們是另一項跨切變更，涉及五個 package、三個 root config 與兩個 generator script；該重新命名隨後以 `dior-node-runner` 與 `ctx.diorNodeRunner` 落地。

## 验证

`vitest run packages/experimental/dior-node-runner --coverage`：29 個測試通過，`src` 達成 per-file 100% coverage，package 內無任何 uncovered line。新增：每個被禁 option 各一個 rejection 測試，斷言 `route-override` 且 workflow 啟動次數為零；一個 `research` node——舊五 phase vocabulary 中不存在的 kind——走完整 leader 到 workflow 路徑，且其 instructions 出現在 prompt 中；一個 effort-follows-profile 測試取代舊的 `'low'` 斷言；以及一個 contract-map 測試，證明每個 kind 都有非空的 leader 職責且只有 `execute` 會 mutate。Route-override 規格也釘住被接受的形式——註解、散文，以及 `providers` 這類 identifier——因此此 lexical 檢查由測試而非閱讀來界定邊界。既有的 real-worker 規格繼續透過真實 worker thread 證明多個 same-provider children 加上 synthesis。

`verify-persistence-catalog` 以 0 結束，重新產生的 `docs/persistence-catalog.md` 與 `packages/core/session/src/known-event-types.ts` 都帶有 `dior/node-run`；該 event 只有一份宣告、明確 payload type、描述性散文，且沒有 `@mode` tag。`verify-translation-pairing` 在 1086 對上以 0 結束。`verify-export-jsdoc` 在此 package 內無任何違規。

## 考虑过的备选方案

**沿用固定五路形狀，為每個新 phase 在 `PHASE_CONTRACTS` 加一個第六個 entry。** 這只會涵蓋 `research` 一個 kind，仍會留下同一份封閉 vocabulary 擋住下一個 kind、同一個以 phase 為範圍造成同 kind 兩個 node 相撞的 attempt key，以及同一個只寫在 prompt 裡、未被強制的 route-override 禁令。Graph 仍然無法把某個 kind 放兩次，也無法放在五路 `if` 未預期的順序裡。

**用 runtime exhaustiveness 檢查取代 `Record<DiorNodeKind, DiorNodeContract>`。** 帶 default `assertNever` 的 `switch` 只在第一次執行到達該分支時才會抓到缺漏的 kind，而不是在編譯期，未被涵蓋的 kind 有可能悄悄上線。`Record` type 讓不完整的 contracts map 直接是編譯錯誤，也因此 `isMutatingKind` 才能直接讀取只有兩個成員的 `duty` 欄位，而不需要再加一個 switch。

**改用 runtime 的 `subagents.start` allowlist 來強制 route-override 禁令，而非 parse 階段拒絕。** 在 `subagents.start` 才檢查，會讓被拒的 script 在那之前仍然執行，也需要把同一份 allowlist 複製到每個能觸及 `agent()` 的呼叫點。Parse 階段的 lexical 拒絕在 `workflowEngine.start` 之前就擋下整個 script，代價是對某些其實不會改變 child route、只是提到這些名稱的 script 也會誤判——這個代價已被接受並記錄於 README。

**僅以 kind 作為 durable attempt identity 的鍵，靠 ordinal 而非 `nodeId` 為同 kind 的 node 去重。** 這會要求每個呼叫端追蹤並傳入一個合成 ordinal，若兩個 node 算出相同 ordinal 仍會相撞，也無法讓 fold 依 graph 上的真實身分區分兩個 `host_verify` node 的 immutable facts。以 `nodeId` 加 `kind` 為鍵則直接使用 graph 早已賦予的身分。

**在這次改動中一併重新命名 package、目錄與 `ctx.diorPhaseRunner` service key。** 該重新命名涉及五個 package、三個 root config 與兩個 generator script——是一項可獨立拆分、純機械性、有自己波及範圍的變更。在此保留舊名讓這次改動聚焦於執行語意；重新命名隨後以 `dior-node-runner` 與 `ctx.diorNodeRunner` 落地。

## 后果

Runner 現在接受 contracts map 宣告的任何 `DiorNodeKind`，因此在 Dior graph vocabulary 新增一個 node kind，只需要在 `NODE_CONTRACTS` 加一筆並讓所有未涵蓋之處成為編譯錯誤，而不再需要同時更新 `PHASE_CONTRACTS`、request validation 與 replay fold 這三、四個地方。

Lexical route-override 檢查以完整性換取一個測試可以釘住的邊界：leader script 只要在 object key 或 assigned property 位置提到 `provider`、`model` 或 `reasoningEffort`，就會被拒絕，即使該次提及實際上不會改變 child route。Leader 沒有正當理由寫出這些名稱，因此接受這個 false-positive 代價，而不是打造一個真正的 evaluator 去判斷意圖。

`dior/phase-run` 變成 `dior/node-run`，這是一次結構性的 session-log 變更，因此任何在此變更之前記錄的 durable session 仍帶著舊的 event 名稱；若 replay 與工具讀取遷移前的 log 並依 event 名稱做判斷，就必須同時處理兩者。
