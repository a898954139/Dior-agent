# Agent Note: Dior node leader 改為原生委派，不再透過產生的 workflow script

Status: implemented

[English](2026-09-03-dior-node-leader-delegates-natively.md) | 中文

## 問題

`dior-node-runner` 的 `execute()` 要求 node 的 leader agent 產生一個 JSON object——`{ meta, script, args }`——由 harness 解析後透過 `ctx.workflowEngine.start` 執行。這個設計把「leader 撰寫一份 DSH Dynamic Workflow」讀進了產品規格，但規格實際的意圖是：一個以該 node 固定 provider/model/reasoning profile 執行的普通 agent，自己完成工作，並在需要時透過自己 CLI 原生的 sub-agent 機制委派——Claude Code 的 Agent tool、Codex 的 `multi_agent`。經與使用者確認（2026-09-02/03）：Dior leader 是外部 CLI process（`dior-claude` = `subagent-claude-code`，`dior-codex`/`dior-codex-audit` = `subagent-codex` 0.149.1 app-server）；兩者都只接受 prompt、cwd 與 `{ model, reasoningEffort }`，絕不接受產生的 script 能呼叫的 DSH tool。「leader 撰寫的 workflow script」從來就沒有真正的執行入口可用：它產生的「workflow」不過是 harness 解析後、透過完全不同的執行引擎重放的 JSON 文字，多出一道轉譯步驟，並帶來整類 failure mode（發明 verdict、decision 映射錯誤、靜默截斷）——先前一篇 bug-fix 筆記（[leader-verdict-mapping-and-continuation-stall](../bug-fix/2026-09-02-leader-verdict-mapping-and-continuation-stall.zh.md)）只能不斷加上防護，而非直接移除問題根源。

## 決策

`dior-node-runner` 的 `execute()` 改為：解析 dispatch provider（不變）→ 以該 node 的 contract/objective 組成的 prompt（`leaderPrompt()`）啟動 leader → 等待 leader 自己的 result → 要求 `stopReason === 'completed'` → 取 leader 的 final text（受 `maxLeaderOutputBytes` 約束）作為 `leaderText` → 只從這段文字推導 node 結果（`nodeValue()`）。Leader 從不撰寫 workflow script；harness 也從不為任何 node 執行 `ctx.workflowEngine.start`。與 workflow 相關的機制全數刪除：runner 對 `WorkflowEngine` 的依賴、`parseDshWorkflow`、`assertNoRouteOverride`／`FORBIDDEN_AGENT_OPTIONS`／`DIOR_PHASE_ROUTE_OVERRIDE`、`childRouteLocked`、`boundWorkflowResult`、`maxWorkflowScriptBytes`／`maxWorkflowArgsBytes`／`maxWorkflowResultBytes`／`maxWorkflowItems` 這幾個 config/bounds 欄位，以及 `leaderOutput`／`workflowRunId` 這兩個 durable 欄位。`dior-node-runner` 也不再依賴 `@deepseek-ai/dsh-workflow`。

`leaderPrompt()` 保留 kind/contract/instructions header、objective 與 artifact list，但把 script contract 換成簡單的指示：自己完成工作、可以把獨立的 sub-task 委派給自己的 sub-agent 並讀取其結果、讓每個 sub-agent 都留在自己的 model 上，並以純文字結束你的結論。Verdict-kind node（`audit`、`review`、`security_review`、`host_verify`）另外要求 leader 回答的最後一行必須恰好是 `decision: pass`、`decision: changes_requested` 或 `decision: blocked`——`blocked` 代表完全無法判斷，而 rejection 是 `changes_requested`。

`nodeValue(text, kind)` 回傳 `{ decision, summary: text }`：leader 自己的文字原樣作為 summary，`decision` 則來自最後一個符合共用 `decision:` verdict-line 規則的非空行，該規則現在只從 `@deepseek-ai/dsh-experimental-dior-contracts` 匯出一次（`DECISION_LINE`、`lastLineDecision`），不再是 `dior-controller/src/validation.ts` 裡的私有副本。對 verdict-kind node 而言，缺少或無法解析的 verdict 行是此 node 自身的 fault，並非對被審查工作的 verdict，因此 `nodeValue` 會拋出 `DIOR_PHASE_LEADER_FAILED`——controller 既有的 `autoRetryFailedNode` 會像處理任何其他 provider fault 一樣接手。非 verdict-kind node 缺少該行則直接解析為 `pass`。

`dior-controller/src/validation.ts` 的 `resolveDecision` 移除了 `verdictKind` 參數、summary-override 分支，以及 verdict-kind 節點在 `blocked` 且無陳述 verdict 時的 throw：這三者的存在都只是因為 leader 產生的 script 可能與判斷該工作的 child 實際陳述的 verdict 不一致（甚至捏造）。Leader 現在直接作答，因此它的 `decision` 與 `summary` 就是自己陳述的事實——`resolveDecision` 只驗證其嚴格 `{decision, summary}` shape。`decisionSource` 也從 `DiorControllerAttempt`／`DiorControllerHandoff` 與 durable fold 中移除（它原本記錄的是已刪除的 override 由哪一方勝出），連同 `DiorControllerAttempt.workflowRunId`／`DiorControllerHandoff.workflowRunId` 與 `NodeRunResultRun.workflowRunId`——這三者都只由 node-runner 已刪除的 `result.run.workflowRunId` 寫入；一旦寫入點消失，coverage gate（per-file 100%，`packages/*/*/src`）就把每個殘留引用標記為死代碼。

Terminal `dior/node-run` event 唯一的例外欄位由 `leaderOutput` 改名為 `leaderText`：一個受 bound 的純文字字串（leader 的 exact final answer），取代原本已解析的 `{ meta, script, args }` workflow request。`fold.ts` 的嚴格 decoder 把它當作受 run 自身 `maxLeaderOutputBytes` 約束的 bounded UTF-8 string 解碼，與該檔案裡其他 durable 欄位一致。`DiorNodeRunSnapshot.workflowRunId`、`DiorNodeLeaderOutputArgs` 與 `DiorNodeLeaderOutputSnapshot` 均已刪除；`client-ui-dior-agent` 的 `DiorTrace` component 從 Task → nodeRun → leader 這條鏈裡移除「workflow」這一段（連同兩種語言裡已成孤兒的 `trace.workflow` locale key），因為已經沒有 workflow run id 可顯示。

`maxTotalAgents` 保留為已驗證的 config/bounds 欄位與 durable snapshot 值——刪除它不在本次編號變更清單內，且保留它沒有代價——但它不再對任何東西強制生效：先前的設計把它傳給 `ctx.workflowEngine.start` 作為 engine 本身接受的 child agent 硬上限；leader 自己 CLI 原生的 sub-agent 委派則沒有任何介面讓這個 harness 觀察或限制它。兩份 README 都明確寫出這一點，而非暗示一個已不存在的強制執行。

## 考慮過的替代方案

**保留 workflow-script 路徑給 fan-out 需求較重的 node，只把原生委派當作 fallback。** 已拒絕：Dior 的兩個 leader CLI（Claude Code、Codex 0.149.1 app-server）從來只接受 prompt/cwd/`{model, reasoningEffort}`——沒有任何實際執行路徑真的讓一個 leader 撰寫的 script 透過 `dsh-workflow` 的 worker-thread engine 執行、且 leader 真的參與其中；那個「workflow」不過是本套件自己發明的中間 JSON 表示，並非任一 CLI 提出的能力請求。把它保留為 fallback，等於維護一條沒有真實呼叫端的執行路徑。

**保留 `leaderOutput`／`workflowRunId` 作為 legacy durable 欄位，僅用於解碼舊事件日誌。** 已依本 repo 的 pre-release 立場拒絕（`AGENTS.md`：「偏好正確的基礎而非相容性 shim；可自由重新命名或重新打包」）：`SESSION_FORMAT_VERSION` 在 pre-release 階段不帶任何相容性承諾，且這些欄位除了此功能自己的寫入路徑外，從未被任何外部消費者引用，也沒有獨立的 durable format 承諾需要遵守。

**保留 `decisionSource` 與 override 邏輯，但讓它變成永遠從 `result` 解析的 no-op。** 已拒絕：帶有死分支的 no-op override，正是 coverage gate 設計來抓、且 Karpathy 準則要求刪除、而非用不可達路徑掩蓋的那種代碼。

## 後果

Dior node leader 現在是一個以其固定 provider/model/reasoning profile 執行的普通 agent：它完成工作（對 verdict-kind node 而言是判斷工作），並可透過自己 CLI 原生的 sub-agent 機制委派，中間不再有任何 script 產生或重放步驟。Harness 的 model-visible ⟺ logged 承諾單靠 `leaderText` 就能滿足——leader 受 bound 的 exact final answer，就是發生了什麼事的完整 durable 記錄，取代了原本記錄一個中間表示（已解析的 workflow request）而非 leader 實際結論的 durable 欄位。`dior-controller` 的 `resolveDecision` 明顯更簡單：沒有 verdict-line 解析、沒有 override、沒有不對稱的 `blocked` gate——leader 的 fault 偵測（verdict-kind node 缺少 verdict 行）下移了一層，進到答案真正產生的 `dior-node-runner`，並透過 controller 既有、未變動的 provider-fault 自動重試路徑浮現。`maxTotalAgents` 仍是一個保留但不生效的 bound；未來若要再次強制執行它，需要一個不同的介面，因為這個 harness 對 leader CLI 自身的委派深度或數量沒有任何可見性。

`dior-node-runner` 與 `dior-controller` 兩份 package README（英文與中文）在同一次變更中一併更新，`docs/subsystems/dior.md`／`.zh.md` 對 node runner 的描述、以及 `client-ui-dior-agent` 的 trace component 與 locale 檔案亦然。先前的 bug-fix 筆記（[leader-verdict-mapping-and-continuation-stall](../bug-fix/2026-09-02-leader-verdict-mapping-and-continuation-stall.zh.md)）帶有指向本筆記的 superseded-by 指標，而非被改寫或刪除：它對當初促成 workflow-script 防護措施的實際缺陷所做的記錄，即使該防護措施本身已不存在，在歷史上依然準確。
