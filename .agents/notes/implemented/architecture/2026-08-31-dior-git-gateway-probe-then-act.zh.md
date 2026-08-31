# Agent Note: Dior git gateway 的 commit、push 與開 pull request 各自 probe-then-act

Status: implemented

[English](2026-08-31-dior-git-gateway-probe-then-act.md) | 中文

## 问题

`dior-git-gateway` 只持有一個 operation，`verifyTests`。這次 run 對外可見的三個 Git mutation——auto-commit、task-branch push、以及 pull request——沒有 owner，而每一個都帶著這次 run 無法吸收的 failure mode。一次 commit 可能斷言一個沒人真的跑過的 check。崩潰後的一次 retry，可能把同一份工作 commit 兩次、把另一個 writer 的成果 push 覆蓋掉、或開出重複的 pull request，因為重播自己 log 的一次 restart，無法區分「我打算這麼做」與「這件事已經發生過」。而條件式的 `security_review` node 需要一個能觸發它的訊號，最明顯的錯誤答案——去問 node 它改了什麼——現成又便宜。

## 决策

**每一個對外可見的 mutation 都先 probe 再 act。** 每個 operation 先寫入一個帶著 `RecoveryIntent` 的 `dior/git` intent，接著詢問這個 mutation 是否已經發生，只有在答案是否的時候才真的 act：`commit` 在 branch 上搜尋帶有 `Dior-Run: <runId>/<attemptId>` 的 commit；`push` 讀取 remote ref 並與本地 `HEAD` 比較；`createPullRequest` 向 transport 詢問這個 branch 是否已有一個 open 的 request。真相的權威來自觀察，而非 log——AC-018 正是在那段「intent 已 flush、動作尚未完成」的窗口內殺掉 process，而這個窗口靠觀察來化解。

Commit probe **刻意**跑在 staging-allowlist check 之前。Commit 之後的一次崩潰，可能在工作樹裡留下後續、不相關的工作，而一個被復原的 commit 必須仍被辨識出來，而不是因為一個它從未 stage 過的 dirty path 而被拒絕。有一個測試釘住了這個順序。

**一則 commit message 只能點名產生過 receipt 的 check。** `GateEvidence` 把一個 gate 名稱與觀察到它的 `VerificationReceipt`配對，`Checks run:` 清單只由這些 receipt 渲染而成——印出來的結論是 `receipt.outcome.passed`，而不是呼叫端說了什麼。沒有任何參數接受 gate 文字，所以這個不可能性是結構性的，而非靠驗證擋下來的。若某個 gate 的 receipt 缺席、或不帶 boolean 結論，validation 會拒絕它。

**Staging 是一份 allowlist，任何非預期的 dirty path 都會讓 operation 失敗。** 只有 `expectedPaths` 會被 stage；工作樹裡其他任何 dirty 的東西都會產生 `unexpected-paths`，而不是被順手掃進 commit。一個悄悄帶著沒人要求的檔案的 commit，比沒有 commit 更糟。

**Security trigger 讀的是變更本身，永遠不是目標描述。** `securityTriggers` 是對變更過的 repository-relative path 以及 diff *新增*行的純函式。`SecurityTriggerInput` 恰好只有兩個欄位，strict-key check 會拒絕、而不是忽略一個試圖傳入 objective 文字的呼叫端，所以 node 無法用文字描述繞過 review。刪除的行不會被掃描：一次刪除是這次變更「不再做的事」，掃描它只會讓 review 因為它正要防範的那個「移除」而觸發。七組 FR-VER-2 pattern 是經過驗證的 `Config`，config 裡指名的某個 class 會整個取代其 default，而不是 merge，因此某次部署可以收窄一個 trigger，而不是只能放寬。Gateway 負責回報命中，啟動那個條件式 node 仍然是 controller 的事。

**`gitPath` 沒有 default，且可為 null。** 某次部署要跑哪一個 Git，不是這個 package 可以猜的事，猜錯只會在第一次 mutation 時才浮現。它在載入時是 nullable 而非 required，因為 `verifyTests` 完全不需要 Git；三個 Git operation 各自在自己的入口拒絕未設定的 path，那才是這個需求真正成立的最早時點。Pull-request client path 也是同樣道理，當呼叫端提供自己的 transport 時，它合理地保持未設定。

**Pull-request transport 是一個 seam。** `PullRequestTransport` 恰好只有 `find` 與 `open`。測試使用一個 double，部署可以替換成另一個 client，default 則以明確的 argv 呼叫那個確切的、絕對路徑配置好的 client。這個 seam 上、乃至整個 package 裡都不存在任何 merge operation，`verify-dior-no-merge` 正是維持這一點的東西——它也塑造了 push 的 argv，因為一個字面上寫死的 `'merge'` argv，或是 `push` 與 `--force` 相鄰出現，在構造上就是一次 gate violation。

**Gateway 負責回報；controller 負責轉換狀態。** 每個 operation 回傳一個帶 `ok` 與有界 `failures` 的 typed result，而不是丟出例外，因此 controller 可以把任何 Git failure 一律讀成 `blocked{reason:'git-failure'}`，不需要區分失敗的種類。這個 package 不持有任何 run state。

新增兩個 log-only event，`dior/git` 與 `dior/worktree`，各自只有一份宣告、明確的 payload type、描述性散文，且沒有 `@mode` tag。一次失敗的 mutation 會寫入一個 failure outcome，而不是留下一個讀者可能誤認為成功的裸 intent。

## 验证

`vitest run packages/experimental/dior-git-gateway --coverage`：11 個檔案共 294 個測試，statements、branches、functions、lines 都達成 per-file 100%（742/742、455/455、142/142、669/669），沒有任何可歸咎於這個 package 的 coverage violation。Commit、push 與 divergence 這些案例，在暫存的 repository 中對一個本地 bare remote 執行真正的 Git，因此 probe-then-act 是針對真實 repository state 證明的：帶同一個 trailer 的第二次 commit 嘗試不會建立任何東西，並回傳第一個 commit id；第二次 push 不會送出任何東西；被另一個 writer 移動過的 remote 會產生 `remote-diverged` 而不是覆蓋；allowlist 之外的一個 dirty path 會讓 commit 數量維持不變。Pull-request 建立同時對一個記錄用的 double 與一個真正的 fake client script 執行。一組 failure-injection 測試套件驅動每個 operation 經過一個呼叫端控制的 subprocess provider——拒絕 spawn、拒絕完成、缺失或不一致的 collector、一棵永不靜止的樹——沒有任何一種情況會產生 commit、ref 或 URL。

`tsc -b packages/experimental/dior-git-gateway/tsconfig.json`、`verify-dior-no-merge`、`verify-persistence-catalog`、`verify-cordis-catalog`、`verify-cordis-api` 與 `verify-export-jsdoc` 都以 0 結束。`verify-translation-pairing` 在 1091 對上以 0 結束。整個 repo 的 `vitest --coverage` 呼叫在 global threshold 上以 1 結束，那屬於其他 package 的責任；這個 package 沒有貢獻任何 `ERROR` 行。

## 考虑过的备选方案

**由 remote 檢查的盲目 retry 加上 idempotency key。** 已拒絕：只有 forge 能強制這件事，`git push` 沒有這種 key，而 commit 這個案例根本沒有任何 remote 仲裁者。Trailer 加上一次本地 probe，不需要工作樹之外任何東西的配合。

**在 remote 已 diverge 時使用 force-with-lease。** 直接拒絕。這在 AC-021 與 no-merge gate 下是被禁止的 pattern，而且不論如何都是錯誤答案：remote 停在另一個 commit 意味著另一個 writer 已經動作過，這次 run 的任務是回報這件事，而不是去贏過它。

**把 gate 名稱當成字串接受，再對照一份 receipt 清單驗證。** 已拒絕：那是一種有人可能忘記做到窮盡的檢查。把名稱與其 receipt 配成一個值，讓一個沒有 receipt 背書的 gate 根本無法被表示，而不只是被拒絕。

**把 config 裡的 pattern set 與 default 合併。** 已拒絕：一次需要更窄 trigger 的部署將因此只能往上加，永遠無法移除，default 就會變成一個沒人能調低的底線。

**在 transport JSON 上再加一層 byte cap。** 證明無法觸及後已移除——`runCommand` 已經對收集的 stream 設有上限，並會拒絕超出上限的 collector，因此這層內部 cap 是在守護一個上游早已強制過的邊界，屬於死碼。

## 后果

现在每次 Dior 运行的三项外部可见 Git 变更都有唯一的归属方，而这个归属方只负责报告、不负责裁决：每个操作返回 `ok` 与有界的 `failures`，controller 据此把任何 Git 失败一律映射为 `blocked{reason:'git-failure'}`，无需区分拒绝的类别。不存在任何一条代码路径，能让拉取请求失败的运行仍被判定为完成。

`config.gitPath` 没有默认值，因此挂载网关却未设置它的部署会在首次变更时得到 `git-executable-invalid`，而不是悄悄用上一个错误的 Git。这是有意为之，但也让 profile 的接线成为关键环节：`verifyTests` 在没有它的情况下照常工作，这意味着一处配置错误可能通过早期冒烟测试，直到提交时才暴露。

提交尾注 `Dior-Run: <runId>/<attemptId>` 现在是恢复契约的一部分，而非装饰。任何在任务分支上重写历史的操作——squash、amend、filter——都会丢掉该尾注，而探测不到它的下一次尝试会把同一份工作再提交一次。本包自身不重写历史，但引入这类步骤的消费方会破坏幂等性。

安全触发器只报告、从不行动，因此 `hits` 为空并不等于“判定无需评审”，它只是没有信号，如何处置仍由 controller 的条件式 `security_review` 节点决定。默认模式集是针对本仓库目录结构调校的起点；若某个部署的认证代码并不位于 `auth` 形态的路径下，就应当替换该类别，而不是指望默认值能找到它。

本包新增了 `@deepseek-ai/dsh-agent` 与 `@deepseek-ai/dsh-session` 作为 peer 与 dev 依赖，用于两个事件声明。两者在 typecheck 与测试中都通过 `tsconfig.base.json` 的 paths 解析，因此无需执行安装；但下一次依赖变更时，lockfile 中的 workspace-link 条目需要一并更新。
