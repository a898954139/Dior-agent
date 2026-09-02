---
description: "私有 Dior-agent Host 能力，透過 bounded leader turn 與 workflow engine 執行一個已授權的 graph node。"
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

服務掛載在 `ctx.diorNodeRunner`。`start` 會在接觸 Session 或 provider registry 前驗證所有欄位，追加 log-only `dior/node-run` start event，並要求 Session flush 成功。它透過 `ctx.subagents.start` 啟動一個 bounded leader，使用 node profile 的 model 與 reasoning effort 產生 workflow。

Profile 指名的是 provider **kind**——`claude-code`、`codex` 或 `deepseek`——這是 contract 詞彙，而非 registry 名稱。`providerDispatch` config 是一組 `{ kind, duty, provider }` rule 清單，其中 duty 來自執行中 node kind 自身的 `NODE_CONTRACTS` duty。正是這個切分，讓同一個 kind 能以一組權限執行 read-only audit，並以另一組權限執行會寫入的 `execute`。已設定的 rules 一律 fail closed：沒有任何 rule 指名的組合，會在任何 provider start 之前拋出 `DIOR_PHASE_PROVIDER_UNMAPPED`，絕不退回使用 kind 名稱。同一組合出現兩條 rule 會在 load 時被拒絕，而不是依順序擇一。若完全未設定 rule——欄位省略，或空清單——則直接以 kind 名稱作為 provider 名稱，這正是 direct-construction 測試與「以 kind 詞彙註冊 provider 的 deployment」所依賴的行為。`NODE_CONTRACTS` 依 `DiorNodeKind` 提供 leader 的職責：只有 `execute` 這個 kind 的 contract 允許修改檔案，其餘 kind 一律 read-only。Leader 的 final text 必須只包含 `{ meta, script, args }`；允許單一 `json` fence，但 surrounding prose、未知 workflow keys、cycle，以及超過 byte/item limit 的內容，都會在 `ctx.workflowEngine.start` 前拒絕。

每個 child 都繼承 node 的單一 route，並由兩處共同enforce。產生的 script 若在 source text 寫出 `provider`、`model` 或 `reasoningEffort`，會在 parse 階段以 `DIOR_PHASE_ROUTE_OVERRIDE` 拒絕，且不會啟動任何 workflow。該檢查讀的是 source text，因此看不見 script 在 runtime 組出的 key；runner 於是讓每個 workflow 都以 `childRouteLocked` 啟動，engine 會拒絕出現在已 resolve 的 `agent()` options object 中的 route option——不論是 computed key、unicode escape 或 spread——並讓該次呼叫與整個 run 失敗。兩條路徑都絕不 silent strip。Script 仍可啟動多個 children 並綜合其輸出。

Request 上可選的 `worktreePath` 會約束單一 attempt：leader 以該絕對目錄作為 `cwd` 啟動，workflow 則以 `subagentCwd` 繼承它，因此每個 child 也在該處啟動。要隔離 mutating node 的 caller 會傳入該 attempt 的 worktree；省略此欄位則讓 children 留在 root session 的 ambient workspace，這正是 read-only 的立場。該路徑必須是絕對路徑，因為它會成為 child process 的 working directory，相對路徑會被重新錨定到 harness 的啟動目錄。選定的 provider 必須具備 `cwd` capability，否則該 start 會被拒絕，而不是默默忽略此約束。

Workflow 會收到同一個已解析的 provider、作為 child default 的 node-selected model 與 reasoning effort、parent Agent、cancellation signal，以及 `maxTotalAgents` bound。產生的 workflow 與每個 child 都受該 node 的 kind contract 與可選 instructions 限制，且 workflow 只回傳 decision 與 concise bounded summary。Leader 和 workflow handles 一律 dispose 到 quiescence。回傳的 holder-owned handle 提供 `result`、`cancel()`、`dispose()`；此服務不修改 Team task、不 retry，也不建立第二個 scheduler。

Durable events 會保留 bounded node/kind/task/attempt identities、leader prompt 使用的 bounded exact objective/context text（因此不得放入 secrets）、provider profile snapshot、stop reason、artifact digest/size metadata，以及 result digest/size metadata。Workflow arguments 與 result value 不會複製進 Session log。唯一的例外是 terminal event 上的 `leaderOutput`：leader 已解析的 `{ meta, script, args }` workflow request——也就是實際執行的 workflow——會原樣保留（受 run 自身的 script/args byte limit 約束），並附上一組 digest/size；只要 leader 的輸出成功解析就會存在，若 leader 失敗到連可解析的輸出都沒有，則此欄位不存在。`view()` 嚴格 replay root-scoped event stream；可選的 `diorNodeRuns` Session projection 使用相同 transition/CAS 規則，並忽略 foreign 或 malformed events。

Leader 的 contract 要求**verdict-kind** node（`audit`、`review`、`security_review`、`host_verify`）的每個 child 都必須在回覆結尾附上恰好一行 `decision: pass | changes_requested | blocked`，陳述該 child 自己的 verdict，且產生的 workflow 必須原樣回傳該 verdict，並以 child 的完整回覆文字作為 `summary`——除了 1800 字元的濃縮之外不做任何改動，絕不是 workflow 自己描述 child 說了什麼的一句話——絕不把 `changes_requested` 降級為 `blocked`，也絕不在 child 未這麼說、回傳 null，或整個 review 根本無法執行以外的情況下回傳 `blocked`。當 child 的回覆完全沒有 `decision:` 行、或該行無法解析時，prompt 會指示 script `throw`，而不是自行發明任何 verdict——曾經觀察到某個 script 在找不到匹配時自行發明 `blocked`、丟棄了 child 的整份審查，這正是此指示與 `dior-controller` 對應驗證規則要排除的 fault。`leaderOutput` 正是為此整份 contract 保留的 durable evidence：既然 workflow 只是可能誤映射或丟棄 child 所陳述 verdict 的中間層，`dior-controller` 的 `resolveDecision` 會獨立先檢查 summary 的最後一個非空行是否陳述了 verdict，只有在最後一行沒有陳述時才回退到第一行，在陳述的 verdict 與不一致的 `result.decision` 衝突時信任它，並在 verdict-kind node 的 summary 完全沒有陳述任何 verdict 時，直接拒絕其 `blocked`。

-----

<a id="model-experience"></a>
## Model Experience

### Leader turn

#### What the model sees

Leader 使用 node profile 的 provider、model 與 reasoning effort，以及 `start()` 組裝進 prompt 的 bounded objective/context text 與完整 node-kind 及 workflow contract，執行一次 model turn。Final text 必須是 raw strict JSON `{ meta, script, args }`，或只包住該 object 的單一 `json` fence；prose 會在 `ctx.workflowEngine.start` 前被拒絕。

#### Token effect

Leader 的一次 bounded turn 消耗的 token 由選定 provider 與 Session 依已 dispatch 的 provider 名稱計算。runner 不會另外新增 cache 或 token store。

#### KV Cache effect

runner 不管理 KV-cache 行為；leader turn 的 request-prefix 重用由 provider 與 Session authorities 負責。

### Workflow child agents

#### What the model sees

由 `ctx.workflowEngine.start` 啟動的 provider-owned child agents 使用 workflow engine 的標準 `agent()` 語意、node-selected provider/model/reasoning defaults，並受 requested `maxTotalAgents` cap 限制。Prompt 會把它們限制在該 node 的 kind contract，並要求最多 1800 characters 的自足 summary 作為該 node 對下游的完整 deliverable；此上限遠低於 controller 的 4096-character summary retention default，確保合規 deliverable 不會被截斷。

#### Token effect

Workflow accounting 仍由既有 Session 和 LLM authorities 負責；node runner 不新增獨立 token store。

#### KV Cache effect

runner 不為 workflow children 管理 KV-cache 行為。

## 已知限制與延期工作

<a id="known-limitations-and-deferred-work"></a>

- 核心 coordinator 必須在呼叫此服務前負責 Team task readiness、attempt policy 與 authorization；runner 刻意不修改 Team，也不自動 retry。
- Artifact refs 只有 metadata。獨立的 Host artifact verification 與 worktree policy 屬於其他 Dior capability。
- Session flush 失敗會回報 failed node result；呼叫端必須先檢查 durable stream，再進行明確 recovery。
- 對 script source text 做的 `DIOR_PHASE_ROUTE_OVERRIDE` 檢查是 fast path，而非 route 的保證：它會拒絕把 `provider`、`model` 或 `reasoningEffort` 寫成 object key 的 script，即使那實際上不會改變 child 的 route，而且它看不見 runtime 才組出的 key。真正的保證是 `childRouteLocked` workflow start request：engine 會拒絕已 resolve 的 `agent()` options object 中的 route option，不論該 key 是怎麼寫出來的。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
