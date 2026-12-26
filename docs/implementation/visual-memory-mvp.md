# 视觉记忆纳入首个 MVP：范围、分工与交接

日期：2026-10-20。状态：本聊天负责的三个纯模块已由 MVP 主线注册。Codex 增补审查的两项 P2 已修复，67 项 Engine 视觉回归、含测试代码的严格 Clippy、第二轮 Codex 和独立复审均通过；契约 16 项既有通过证据仍有效，共 83 项视觉用例。Host/模型接线尚未完成，功能未启用。

设计权威为 [完整设计 v0.31](../design/complete-design.md)，重点见 §12.8、§16.7–16.12、§26.11、§28.27。本记录安排实施与协作，并记录纯模块交接；不替代主设计、不修改原 MVP 验收标准。

## 已确认范围

- 首个 MVP 纳入**可开关的任务内视觉回看**：保存授权任务窗口关键帧和 ROI，围绕当前任务查询历史、按需读取真实图片，供 Teacher/S2 决策使用。
- 本地仍保存“任务窗口关键帧＋ROI”；云端默认只发送任务设置允许的相关 ROI，完整窗口出站另需任务级许可。这不是把本地留存缩减为仅 ROI。
- 跨任务经验召回/发布、视觉 embedding、训练或模型内部 token 压缩后置；首阶段不启用它们，也不以它们作为原 MVP 的前置条件。
- 首阶段必须把数据范围、容量、删除/到期/撤销、Stop、模型实际多模态能力和真实图片附件一起接齐，之后才允许开启。仅存储截图或只发送 asset ID 不算完成。
- 原 **100 fixture＋20 TextEdit**、知识冷启动、错误完成为 0、Stop/故障/发行门保留。任务内回看做独立消融；跨任务 warm-memory 结果另报，不混入原冷启动门禁。

## 聊天与文件归属

| Owner | 聊天 | 职责 |
|---|---|---|
| 视觉记忆 | 为 Computer User 设计视觉缓存；`01a15c8c-cdc8-7211-a9f0-bca6381b4af2` | 新增契约、纯历史逻辑、上下文编译与本记录 |
| MVP 主线 | Review compute-use Phase 1；`01a0f55a-75d8-7362-a415-1a2baad1143e` | 首 MVP 原生行为、现有系统接线、集成和唯一构建/GUI 验收通道 |

视觉记忆聊天独占以下**新增文件/目录及其中的纯单测**，不新增 crate：

| 路径 | 实现边界 |
|---|---|
| `crates/interaction-contracts/src/desktop/visual_memory.rs` | 事件/资产引用、目标数据范围和 epoch、HistoryQuery/Read、显式 unavailable、VisualContextPack 等新契约；不直接改变现有消息封装 |
| `crates/interaction-engine/src/memory/visual_history/` | 任务内历史元数据、过滤、确定性排序/召回、可见截止点、失效及配额决策；时间/配置由调用方提供，不打开数据库/文件或启动 worker |
| `crates/interaction-engine/src/deliberation/visual_context_pack.rs` | 当前/历史引用、图片及文本预算、顺序、遗漏原因和依赖 manifest 的纯编译；可供 Teacher/S2 复用，不处理实际网络发送或产生输入权限 |
| `docs/implementation/visual-memory-mvp.md` | 协调状态、接口冻结记录、交接与检查结果 |

MVP 主线独占以下现有共享接线与最终整合；可交由其自己的 workers 实现，但不与视觉记忆聊天重复写入：

- **契约注册和生成**：各现有 `mod.rs`、公共 IDs、Decision/Planning/EvidenceRequest 等消息、Schema/exporter、fixtures 与生成 Rust/TS/JSON。视觉记忆聊天提交新类型后，由主线一次注册/导出，避免生成物互相覆盖。
- **Engine/Host 与存储**：现有事件生命周期、稳定历史补取链与权威预算、task/run/session/root 映射、稳定 memory catalog、SQL 迁移、独占 writer lock、媒体 worker、恢复与删除 outbox。执行权威事务仍留原 host.db。
- **Main/UI 和模型接线**：任务级视觉设置、目标数据 scope、图像留存/ROI 出站许可、历史读取端口、Teacher/S2 实际图片附件、取消与删除状态。已有 FD4/Computer 截图回执语义不变。
- **原生行为与验收**：Source、Device、LIST/MODAL/revisit/TextEdit，以及 Cargo、Swift、GUI、真实 provider 和最终业务验收。

`harness-adapter` 的现有 model/teacher/transport 和测试并未交给视觉记忆聊天。需要并行实现新的 Host worker 或 adapter 叶子模块时，先逐文件交棒并更新本表；在此之前由 MVP 主线持有。双方不改、覆盖或撤销对方及其他任务的未提交工作。

## 接口先行与集成顺序

1. **原生批次继续推进。** MVP 主线先处理当前 LIST/MODAL 的 Source/Device 问题；视觉记忆工作不抢 GUI 或改变它正在验证的产物。
2. **视觉记忆聊天提交最小契约草案。** 固定不可变 evidence/event 身份、Known/NotApplicable/Unknown 数据范围、来源与消费 epoch、历史截止/删除序列、预算/缺失结果，以及纯模块输入输出。不把未来跨任务功能伪装成首阶段已支持。
3. **MVP 主线确认并注册接口。** 同步现有 Decision/Planning 类型和需要的引用，生成契约；注册前的新增文件不进入构建，不能宣称已编译/验收。共享接口变更只通过这一 owner 整合。
4. **视觉记忆聊天实现叶子逻辑与纯单测。** 交付路径清单、接口依赖、测试入口和已知限制；不偷偷添加图片 I/O、SQL 迁移或现有生命周期修改。
5. **原生链路稳定后，由 MVP 主线接入完整任务内闭环。** 连接可信关键帧、稳定持久存储/删除、目标范围与出站门控、真实 ROI 附件和有界历史补取。任何新 generation、恢复或取证重规划都不能重置原补取链额度；历史不能提供当前绑定/许可。
6. **统一验证后开启。** 先契约/纯逻辑与直接消费者，再 Host/模型/Tasks 集成、真实图片匹配与 Stop/删除/恢复，最后执行主设计 §26.11 的任务内消融及原 100＋20 门禁。没有实测增益时保留实验开关，不声称提高准确率。

这六步是依赖顺序，不要求原 MVP 当前原生排障停下来等待新增文件。原生批次和纯逻辑可并行；两者汇合前，视觉回看能力保持未启用。

## 验证通道与交接证据

- MVP 主线是唯一 Cargo/Swift 构建及 GUI/Computer Use 业务 provider lane owner。视觉记忆聊天不启动共享 target 的编译，不操作前台窗口、不读取凭据或调用业务模型；需要检查时交付精确测试选择器，由主线排期执行，或在明确交棒后使用独立配置。用户要求的 Codex 代码审查另行记录，不作为业务模型或 GUI 验收。
- 每次交接附新增/修改文件清单、内容哈希或可复核 diff、依赖的接口版本、已执行检查与耗时、未执行项和反例。完成纯模块不等于完成 Host 接线；完成编译不等于真实模型/GUI 验收。
- 纯模块反例至少覆盖同图不同事件、历史时间不刷新、作用域/epoch 隔离、删除/到期、截止点后证据不可见、无相关候选、预算溢出、缺图和当前/历史区分。Known 账户重启重新授权与 Unknown 账户不跨 epoch 的契约均保留；首阶段不因此开启跨任务召回。
- 主线负责执行权限、稳定补取计数、并发写入预留、在途删除/撤销、实际附件与发送门控、Stop 负载及冷启动原业务分母。运行时失败按原开发流程保留证据，不用缩减范围、放宽时限或重放 Unknown 输入来通过。
- `mvp-status.md`、`development-workflow.md` 和 `task-platform.md` 后续由 MVP 主线更新状态。本聊天维护本文件；主设计的语义变更先协调，避免双写。

## 本轮协调结果

MVP 主线已在其聊天中确认文件归属、Host 签发的消费范围、先过滤再查询、读取/发送时复验删除与截止点，以及原 Root 的两次历史补取上限。本聊天已实现上述三个纯模块；模块注册、现有消息导出与完整运行时接入仍由主线持有。

### 纯模块接口

- `VisualEvidence` 保存事件身份、独立的事件/可用序号、来源时钟与采集时间、作用域、原始权限、有限图片引用和到期时间。一个事件不能换引用重新进入历史，同图不同事件保留各自来源时间。
- `VisualHistory` 是有界的内存元数据索引，显式接收 Host 时间与权限；提供 `append/query/read/delete/revoke/update_policy/version`。不做媒体读取、持久恢复、SQL 或网络。墓碑占用配额，删除后不保留旧摘要与资产引用，配额不足不静默驱逐。
- `VisualHistoryAccess` 的范围与时间、`VisualHistoryVersion` 的 live 水位都由 Host 提供。模型只能提供 `HistoryQuery/HistoryRead` 的受限查询与引用列表，不能自行签发 scope。`HistoryReadResult::Available.snapshot` 为 `Box<VisualEvidenceSnapshot>`，保留原读取 fence；旧 Active 数据不能通过重盖新 fence 绕过删除、撤销或策略变更。
- `VisualCurrentObservation` 来自当前 Source 的 Host 权威，独立于历史存储；无事件/历史可用序号。历史关闭、写满或连续性未证明时，仍可使用新鲜且授权的当前画面。它保留 scope、时钟、有效期及删除/撤销/策略 fence；不得把缓存历史改名为当前。
- 非空摘要必须包含完整的 `summary_source_assets`；每个来源是本记录的图像资产。查询在匹配关键词前校验全部来源，读取与编译再次校验；有一张可发送 ROI 不代表整窗摘要可出站。输出继续携带摘要来源，Host 把它们纳入依赖，不能只登记实际附图的资产。
- `compile_visual_context(VisualContextInput, &VisualContextLimits)` 先保留当前画面，再选最多两张显选历史及两张近期历史；历史候选输入总计最多八条。输出按来源时间排列，不刷新历史时间。图片、编码字节、像素、估算图片 token 与摘要 UTF-8 字节都做显式预算，缺成本/超预算/无权/已失效等原因明确返回。

### Host 集成前置条件

Host 媒体目录必须保证 `asset_id` 与实际 PNG 字节、SHA-256、几何、脱敏版本绑定不可变；同 ID 内容替换不属于纯索引可验证的范围。选图前应只给出足以表达该证据的变体，编译器无法从几何判断语义是否完整。发送前再次核对实际附件、摘要来源、全部 fence 与实时 Source；返回引用或编译成功不代表图片已进入模型请求，也不产生当前绑定、输入许可或业务成功。输出 manifest 不携带 Source/历史到期值或 Root deadline，Host 必须保留或重取原权威，以原有效期、原 Root 截止点做半开区间复验，不得因读取或打包刷新它们。

当前索引没有持久恢复接口。跨启动加载时由稳定目录恢复真实水位，或换新的 scope/policy epoch；不能把旧水位归零后重新签发有效快照。索引配额仅是元数据计量，不替代产品媒体总量配额、并发预留和 writer lock。`usage.text_bytes` 仅计摘要，Host 另外预算目标、指令、来源 manifest 与完整 SDK 请求。Stop、持久删除/恢复、补取次数与云端在途取消仍在 Host 接入阶段验证。

### 首批纯模块验证

独立审查提出的摘要来源出站、调用方字符串预留容量和当前/历史存储耦合三个问题均已修复并补回归。第一轮契约运行另发现 Serde 对带内部标签的 unit 变体忽略额外字段，已改为空 struct 变体，保持 `kind` JSON 格式；合法往返、额外字段和 `null` 的拒绝同时覆盖 Serde 与 JSON Schema，窄修复复审通过。最终静态复审无剩余可执行问题。

MVP 主线已注册三个模块，并在唯一构建通道完成最终复验：契约的 16 项视觉测试包含在全量回归中，历史 30 项与上下文编译 29 项单独过滤验证，共 75 项全部通过；包含真实 `append → query → read → compile` 及缓存满后当前画面仍可用的闭环。两个 crate 的严格 Clippy 含测试代码均通过。下表耗时含本机编译，不能用作产品延迟或准确率指标。

| 检查 | 结果 / 耗时 | 原始记录 |
|---|---|---|
| `cargo test -p interaction-contracts --lib -- --test-threads=1` | 280 通过、2 项导出测试忽略，含视觉 16 项全过；19.314 秒 | [command](../../artifacts/task-platform-mvp-20261017/row-untitled-visual-contract-full-tests03.json)、[log](../../artifacts/task-platform-mvp-20261017/row-untitled-visual-contract-full-tests03.log) |
| `cargo test -p interaction-engine --lib visual_ --locked -- --test-threads=1` | 59 通过，27.638 秒 | [command](../../artifacts/task-platform-mvp-20261017/visual-memory-engine-tests03.json)、[log](../../artifacts/task-platform-mvp-20261017/visual-memory-engine-tests03.log) |
| `cargo clippy -p interaction-contracts --tests -- -D warnings` | 通过，13.013 秒 | [command](../../artifacts/task-platform-mvp-20261017/untitled-visual-contract-clippy-tests02.json)、[log](../../artifacts/task-platform-mvp-20261017/untitled-visual-contract-clippy-tests02.log) |
| `cargo clippy -p interaction-engine --tests -- -D warnings` | 通过，7.747 秒 | [command](../../artifacts/task-platform-mvp-20261017/row-visual-engine-clippy-tests05.json)、[log](../../artifacts/task-platform-mvp-20261017/row-visual-engine-clippy-tests05.log) |

最后一行测试分配方式更改后的 [Engine 整批记录](../../artifacts/task-platform-mvp-20261017/row-modal-engine-full-tests02.json) 和 [log](../../artifacts/task-platform-mvp-20261017/row-modal-engine-full-tests02.log) 再次覆盖本批全部 59 项，全部通过；该整批整体为 580 通过、1 失败，耗时 11.890 秒，不能将整批标为成功。

首轮失败日志保留在 [contract-tests01](../../artifacts/task-platform-mvp-20261017/visual-memory-contract-tests01.log)，不覆盖为成功。严格 [Clippy01](../../artifacts/task-platform-mvp-20261017/visual-row-contract-engine-clippy01.log) 后，本批另修正等价 ROI let-chain 和读取结果大枚举：`Available.snapshot` 外层装箱，JSON 格式不变，读取构造及测试解包同步；最后一条测试代码的 `replace_box` 改为原位赋值，窄复审均通过。五个 Rust 文件的格式检查通过；磁盘不足的一次失败写入经哈希确认未损失原源，主线清理后完成验证。最终 [本批 checkpoint](../../artifacts/visual-memory-core-20261020/checkpoint.json) 保留源码哈希、独立审查及原始验证记录的引用。

本批没有启动 GUI 或 Computer Use 业务 provider，不表示 Host、真实图片请求或准确率增益已验收。主线整批 Engine 回归曾有新 LIST-01 生命周期用例失败，属于其继续处理的独立批次；本记录不将它标成通过，也不覆盖原 100＋20 与完整 MVP 门禁。主线接入持久目录/删除、实时 Source 复核、真实附件和 Tasks 许可后，按主设计执行任务内视觉回看的消融验证。

### Codex 增补审查：修复与回归完成

用户追加要求后，实际执行两轮 `codex review`，并由独立 reviewer 先形成判断再交叉核验。首轮确认两项 P2，均只涉及 `visual_context_pack.rs`，共享接口、契约和历史索引未改：

- 同一证据经 Local/Cloud 权限过滤，会合法地返回不同图片子集；原先比较完整记录，将它们误报为身份冲突并拒绝整包。现在只从相等比较中排除图片投影，其他不可变元数据以及共享资产的完整身份冲突仍会拒绝。
- 原先在快照校验或选择配额判定前占用去重 ID，导致旧 selected 快照或配额遗漏阻止有效 recent 读取。现在仅成功加入上下文的证据占用去重 ID；原快照 fence 仍单独校验。

新增 8 项回归直接使用实际 `append/read/delete → compile`，覆盖两种投影顺序、删除无关证据后的新鲜读取、配额遗漏后的近期选择，以及元数据变更、事件别名、共享资产哈希冲突和成功重复的保护。测试先加入旧实现，MVP 唯一构建通道运行 6 项过滤测试，实际为 2 通过、4 预期失败，耗时 0.549 秒；[命令记录](../../artifacts/task-platform-mvp-20261017/visual-context-projection-red-tests01.json)和[失败日志](../../artifacts/task-platform-mvp-20261017/visual-context-projection-red-tests01.log)保留。其他过滤命中的两项不应计为新增反例。

修复后的源码 SHA-256 为 `446a2cbd910d001fd57749ab472a3e35d7ef17177fc244843ec4b21f324bb30d`，格式检查通过，耗时 0.070 秒。第二轮 Codex 只读审查 exit 0，耗时 149.909 秒，审查期间五个 Rust 源码哈希未变，结论为无可执行问题；[Codex 结果](../../artifacts/visual-memory-codex-review-20261020/codex-review-02-findings.txt)、[计时及源码记录](../../artifacts/visual-memory-codex-review-20261020/codex-review-02.json)和[独立复审](../../artifacts/visual-memory-codex-review-20261020/independent-review-02.txt)均已留档。

MVP 唯一构建通道完成修复后的运行复验：

| 检查 | 结果 / 耗时 | 原始记录 |
|---|---|---|
| `cargo test -p interaction-engine --lib visual_ --locked -- --test-threads=1` | 67 通过、0 失败，含历史 30 项和上下文编译 37 项；10.134 秒 | [command](../../artifacts/task-platform-mvp-20261017/visual-context-projection-green-tests01.json)、[log](../../artifacts/task-platform-mvp-20261017/visual-context-projection-green-tests01.log) |
| `cargo clippy -p interaction-engine --tests -- -D warnings` | 通过；9.735 秒 | [command](../../artifacts/task-platform-mvp-20261017/visual-context-projection-clippy01.json)、[log](../../artifacts/task-platform-mvp-20261017/visual-context-projection-clippy01.log) |

契约与历史索引四个源码文件未变，沿用首批契约 16 项及其严格 Clippy 通过证据。本次两项发现均已修复、回归及复审通过，无剩余可执行问题；[增补 checkpoint](../../artifacts/visual-memory-codex-review-20261020/checkpoint.json)记录源码与完整证据。本次只修改上下文编译器和本交接文档，不改变 Host 归属、共享接口或功能未启用的状态，也不表示完整 MVP、GUI 或准确率消融已通过。
