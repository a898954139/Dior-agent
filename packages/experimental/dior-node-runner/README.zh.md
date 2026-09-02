---
description: "私有 Dior-agent Host 能力，透過 bounded leader turn 執行一個已授權的 graph node。"
kind: "package-reference"
---

# Dior-agent node runner

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-dior-node-runner` 是私有的 experimental Host 能力，用來執行一個已由 Dior-agent coordinator 授權的 GraphSpec node。核心 coordinator 提供 exact live `Agent`、Team task id、node id 與 `DiorNodeKind`、objective、可選的 node instructions、不可變的 `DiorProviderProfileSnapshot`、input artifact references，以及明確 bounds。Runner 接受任何 node kind 出現在 graph 的任何位置，且可重複出現；這裡沒有固定的 phase 順序。

## 目录

- [使用本包](#use-this-package)
- [Model Experience](#model-experience)
- [已知限制與延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

服務掛載在 `ctx.diorNodeRunner`。`start` 會在接觸 Session 或 provider registry 前驗證所有欄位，追加 log-only `dior/node-run` start event，並要求 Session flush 成功。它透過 `ctx.subagents.start` 啟動一個 bounded leader，使用 node profile 的 model 與 reasoning effort。Leader 是一個以該 node 固定 provider/model/reasoning profile 執行的普通 agent：它自己完成工作，可透過自己 CLI 原生的機制（Claude Code 的 Agent tool、Codex 的 `multi_agent`）委派獨立的 sub-agent 並讀取其結果，然後直接回答。Harness 絕不為任何 node 產生或執行 workflow script；leader 自己的 final text 就是該 node 的結果。

Profile 指名的是 provider **kind**——`claude-code`、`codex` 或 `deepseek`——這是 contract 詞彙，而非 registry 名稱。`providerDispatch` config 是一組 `{ kind, duty, provider }` rule 清單，其中 duty 來自執行中 node kind 自身的 `NODE_CONTRACTS` duty。正是這個切分，讓同一個 kind 能以一組權限執行 read-only audit，並以另一組權限執行會寫入的 `execute`。已設定的 rules 一律 fail closed：沒有任何 rule 指名的組合，會在任何 provider start 之前拋出 `DIOR_PHASE_PROVIDER_UNMAPPED`，絕不退回使用 kind 名稱。同一組合出現兩條 rule 會在 load 時被拒絕，而不是依順序擇一。若完全未設定 rule——欄位省略，或空清單——則直接以 kind 名稱作為 provider 名稱，這正是 direct-construction 測試與「以 kind 詞彙註冊 provider 的 deployment」所依賴的行為。`NODE_CONTRACTS` 依 `DiorNodeKind` 提供 leader 的職責：只有 `execute` 這個 kind 的 contract 允許修改檔案，其餘 kind 一律 read-only。

Request 上可選的 `worktreePath` 會約束單一 attempt：leader 以該絕對目錄作為 `cwd` 啟動，因此它（以及任何它委派的 sub-agent）只在該 checkout 內工作。要隔離 mutating node 的 caller 會傳入該 attempt 的 worktree；省略此欄位則讓 leader 留在 root session 的 ambient workspace，這正是 read-only 的立場。該路徑必須是絕對路徑，因為它會成為 child process 的 working directory，相對路徑會被重新錨定到 harness 的啟動目錄。選定的 provider 必須具備 `cwd` capability，否則該 start 會被拒絕，而不是默默忽略此約束。

回傳的 holder-owned handle 提供 `result`、`cancel()`、`dispose()`；此服務不修改 Team task、不 retry，也不建立第二個 scheduler，leader 一律 dispose 到 quiescence。

Durable events 會保留 bounded node/kind/task/attempt identities、leader prompt 使用的 bounded exact objective/context text（因此不得放入 secrets）、provider profile snapshot、stop reason、artifact digest/size metadata，以及 result digest/size metadata。唯一的例外是 terminal event 上的 `leaderText`：leader 的 exact final answer text，原樣保留（受 run 自身的 `maxLeaderOutputBytes` 約束），只要 leader 完成就會存在。`view()` 嚴格 replay root-scoped event stream；可選的 `diorNodeRuns` Session projection 使用相同 transition/CAS 規則，並忽略 foreign 或 malformed events。

Node 的結果由 leader 自己的 final text 推導而來：`nodeValue()` 直接把 leader 的回答當作 `summary`，並從最後一個非空行讀取符合 `decision: pass | changes_requested | blocked` 的 `decision`（與 `dior-controller` 從 `@deepseek-ai/dsh-experimental-dior-contracts` 共用的規則相同）。對於 **verdict-kind** node（`audit`、`review`、`security_review`、`host_verify`），leader prompt 要求該結尾行陳述 leader 自己的 verdict——`blocked` 代表它完全無法判斷，而 rejection 是 `changes_requested`。verdict-kind node 若缺少或無法解析該 verdict 行，這是此 node 自身的 fault，而非對被審查工作的 verdict，因此會以 leader fault（`DIOR_PHASE_LEADER_FAILED`）失敗，交由 controller 重試，而不是解析出一個猜測的 decision。非 verdict-kind node 執行的是新工作而非審查，因此缺少 verdict 行就直接解析為 `pass`。

-----

<a id="model-experience"></a>
## Model Experience

### Leader turn

#### What the model sees

Leader 使用 node profile 的 provider、model 與 reasoning effort，以及 `start()` 組裝進 prompt 的 bounded objective/context text 與完整 node-kind contract，執行一次 model turn。它以純文字直接作答；從不被要求產生 script 或結構化輸出。verdict-kind node 另外要求 leader 的最後一行陳述其 verdict。

#### Token effect

Leader turn 消耗的 token 由選定 provider 與 Session 依已 dispatch 的 provider 名稱計算，包含 leader 透過自己 CLI 原生機制委派的任何 sub-agent。runner 不會另外新增 cache 或 token store。

#### KV Cache effect

runner 不管理 KV-cache 行為；leader turn 的 request-prefix 重用由 provider 與 Session authorities 負責。

## 已知限制與延期工作

<a id="known-limitations-and-deferred-work"></a>

- 核心 coordinator 必須在呼叫此服務前負責 Team task readiness、attempt policy 與 authorization；runner 刻意不修改 Team，也不自動 retry。
- Artifact refs 只有 metadata。獨立的 Host artifact verification 與 worktree policy 屬於其他 Dior capability。
- Session flush 失敗會回報 failed node result；呼叫端必須先檢查 durable stream，再進行明確 recovery。
- Sub-agent 委派完全是 leader CLI 自己的機制；runner 除了 leader 自己回報的 usage 與其 final text 之外，對此毫無可見性，`maxTotalAgents` 是一個保留的 bound，但不會對該委派強制執行。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
