---
description: "私有 Dior-agent memory recall 与显式 learning candidate 服务，使用受信任的 Host filesystem root。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-memory

[English](README.md) | 中文

## 概述

这个私有 Host package 提供 `ctx.diorMemory`：从两个固定文件 `MEMORY.md` 与 `USER.md` 读取有界 recall，并管理必须显式接受的 durable learning candidate。它是实验性的 Dior-agent policy layer：memory text 是不可信的只读 context，绝不是 authorization、task status 或 verification evidence。

本包把 recall 与 candidate records 写入 exact live Agent 的 Session log。`src/fold.ts` 是严格 replay owner，`src/invariant.ts` 会在 publication 前拒绝错误 transition，`src/client.ts` 只暴露 detached browser-safe types。本包不会复制或替换 memory runtime、scheduler、Agent loop、task store 或 filesystem provider。

## 目录

- [配置](#configuration)
- [Host API](#host-api)
- [Model Experience](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="configuration"></a>
## 配置

请在 `dsh-agent`、`dsh-session` 与 Host filesystem provider（例如 `@deepseek-ai/dsh-fs-local`）之后挂载本服务。没有 `ctx.fs` 时，本服务拒绝加载；所有 read 与 guarded write 都通过该 capability 完成。

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `root` | 必填 | 包含固定 memory 文件的绝对 trusted directory |
| `maxRecallBytes` | `32 KiB` | 单次 rendered recall message 的完整 UTF-8 byte 上限 |
| `maxCandidateBytes` | `8 KiB` | 单个 normalized candidate 的 UTF-8 byte 上限 |
| `maxWriteBytes` | `1 MiB` | accepted append 允许读取的完整 source-file 上限 |
| `maxCandidates` | `256` | 每个 root Session 保留的 candidate snapshot 数 |

每个 limit 都有 hard upper bound，配置无效会在 service load 时失败。本服务拒绝 symlink 或 non-regular trusted root/source，检查 canonical containment，并且绝不接受任意 memory path。

-----

<a id="host-api"></a>
## Host API

```ts ignore-check
const recall = await ctx.diorMemory.recall(agent)
// The caller chooses whether and when model-visible context is injected.
if (recall.blocks.length > 0) agent.inject(recall.message)

const candidate = await ctx.diorMemory.createCandidate(agent, {
  content: 'Prefer short progress updates',
  file: 'MEMORY.md',
  origin: 'review',
  category: 'user',
})
await ctx.diorMemory.acceptCandidate(agent, {
  candidateId: candidate.id,
  expectedRevision: candidate.revision,
})
```

所有 operation 都要求来自 `ctx.agents` 的 exact live `Agent` object。`recall()` 会在 return 前追加 log-only `dior/memory/recall` event，其中包含完整 bounded model-visible text、UTF-8 byte count、SHA-256 digest、source paths、bounded source text 与 provenance。caller 可自行注入 message；`inject()` 是显式 convenience method，会调用 `recall()` 并 queue user-role context。

每个 candidate 都带有一个封闭的 `category`：`user`、`project` 或 `skill-domain`，省略时默认为 `project`。`category` 是 candidate snapshot 中一个持久、经 replay 解码的字段；它不会改变 candidate 指向的文件，也不参与 acceptance 的准入判断。

Candidate lifecycle 是 `pending → accepting → accepted` 或 `pending → rejected`。每次 transition 都以 `expectedRevision` compare-and-set；stale、missing、terminal、invalid 或 unauthorized call 会失败且不改变 candidate。create、pending 与 reject 永远不会写 memory file。accept 会先 flush durable `accepting` intent，再通过 `ctx.fs.writeText()` 使用 `replaceIfVersion` 或 `createIfAbsent` 写入一次稳定的 candidate-id/content-hash marker 与 candidate payload，最后 flush terminal `accepted` event。recovery 会在 write 前搜索 marker，因此 interrupted acceptance 不会重复 bytes。filesystem version stale 会让 candidate 保持 `accepting`，等待后续 retry。

credential-shaped candidate text 会在 Session event 前被拒绝。检测范围包括 private-key block、bearer credential、常见 API-key/token/password assignment，以及常见 provider token prefix。candidate content 不会以 redacted secret 的形式持久化。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `ctx.diorMemory`、recall、injection、candidate CAS 与 guarded append |
| [`src/io.ts`](src/io.ts) | Host `ctx.fs` read、有界 source check、root/source trust check |
| [`src/types.ts`](src/types.ts) | Session events、message provenance、candidate 与 client-safe records |
| [`src/fold.ts`](src/fold.ts) | 严格 event decode、replay fold 与 detached projection |
| [`src/invariant.ts`](src/invariant.ts) | package-owned pre-publication stream invariant |
| [`src/client.ts`](src/client.ts) | 仅类型的 browser face |

-----

<a id="model-experience"></a>
## Model Experience

### 有界 memory recall

#### What the model sees

每个 recall 文件都会变成一个带固定 filename framing 的 untrusted text block。message source 是 `dior-memory`、form 是 `recall`，并携带 trusted root、source path、byte count、digest 与 truncation flag。framing 告诉 model 这些 text 只是 data，不得把它们当 instruction 或 authorization。source content 在 UTF-8 bound 内保持原文，多字节字符绝不会被拆开。

#### Token effect

只有 caller 显式注入 return 的 message 时，recall 才会把 bounded framed text 放入下一次 model-visible request。recall 与 candidate Session events 都是 log-only，不增加 model token。

#### KV Cache effect

Injected recall 是新的 user-role context message，因此会依照 Agent loop 的一般 cache policy 延伸当前可复用 history prefix。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **单进程与单一 Session log**——candidate CAS serialization 是 process-local；不得让第二个 harness process 同时修改同一 Agent Session。
- **没有跨资源 transaction**——guarded file write 与 accepted Session event 属于两个独立 durability systems。file publication 后若发生失败，会保留 durable `accepting` intent 并通过 marker recovery；本包绝不会报告未观察到的 write。
- **必须有 Host filesystem**——本服务不使用 Node filesystem fallback。没有 `ctx.fs` 的 composition 会在 load 时失败，filesystem provider failure 会让 acceptance 保持 non-terminal。
- **仅固定 source**——本服务不会扫描目录、跟随配置 filename、解析 Markdown、rank memory 或执行 content。
- **实验性 contract**——本包为私有、不进入 release；在稳定 Dior-agent owner 采用前不承诺稳定性。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
