# Agent Note: 已註冊的内容事件清除工作阶段列表的 blank 位

Status: implemented

[English](2026-09-02-session-list-content-event-registration.md) | 中文

## 问题

在 hero（「Into the Unknown」画面）执行 `/create-task` 斜线命令会创建一个 Dior-agent 执行：它会向当前刚创建的工作阶段附加 `command/run`／`command/done` 与 `dior/run` 事件。其中没有一个是 `turn/start`，因此工作阶段列表摘要的 `blank` 位——其含义是「尚未运行任何轮次」而非「日志为空」，且刻意永远不会因独立日志内容（如斜线命令生命周期记录）而翻转（见 `packages/api/session-controller/tests/session-list-blank.host.spec.ts`）——仍然为真。`ConversationRoot` 以工作阶段离开 hero 为前提才渲染对话记录／看板，而这要求 `blank` 清除，于是执行已创建，画面却仍停留在 hero，除非发送一条会被浪费掉的对话消息，否则无路可入。

同一个事实也阻挡了另一条独立的产品规则：New Session 会复用一个 blank 的工作阶段（`packages/api/session-controller/src/client/sessions/service.ts`）。一个已有 Dior 执行、却从未出现 `turn/start` 的工作阶段会永远保持 `blank`，因此一旦某个工作阶段有了执行，New Session 就会不断重新打开同一个工作阶段，而不是开启新的——用户永远无法开始第二个任务。只改动客户端渲染内容的变通方案（见「曾考虑的替代方案」）只从一侧掩盖了问题，另一侧仍然是坏的。

## 决策

`ApiSessionList`（`packages/api/session-controller/src/list.ts`）新增 `registerContentEvent(type: SessionEventType): () => void`——一个 effect 式的註冊（registrations are effects），由一个 `Set<SessionEventType>` 实例欄位支撑，而非模組層級的可變狀態。`applySessionListMetadata` 现在把这个集合当作参数，其折叠逻辑变为 `blank = state.blank && event.type !== 'turn/start' && !contentEventTypes.has(event.type)`：**blank 现在的含义是「既没有对话轮次，也没有已註冊的内容事件」**。原本的独立事件不变量完全保留——`command/run`、`plan/mode`、`session/title` 以及其他所有未註冊的事件依然永不清除 `blank`；只有某个域明确註冊过的类型才会不同。`sessionListMetadata` 的 `stateVersion` 从 1 提升到 2，使每一笔既有的缓存冷摘要行都被判定为过时，进而经过 `hasStaleRows`／`refoldStaleCold` 重新折叠，而不是默默提供过期的 `blank` 值。`SessionController`（真正的 `ctx.sessionController` service）暴露同名方法，转发到其自身持有的 `ApiSessionList` 实例。

Dior Host profile（`packages/experimental/dior-agent`）透過 `ctx.inject(['sessionController'], scoped => scoped.effect(...))` 呼叫 `sessionController.registerContentEvent('dior/run')`——與建構函式旁邊、既有的 optional `ctx.sessionProjections` 註冊相同的宣告式、不受順序影響的 Cordis 模式。先前試過在建構時同步檢查 `ctx.get('sessionController')`，之後被撤銷：真實 profile 會在 Session Controller 掛載之前先掛載 `dior-agent`，因此 `ctx.get` 什麼都看不到，建構函式因而拋出錯誤，導致真實 demo 開機失敗。`ctx.inject` 會不論掛載順序都等待該服務出現，並在重啟後重新執行；至於完全沒有掛載 Session Controller 的部署是否算是設定錯誤，這是一個組合層級的問題，由真實 profile 開機測試（`packages/experimental/dior-agent/tests/real-session-controller.spec.ts`）判斷，而不是建構函式能分辨的「尚未掛載」情形。`@deepseek-ai/dsh-api-session-controller` 是一個 `peerDependencies` 項目（與 `dsh-session-projection` 既有的位置相同），而非烘焙進套件相依圖的硬性執行期相依。

註冊了 `dior/run` 之後，`blank` 会在 `/create-task` 成功的那一刻立即清除——不需要任何客户端参与。原本就以 `blank` 为依据的 hero（`ConversationRoot`）、chrome（`ConversationSessionHeader`）与视图区域（`ConversationSession`）三处判断，现在无需任何客户端改动就能正确显示对话内容。New Session 也能正确开启一个真正全新的工作阶段，因为先前那个有执行的工作阶段不再是 `blank`。`client-ui-dior-agent` 的挂载流程仅保留一项狹窄的客户端职责：在执行投影从 null 变为非 null 的边界（`installSelectViewBridge`）选取一次 Dior-agent 分頁，因为 `blank` 清除本身並不表示哪一個已註冊的 `conversation.view` 分頁應該作用中。

真实浏览器验证中又浮现了两个客户端缺口，均已修复，且都没有触碰上述 Host 侧的决策：

`ConversationRoot` 的 `hero` 公式在 `openState === 'open'` 时会强制显示 hero，而不管即时的列表摘要——空的客户端对话记录本身（`shellPhase === 'blank'`）就被当成证据，在该分支中完全忽略了 `summaryBlank`，因此 Host 侧的註冊永远无法在已开启的工作阶段上生效，除非重新整理。修复方式：`hero = sessionId === undefined || (shellPhase === 'blank' && summaryBlank !== false)`——摘要一旦明确表示「不是 blank」，就永远胜过空的客户端对话记录；`undefined`（尚未載入）与 `true` 则保持先前的行为。

另外，`SessionSummary.blank`（`summaryBlank` 读取的对象）与 `SessionSnapshot.blank`（`ConversationSession` 的 `session.blank`）对于已经开启的工作阶段，都对 `sessionListMetadata` 投影推送视而不见：`SessionManager.buildListSnapshot()` 只读取在工作阶段新增／列表重新整理那一刻設定一次的 `SessionSummary.blank`，从未读取即時的投影存储（不像 `title`，那裡早已有相同的通用鍵讀取）；而 `handleControlFrame` 的 `'projection'` 分支雖然更新了投影存储，卻從未轉發給常駐 `Session` 物件的 `handleBlank()`。已在 `SessionManager` 中修復：`buildListSnapshot()` 現在也會像既有讀取 `title` 一樣，從每個工作階段的投影存儲讀取 `sessionListMetadata`，並依「blank 只會降低」的規則（與檔案中其他每一處觸及 blank 的變更相同）與既有的摘要位結合；`handleControlFrame` 的 `'projection'` 分支則會將 `sessionListMetadata` 的推送直接轉發給 `session.handleBlank()`，與 `refreshList()` 拉取驅動的同步所呼叫的完全相同。兩者合在一起，代表一次即時推送無需重新整理即可更新 hero、chrome 與視圖區域三處判斷。

在 (a) 与 (b) 都能即时生效之后，浮现出第三个缺口：每当工作阶段已经开启且其分頁列表已即時渲染时，`client-ui-dior-agent` 的 `selectView('dior-agent')` 呼叫就会落在错误的分頁上（`Chat` 仍保持选取）——这正是 `IConversation.selectView` 自身文件註解与 `dior-agent-cross-session-tasks-board` Agent Note 当时记录並接受的那个「已知限制」：`ConversationController.selectView` 直接呼叫 `conversationStore.create(id)`，而 `EngineStoreHandle.create()` 自身的契约就明白写着这会产生一个全新、不去重的实例（「production 之所以安全，是因为框架会为每个 handle × scope key 缓存一个实例」——这里的「框架」指的是 `SlotRegistry`，而不是呼叫方）。已挂载的 `ConversationSessionHeader` 分頁列表，读取的是 `SlotRegistry` 针对同一 `(handle, sessionId)` 组合快取的另一个不同实例；两者永远不会收敛，除非该工作阶段重新开启、让 registry 的快取重建。`SlotRegistry`（`packages/client/ui-renderer/src/client/registry.ts`）新增了一个狹窄的公開方法 `resolveStoreInstance(handle, { key, ctx })`——包裹其既有私有方法 `resolveStore` 的一层薄封裝，正是已掛載 `store:` slot 已經讀取的那個相同快取。`ConversationController` 现在在其设定中接受 `slots: SlotRegistry`（由 `apply.ts` 传入），`selectView` 会解析该工作階段的 binding `ctx`，並呼叫 `resolveStoreInstance` 而非 `conversationStore.create(id)`，因此它写入的永远是即時分頁列表所讀取的同一個實例。

## 曾考虑的替代方案

**一个按工作阶段划分的客户端 `HeroContent` 登录表（`ctx.conversation.heroContent`），由 `ConversationRoot`、`ConversationSessionHeader`、`ConversationSession` 各自独立读取。** 先被建置出来，之后被否决並完全移除。它只改变了客户端针对*当前*工作阶段渲染的内容；工作阶段列表本身的 `blank` 位仍未被改动，因此 New Session——另一条完全独立、依据同一个位判断的路径——仍然会持续重用带有执行的工作阶段，而不是开启新的。两条独立的产品规则都读取同一个 Host 计算出的事实；却只有一个客户端手段能覆写客户端对该事实的观感，而 New Session 的工作阶段选择逻辑根本没有任何客户端手段可用。在源头修正这个事实，同时修好了两个呼叫端，也让客户端的变通方案得以完全删除。

**无条件放宽 `blank`，让每个域的 `command/run`（或任何独立事件）都能清除它。** 不采用：这正是 `session-list-blank.host.spec.ts` 锁定的不变量，也覆盖 `/plan` 等其它独立命令——只运行 `/plan` 的全新工作阶段必须保持列表隐藏、可复用。无条件放宽会让所有此类工作阶段现形，而不只是 Dior 的。註冊机制则为每个未註冊的事件类型保持与之前完全相同的严格不变量；只有某个域明确選擇加入的特定事件类型才会有不同行为，且僅限该类型。

**复用 `SessionPendingInteractionMap`／`useSessionPendingInteraction`。** 不采用（不受此次决策反转影响）：该登录表的契约是「用户必须操作才能解除阻塞」，且已用于驱动 composer 链式接管；若用来仅仅离开 hero，会混淆两个不同概念，且可能让无关的批准／提问交互错误地触发离开 hero。

**把实例快取搬进 `dsh-client-store` 引擎层的 `defineStore`／`EngineStoreHandle.create()`，让每个呼叫方（不只是 `SlotRegistry`）都能依 scope key 透明去重。** 不采用：该引擎依设计与框架无关、且每次呼叫都不带状态，被数个互不相干的套件（`ui-chat`、`ui-layout`、`ui-theme`、`locale`）共用，这些套件自身的测试都依赖既有文件記載的「multi-create freedom」（`create()` 刻意不去重、也不拋出）来做测试隔离。在那裡加入快取还需要目前只有 `SlotRegistry.clearStoreScope`／`bindStoreScope` 拥有的釋放感知能力，等於为了一个只发生在单一呼叫方的缺陷，在更低的层级重复一份生命周期机制。

**让 `ui-conversation` 自己的 `apply.ts` 维护自己的每工作階段实例快取 Map，在把 `conversationStore` handle 交给 `slots.register(...)` 与 `ConversationController` 之前先包一层。** 不采用：`SlotRegistry.clearStoreScope`（工作階段范围释放）只会清除它自己内部的 `record.instances` map；一个对该释放事件毫无可见度的外部快取，若不是永远洩漏每個工作階段一個實例，就得重複一份 `ui-session` 的 `bindStoreScope` 早已擁有的釋放接線——把这次修复要移除的「兩個快取必須保持同步」问题，原封不動地搬到上面一層。

## 后果

任何独立日志内容本身就是重点（而非命令生命周期簿记）的域，现在都能在 hero 与 New Session 两者共同读取的那一个 Host 侧来源，通过一个狹窄、有先例可循的席位（`registerContentEvent`）清除 `blank`，而不必依赖一个只能覆盖 hero 那一半问题的客户端变通方案，且該次即時推送確實能在無需重新整理的情況下觸及已開啟的工作階段。测试：`packages/api/session-controller/tests/session-list-blank.host.spec.ts` 覆盖了已註冊内容事件在无轮次的情况下清除 `blank`、disposer 恢复基准行为，以及未註冊事件与已註冊事件並存时仍需具体是已註冊的那个类型才会生效；`packages/api/session-controller/tests/manager.client.spec.ts` 覆蓋了一次即時的 `sessionListMetadata` 投影推送在無需 `refreshList()` 的情況下清除列表行的 `blank`、該推送永遠不會重新使已經清除的行變回 blank（blank 只會降低），以及同一次推送會轉發進常駐 `Session` 物件快照的 `blank` 位；`packages/client/ui-conversation/tests/skeleton.client.spec.tsx` 覆蓋了 `ConversationRoot` 在 `openState === 'open'` 且對話記錄為空時，因即時摘要推送而離開 hero，以及未知（`undefined`）摘要時保持先前的 hero 行為；`packages/experimental/dior-agent/tests/real-session-controller.spec.ts` 啟動真實的 `SessionController`，並與真實的 `DiorOrchestrationService` 一起組合（刻意在 Session Controller 之前掛載 `dior-agent`，重現真實載入順序），斷言 `start()` 之後、從未附加過 `turn/start` 的情況下，工作階段列表摘要的 `blank === false`——這是建構時檢查給不出的真實組合證明；同套件既有的專注型單元／Loader 組合測試套件則使用最小化的 `sessionController` 替身，因為它們演練的是 Team／Goal／Subagent 整合或 Loader／設定解析，而非 Session Controller 本身；`client-ui-dior-agent/tests/select-view-bridge.client.spec.ts`（由被移除的 `hero-content-bridge` 测试重命名而来）覆盖了仅负责分頁选取的桥接，包括「New session」的可重入性复现及其 `queueMicrotask`／合并／`disposed` 保护措施——这部分修正依然必要，且与此次决策无关：无论桥接如何使用其结果，`binding()`／`scope()` 仍然会因为在 `sessions.list` 自身通知内被读取，而以副作用方式即时具体化一个 Cordis scope。`packages/client/ui-conversation/tests/apply-inject.client.spec.tsx` 透過真實的 `apply()`／`SlotRegistry` 組合覆蓋了 `resolveStoreInstance`：一次 null→執行的邊界，在一個已掛載、真實透過 registry 解析的 `ConversationSessionHeader`（已渲染分頁的 `aria-selected`）上選取分頁，且無需重新整理；`selectView` 在分頁列表尚未掛載前就被呼叫，等到掛載後依然能觀察到（分頁列表在首次渲染時就讀取已儲存的選取值）。`IConversation.selectView` 的「已知限制」文件註解，以及 `client-ui-dior-tasks` 與 `ui-conversation` README 中對應的條目，均已移除——`selectView` 現在永遠能觸及已掛載的分頁；`dior-agent-cross-session-tasks-board` Agent Note 記錄了它當初拒絕的替代方案如今已被取代，並交叉連結到本篇。
