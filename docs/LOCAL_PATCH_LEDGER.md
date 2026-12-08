# VCPChat 客户端核心定制账本（LOCAL_PATCH_LEDGER）

> 维护仓库：`D:\VCP\VCPChat`（个人分支 `personal/main` → `origin`，官方上游 `upstream/main`）  
> 建立日期：2026-12-07｜对应上游基线：`df8065f0`（2026-12-05）  
> 用途：明确区分「必须守住的客户端核心定制 C1–C8 / 自动生成件免手解规则 / 存量测试基线 / 已退役项」，作为后续隔离 Worktree 合并上游与回归验收的唯一事实依据。

---

## 一、同步节奏与 Git 防呆硬规矩

1. **节奏控制（双周窗口 + 72 小时冷静期）**
   - 停止逐日追 `upstream/main` 施工态（官方 `VCPChat` 活跃期月均 600+ 提交，盘中常含重构占位/半成品）。
   - 仅在双周窗口或明确刚需时同步；若 6 大核心心脏文件（`modules/messageRenderer.js`、`modules/chatManager.js`、`renderer.js`、`modules/ipc/chatHandlers.js`、`main.js`、`modules/renderer/streamManager.js`）近 72 小时内仍在密集重构，推迟合并。
   - 同步前先跑 1 分钟只读体检：核对「刚需增量 / 撞击心脏文件数 / 上游是否处于施工半成品」。
2. **严禁直连主工作区或向 `upstream` 推送**
   - 严禁向 `upstream`（`lioensky`）执行 `git push`；仅允许推送个人远端 `origin`（`shenbojun1223`）。
   - 所有上游合并、减法与行尾治理必须在隔离 Worktree 完成并跑通定向回归后，再 `--ff-only` 快进合回 `personal/main`；**绝不拿正在干活的主客户端直接当试验田**。
   - 在隔离 Worktree 挂载 `node_modules` junction 后，**拆除 Worktree 前必须先用 `[System.IO.Directory]::Delete($link, $false)` 非递归摘除所有 junction**，严禁直接递归删除目录以免误伤主库 `node_modules`。
3. **仓库级 Git 防呆配置（本仓 `.git/config`，已落盘）**
   - `core.autocrlf=false`（防止 Windows checkin 把上游原生 CRLF 大文件整体改写为 LF 制造数万行假 diff）
   - `rerere.enabled=true`、`rerere.autoupdate=false`（记住已解冲突，避免同类冲突重复肉搏）
   - `merge.conflictStyle=zdiff3`（显示三方共同祖先 `|||||||`，杜绝误删本地逻辑）
   - `merge.renormalize=true`；合并上游默认附加 `-X ignore-space-at-eol`。
4. **永不手解 / 本地优先边界**
   - **永不入库（本地运行态与凭据）**：`AppData/`（`settings.json`、`databases/`、`UserData/` 等）、`VCPDistributedServer/Plugin/TopicSponsor/config.env`（已在 `.git/info/exclude` 排除）、`.evidence/`。
   - **个人视觉主题偏好**：`styles/themes.css` 含本地壁纸与配色覆写，合上游时留意是否要吸收官方新 CSS 变量再保留壁纸路径。
   - **依赖锁与自动生成契约 JSON（一律禁止手解）**：
     - `package-lock.json`：冲突时先取官方版（`--theirs`）再按需重算；
     - `docs/contracts/generated/chat-event-graph.json`：由 `npm run build:chat-event-graph` 单独生成；
     - `docs/chat-kernel-consumer-report.json`：由消费者扫描脚本单独生成。

---

## 二、核心保留定制清单（C1–C8，合并上游时必须保住）

### C1. `ProjectForge` 本地工程施工、Rust 索引器与跨端 Catalog/Hub 同步
- **核心能力**：
  - 本地 `ProjectForge` 服务（AST 符号读取/编辑、捕获窗口 `BeginCapture/FinishCapture`、旧版省略编辑二次确认、独占 Rust 存储迁移与租约交接、Hub 修订回流恢复）
  - Electron 主进程宿主启动/优雅退出编排与工作区授权前置等待
  - 统一目录面板 UI（Catalog、Subagent 审阅视图、Todo 操作）与 stdio MCP Bridge
- **涉及官方热点文件**：
  - `main.js`（Forge 宿主启停与 `performQuitCleanup` 失败透传）
  - `modules/ipc/projectForgeHandlers.js`、`modules/ipc/workspaceHandlers.js`、`preloads/api/projectForge.js`
  - `ProjectForgemodules/{projectforge.js,projectforge.html}`
  - `VCPDistributedServer/Plugin/ProjectForge/*`（核心为 `ProjectForgeService.js`、`serviceClient.js`、`plugin-manifest.json`、`mcpbridge/*`）
  - `rust_projectforge_indexer/src/*`
- **本地新增支撑文件**：
  - `ProjectForgemodules/{projectforge-catalog-ui.js,projectforge-catalog-ui.css,projectforge-todos.js}`
  - `VCPDistributedServer/Plugin/ProjectForge/*`（49 份扩展模块）及 `tests/project-forge-*.test.*`
- **回归验收命令（实测 113/113 PASS）**：
  ```powershell
  node --test tests/project-forge-service.test.js tests/project-forge-host-wiring.test.js tests/project-forge-cleanup-order.test.cjs tests/project-forge-legacy-elision-confirmation.test.cjs tests/project-forge-native-capture-handoff.test.cjs tests/project-forge-native-host-cleanup-errors.test.cjs tests/project-forge-native-handoff.test.cjs tests/project-forge-autoresume.test.js tests/workspace-startup-ready.test.js
  ```

---

### C2. 多端同步（`DesktopSync` + `LoomApps` 墓碑同步 + `VCPMobileSync` + 实时引用快照）
- **核心能力**：
  - 桌面端与 `VCPChatSyncHub` 双向同步服务（`DesktopSyncService` + `rendererBridge`），支持跨 PC 同步 Agent/Group/Topic/Message/LoomApps 与删除墓碑（防删后复活与自锁循环）
  - 实时引用附件内容寻址 SHA-256 快照（本机仍读 `sourcePath` 保持实时，同步对端凭 hash 拉取；零拷贝边界保持 `hash: null`）
  - `VCPMobileSync` 群聊内容形态统一与同步投影对齐
  - 原子 JSON 落盘保护（`atomicJsonFile.js`）
- **涉及官方热点文件**：
  - `main.js`、`renderer.js`、`modules/event-listeners.js`
  - `modules/fileManager.js`、`modules/loom/VCPLoomManager.js`
  - `modules/ipc/{chatHandlers.js,agentHandlers.js,groupChatHandlers.js}`
  - `modules/settings/schema/server-connection.js`
  - `VCPDistributedServer/Plugin/VCPMobileSync/sync/{canonical.js,projection.js,message.js,central.js}`
- **本地新增支撑文件**：
  - `modules/services/desktopSync/{index,rendererBridge,ownerTombstones,topicTombstones,messageTombstones,loomTombstones}.js`
  - `modules/services/atomicJsonFile.js`、`preloads/api/desktopSync.js`
- **回归验收命令（实测 81/81 PASS）**：
  ```powershell
  node --test tests/desktop-sync-preload.test.js tests/desktop-sync-protocol.test.js tests/desktop-sync-renderer-bridge.test.js tests/ipc-history-sync-merge.test.cjs tests/workspace-live-reference.test.js tests/atomic-json-file.test.js tests/loom-manager-runtime.test.js tests/mobile-sync-canonical.test.js tests/mobile-sync-central-adapter.test.js
  ```

---

### C3. 渲染器大消息分级安全折叠与托管原生工具卡（Native Tool Cards）
- **核心能力**：
  - 超大消息多级安全折叠与有界分页（`largeMessageGuard.js` + `lazyToolRenderBudget.js`），防止超长工具输出卡死渲染进程
  - 托管原生 FC 工具事件（`vcp_native_tool` / `nativeToolEvents`）与 Markdown 正文通道严格隔离，独立渲染工具卡并随消息持久化
  - 工具卡片首帧即应用折叠呈现，修复工具交互跳滚与删除消息墓碑传递
- **涉及官方热点文件**：
  - `modules/messageRenderer.js`（头号高频撞击点，合并时必须逐 hunk 对照此节）
  - `styles/messageRenderer.css`
  - `modules/renderer/{streamManager.js,mainChatStreamConsumer.js,mainChatSurfaceAdapter.js,messageContextMenu.js,sidePaneWiring.js,nonStreamingEventConsumer.js,streamSpeech.js,toolDataHtml.js}`
- **本地新增支撑文件**：
  - `modules/renderer/{largeMessageGuard.js,lazyToolRenderBudget.js,nativeToolCards.js}`
  - `modules/chat/nativeToolEvents.js`
- **回归验收命令**：
  ```powershell
  node --test tests/large-message-guard.test.mjs tests/lazy-tool-render-budget.test.mjs tests/native-tool-events.test.mjs tests/native-tool-cards.test.mjs tests/native-tool-history-disk.test.mjs tests/native-tool-sync-boundary.test.js tests/message-renderer-tool-cards.test.mjs tests/stream-manager-terminal-cleanup.test.js tests/tool-data-html-fallback.test.mjs
  ```

---

### C4. 聊天管线、可读上游错误、流式睡眠/停顿保护、准入队列与上下文压缩
- **核心能力**：
  - 请求级显式中止控制（`activeVcpRequests`）与可读结构化上游错误透传（`chatRequestError.js`）
  - 流式单聊有界 `VCPSleep` 不丢失取消能力；流式/非流式工具停顿保留部分回复、停止误自动续写并透传 `requiresManualContinuation`
  - 话题准入队列兼容客户端回执保真（`topicMessageAdmissionStore.js`）与 `Flowlock` 显式停顿保持
  - 群聊单文本 part 归一化（兼容 `ClaudeBridge`）
  - 上下文压缩前置估算附件文本、草稿未落盘先刷新设置，并于 60%/70% 提前触发压缩
- **涉及官方热点文件**：
  - `modules/chatManager.js`、`modules/ipc/chatHandlers.js`、`modules/chatRequestError.js`
  - `modules/chat/{contextCompactionService.js,contextCompactionFidelity.js,contextCompactionState.js,vcpStreamBridge.js,chatHistoryMutationAuthority.js,sleepStreamIdle.js,streamTransientHistory.js,topicAdmissionSingleChat.js,chatContextPipeline.js}`
  - `modules/services/topicMessageAdmissionStore.js`
  - `Flowlockmodules/{flowlock.js,flowlock-integration.js}`
  - `Groupmodules/{groupchat.js,grouprenderer.js}`、`modules/ipc/groupChatHandlers.js`
- **本地新增支撑文件**：
  - `modules/chat/nonStreamReplyTerminal.js`
- **回归验收命令（实测 265/265 PASS）**：
  ```powershell
  node --test tests/chat-manager-selection-race.test.js tests/chat-sleep-stream.test.mjs tests/chat-upstream-error-envelope.test.cjs tests/vcp-manual-continuation-terminal.test.mjs tests/topic-message-admission-store.test.cjs tests/topic-admission-single-chat.test.cjs tests/topic-manual-continue.test.cjs tests/topic-stream-uncertain.test.cjs tests/context-compaction-service.test.mjs tests/context-compaction-send-budget.test.mjs tests/context-compaction-fidelity.test.mjs tests/context-compaction-state.test.mjs tests/group-request-text-compat.test.js tests/group-game-invitation.test.js tests/flowlock-timestamp-bindings.test.js
  ```

---

### C5. 侧栏配额监控（`UsageMonitor`）、设置持久化防呆与 UI-System 门禁适配
- **核心能力**：
  - 侧栏 `UsageMonitor` 只读配额快照 IPC 与面板视图（含 Claude 配额需重新登录单次提醒）
  - 持久化最近打开话题状态时不误轮转全局持久化设置版本；外部设置同步重算与 `typed-field-owners` 瞬态键剔除
  - `uiManager.js` 兼容可选旧时钟元素；Agent 配置替换时保持旧配置可读
- **涉及官方热点文件**：
  - `modules/ipc/settingsHandlers.js`、`modules/utils/appSettingsManager.js`、`preloads/api/settings.js`
  - `modules/ui-system/{typed-field-owners.js,settings-bridge.js}`
  - `modules/ui-system/next-shell/{next-shell-controller.js,overlay-coordinator.js}`
  - `modules/settings/schema/render-settings.js`、`modules/uiManager.js`、`main.html`
- **本地新增支撑文件**：
  - `modules/ipc/usageMonitorHandlers.js`
  - `modules/ui-system/side-pane/{tab-types/usage-monitor.js,usageMonitorSideProvider.js}`
- **回归验收命令**：
  ```powershell
  node --test tests/usage-monitor-side-pane.test.js tests/usage-monitor-diagnostics.test.js tests/ui-manager-optional-clock.test.cjs tests/settings-autosave-coordinator.test.mjs tests/settings-value-golden.test.mjs tests/agent-config-replacement.test.cjs tests/preload-registry.test.js tests/overlay-coordinator.test.js && node scripts/test-ui-system.mjs && node scripts/check-chat-kernel-consumers.mjs
  ```

---

### C6. `TopicSponsor` 交班挂接与分布式插件微调
- **核心能力**：
  - `TopicSponsor` 支持 `AttachFlowlockToTopic`（向既有话题挂接 Flowlock 定时唤醒）并剔除被拦截的 `ReadUnlockedTopics` 声明
  - 本地 `PowerShellExecutor` 固定无 BOM UTF-8 管道编码与命令捕获边界
  - `ScreenPilot` 运行时 Python 选择适配
- **涉及官方文件**：
  - `modules/services/pluginAgentOperationService.js`
  - `VCPDistributedServer/Plugin/TopicSponsor/plugin-manifest.json`
  - `VCPDistributedServer/Plugin/PowerShellExecutor/{PowerShellExecutor.js,commandCapture.js,config.env}`
  - `VCPDistributedServer/Plugin/ScreenPilot/ScreenPilotService.js`
- **本机运行态补充（不入库）**：`VCPDistributedServer/Plugin/TopicSponsor/config.env`（开启 `REPLY_ADVANCE_ENABLED=true`，由 `.git/info/exclude` 保护）。
- **回归验收命令**：
  ```powershell
  node --test tests/powershell-command-capture.test.js tests/screenpilot-python-selection.test.cjs
  ```

---

### C7. `Tavern` 显式 Agent 动画渲染规则开关
- **核心能力**：在酒馆面板提供内置 `agent-div-render` 规则显式开关控制。
- **涉及官方文件**：`Tavernmodules/tavern-manager.js`、`modules/ipc/tavernHandlers.js`、`modules/tavernRulesEngine.js`
- **回归验收命令**：
  ```powershell
  node --test tests/tavern-rules-engine.test.js
  ```

---

### C8. 工程构建、契约护栏与音乐模块基线微调
- **涉及官方文件**：
  - `package.json`、`.gitignore`、`.gitattributes`
  - `Musicmodules/architecture.json`（架构大小基线与 prism 预算对齐）
  - `scripts/{check-chat-kernel-consumers.mjs,test-electron-ui-apps-smoke.mjs,test-ui-system.mjs}`
  - `docs/contracts/chat-contracts.json`
- **本地新增辅助脚本**：`scripts/chat-production-files.mjs`、`scripts/test-forge-{catalog,code,engineering,subagents}-window.cjs`、`scripts/test-native-tool-display-electron.mjs`。
- **契约门禁验收命令**：
  ```powershell
  node scripts/check-chat-contracts.mjs && node scripts/run-chat-contract-invariants.mjs && node scripts/test-chat-contract-invalid.mjs && node --test tests/chat-event-contract.test.mjs tests/chat-event-graph.test.mjs
  ```

---

## 三、存量已知失败基线（合并时勿误判为新回归）

**当前存量失败基线已清零（0 项）**：
- 此前基线 `006212d8` 的 4 项客户端单测失败（`project-forge-host-wiring`、`project-forge-cleanup-order`、`native-tool-history-disk`、`settings-value-golden`）已于 `2026-12-07` 修复转绿（`ae6f631c`）并回纳 C1/C3/C5 验收命令。
- 此前最后 1 项存量红灯 `scripts/check-chat-contracts.mjs` 已于 `2026-12-08` 刷新修复转绿：校准 4 份既有 `source-review` 动态站点行号、补录 `mainChatSendOwner.js:329` 与 `scholar.mjs:1456` 源码审查记录并重新生成 `docs/contracts/generated/chat-event-graph.json`（`74 registered contracts, 1085 generated events, 0 undiscovered`）。
- 注：`scripts/check-chat-evidence.mjs` 中的第 8 项 `test-built-artifact-smoke.mjs` 依赖本机 `cargo` 重新编译 Rust 产物，未安装 Rust 工具链的机器单独跑契约与快照门禁即可。

---

## 四、已退役项与基础设施止血记录（2026-12-07）

1. **`AICodeWorker` 与 `WorkerPanel` 客户端全量退役（提交 `006212d8`，回滚标签 `backup/pre-workerpanel-retirement-20261207`）**
   - 随服务端 `AICodeWorker` / `WorkerPanel` 同步退役，彻底移除 12 个专有模块/样式/preload/测试及 `main.js`、`main.html`、`next-shell-controller.js`、`global-settings-manager.js`、`mainChatSettingsPresentationOwner.js`、`chat-contracts.json` 挂点（19 文件变更、`+5/-7,753` 行）。
   - `main.js` 真实逻辑差异收敛至 `+67/-9`，`main.html` 收敛至 `+4/-4`；线上实测 `/vcp-worker-panel/` 每 5 秒重连流量已归零。
2. **40,536 行 CRLF/LF 行尾假 diff 清零（提交 `8c384d3b`，回滚标签 `backup/pre-eol-and-ledger-20261207`）**
   - 将 `package-lock.json`、`styles/messageRenderer.css`、`main.js`、`modules/uiManager.js`、`modules/ipc/agentHandlers.js`、`PluginManagerModules/plugin-manager.js`、`modules/ipc/settingsHandlers.js` 对齐回上游原生 CRLF，并还原 `preloads/api/groupChat.js` 尾换行（`0` 行逻辑改动）。
   - `PluginManagerModules/plugin-manager.js` 与 `preloads/api/groupChat.js` 彻底退出修改清单（相对上游 0 diff）；客户端剩余行尾噪声压降至 9 个文件的 18 行单尾换行（降幅 99.96%）。
3. **11 个陈旧 Worktree 与 14.7 GB 历史验证目录清理**
   - 摘除 `vcpchat-a070768d-20261119/validation/*`（7 个）、`forge-engineering-detail-layer1-20261022`、`VCPChat-CompanyInspect-20261020`、`VCPChat-ForgeSync` 与旧 E 盘映射的 `vcpchat-nonsync-publish`，释放客户端磁盘约 17.3 GB。

---

## 五、标准隔离 Worktree 同步 SOP

```powershell
# 1. 只读体检（不改主库）
git fetch upstream
git log --oneline upstream/main@{1}..upstream/main --stat

# 2. 建安全标签并在隔离 worktree 拉出同步分支
git tag backup/pre-sync-YYYYMMDD personal/main
git worktree add D:\VCP\ForgeProjects\vcpchat-sync-YYYYMMDD -b work/sync-YYYYMMDD personal/main
New-Item -ItemType Junction -Path D:\VCP\ForgeProjects\vcpchat-sync-YYYYMMDD\node_modules -Target D:\VCP\VCPChat\node_modules
Set-Location D:\VCP\ForgeProjects\vcpchat-sync-YYYYMMDD

# 3. 合并上游（忽略行尾差异）
git merge --no-edit -X ignore-space-at-eol upstream/main

# 4. 冲突处置原则：
#    - package-lock.json -> git checkout --theirs 后按需重算，严禁手解
#    - docs/contracts/generated/chat-event-graph.json & docs/chat-kernel-consumer-report.json -> 严禁手解，单独重生成
#    - 6 大核心心脏文件 -> 逐项对照本账本 C1–C8 核验，严禁静默丢弃本地护栏

# 5. 跑通本账本 C1–C8 回归命令后，先非递归摘除 junction，再快进合回 personal/main
[System.IO.Directory]::Delete('D:\VCP\ForgeProjects\vcpchat-sync-YYYYMMDD\node_modules', $false)
Set-Location D:\VCP\VCPChat
git merge --ff-only work/sync-YYYYMMDD
git worktree remove D:\VCP\ForgeProjects\vcpchat-sync-YYYYMMDD
git branch -d work/sync-YYYYMMDD
```
