# Agent Note: 純粹以用戶端方式派生的跨工作階段 Dior-agent 任務看板

Status: implemented

[English](2026-08-30-dior-agent-cross-session-tasks-board.md) | 中文

## Problem

`client-ui-dior-agent`在其自身工作階段的 `conversation.view` 分頁內，每個工作階段呈現一個 Dior-agent 執行。產品中沒有任何東西能一次顯示所有工作階段中的每一個執行——同時有多個 Dior-agent 執行的使用者必須逐一開啟每個工作階段，才能知道哪些需要處理。中央看板需要一個能取得每個執行目前狀態的來源，且不能為了回答「列出每個執行」這個問題而新增一個 Host remote——尤其 Session Controller 已經因為另一個不相關的原因（冷啟動工作階段清單繪製）把這份資料送到瀏覽器了。

## Decision

**看板是既有 `useSessions` `byId` map 的純函式，不新增任何 Host RPC。** `SessionControlController.baseline()`（`packages/api/session-controller/src/control.ts`）會遍歷每一個 host session 並呼叫 `projectionBaseline()`，該函式為每個已註冊的投影鍵（包括 `diorController`）讀取 `registry.snapshot(session)`——無論該工作階段是否已在此瀏覽器中開啟。用戶端的 `replaceControlBaseline`（`packages/api/session-controller/src/client/sessions/manager.ts`）會無條件地用該 baseline 播種每個工作階段的 `projectionStore`。`diorController`（`packages/experimental/dior-controller/src/index.ts`）是標準的 `sessionProjections.register` 項目，沒有任何特殊接線——與其他每個投影使用相同的機制。因此，對於使用者從未在此瀏覽器開啟過的任何工作階段，`useSessions(s => s.byId[id].projectionValues?.diorController)` 一旦該工作階段有執行，便已經帶有 `{ rootSessionId, run }`，無需任何額外擷取。`deriveTaskCards`（`packages/experimental/client-ui-dior-tasks/src/client/board.ts`）將 `byId` 過濾為擁有非 null `run` 的工作階段，依 `runState` 分組，並依 `updatedAt` 排序——這裡沒有任何一步經由網路讀取。

**`shell.overlay` 是一個點擊穿透的列表型 slot，因此由註冊者自行控制開啟／關閉的繪製。** 每個註冊到 `shell.overlay` 的項目都會被 `AppFrame` 無條件掛載在一個 `pointer-events: none` 的層中（`packages/client/ui-layout/src/client/AppFrame.tsx`），並對每個子項還原 `pointer-events: auto`——主機從不根據某個外部的「是否開啟」訊號去有條件地繪製或卸載某個項目，因為該 slot 根本沒有這種概念。因此 `TasksBoard` 自行持有一個 `SnapshotStore<boolean>`（`open-state.ts`，來自 `@deepseek-ai/dsh-client-store`），關閉時回傳 `null`，只有開啟時才繪製全頁不透明看板。註冊於 `sidebar.footer.action` 的 `TasksButton` 透過閉包共享同一個 store 實例——兩個 slot 都是 `scope: 'root'`，因此一次 Cordis 掛載就是一個 store，沒有跨分頁或跨工作階段狀態需要協調。

**對話框自行管理焦點與 body 捲動，因為它從不掛載／卸載。** 單靠 `role="dialog" aria-modal="true"` 既不會把焦點移入對話框，也不會鎖定背後的頁面——瀏覽器與螢幕報讀器都不會從這些 ARIA 屬性推論出這兩件事。`TasksBoard.tsx` 仿照 `SettingsRoot.tsx` 的「開啟時聚焦關閉按鈕」與 `ImageLightbox.tsx` 的「擷取並還原 activeElement」，但改以 `open` 布林值（一個 `useEffect` dependency）作為觸發時機，而非掛載／卸載——因為與那兩個由父層有條件繪製的元件不同，`TasksBoard` 永遠是掛載的（見上方點擊穿透 slot 段落），只會切換自身內部回傳 `null` 或內容。`Button`（`dsh-client-ui-primitives`）並非 `forwardRef` 包裝，因此關閉按鈕的聚焦目標是其包裝 `div`（`data-testid="dior-tasks-close"`）上的 ref，再查詢其子 `button`，而非直接對 `Button` 本身取 ref。`document.body.style.overflow` 的儲存與還原以同一個 `open` 布林值獨立驅動，與聚焦 effect 分開，因此即使聚焦 effect 自身的 cleanup 未來被移除，它也能自我修復。

**分欄是「執行中」／「已暫停」／「已完成」，而非原本要求的四欄。** `DiorRunState`（`packages/experimental/dior-controller/src/types.ts`）恰好只有三個成員：`'running' | 'blocked' | 'complete'`。controller 中任何地方都沒有 `'cancelled'` 狀態——`DiorKanban.tsx` 自身的 `RUN_STATE_LABELS` map 就是針對同樣這三個成員窮舉，並在 `strict` 下編譯乾淨。`board.ts` 中的 `columnOf` 以 `assertNever` 作為預設分支對這個封閉聯集做 switch，因此未來若 controller 新增第四個狀態，會讓本套件的 typecheck 失敗，而不是默默地無處可去。建構一個沒有任何東西能填入的「已取消」欄，會是一個沒有現有生產者的投機性功能。

**卡片的目標與 PR 連結摺疊進 `diorController` 投影本身，而非改讀 `DiorControllerView`。** controller 的 `view()` Remote 呼叫從一次即時的 `diorOrchestration` 服務讀取 join 出 `objective`，並在呼叫當下讀取 `agent.session.events` 中的 `dior/git`／`dior/worktree` 事件 join 出 `gitEvidence`——兩者都不存在於僅從 `dior/control` 事件摺疊而成的持久 `DiorControllerSnapshot` 上。與其接受這個缺口，`applyDiorControllerProjection`（`packages/experimental/dior-controller/src/fold.ts`）現在也以結構化方式摺疊另外兩類事件，做法與 `view()` 自身的 `gitEvidence()` 讀取 `dior/git` 完全相同：`dior/run` 事件（由 `dior-agent`——本套件刻意不依賴的套件——在每個 run 各附加一次；透過 `event.data` 以 `unknown` 讀取，與 `gitEvidence()` 讀取 `dior/git` 的做法一致）提供 `objective`；帶有 `ok: true` 的 `dior/git` 結果事件提供 `pullRequestUrl`（重新驗證為 `https://` scheme）與 `commit`。兩者都摺疊到 `DiorControllerProjection` 本身（與 `run` 同層，而非其內部），並受 controller 自身的 `maxSummaryLength` 所限制，透過註冊時的 `apply` 閉包傳入。這讓看板維持純用戶端——不需要每張卡片各發一次 Host RPC——同時仍能呈現真正的目標與 PR 連結，而非一個替代欄位。`readObjective`／`readGitFact` 在每次屬性讀取前都會驗證每一層未受信任的容器（`isPlainRecord`、逐欄位 `typeof`），因此一個外部套件事件格式不良的 `data`——`null`、原始型別、陣列，或缺少預期巢狀結構的 record——都不會拋出例外；外圍分支額外包上與相鄰 `dior/control` 分支相同的 try/catch 合約，因此未來若修改其中一個讀取函式，仍會失效關閉為 `previous`，而不是打壞整個工作階段的 `restore`（`session-projection` 的驅動迴圈呼叫每個已註冊單元的 `apply` 時並沒有各自的 try/catch——絕不拋出例外是每個單元自身要遵守的合約，本套件的 `dior/control` 分支在這次摺疊新增這兩類事件之前就已經是如此）。

**點擊卡片會開啟 root 工作階段並盡力選取其 Dior-agent 分頁。** 卡片所屬工作階段的 `rootSessionId` 就是該工作階段自身的 id——`dior/control` 只會附加到發起者自身的工作階段日誌（`dior-controller/src/index.ts` 中的 `agent.session.append('dior/control', ...)`），因此一個帶有非 null `run` 的 `diorController` 投影，依構造只會存在於 root 工作階段上。`sessions.open(rootSessionId)`（瀏覽器端 `ISessions` face）會選取該工作階段；過去沒有任何用戶端 API 能同時選取其中一個 `conversation.view` 分頁項目，因此 `ui-conversation` 新增了最小限度的一個——`IConversation.selectView(view)`，與該 face 上其他每個動詞一樣以工作階段為範疇（`packages/client/ui-conversation/src/client/service.ts`）。它會寫入 `createConversationStore` 持久化 View 選取所在的共用 `dsh.conversation.<sessionId>` `localStorage` key；渲染器每個工作階段的 store 實例只有在首次建立時才會重新讀取該持久值——對於首次從本看板開啟的工作階段（本方法存在的目的）是正確的，但若某個工作階段已在此瀏覽器分頁中檢視過（其 scope、因而其 store 實例仍然存活），則會維持最後啟用的分頁，直到使用者手動切換為止；渲染器將該實例私有快取於 `packages/client/ui-renderer/src/client/registry.ts`，沒有跨套件查詢，也沒有針對同一持久 key 的兩個獨立實例之間的跨實例訂閱。

**`stateVersion` 提升不再讓未開啟工作階段的執行從冷清單中消失。** `viewCheckpoint`（`session-projection`）與 `cachedSnapshot`（`session-projection-cache`）都會默默捨棄版本不符的 row——這是刻意設計，因為零 I/O 呼叫者本來就無法自行重新摺疊任何東西——但過去 `packages/api/session-controller/src/list.ts` 的 `summarizeCold` 無法分辨「這個工作階段從未有過 `diorController` 值」和「這個工作階段曾經有過，但版本是目前程式碼已不再讀取的舊版本」。兩個套件都新增了 `hasStaleRows`（針對目前已註冊的用戶端可見單元做的布林、與 key 無關的版本不符檢查），讓 `summarizeCold` 能分辨這兩種情況，只在真正版本不符時才透過 `coldSnapshot`（本來就存在、也本來就能正確處理，只是從未被冷清單路徑呼叫到）重新摺疊該工作階段完整的持久日誌一次，並讓其自身的 write-back 讓該 row 對之後每次冷讀取自我修復。這是一個通用修復，不僅限於 `diorController`：任何已註冊投影 key 的版本提升都能得到相同的保護。

## Alternatives considered

**新增一個 Host `listRuns()` remote。** 已拒絕：Step 0 已經證明看板所需的每一項事實今天就在瀏覽器中，無論工作階段是否開啟都已由 baseline 播種給每個列出的工作階段。專屬的 RPC 會為了沒有任何新能力而重複投影機制，且需要自建分頁、過期與訂閱機制——而既有的 Session 清單訂閱已經解決了這些問題。

**在主機可以有條件掛載的一般 slot 中繪製看板。** 已拒絕：目前的 slot 目錄中不存在這樣一個通用的全頁座位；`shell.overlay` 是唯一的整個框架浮動層，且依設計是無條件掛載的（見 `slot-catalog.ts` 該 slot 自身的文件註解）。純粹為了這個功能而建構第二個由主機控制開關的座位，會是為了一個點擊穿透模式已在註冊者端解決的問題而新增主機端機制。

**一個空狀態的「已取消」欄。** 已拒絕：它要嘛永遠是空的（沒有任何狀態能填入它），要嘛需要發明一個 controller 沒有的執行狀態成員，而那不是本套件擁有的權限。

**為 PR 網址／目標對每張卡片呼叫一次 `view()`。** 已拒絕：這會把開啟看板變成 N 次 Host 往返（N = 每個有執行的工作階段），違背純粹用戶端看板的明確目標；改為把相同的持久事實摺疊進投影，讓看板維持零額外 RPC。

**為了以型別方式讀取 `dior/run` 而讓 `dsh-experimental-dior-agent` 成為真正的相依套件。** 已拒絕：這與 `dior/git` 既有、刻意的做法一致——本套件已經以結構化方式讀取外部套件的事件資料（`event.data as unknown`，手動窄化型別），而非對一個它不擁有事件形狀權限的套件建立硬相依。

**觸及渲染器私有的每工作階段 store 實例快取，讓 `selectView` 也能更新已掛載的分頁。** 當時已拒絕：`packages/client/ui-renderer/src/client/registry.ts` 中的 `record.instances` 是 `SlotRegistry` 私有的，沒有任何公開機制能依 handle 與工作階段 id 從另一個套件查詢。純粹為了這一個呼叫者而在私有快取上開一個跨套件公開介面，違背了真正的架構邊界；`localStorage` 寫入法已涵蓋常見情況，剩餘缺口則被記錄為明確、刻意的限制。後來這個缺口開始阻擋一項真實的驗收標準（從 hero 執行 `/create-task` 卻落在錯誤的分頁）而被取代：`SlotRegistry` 為此新增了一個狹窄的公開方法 `resolveStoreInstance`——詳見 session-list-content-event-registration Agent Note。`selectView` 的「已知限制」文件註解與本套件對應的 README 條目均已移除；`selectView` 現在永遠能觸及已掛載的分頁。

**改讓 `viewCheckpoint`／`cachedSnapshot` 自行遷移版本不符的 row 來修正過期缺口。** 已拒絕：兩者都是有文件記載的零 I/O 讀取，沒有日誌可供重新摺疊；教它們遷移等於讓一個「便宜、可能不完整」的讀取路徑，背負與 `restore`／`coldSnapshot` 相同的成本，違背了呼叫者一開始選擇便宜路徑的理由。`hasStaleRows` 讓便宜／昂貴路徑的區隔維持完整，並把決定權留給每個呼叫者。

## Consequences

看板的即時更新速度恰好等同於 Session 清單訂閱本身推送 `diorController` 投影的速度——不需要另外調校或處置的獨立輪詢迴圈。這也代表看板的即時性上限，就是 Session Controller 既有 baseline／推送機制本身已經帶有的任何過期程度；本套件不會在其上再新增獨立的過期機制。

從未掛載 `client-ui-dior-agent` 的部署仍然能取得可運作的任務看板（兩個套件是各自獨立的註冊者）；`mount.ts` 中的 `selectDiorAgentView` 會選擇性地讀取範疇工作階段的 `conversation` 服務，若不存在則直接不作為，因此在該部署中點擊卡片會開啟一個沒有 Dior-agent 分頁可供停留的工作階段，但絕不會拋出例外。

三欄的樣貌，是 `DiorRunState` 目前所公開內容的一個快照；若未來的變更新增已取消執行狀態，這個剩餘缺口就會自動關閉——不需要變更本套件自身的架構，只需要調整 `board.ts` 的 `columnOf`。此變更把 `diorController` 投影的 `stateVersion` 從 `1` 提升為 `2`（發布前狀態，不提供相容層）：本套件與其消費者測試中每一個既有的 `DiorControllerProjection` 字面值，都在同一次變更中補上了三個新的必填欄位。`IConversation` 新增了一個方法（`selectView`），`ConversationController` 也新增了一個必填的 constructor config 欄位（`conversationStore`）；`ui-conversation` 自身測試中每一個直接呼叫 constructor 的地方，都在同一次變更中更新。`SessionProjectionRegistry` 與 `SessionProjectionCache` 各自新增了一個方法（`hasStaleRows`）；若某個早於此變更、未實作該方法的 `sessionProjectionCache` 測試替身被呼叫，會退化為「沒有過期 row」而非拋出例外（`packages/api/session-controller/src/list.ts` 中 `ApiSessionList.hasStaleRows` 自身的容錯包裝）。
