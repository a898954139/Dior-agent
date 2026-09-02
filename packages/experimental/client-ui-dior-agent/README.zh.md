---
description: "透過既有 DSH Client 組合檢查和控制單一 Dior-agent 執行的私有 Web UI。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-dior-agent

[English](README.md) | 中文

## 概述

本私有實驗套件在 DSH Web Client 中增加按工作階段作用域的 Dior-agent 標籤頁。它從 Dior controller Remote 與 Session 投影派生五條泳道的節點看板、相依關係 DAG 檢視、呼叫追蹤、節點控制、provider/model/reasoning 設定、唯讀 Host 證據、嘗試歷史及待審查的記憶候選。本套件不擁有任務資料庫、追蹤儲存、排程器，也不引入 Electron/Tauri 原生外殼。

## 目录

- [使用本套件](#use-this-package)
- [理解實作](#understand-the-implementation)
- [模型體驗](#model-experience)
- [已知限制與延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本套件

在穩定 DSH Web 組合及 Dior controller Host profile 之後，透過 opt-in Dior-agent Web profile 掛載本套件。它掛載產生的 controller Remote，註冊一個 `conversation.view` 項目，並隨 Cordis fiber 一起移除兩項註冊。

掛載程序也會追蹤目前開啟工作階段的 root `diorController` 投影，並在執行首次出現於該工作階段時選取 Dior-agent 分頁，每個工作階段恰好一次。

面板在工作階段標籤頁掛載、使用者按下重新整理，或 root 工作階段的 `diorController` Session 投影回報版本超越目前繪製的版本時，載入完整 controller view——讀取 root 投影而非目前分頁自身的投影，讓子代理（節點）分頁的面板也能保持即時，因為 controller 與 node-run 事件只會附加到 root 工作階段的日誌。顯示的執行版本會作為每次節點控制或設定寫入的 `expectedRevision`。成功變更後重新載入完整權威視圖；當更新的重新整理或工作階段選擇獲勝時，陳舊回應會被忽略。

-----

<a id="understand-the-implementation"></a>
## 理解實作

<details>
<summary>實作內部細節——點擊展開</summary>

`graph.ts` 持有兩個檢視共用的純投影。節點的泳道來自節點自身狀態——`pending`、`ready`、`running`、`blocked` 或 `completed`——而非節點身份或位置，因此泳道集合固定而成員動態變化。`ready` 的推導方式與 controller 相同：等待中的節點，其 `dependsOn` 前驅全部完成，且 Team task 回報就緒。相依完成狀態與 DAG 邊都讀自 `GraphSpec.dependsOn`，因此菱形圖會如實呈現其平行分支。

`DiorGraph` 以最長路徑深度分欄排列節點，並為每條宣告的邊繪製一條 SVG 線，同時標示執行前緣節點及匯入它們的邊。`DiorKanban` 繪製泳道，並針對每個節點顯示其種類、profile、宣告的相依項，以及 mutating/conditional 標記。`DiorAttempts` 繪製唯附加的嘗試鏈，包含被取代的嘗試及其退回意見，並附上產物憑證與交接資訊。`DiorTrace` 繪製 Task → nodeRun → leader → workflow，且只在 Session Controller 知道該 leader 時才開啟其工作階段。`NodeControls` 只顯示目前狀態允許的操作，且僅對 review 種類的節點提供「要求修改」。`NodeProfileSettings` 只在節點處於 `pending` 時開放編輯 profile；controller 無論如何都會拒絕之後的編輯，因此用戶端的這道關卡是可用性提示，而非強制點。

證據區塊繪製三個面板。Host 證據顯示 HostVerify 節點的工作樹／產物／host 判定。`view.receipts` 會依驗證種類各繪製一列——controller 每個種類只保留最新的憑證——列中帶有判定、產生它的嘗試，以及以有界標籤呈現的失敗代碼。`view.gitEvidence` 繪製觀察到的工作樹與分支、commit sha、已推送的 ref 與遠端 head，以及以連結呈現的 pull request；四個欄位各自保有自己的不可用狀態，直到對應事實出現為止，而 `alreadyPresent` 標示 probe-then-act 復原發現該 commit 已套用。

節點標題來自 `GraphSpec` 並以內容形式繪製；只有節點*種類*會經由單一以 `DiorNodeKind` 為鍵的對應表翻譯。Token 與工具呼叫數量繪製為 `metric.unavailable`，因為目前沒有任何 provider 提供這些數字——絕不顯示 `0`。Remote 失敗會保持可見；衝突會觸發完整重新載入；重新載入失敗時不會以樂觀狀態取代。所有產品文案和無障礙標籤都由型別化的 `dior-agent` 字典擁有。

</details>

-----

<a id="model-experience"></a>
## 模型體驗

間接影響，經由後續 phase attempt 啟動 leader 與 workflow 子代理時使用的階段 provider profile；模型可見效果全部由儲存的 profile 擁有，這個瀏覽器表面本身不註冊模型可見輸入。

#### KV Cache 影響

無。controller 狀態、Team task 事實、workflow 記錄和 verification 結果仍由各自 Host 領域擁有。

## 已知限制與延期工作

<a id="known-limitations-and-deferred-work"></a>

- 面板在標籤頁掛載、明確重新整理、變更後，以及 `diorController` 投影推送超越目前繪製版本的版本時重新整理；重新整理仍是唯一由使用者手動觸發的重新載入方式。
- **無法取得任何 token 或工具呼叫數字。** controller view 只帶有作為預算的 `maxTotalTokens`，它與 `DiorNodeRunSnapshot` 都沒有記錄已消耗的 token 或工具呼叫次數，因此追蹤對兩者都繪製 `metric.unavailable`。要顯示真實數字，必須先由 runner 逐次嘗試記錄。
- **無法取得 commit 標題，這是刻意的。** `view.gitEvidence` 帶有工作樹、commit sha、已推送的 ref 與 PR URL，但 `dior/git` 從不把 commit 訊息文字寫入 log，因此無法重建標題，面板也不繪製標題欄位。
- **憑證不帶命令輸出。** `view.receipts` 投影每個 gate 的種類、判定、產生它的嘗試，以及有界的失敗代碼；命令輸出、diff 內容與路徑一律刻意不投影（AC-016）。
- 節點嘗試繪製自 controller 自身的唯附加嘗試鏈，並以根 `diorNodeRuns` 投影補充；UI 不會建立第二份嘗試歷史。
- 目標會顯示自權威 controller view；UI 不會推斷或編輯目標。
- UI 只觀察明確設定的 worktree 與 verification 結果，不會建立、切換、合併或刪除 worktree。
- 真實 Web 瀏覽器 replay 與組合 profile 屬於父級 Dior-agent 整合任務。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>維護者的工作上下文——點擊展開</summary>

無。

</details>
