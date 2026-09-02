# Agent Note: Dior workflow 與 role 改為檔案形式，仿照 OMC 的 `agents/*.md`

Status: implemented

[English](2026-09-03-dior-file-based-workflows-and-roles.md) | 中文

## 問題

Dior-agent 六個 workflow definition，以及每個 node 的 kind/profile/title/instructions，原本都是 `dior-workflow-catalog/src/definitions.ts` 裡的 TypeScript 字面量。若某次部署想要不同的 phase 順序、換一種措辭的 instruction，或多一種 workflow 形狀，唯一的路徑就是改代碼並發一次 package release——這正是 OMC 早已為自己的 agent 名冊用 `agents/*.md` role 檔案加 `autopilot.workflows` config 補上的缺口，也是使用者要求在這裡以同樣方式補上的缺口：workflow 與逐 phase 的 role 是 DSH home 裡的檔案，像任何其他使用者資料一樣被編輯與撰寫，而六個內置 workflow 仍以同一種檔案形式隨包發布。

## 決策

兩種檔案取代了 TypeScript 字面量。`$DSH_HOME/dior/roles/<role>.md` 是帶 YAML frontmatter（`kind`、`profile`、`title`）的 Markdown，正文即該 node 的 `instructions`。`$DSH_HOME/dior/workflows/<workflow>.yml` 是 YAML，命名一個 `summary` 與一份 `nodes` 清單，每項含 `id`、一個 `role` 引用、`dependsOn`，以及可選的 `profile`/`title`/`mutating`/`conditional`（覆蓋該 role 自身的預設值）。兩種檔案也隨 `dior-workflow-catalog` 一併發布，位於 `workflows/*.yml` 與 `roles/*.md`——包自帶的 shipped root，解析方式與 `dior-agent-presets` 解析自己的 root 完全一致（`fileURLToPath(new URL('../workflows/', import.meta.url))`），在 tsx 下的 `src/` 與已建置的 `lib/` 中行為相同。

`src/files.ts`（`loadWorkflowFiles`）讀取兩份有序的 `FileRoot` 清單——workflow 用 `[home, shipped]`，role 用相同結構——並回傳按檔名 stem 首個命中的 map。**home 優先**，與 `agent-presets` 的 shipped 優先順序相反：一個人自己的 workflow 或 role 理應取代它所替換的內置版本，而不是被內置版本遮蔽。加載是同步的（`readdirSync`/`readFileSync`），因為 `LocalWorkflowCatalog` 的 constructor 只呼叫它一次，之後的每個方法——`list`、`definition`、`select`、`materialize`、`compose`——都與此變更之前完全一樣保持同步；Cordis 的 `Service` 構造過程沒有任何 async lifecycle hook 可以把註冊推遲到之後，而且涉及的檔案是本地磁碟上的小型純文字，從不是網路或被監看的路徑。這裡完全遵循了 `agent-presets` 自身的先例——`resolvedRoots` 在 constructor 裡一次性導出，對於一個沒有東西要 dispose 的純粹推導不套用 `ctx.effect` wrapper。

每個組裝出的 definition 在加載時都會經過一次 `parseGraphSpec`，因此任何 policy 違規——未 review 的 mutation、有歧義的 rejection 路由——會在構造階段就失敗，並指名出錯的檔案，而不是等到第一次選中它的 run 才失敗。其餘每種拒絕（無法讀取的檔案、無效的 YAML、未知或多餘的 key、任何檔案都未提供的 role 引用）同樣會拋出 `DiorWorkflowCatalogError` 並指名該檔案，透過 `displayPath()` 對 home 檔案顯示 `~/.dsh/...` / `$DSH_HOME/...` 標籤，對 shipped 檔案顯示絕對路徑。這與 `dsh-skill-filesystem` 的 warn-and-skip 刻意相反：一個被靜默丟棄的 Dior workflow，只會在 `--workflow <name>` 那裡表現為一句令人困惑的「unknown workflow」，卻指不出任何檔案作為起因。

`DiorWorkflowId` 從封閉的六成員字串 union 放寬為 `Branded<'DiorWorkflowId'>`（來自 `dsh-brand`，符合本 repo 對不透明跨邊界 id 的規則），因為一個 home 撰寫的 workflow 檔案可以使用檔名允許的任何 stem。`definitions.ts` 只保留仍屬共享 source 的部分——`WORKFLOW_IDS`（六個內置身份，按 selector 優先順序排列）、`PROFILE_IDS`、`CUSTOM_WORKFLOW_ID`，以及 `CATALOG_PROFILES`（檔案加載出的 definition 在加載時用來校驗的占位 profile）——並移除 `node()`、`verificationChain()`、`NodeSeed` 與每一個硬編碼的 node 字面量。`materializeWorkflow` 的簽章從 `(id, reason, profiles?)` 改為 `(definition, reason, profiles?)`，因為 id 到 definition 的查找現在依賴 catalog 實例持有的已加載 map，而不是模組內的靜態表；匯出的模組層級函式不再擁有那個查找，改由 `LocalWorkflowCatalog.materialize()` 完成（先 `this.definition(id)`，再 `materializeWorkflow(definition, ...)`）。

`command-dior-agent` 的 `/create-task` 新增了 `--workflow <name>`：設定時會跳過 `ctx.diorWorkflowCatalog.select(objective)`，改為先在 `ctx.diorWorkflowCatalog.list()` 中檢查該名字，再直接構造 selection（`{ id, reason: 'selected <id>: chosen explicitly by --workflow', ambiguous: false }`）；未知的名字會在調用任何 catalog 或 orchestration 之前，返回命令自身的有界拒絕，而不是讓一個拋出的 error 向外傳播。這是到達僅存在於 home 的 workflow 的唯一方式——objective selector（`selectWorkflow`）未變，仍然永遠只會返回六個內置 workflow 之一（AC-003 的範圍從未被放寬）。

## 考慮過的替代方案

**保留 TypeScript definition，加一層 config-tree overlay，而非從零設計檔案格式。** 已拒絕：使用者的明確指示是仿照 OMC 的 `agents/*.md` + `autopilot.workflows` 先例，那是一個人直接編輯的檔案，而不是編譯後資料上的一層 patch。

**讓檔案加載變成非同步，用一個 `ctx.effect` 在構造之後填入狀態。** 已拒絕：`WorkflowCatalog` 的方法在文件與測試中都被定義為同步且無副作用（AC-002、AC-003、AC-004），而每一個既有呼叫方——`command-dior-agent`、e2e workflow matrix——都以同步方式呼叫它們、不帶 await。非同步加載需要一個每個呼叫方都得檢查的 readiness gate，或者在「service 已註冊」與「service 可用」之間製造一場競態，而現有的任何 consumer 都不預期這兩者。在構造時做同步本地磁碟讀取完全避開了這個問題，與 `agent-presets` 自身在 constructor 時期的推導方式一致。

**讓 `DiorWorkflowId` 保持純 `string` 型別，不加 brand。** 已拒絕：本 repo 的慣例是不透明的跨邊界 id 都要加 brand（`DiorNodeId`、`DiorAttemptId` 已經如此），而 `DiorWorkflowId` 跨越的正是同樣的邊界——GraphSpec、durable run snapshot、command 介面。

## 後果

一次部署現在可以透過在 `$DSH_HOME/dior/` 下新增檔案來撰寫新的 Dior workflow，或覆蓋某個 node 的措辭——不需要改代碼，也不需要發 package release。六個內置 workflow 的形狀不變，文字也與它們作為 TypeScript 字面量時逐字節相同（由 `tests/fixtures/builtin-definitions.json` 證明——這是在撰寫任何檔案之前，從原本的 `DEFINITIONS` 擷取的黃金快照，檔案加載出的 map 仍必須與它完全一致）。僅存在於 home 的 workflow 只能透過 `--workflow <name>` 到達，而非 objective selector，`dior-workflow-catalog` 與 `command-dior-agent` 的英文與中文 README 都在 Known Limitations 中明確寫出這一點。

`packages/extensions/tool-cordis/src/api-catalog.ts`——由 `scripts/gen-cordis-api.ts` 產生，與 `scripts/gen-cordis-catalog.ts` 共用同一個 type-link-coverage projector——本次無法重新產生：兩個 generator 都會在一個既有、與本次變更無關的違規上失敗（`ctx.sessionController.registerContentEvent` 引用了未分類的 `SessionEventType`，已確認在未修改的 base commit 上同樣存在）。`docs/subsystems/dior.md` 的 `WorkflowCatalog` seam fence 不受本次變更影響（abstract class 的方法簽章未變；只有它們引用的 `DiorWorkflowId` 型別放寬了），但 `api-catalog.ts` 自己的 `DiorWorkflowId` 宣告那一行，在那個無關的 generator 失敗被修好、catalog 重新產生之前，仍會顯示封閉的六成員 union。
