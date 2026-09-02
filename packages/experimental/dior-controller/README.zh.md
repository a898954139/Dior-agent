---
description: "私有 Dior-agent control plane，协调 core run、Goal、Agent Teams task DAG、node runner、bounded memory recall、per-attempt worktree 隔离与 worktree verifier。"
kind: "package-reference"
---

# Dior-agent controller

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-dior-controller` 是 Dior-agent 的私有 experimental control plane。它是唯一负责协调既有 Dior core run、Goal、Agent Teams task DAG、node runner、bounded memory recall、per-attempt worktree 隔离，以及 read-only worktree verifier 的 consumer。它驱动 core run 已 materialize 的 immutable GraphSpec：每个 node kind、dependency edge 与 rejection route 都来自该 graph，而非固定的 phase 序列。

## 目录

- [使用本包](#use-this-package)
- [Model Experience](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

服务掛載於 `ctx.diorController`。每個 mutation 都要求 exact live Agent 與 durable root Session compare-and-set revision。Controller 不 merge、不修改 core task graph，也不會 implicit retry。

在 dispatch **mutating** node 的 attempt 之前，controller 會以該 run 的 repository、作為 base ref 的 target branch，以及新 attempt 的 ordinal 呼叫 `ctx.diorWorktreeManager.create`，並把得到的 `{ path, branch }` 記錄在該 attempt 上。因此每個 attempt 都在自己的隔離 worktree 與自己的 task branch 上工作；retry 會在下一個 ordinal 取得全新的 worktree，而不會沿用前一次可能已弄髒的樹（AC-011、tech-spec §2f）。Non-mutating node 為唯讀，不會取得 worktree。建立失敗或被拒絕時，run 會以 `verification-failure` block 且不 dispatch 任何工作，因此在無法隔離時 run 絕不會改動 primary checkout。該 worktree path 也會以 `worktreePath` 傳給 node runner，因此該 attempt 的 leader 與它啟動的每個 child 都在這棵隔離的樹裡執行，而非 ambient workspace。

被 reject 的 attempt 其 worktree 刻意**不**刪除：attempt chain 是 append-only，而該樹正是這次 attempt 做了什麼的 durable evidence。移除某個 worktree 是 operator 透過 manager 自己的 `cleanup` 進行的動作，本 package 從不呼叫它。

控制介面包括 `view`、`updateNodeProfile`、`configureVerification`、`startNode`、`retryNode`、`approveNode`、`requestChanges`、`blockNode`、`cancelNode` 與 CAS-based `reconcile`。只有 core run ready，且 exact Team task 仍為 current、pending、ready 時才能啟動 node。Readiness 只有一個 authority：Team board 的 `ready` flag，其語意正是「所有 blocker 皆已 completed」；`startNode` 會在信任該 flag 前，先確認 board 仍與 GraphSpec edges 一致。啟動會 claim task、取得 bounded 且具 source attribution 的 memory recall，將該 untrusted text 放入 node objective，再交給 `ctx.diorNodeRunner` 執行一次 bounded attempt。

只有嚴格的 `{ decision: 'pass' | 'changes_requested' | 'blocked', summary: string }` result 可以推進 node；有效且非空的 summary 會截斷到 configured retention bound。回傳的 `decision` 不會被盲目信任：它是由身為中間層、而非事實本身的 leader workflow 產生的——事實是判斷該工作的 child 實際陳述的 verdict，而 leader prompt 要求每個負責判斷的 child 都必須以該 verdict 結尾。這個 guard 會先檢查 summary 的最後一個非空行；當它符合 `decision: pass | changes_requested | blocked`（容許 verdict 字詞前後有輕度 markdown 強調與結尾標點，且不分大小寫）且與 workflow 回傳的 `decision` 不一致時，該陳述的 verdict 會覆蓋它。只有當最後一行沒有陳述任何 verdict 時，第一個非空行才有機會生效，因此一個以 `decision: …` 開頭、而非以此結尾的真實 audit 回覆仍會被捕捉到，同時也不會讓一個意外出現在開頭的行覆蓋掉最後一行陳述的 verdict。attempt 會以 `decisionSource` 記錄哪一個勝出（`result` 表示兩者一致，或兩行都沒有陳述 verdict；`summary` 表示陳述的 verdict 覆蓋了它）。

**verdict-kind** node（`audit` 或某個 review kind，負責判斷別人的工作而非執行新工作）上的 `blocked` 還帶有一條更進一步、不對稱的規則：只有當 summary 本身確實陳述了某個 verdict 時才會被接受。曾經觀察到 leader 產生的 script 自行發明 `blocked`——丟棄了負責判斷的 child 的整份審查——原因是它自己的行比對邏輯在 child 的回覆中找不到任何 verdict 行，而不是把這個情況如實回報為它自身的 fault。若 summary 陳述的是一個真實、不同的 verdict（`changes_requested`），這不屬於這種情況——那是上面提到的正常覆蓋。因此，在 verdict-kind node 上，完全沒有陳述任何 verdict 的 `blocked` 永遠不會被解析為一個 decision——該 attempt 會以 `failureKind: 'provider'` settle 為 `failed`，走入與其他 leader／script fault 相同的自動重試路徑，而不是真正 block 這個 run。非 verdict-kind node 上的 `blocked` 不受此規則影響。

完成的 node 會保留 bounded result digest/size，dependent node 會收到 predecessor summary、trace IDs 與 artifact refs 的 durable handoff。等待明確 approve 的 node 會停在 `awaiting_approval`；approve 後才以 CAS 完成其 Team task。Node 的 provider profile 只能在該 node 為 `pending` 時修改；running 或 completed 的 node 會以 typed conflict 拒絕。

`attempts` 是 append-only。Rejection 會就地 settle 當前 attempt，之後不再改寫它；retry 追加新的 attempt，並以 `supersedes` 指向其前驅。任何既有 attempt 的 run ids 與 artifacts 都不會被丟棄，因此完整的 attempt 歷史始終可讀（AC-010）。

Rejection routing 由 graph 計算而非硬編碼。來自 `audit`、`review`、`security_review` 或 `host_verify` node 的 rejection 會 reopen 一個 producer 並讓 run 繼續；該 producer 下游的每個 node 都重置為 `pending`，讓受影響的 subgraph 重新執行。Producer 以 BFS 沿反向 `dependsOn` edges 依兩個優先序解析：最近的 upstream `mutating` node；以及——僅當沒有任何 ancestor 會 mutate 時，例如 audit 位於 plan 之上——最近的 upstream non-conditional node。Conditional node 可能永不執行，因此永遠不會成為 producer。同距離出現兩個候選時以 conflict fail closed，而非以任意 tie-break 解決；GraphSpec validator 已為 review kinds 排除此情況，因此實務上只有 `audit` 會觸及該檢查。

此 rewinding 集合刻意比 contracts 的 `REVIEW_NODE_KINDS` 更寬。後者同時承擔「每個 mutating node 之後必須有獨立 review」的義務，而 `audit` 不得滿足該義務——plan audit 並非 code review。「是否 rewind」與「是否履行該義務」是兩個不同的問題，因此較寬的集合僅存在於本 package 內。

Dispatch 由 node kind 決定。`host_verify` 透過 `ctx.diorWorktreeVerifier` 檢查明確設定的 workspace、worktree、repository identity、head/branch 與 artifact manifest，並保留 worktree/artifact/host 三組獨立 evidence。Graph 可以把 `host_verify` 放在任何位置，也可以放置多個。只有所有 Team task 全部完成且 HostVerify passed 才會 complete Goal。

當 verification spec 宣告了 `tests`，HostVerify 會額外透過 `ctx.diorGitGateway.verifyTests` 獨立重新推導 producing node 的測試結果，而非信任該 node 自己的回報（FR-VER-1 的第五條腿，AC-015）。用來比對的 claim 取自 producer 的 durable `decision`——即 graph 已認定為此 review 之 producer 的那個 node——因此 claim 永遠無法脫離產生它的工作而被單獨主張。Command 是 argv 且 element 0 為精確絕對路徑，絕非 shell 字串。失敗或被推翻的 receipt、gateway 不存在、呼叫被拒、或 receipt 為 null，全都讓該 node fail closed 進入 `blocked{verification-failure}`；沒有任何一種會被讀成 pass。由於 `host_verify` 本身是 review kind，該失敗 node 會沿用與其他 review 相同的 graph 衍生 producer 解析來 route rejection，因此 producer 會取得新的 attempt。

View 另外帶有三組唯讀 projection，讓 client 無需再向其他 owner 詢問即可渲染。`receipts` 對每個 gate kind 最多保留一份 bounded verification receipt——其 kind、`passed`、producing attempt 與 bounded failure codes，絕不含 command output；同一 gate 的較新 receipt 會取代較舊者。它們存放在 controller 自己的 snapshot 上，因為 git gateway 只把 receipt 回傳給 caller 而不寫入 log，沒有其他來源能讓它們可重建（AC-016）。`gitEvidence` 則相反：它在讀取時從 git gateway 自身位於同一 root Session 的 `dior/git` 與 `dior/worktree` events join 而來，因此 gateway 仍是唯一 writer，controller 不把其中任何內容複製進自己的 durable state。只有回報 `ok` 的 outcome record 才算事實；intent record 陳述的是「即將嘗試什麼」。每個成員在其事實出現前皆為 `null`；commit subject 永不投影，因為 `dior/git` 刻意不把 commit prose 寫入 log（AC-020）。

瀏覽器可見的 `diorController` Session Controller projection（`DiorControllerProjection`，註冊於 `ctx.sessionProjections`）除了 durable controller snapshot 外，還帶有三項以結構化方式從同一 root Session 上其他套件事件摺疊而來的事實，因此用戶端讀取者——無論是該工作階段自身的看板還是跨工作階段摘要——都不需要為它們另發 Host RPC：`objective` 來自 root 自身的 `dior/run` 事件；`pullRequestUrl`／`commit` 來自 `dior/git` 結果事件，並遵循與上方 `gitEvidence` 相同的規則（只有回報 `ok` 的結果才算數，且 pull-request 網址會重新驗證為 `https://` scheme）。每個欄位在其產生事件抵達前皆為 `null`；每個值都受 controller 別處採用的相同 `maxSummaryLength` 所限制。

整個 run 帶有 `runState`：`running`、`blocked` 或 `complete`。每次進入 `blocked` 都會記錄唯一的 `blockedReason`：`blocker`、`budget-exhausted`、`question`、`git-failure`、`verification-failure` 或 `durability-failure`。`maxAttemptsPerNode`、`maxWallClockMs` 與 `maxTotalTokens` 是經過驗證的 `Config` 欄位；超出任一項會讓 run 以 `budget-exhausted` 進入 blocked，而不是靜默重試。cancel 或 block 會 release 當前 task 並 drain holder。

### 自動執行與自動交付

`autoContinue` 讓 run 自行推進（AC-006、AC-019）。`continueRun` 以及每個會 settle 的公開操作——`startNode`、`retryNode`、`approveNode`、`requestChanges`、`configureVerification`——都在結束時啟動 graph 此刻判定為 ready 的每個 node：狀態為 `pending`，且所有 `dependsOn` 前置皆已 `completed`。`conditional` node 永遠不由此路徑啟動，因為它是否屬於這個 run 由 graph 決定，不由這個 loop 決定。每個 root 同時只有一個 loop，因此 loop 內部的 settle 不會再啟動第二個。loop 在第一個非 `running` 狀態停止，而那正是產品承諾的停止集合：blocker、budget 耗盡、需要回答的問題，或 Git 失敗。

Node 的 dispatch 若因停止集合以外的原因拋出——leader 從未產生有效 workflow、workflow engine 錯誤、child 回傳 null、執行被中斷——這是 provider fault（settle 的 attempt 上記為 `failureKind: 'provider'`），而非產品的停止原因之一，因此 loop 會（透過人類使用的同一個 `retryNode` 路徑）自動重試該 node，而不是讓 run 停留在 `running` 卻無事可派。只要該 node 的 attempts 仍低於 `maxAttemptsPerNode` 就會持續重試；一旦耗盡，run 就會以 `budget-exhausted` blocked，與既有 budget 檢查對同一種耗盡所給的原因一致。`blocked`/`changes_requested` decision、明確 cancel，以及 run 已因其他原因被 block（例如某個 mutating attempt 無法被隔離）——這些永遠不會被自動重試：它們各自已記錄了自己的 durable 停止原因，並會保持原樣，如同人類手動操作的 run 會留下的狀態。durability fault 也不會被自動重試：當一個 node 自身的 settlement 無法被 durably 確認——append 本身 flush 失敗，因此完全不知道這次工作的真實結果——attempt 會記錄 `failureKind: 'durability'`，而 run 會立刻以 `durability-failure` block，不消耗任何 attempt；`reconcile()` 而非自動重試，才是這個 gap 的復原路徑。

關閉 `autoContinue` 時，同樣這些操作 settle 後即返回，由呼叫端自行推進下一個 node；deterministic 測試套件使用這個模式。

在 `autoContinue` 下，`host_verify` node 的最後一道 gate 通過時，controller 會先交付再完成該 node：`ctx.diorGitGateway.commit`，接著 `push`，再對 run 的 `targetBranch` 執行 `createPullRequest`（AC-020）。commit 帶有 run、node 與 attempt id、以 objective 作為 subject、來自 verification spec artifact manifest 的 `expectedPaths`，以及——當 spec 宣告 `tests` 時——HostVerify 重新推導出的完整 receipt，因此 `Checks run:` 陳述的是 gateway 自己產生的事實。`deliveryRemote`、`commitAuthorName` 與 `commitAuthorEmail` 是經過驗證的 `Config` 欄位，與 run 的其他限額一併解析。任一段失敗都會讓 run 以 `git-failure` 進入 blocked 並讓 `host_verify` node 失敗；`retryNode` 會重新交付，而 gateway 自己的 probe-then-act intent 讓該重放只產生一次效果。這裡不做任何 merge 或 deploy（AC-021）。

-----

<a id="model-experience"></a>
## Model Experience

### Node attempt objective

#### What the model sees

Node attempt 會收到一個 bounded objective，內含該 node 自身的 GraphSpec instructions、graph 提供的 predecessor handoff、已記錄的 rejection feedback，以及設定時明確標示的 untrusted memory context。`provider`、`model`、`reasoningEffort` 會原樣從該 node 目前的 profile snapshot 複製並轉送給 `ctx.diorNodeRunner`。

#### Token effect

Controller 不擁有 model loop、token meter、KV cache、workflow scheduler 或 child-agent store；node execution、child accounting 仍由 node runner、Workflow Engine、Subagent、LLM 與 Session authorities 負責。Controller 只讀取回報的 token usage，用以執行 run 的 `maxTotalTokens` budget。

#### KV Cache effect

Memory recall 只是具來源標示的 context，不提供 authorization，也不能改變 Team 或 Goal state。每次 node attempt 都會啟動全新的 leader turn，因此 controller 本身不會跨 node 保留可重用的 request prefix。

### Review 與 HostVerify candidates

#### What the model sees

Review 與 HostVerify 可透過 controller 的 client-safe `list`/`create`/`accept`/`reject` wrapper 管理 bounded learning candidates；候選仍由 Dior Memory 以自己的 CAS revision 擁有。每個投影出的 candidate 都帶有 `category`（`user`、`project` 或 `skill-domain`），讓 reviewer 看出該候選將寫入哪個 memory 檔案。

#### Token effect

Candidate list/create/accept/reject 呼叫是 log-only Session mutation；它們本身不會為 model request 增加 token。

#### KV Cache effect

每次 Team 或 Goal mutation 前都會先寫入 durable owner intent；`reconcile` 只會恢復已精確提交的 mutation，遇到 owner state 不明時 fail closed。重啟不會重跑孤兒 attempt。

## 已知限制與延期工作

<a id="known-limitations-and-deferred-work"></a>

- Package 假設 deployment 會組合 Dior core、Team、node runner、memory、worktree manager、worktree verifier、Goal 與 Session services。缺少服務時會回傳 bounded business error，不會宣稱成功。
- Controller state 是 durable，但 live Team/Goal facts 會在 mutation 時重新讀取並 CAS-check；外部 stale update 必須使用新的 view 重試。
- Merge、repair 與 automatic node retry 刻意延後到未來明確 capability。
- 本 package 不會移除已建立的 worktree，因此長時間執行的 run 會為每個 mutating attempt 累積一個目錄。回收它們是 operator 透過 `ctx.diorWorktreeManager.cleanup` 進行的動作。
- Worktree 隔離現已涵蓋執行本身：controller 會把 mutating attempt 的 worktree 以 node run 的 `worktreePath` 傳出，node runner 則在該目錄啟動 leader 與每個 workflow child。此約束是 child process 的 working directory，而非 kernel 強制的邊界，因此取得 worktree 之外絕對路徑的 tool 仍可觸及該處；限制它的仍是 deployment 自身的 provider permissions。
- Budget 計量以 live service instance 為範圍：`maxWallClockMs` 與 `maxTotalTokens` 會在 plugin reload 時重新起算，因此它們限制的是單一 process 對某個 run 的視角，而非其完整的 durable 歷史。
- Browser Remote surface 由 `./remote` 產生；它排除 Host-only `AbortSignal`，並回傳已 sanitize 的 business-error envelope。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
