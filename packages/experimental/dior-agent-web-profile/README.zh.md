---
description: "在原始碼 checkout 的 Web profile 中掛載私有 Dior-agent Kanban 與控制項。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-dior-agent-web-profile

[English](README.md) | 中文

## 概述

這個私有 Web layer 會掛載 Dior-agent 節點看板、相依關係 DAG 檢視、節點控制、calling trace、各節點設定，以及跨工作階段的任務看板。請把它放在基礎 Web bundle、Host Agent Teams profile 與 Host Dior-agent profile 之後。它不包含 scheduler 或持久化狀態；Client 只透過生成的 Remote boundary 呈現 controller、Goal、Team 與 Session 所擁有的事實。

## 目录

- [使用本包](#use-this-package)
- [模型體驗](#model-experience)
- [已知限制與延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 repository checkout 中依序組合實驗層：

```sh
pnpm dsh plugin --profile dior-agent add @deepseek-ai/dsh-web-app
pnpm dsh plugin --profile dior-agent add ./packages/experimental/agent-team-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/dior-agent-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/agent-team-web-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/dior-agent-web-profile
```

插入的 `ui-dior-agent` row 會掛載 `@deepseek-ai/dsh-experimental-client-ui-dior-agent`。插入的 `ui-dior-tasks` row 會掛載 `@deepseek-ai/dsh-experimental-client-ui-dior-tasks`，這是由側邊欄切換、列出所有工作階段中每一個 Dior-agent 執行的中央看板。

隨之而來的還有兩個 replacement。`workflow-worker-thread` 被重新啟用：Web base bundle 為了改用 preset 自有的複本而停用 host workflow engine，而 Dior node 執行需要那個 singleton。`dior-controller` 則被設定為 `autoContinue: true`，這正是本 layer 成為自動化界面的原因——從瀏覽器建立的 run 會走完整張 graph，然後自行 commit、push 並開出 pull request，不需要有人逐一啟動 node。Host layer 保持關閉，好讓無金鑰的 deterministic 測試套件能一次驅動一個 node。因此移除此 layer 會同時移除 Dior browser presentation 與自動執行。

-----

<a id="model-experience"></a>
## 模型體驗

### Client Kanban 與控制項（間接）

#### 模型看到什麼

這個靜態 Web bundle 不增加任何 model prompt、request 或 token 用量。它掛載 `@deepseek-ai/dsh-experimental-client-ui-dior-agent`，其面板與控制項只會呼叫 Host controller 產生的 Remote；也掛載 `@deepseek-ai/dsh-experimental-client-ui-dior-tasks`，其跨工作階段看板完全從既有 Session Controller 狀態派生；模型看到的 Dior-agent run 視圖完全由本 bundle 所依賴的 Host `dior-agent-profile` layer 組成。

#### Token 影響

無。Node execution 與其 token accounting 仍由 Host controller 與所選 native provider 負責。

#### KV Cache 影響

無；這個純 Client bundle 不組裝任何 model request，因此沒有需要保留或失效的 cache prefix。

## 已知限制與延期工作

<a id="known-limitations-and-deferred-work"></a>

- **僅限原始碼 checkout**——正式 release payload 不包含這個 experimental package。
- **有序組合**——掛載這個 Client row 前，Host controller 與 generated Remote 必須已存在。
- **Worker preview presets**——repository WebWorker preview 目前只會打包 CLI 宣告的 stable preset tree；在 packer 支援 profile-owned config tree 前，Dior presets 仍只屬於 source profile data。
- **Web surface**——未來的 native desktop shell 可以承載同一個 Client package；本 bundle 不會加入 Electron 或 Tauri。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

無。

</details>
