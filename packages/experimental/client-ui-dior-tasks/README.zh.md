---
description: "私有跨工作階段 Dior-agent 任務看板，純粹從既有 Session 清單投影派生每一個進行中的執行。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-dior-tasks

[English](README.md) | 中文

## 概述

本私有實驗套件在 DSH Web Client 中新增一個中央任務看板：側邊欄切換按鈕會開啟一個全頁疊層，列出所有工作階段中的每一個 Dior-agent 執行，並依「執行中」、「已暫停」、「已完成」分欄呈現。每張卡片純粹以用戶端方式從既有的 Session 清單投影派生——不新增任何 Host remote、RPC 或自身的持久狀態。點擊卡片會開啟該執行的 root 工作階段並關閉疊層。

## 目录

- [使用本套件](#use-this-package)
- [理解實作](#understand-the-implementation)
- [模型體驗](#model-experience)
- [已知限制與延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本套件

在 opt-in Dior-agent Web profile 中與 `client-ui-dior-agent` 一併掛載本套件。它註冊一個 `sidebar.footer.action` 項目（切換按鈕）和一個 `shell.overlay` 項目（看板本身），並隨 Cordis fiber 一起移除兩項註冊。

看板在每次繪製時皆由 `useSessions` 的 `byId` map 派生：每個 `diorController` 投影值帶有非 null `run` 的工作階段會成為一張卡片，依 `run.runState` 分入「執行中」、「已暫停」或「已完成」欄，並在欄內依工作階段的 `updatedAt` 降序排列。沒有執行的工作階段——包括其 `diorController` 投影尚未抵達的工作階段——會完全被排除。由於 Session Controller 會為每個列出的工作階段的投影值從 host baseline 播種，無論該工作階段是否已在此瀏覽器中開啟，因此看板包含使用者從未開啟過的執行；`stateVersion` 提升所遺留的過期持久 row 會從該工作階段自身的日誌重新摺疊，而非直接捨棄該執行（`packages/api/session-controller/src/list.ts` 的 `summarizeCold`），因此執行不會默默消失。

-----

<a id="understand-the-implementation"></a>
## 理解實作

<details>
<summary>實作內部細節——點擊展開</summary>

`board.ts` 持有唯一的純函式 `deriveTaskCards`，看板元件與其單元測試皆直接呼叫它。它透過一個以 `assertNever` 為後盾的 switch，將三個 `DiorRunState` 成員各自對應到三個固定分欄中的一個，因此該對應不會在 `dior-controller` 未來新增執行狀態時默默遺漏它。卡片的目前節點是第一個 `running` 節點，若無則是第一個 `pending` 節點，若都沒有則缺席；其節點計數欄位是 `completed` 節點數除以總節點數。

`open-state.ts` 為每個 Cordis 掛載建立一個 `SnapshotStore<boolean>`（來自 `@deepseek-ai/dsh-client-store`），由 `mount.ts` 中兩個 slot 註冊透過閉包共享——`sidebar.footer.action` 與 `shell.overlay` 都是 `scope: 'root'`，因此一次 Cordis 掛載即為一個 store 實例，沒有跨分頁或跨工作階段狀態需要協調。`TasksButton` 切換它；`TasksBoard` 讀取並關閉它，也會在按下 Escape 或點擊卡片時關閉它。

`TasksBoard` 註冊於 `shell.overlay`，這是一個點擊穿透的**列表**型 slot，其每個項目都會被主機框架永遠掛載（原因請見 Agent Note，這代表註冊者本身必須自行控制開啟／關閉的繪製：關閉時繪製 `null`，開啟時繪製全頁不透明看板）。

`Card` 的標題是執行的 `objective`，在 root 的 `dior/run` 事件抵達前會退回顯示工作階段的顯示標題。`dior-controller` 的 `diorController` 投影現在會直接從 `dior/run` 摺疊 `objective`，並從 `dior/git` 結果事件摺疊 `pullRequestUrl`／`commit`（以結構化方式讀取，與其自身 `view()` 的 `gitEvidence()` 已採用的讀法相同），因此本看板可直接從 `projectionValues.diorController` 讀取這些欄位——不需要每張卡片各發一次 Host RPC（仍需深入工作階段看板的項目請見已知限制）。

`board.ts` 的目前節點欄位絕不會為「已完成」卡片解析出節點：「已完成」不會強迫每個節點進入終止狀態，因此圖形從未觸發的 `conditional` 節點會永遠停留在 `pending`，否則會誤報為執行仍在進行中的節點。`TasksBoard.tsx` 為該欄改為顯示一則專屬的「所有節點皆已完成」訊息，而非沿用真正卡住的執行中或已暫停卡片會顯示的「沒有進行中的節點」文字。

點擊卡片會在 `sessions.open()` 之前，對目標工作階段呼叫（範疇於該工作階段的）`ctx.conversation.selectView('dior-agent')`——使用本次修正為 `ui-conversation` 的 `IConversation` face 新增的最小限度方法（確切涵蓋範圍請見已知限制）。

</details>

-----

<a id="model-experience"></a>
## 模型體驗

無，因為本套件從不傳送、繪製於或讀取模型請求；它是既有 Session Controller 與 Dior controller 狀態上的純瀏覽器呈現層。

#### KV Cache effect

無。沒有任何套件自有狀態餵入模型請求。

## 已知限制與延期工作

<a id="known-limitations-and-deferred-work"></a>

- **點擊卡片只對尚未在此瀏覽器分頁中即時掛載的工作階段選取 Dior-agent 分頁。** `IConversation.selectView` 會寫入持久化的 View 選取值；但若某個工作階段已在此瀏覽器分頁中檢視過且其 scope 仍存活，其自身 React 繪製的 store 實例不會觀察到這次寫入（渲染器為每個存活的工作階段 scope 快取一個記憶體內實例，私有於 `ui-renderer`）——該工作階段會維持最後啟用的分頁，直到使用者手動切換為止。常見情況（首次從本看板開啟的工作階段）能正確運作。
- **沒有「已取消」欄。** `DiorRunState`（`packages/experimental/dior-controller/src/types.ts`）恰好只有三個成員——`running`、`blocked`、`complete`——沒有已取消狀態可用來填入第四欄。
- 即時更新搭乘既有的 Session Controller 清單訂閱；本套件沒有獨立的輪詢或重新整理控制項。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>維護者的工作背景——點擊展開</summary>

無。

</details>
