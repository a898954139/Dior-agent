---
description: "私有 Dior-agent Host 能力，透過 bounded leader turn 與 workflow engine 執行一個已授權的 phase。"
kind: "package-reference"
---

# Dior-agent phase runner

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-dior-phase-runner` 是私有的 experimental Host 能力，用來執行一個已由 Dior-agent coordinator 授權的 phase。核心 coordinator 提供 exact live `Agent`、Team task id、phase、objective、不可變的 `DiorProviderProfileSnapshot`、input artifact references，以及明確 bounds。

## 目录

- [使用本包](#use-this-package)
- [Model Experience](#model-experience)
- [已知限制與延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

服務掛載在 `ctx.diorPhaseRunner`。`start` 會在接觸 Session 或 provider registry 前驗證所有欄位，追加 log-only `dior/phase-run` start event，並要求 Session flush 成功。它透過 `ctx.subagents.start(profile.providerName, ...)` 啟動一個 bounded leader，只轉送該次執行的 model 與 reasoning effort，然後將 leader 的 final text 解析為嚴格 JSON，且只能包含 `{ meta, script, args }`。Markdown fence、trailing prose、未知 workflow keys、cycle，以及超過 byte/item limit 的內容，都會在 `ctx.workflowEngine.start` 前拒絕。

Workflow 會收到相同 provider、parent Agent、cancellation signal，以及 `maxTotalAgents` bound。Leader 和 workflow handles 一律 dispose 到 quiescence。回傳的 holder-owned handle 提供 `result`、`cancel()`、`dispose()`；此服務不修改 Team task、不 retry，也不建立第二個 scheduler。

Durable events 會保留 bounded phase/task/attempt identities、leader prompt 使用的 bounded exact objective/context text（因此不得放入 secrets）、provider profile snapshot、stop reason、artifact digest/size metadata，以及 result digest/size metadata。Workflow script、arguments 與 result value 不會複製進 Session log。`view()` 嚴格 replay root-scoped event stream；可選的 `diorPhaseRuns` Session projection 使用相同 transition/CAS 規則，並忽略 foreign 或 malformed events。

-----

<a id="model-experience"></a>
## Model Experience

### Leader turn

#### What the model sees

Leader 使用選定 provider、model、reasoning effort，以及 `start()` 組裝進 prompt 的 bounded objective/context text，執行一次 model turn。它的 final text 必須解析為嚴格 JSON `{ meta, script, args }`；其他任何形式都會在 `ctx.workflowEngine.start` 前被拒絕。

#### Token effect

Leader 的一次 bounded turn 消耗的 token 由選定 provider 與 Session 依 `profile.providerName` 計算。runner 不會另外新增 cache 或 token store。

#### KV Cache effect

runner 不管理 KV-cache 行為；leader turn 的 request-prefix 重用由 provider 與 Session authorities 負責。

### Workflow child agents

#### What the model sees

由 `ctx.workflowEngine.start` 啟動的 provider-owned child agents 使用 workflow engine 的標準 `agent()` 語意，並受 requested `maxTotalAgents` cap 限制；每個 child 的 model-visible request 由 workflow engine 與其 provider 組裝。

#### Token effect

Workflow accounting 仍由既有 Session 和 LLM authorities 負責；phase runner 不新增獨立 token store。

#### KV Cache effect

runner 不為 workflow children 管理 KV-cache 行為。

## 已知限制與延期工作

<a id="known-limitations-and-deferred-work"></a>

- 核心 coordinator 必須在呼叫此服務前負責 Team task readiness、attempt policy 與 authorization；runner 刻意不修改 Team，也不自動 retry。
- Artifact refs 只有 metadata。獨立的 Host artifact verification 與 worktree policy 屬於其他 Dior capability。
- Session flush 失敗會回報 failed phase result；呼叫端必須先檢查 durable stream，再進行明確 recovery。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
