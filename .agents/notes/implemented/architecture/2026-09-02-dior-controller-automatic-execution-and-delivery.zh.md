# Agent Note：Dior controller 自行推進並自行交付整個 run

Status: implemented

[English](2026-09-02-dior-controller-automatic-execution-and-delivery.md) | 中文

## Problem

AC-006 與 AC-019 承諾 run 會自行執行：`/create-task` 建好 DAG，系統就一路跑到 pull request，只在 blocker、budget 耗盡、需要回答的問題或 Git 失敗時停下。AC-020 承諾所有 gate 通過後自動 commit、push 並建立 pull request。

產品兩者都沒有做到。每個 node 都需要明確的 `startNode`，交付也需要明確的呼叫端。deterministic e2e 之所以通過，是因為測試 driver 把兩者都補上了：它依 graph 順序逐一推進 node，並自行呼叫 gateway。這讓 adjudication 表格顯示 PASS，而實際打開 Web 看板的人只看到一片 `pending` 卡片、什麼都沒動——driver 不是產品的一部分，它的行為沒有出貨給任何人。

## Decision

**Readiness 由 graph 推導，不另行追蹤。** continuation loop 向當前 snapshot 詢問哪些 node 是 `pending` 且所有 `dependsOn` 前置皆已 `completed`，然後啟動它們。沒有 queue、沒有 cursor，也沒有第二份會與 DAG 失去同步的 readiness 狀態。`conditional` node 被排除：它是否屬於這個 run 由 graph 決定——由 security trigger 決定——在這裡擅自代為決定，會觸發一個變更從未要求的 review（AC-014）。

**Continuation 是包在會 settle 的操作上的 wrapper，不是背景計時器。** `withContinuation` 包住五個公開 mutation——`startNode`、`retryNode`、`approveNode`、`requestChanges`、`configureVerification`——而 `continueRun` 是 `/create-task` 命令觸發的公開入口。推進因此恰好發生在 run 狀態改變的時刻，由造成改變的那個操作發起，並在同一套 per-root serialization 之下。沒有輪詢，沒有需要調校的 interval，也沒有會在 dispose 後洩漏的計時器。

**每個 root 同時只有一個 loop。** `continuations` set 擋住 re-entry，因此在 loop *內部* 發生的 settle 不會再啟動第二個與它競爭的 loop，而是由同一個 loop 消化自己造成的後續。

**loop 的停止條件在結構上就是承諾的停止集合。** 它在 `runState` 為 `running` 時持續推進，遇到第一個非 `running` 狀態就返回。除此之外只剩 `blocked` 與 `complete`，而每個 `blocked` 都帶有產品早已載明的五個 reason 之一。因此 AC-019 不是這段程式碼逐項檢查的清單——它就是 loop 所讀取的狀態機的形狀。

**交付先於 node 完成。** 在 `autoContinue` 下，所有 gate 通過的 `host_verify` node 會先 commit、push 並開出 pull request，*之後* 才 settle 成 `completed`。先完成再交付，會允許一個 run 看起來已完成、但 pull request 從未開出，而那正是 AC-020 禁止的「假裝完成」。任一段失敗都會讓該 node 失敗並使 run 以 `git-failure` 進入 blocked；`retryNode` 會重新交付，而 gateway 自己的 probe-then-act intent 讓該重放只產生一次效果（見 [gateway note](2026-08-31-dior-git-gateway-probe-then-act.zh.md)）。

**commit 陳述的是 gateway 產生的事實。** `Checks run:` 由 HostVerify 重新推導出的完整 `VerificationReceipt` 渲染，而非 controller 轉述的任何內容；`expectedPaths` 來自 verification spec 的 artifact manifest；conventional commit type 由 workflow definition id 查表得出。subject 是 run 自己的 objective，收斂空白並加以上限。

**自動執行是部署選擇，而 Web layer 正是做出這個選擇的地方。** `autoContinue` 預設為 false。Host `dior-agent-profile` 保持關閉，好讓無金鑰的 deterministic 測試套件能一次驅動一個 node 並斷言每個轉換；出貨的 `dior-agent-web-profile`——真正被人打開的界面——把它設為 true。`deliveryRemote`、`commitAuthorName` 與 `commitAuthorEmail` 與數值 budget 一起在 `resolveConfig` 解析，因此 service 讀取單一已解析的值，constructor 裡不藏任何 `??` 預設。

## Verification

`vitest run packages/experimental/dior-controller/tests --coverage`：5 個檔案共 185 個測試通過，且 `packages/experimental/dior-controller/src` 沒有任何未覆蓋行、沒有任何 threshold `ERROR`。四個測試直接釘住新行為：一張完整 graph 由 create-task 觸發一路跑到交付完成，過程中沒有任何 per-node 呼叫；三段交付失敗序列（commit、無 failure code 的 push、pull request）各自以 `git-failure` 進入 blocked 並各自由 `retryNode` 修復，最終在 fake gateway 的計數器上停在 4 次 commit／3 次 push／2 次 pull request；只剩 conditional 工作未派發時 run 維持 `running`；以及不變動 worktree 的 research graph 不交付任何東西。

單元覆蓋證明機制，`apps/cli/tests/dior-agent-auto-delivery.e2e.ts` 證明產品。它以出貨 Web layer 自己的 `autoContinue: true` row 啟動真實的 `dsh` 子行程，對著真實的 Git repository 與 bare remote，經由真實的 `/create-task` 建立一個 run，然後不再呼叫任何東西——沒有 `startNode`，沒有 gateway 呼叫。node 執行由 stub `diorNodeRunner` 承擔（出貨的 row 被停用），因此整個 run 是 deterministic 且無金鑰的，而 controller 的每道 gate 依然生效。這個 run 自行走到 `complete`：controller 依序啟動了 `plan → plan-audit → build → build-review`，跳過未觸發的 conditional `security-review` 且不因此卡住 goal，通過 HostVerify 三段與重新推導的 test receipt，然後 commit、push 並開出 pull request。斷言讀的是 Git 而非報告——用 `ls-remote` 在 bare remote 上檢查被推送的 branch，用 `git show` 檢查交付檔案的位元組，並檢查 commit message 的 `Dior-Run:` trailer 與 `Checks run:` 行——同時確認 target branch 從未移動（AC-021）。

這個案例是有承載力的，驗證方式是把 fixture 裡那一行翻成 `autoContinue: false`：run 隨即回報 `startedByController: []` 且永遠沒有離開 `running`，正是這項工作要修的那個停滯看板。其他 Dior e2e 也全數與它一起通過（4 個檔案、16 個測試）。這正是先前 adjudication 漏掉的缺口：workflow-matrix driver 自己呼叫 `startNode` 與 git gateway，因此它證明了服務，卻完全沒有證明是誰在驅動它們。

`pnpm run typecheck` 與 `pnpm run lint` 皆為 0。`pnpm run doc-sync` 回報 32 個 gate 通過、0 個失敗，其中包含重新產生的 `config-catalog`、`persistence-catalog` 與 `cordis-catalog` artifact，以及兩份異動 README 的雙語 pairing。Web overlay parity 案例在「鏡像出貨 layer + 本套件自有的尾端條目」結構下通過。

## Alternatives considered

**用背景 scheduler 定時推進 run。** 否決：它需要一套 disposal 說法、一個沒人挑得對的 interval，而且把「狀態改變了」與「我們注意到了」分開——那正是一個 durable、可從 crash 復原的 run 不該有的缺口。由 settle 的操作推進則兩個問題都沒有。

**在 durable state 中追蹤 ready queue。** 否決：DAG 已經編碼了 readiness，第二份表述只是多一個會被 rewind、superseding attempt 或 replay 弄成過期的東西。推導的成本只是掃一次操作本來就持有的 snapshot。

**由命令或 node runner 執行交付。** 否決：只有 controller 知道所有 gate 都通過了、以及是哪個 attempt 產出該 worktree。放在別處就得重新推導這件事，或去相信一個宣稱。

**在 Host profile 開啟 `autoContinue`。** 否決：無金鑰的 deterministic 套件會自行 seed node 完成狀態並用按鈕啟動 HostVerify，而一個在沒有 API key 的情況下自動派發真實 provider 的 run，會在場景開始前就 blocked。Web layer 才是誠實的位置，因為那正是「自動執行即產品」的界面。

**讓 web e2e overlay 直接與出貨 patch 分歧。** 否決：parity 案例的存在正是為了抓這種漂移。改為由 overlay 鏡像兩個新 row，並附加一個有註記的 test-only pin，parity 斷言則分別檢查鏡像前綴與尾端 pin。

## Consequences

從 Web 看板建立的 run 現在會一路跑到 pull request，不需要任何進一步輸入，而五個 `blockedReason` 是唯一能讓它停下的東西。這也代表設定錯誤會在更後面才浮現：錯的 `deliveryRemote` 或未設定的 gateway `pullRequestClientPath`，不再是有人按下按鈕時才顯現，而是在一個已經花掉 model budget 的 run 結尾才顯現。

`autoContinue` 預設關閉讓既有的無金鑰套件維持逐步驅動、完全不變，但也讓 profile 接線以一種新的方式變得關鍵：只組合 Host layer 的部署會得到一個正確、卻永遠不自行推進的 run，而 log 裡沒有任何東西說明原因。Web profile README 記載了這個配對關係，而這也是看板看起來停住時第一個該檢查的地方。

「先交付再完成」的順序意味著 `host_verify` node 現在可能因為與 verification 無關的原因而 `failed`。它的 summary 會指出失敗的那一段，run 的 `blockedReason` 也把 `git-failure` 與 `verification-failure` 分開，因此兩者可以讀得出差別——但只看 node 狀態的讀者，會在所有 gate 其實都通過的情況下看到一個 HostVerify 失敗。
