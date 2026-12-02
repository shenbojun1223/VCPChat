# ProjectForge Rust 存储候选（默认不启用）

日常 VCPChat 仍用原 JS 存储，更新代码不会自动改写工程库。索引器与 Windows x64 候选写入器为两个独立程序。候选 SHA-256：`976a270df22d05f9405e9af19b9dd73455992b133565ddd0c9bea8b7172645b3`。

## 在公司机同步代码
先确认 `git branch --show-current` 是 `personal/main`，`git remote get-url origin` 指向个人 fork；使用 `git pull --ff-only origin personal/main`，发生本地冲突时停止，不 reset、不清理未跟踪文件。Git 同步代码，不同步 AppData。已安装此仓库依赖的 Windows x64 工作区可运行：
```powershell
node --test tests/project-forge-native-handoff.test.cjs
```
应显示 pass 1、skipped 0。测试只用回环地址、合成凭据、临时工作区和数据库，不需要生产 Hub、真实凭据或 Rust 工具链。

## 迁移工具与宿主边界
`nativeStoreCopy.js` 只读取明确指定的旧库，使用 SQLite 在线备份导入全新目录；旧库、默认路径和现用索引器均不替换。未完成 Capture、导入或更新会拒绝。仅在离线副本上试用：
```powershell
node VCPDistributedServer/Plugin/ProjectForge/nativeStoreCopy.js D:/scratch/old-copy.db D:/scratch/new-native
```
失败的输出不可用于切库。正式切换须停掉旧写入器，用最终一致快照重做并复核；保留旧库，若新库已接收写入，不能简单换回旧库而丢掉增量。

宿主模块 `nativeLeaseWriter.js` 使用正式 HubClient 和私有 stdio；`start / renew / write / handoff(checkpoint) / close` 不暴露给工具调用者。续租由宿主驱动，不跟 Hub 另起一套租约；主动交接顺序为停止准入、排空、确认子进程退出、发布检查点、释放。超时或结果不明不应盲重试；发布前拒绝尚存 prepared 的文件操作。旧的 prepared 记录不会被新持有人自动认领。
`projectBundle.exportNativeCheckpoint` 在写入器退出后以只读连接产生相同的可携带工程包，沿用磁盘哈希核对。当前集成测试验证：同一 PID 跨初始 TTL 写入、主动交接、Hub 发布/下载、B 物化工程、复制接收库、B 在保留 A 的待办和历史的同一份迁移数据上接续写入。

## 已覆盖 / 未切换
- 默认客户端不选择候选；不会同时对一个工程库启动 JS 和 Rust 写入器。
- `ProjectForgeService.js` 是 GUI、插件与 MCP 的共同源码入口。**默认仍用旧库**。显式启用 Rust 时，本地工程列表（含统一列表的本地部分）、待办、编辑与历史走原生服务；目录读取和显式授权的目录发布也可接入；这不代表已迁移 Capture 或跨机更新。
- GUI/分布式插件只在测试或维护窗口的插件 `config.env` 中设置 `PROJECTFORGE_NATIVE_DB_PATH`（已迁移副本的绝对路径）。Electron 另设 `PROJECTFORGE_NODE_EXECUTABLE` 为独立 node.exe 的绝对路径。键缺省才表示不启用；空值、旧库、错误配置都不是回退指令。不要把指向生产文件的工作区用于试写。
- 独立 MCP 在自己的 JSON 配置中用 `nativeDbPath` 替代 `dbPath`，指向同一迁移库；工作区也要指向同一测试副本。GUI 和 MCP 是独立宿主，**没有并发转发**：已有宿主持库时，另一个会收到 `database service already owned`；先正常关闭原宿主，再由另一端打开。不要另建一个同工作区的库绕开独占锁。
- Rust 日常模式不启用 Capture、外部执行（Bash/EvalSymbol）或自动接管；不向旧 JS 存储回退。旧库与新库之间没有双写或自动追平。生产迁移之前仍须完成需要的本地扩展。
- 远程目录使用原有 `CATALOG_CONFIG_PATH` 和授权策略，默认不启用。只读浏览不会取得工程租约；显式配置 publish 时先取得 Rust 数据库所有权，再从只读事务采集。发布日志必须独立于工程库；旧日志绑定旧库路径，不可直接改绑定、清空待确认请求或猜 Hub 版本。目录发布不等于文件/待办的跨机写权交接。不自动修改现网配置。
- 验证目录：`node --test tests/project-forge-catalog-service.test.js`，使用临时库和回环 Hub。
- 验证独占与交接：`node --test tests/project-forge-native-entry.test.cjs tests/project-forge-native-handoff.test.cjs`。只在标有 `skipped 0` 时视为运行了原生程序。
- 测试为单机双设备身份，非家机/公司机的实网验收，不证明跨机器文件替换的原子性。持有本地 DB 和工作区访问权的外部进程不受此协议控制。
- 自行构建：`cargo build --release --locked --features storage-candidate --manifest-path rust_projectforge_indexer/Cargo.toml --bin projectforge_indexer`，将产物作为独立的 projectforge-storage.exe 使用；不要覆盖正在使用的 projectforge_indexer.exe。交付的 binary 不启用 compat-fixture。

## 原生首次接收（源码候选，尚未启用日常自动接管）
- `nativeFirstReceive.receiveFirst` 使用本地工作区策略、Hub 已发布修订和私有 Rust 启动握手；不向 GUI/MCP 暴露导入 RPC。已占用的库不会触发文件发布。工作树发布后再核验，Rust 在一个事务里写入工程、ID 映射后的历史、写权绑定和收据，并在提交前复查 fence/时限。断在发布与提交之间时保留作业，须用同一请求和上下文复核，不能覆盖已有目录。
- **首收不是增量更新**：已接收的工程不能再当新工程导入。完全相同的已完成请求可以恢复写入器，但不会覆盖后续编辑。日志、绑定或 Hub 修订冲突须停下核对。
- 测试使用新编译的 storage-candidate；设置 `PF_CANDIDATE_TEST_BINARY` 为该可执行文件的绝对路径，再跑 `node --test tests/project-forge-native-handoff.test.cjs`，应看到两条用例通过。未设置时仅运行旧交接基线。随库的生产二进制未因本源码改动替换。此处不证明已有工程追平修订、日常自动续租，或两台物理设备的交班。

## 原工程回程（源码候选；未部署，尚未接入日常自动交班）
- B 发布后，A 的受信宿主用 `nativeReturnUpdate.advanceNative` 校验 Hub 修订、写租约、工作区及原工程绑定。文件和元数据以已知基线做快进比较；拒绝 A 的未交班修改和未跟踪文件碰撞。保留 A 的工程 ID、已有历史 ID 和无关文件，不创建新工程。
- Rust 持独占锁，在文件替换前登记持久更新标记；文件操作进度记在工程库旁独立的 `.return-journal.db`。故障后，保留数据库、工作树和日志，使用原请求及同一修订恢复。不可删标记、删日志或切回旧程序。元数据、回执和解除标记在一次事务内提交。此协议要求所有参与写入器均为支持回程门禁的版本，并在维护期间停止外部文件写入；SQLite 与文件系统并非一笔原子事务。
- 使用匹配的候选 Rust 程序跑 `tests/project-forge-native-handoff.test.cjs` 的 A → B → A 回环用例。它核对回程的完整检查点语义、不同本地 ID、提交前中断及已完成请求重放。此证据不是 GUI 自动接管、生产部署或两台物理机器的验收。


## Rust 日常自动交班（已登记工程，源码候选）
`ProjectForgeService.initialize` 支持 `PROJECTFORGE_NATIVE_DB_PATH` 与 `AUTORESUME_CONFIG_PATH` 同时存在。沿用原映射库、原发布日志与同一个 Hub 工程；业务库不通过 JS 写入。此路径不新建来源工程、不替缺失记录重建映射。缺少原登记的客户端须先完成单独的登记/迁移，不能只复制对端的数据库或配置。
- 通过 `autoResumeStatus` 区分 `waiting`、`writer`、`released` 和 `blocked`；等待端不会另开本地写入器。配置的单工程持权时允许工程编辑和待办等操作；这不是多工程租约，也不启用 Bash、EvalSymbol、Capture 或任意外部 Worker。
- 在原生宿主队列内调度接管、续租和检查点。周期检查点排空日常请求后从只读事务采集；显式 `handoffAutoResume()` 或持权端正常 `shutdown()` 发布末次检查点，成功后释放租约。秘钥只由原有宿主配置解析器读取。
- 指定本次源码构建的候选程序为 `PF_CANDIDATE_TEST_BINARY`，运行 `node --test --test-name-pattern "native daily entry:" tests/project-forge-roundtrip.test.js`。用例使用两个独立 Node 进程、真实回环 Hub、临时迁移库和真实插件入口。历史章节里的“尚未接入日常入口”描述的是当时的提交，不是本节候选的状态。
- 源码通过不等于 Windows 客户端已部署。无需为了测试修改生产 `config.env`；本次没有替换随包的存储程序，也没有做家机/公司机实网切换。
