---
description: "透過既有 DSH Client 組合檢查和控制單一 Dior-agent 執行的私有 Web UI。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-dior-agent

[English](README.md) | 中文

## 概述

本私有實驗套件在 DSH Web Client 中增加按工作階段作用域的 Dior-agent 標籤頁。它從 Dior controller Remote 與 Session 投影派生六欄 Kanban、呼叫追蹤、階段控制、provider/model/reasoning 設定、唯讀 Host 證據及待審查的記憶候選。本套件不擁有任務資料庫、追蹤儲存、排程器，也不引入 Electron/Tauri 原生外殼。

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

面板在工作階段標籤頁掛載或使用者按下重新整理時載入完整 controller view。顯示的執行版本會作為每次階段控制或設定寫入的 `expectedRevision`。成功變更後重新載入完整權威視圖；當更新的重新整理或工作階段選擇獲勝時，陳舊回應會被忽略。

-----

<a id="understand-the-implementation"></a>
## 理解實作

<details>
<summary>實作內部細節——點擊展開</summary>

`DiorKanban` 根據 controller 階段狀態、Team 任務就緒狀態和固定階段順序派生六欄。`DiorTrace` 從根 `diorPhaseRuns` 投影顯示每次嘗試的 Task → phaseRun → leader → workflow 識別碼，並且只在 Session Controller 目前知道 leader 身份時提供開啟工作階段動作。`PhaseControls` 只顯示目前狀態允許的操作。`PhaseProfileSettings` 編輯 controller 擁有的 profile 與 verification 值；它不會直接變更 Team task 或子 Session。`DiorMemoryCandidates` 顯示有界的 Review 或 HostVerify 候選，並使用候選自身的版本執行接受/拒絕 CAS 操作。

瀏覽器 adapter 將 Remote 與 projection 詞彙集中在一個純型別模組中，以便 controller 套件匯出穩定後只需調整一處。Remote 失敗會保持可見；衝突會觸發完整重新載入；重新載入失敗時不會以樂觀狀態取代。所有產品文案和無障礙標籤都由型別化的 `dior-agent` 字典擁有。

</details>

-----

<a id="model-experience"></a>
## 模型體驗

間接影響，經由後續 phase attempt 啟動 leader 與 workflow 子代理時使用的階段 provider profile；模型可見效果全部由儲存的 profile 擁有，這個瀏覽器表面本身不註冊模型可見輸入。

#### KV Cache 影響

無。controller 狀態、Team task 事實、workflow 記錄和 verification 結果仍由各自 Host 領域擁有。

## 已知限制與延期工作

<a id="known-limitations-and-deferred-work"></a>

- 面板在標籤頁掛載、明確重新整理及變更後重新整理；目前不訂閱即時 controller 事件流。
- 階段嘗試只要根 `diorPhaseRuns` 投影保留就會持續顯示；UI 不會建立第二份嘗試歷史。
- 目標會顯示自權威 controller view；UI 不會推斷或編輯目標。
- UI 只觀察明確設定的 worktree 與 verification 結果，不會建立、切換、合併或刪除 worktree。
- 真實 Web 瀏覽器 replay 與組合 profile 屬於父級 Dior-agent 整合任務。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>維護者的工作上下文——點擊展開</summary>

無。

</details>
