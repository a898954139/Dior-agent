---
description: "私有 Dior-agent control plane，协调 core run、Goal、Agent Teams task DAG、phase runner、bounded memory recall 与 worktree verifier。"
kind: "package-reference"
---

# Dior-agent controller

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-dior-controller` 是 Dior-agent 的私有 experimental control plane。它是唯一负责协调既有 Dior core run、Goal、Agent Teams task DAG、phase runner、bounded memory recall，以及 read-only worktree verifier 的 consumer。

## 目录

- [使用本包](#use-this-package)
- [Model Experience](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

服务掛載於 `ctx.diorController`。每個 mutation 都要求 exact live Agent 與 durable root Session compare-and-set revision。Controller 不建立 worktree、不 merge、不修改 core task graph，也不會 implicit retry。

控制介面包括 `view`、`updatePhaseProfile`、`configureVerification`、`startPhase`、`retryPhase`、`approvePhase`、`requestChanges`、`blockPhase`、`cancelPhase` 與 CAS-based `reconcile`。只有 core run ready，且 exact Team task 仍為 current、pending、ready 時才能啟動 phase。啟動會 claim task、取得 bounded 且具 source attribution 的 memory recall，將該 untrusted text 放入 phase objective，再交給 `ctx.diorPhaseRunner` 執行一次 bounded attempt。

只有嚴格的 `{ decision: 'pass' | 'changes_requested' | 'blocked', summary: string }` result 可以推進 phase；有效且非空的 summary 會截斷到 configured retention bound。完成的 phase 會保留 bounded result digest/size，下一個 phase 會收到 predecessor summary、trace IDs 與 artifact refs 的 durable handoff。manual/required profile 會停在 `awaiting_approval`；明確 approve 後才以 CAS 完成當前 Team task。Changes request 會把 bounded feedback 存在 upstream producer，並注入 corrected phase objective。Review 會 reopen `execute → review`；HostVerify 則會 reopen 完整的 `execute → review → host_verify` path，避免跳過過期的 review evidence。cancel 或 block 會 release 當前 task 並 drain holder。`host_verify` 透過 `ctx.diorWorktreeVerifier` 檢查明確設定的 workspace、worktree、repository identity、head/branch 與 artifact manifest，並保留 worktree/artifact/host 三組獨立 evidence。只有五個 Team task 全部完成且 HostVerify passed 才會 complete Goal。

-----

<a id="model-experience"></a>
## Model Experience

### Phase attempt objective

#### What the model sees

Phase attempt 會收到一個 bounded objective；若有設定，會加入明確標示的 untrusted memory context。`providerName`、`model`、`reasoningEffort` 會原樣從目前 phase profile snapshot 複製並轉送給 `ctx.diorPhaseRunner`。

#### Token effect

Controller 不擁有 model loop、token meter、KV cache、workflow scheduler 或 child-agent store；phase execution、child accounting 仍由 phase runner、Workflow Engine、Subagent、LLM 與 Session authorities 負責。

#### KV Cache effect

Memory recall 只是具來源標示的 context，不提供 authorization，也不能改變 Team 或 Goal state。每次 phase attempt 都會啟動全新的 leader turn，因此 controller 本身不會跨 phase 保留可重用的 request prefix。

### Review 與 HostVerify candidates

#### What the model sees

Review 與 HostVerify 可透過 controller 的 client-safe `list`/`create`/`accept`/`reject` wrapper 管理 bounded learning candidates；候選仍由 Dior Memory 以自己的 CAS revision 擁有。

#### Token effect

Candidate list/create/accept/reject 呼叫是 log-only Session mutation；它們本身不會為 model request 增加 token。

#### KV Cache effect

每次 Team 或 Goal mutation 前都會先寫入 durable owner intent；`reconcile` 只會恢復已精確提交的 mutation，遇到 owner state 不明時 fail closed。重啟不會重跑孤兒 attempt。

## 已知限制與延期工作

<a id="known-limitations-and-deferred-work"></a>

- Package 假設 deployment 會組合 Dior core、Team、phase runner、memory、worktree verifier、Goal 與 Session services。缺少服務時會回傳 bounded business error，不會宣稱成功。
- Controller state 是 durable，但 live Team/Goal facts 會在 mutation 時重新讀取並 CAS-check；外部 stale update 必須使用新的 view 重試。
- Automatic worktree creation、merge、repair 與 automatic phase retry 刻意延後到未來明確 capability。
- Browser Remote surface 由 `./remote` 產生；它排除 Host-only `AbortSignal`，並回傳已 sanitize 的 business-error envelope。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
