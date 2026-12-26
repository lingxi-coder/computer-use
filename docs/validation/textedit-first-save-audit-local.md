# TextEdit 首次保存独立审计：本地整合

2026-10-24（记录时间为 UTC 2026-10-25）。本批接续[首次保存与 Root 关闭重开本地实现](textedit-close-reopen-product-local.md)，补齐首次保存专用的多阶段回执审计、普通 Main 业务驱动和独立文件评估器。它记录本地确定性证据，不代表真实 TextEdit 或完整 MVP 验收。

## 实现范围

- Engine/Core 将五阶段编辑、Save 面板、目录、文件名、提交回执与保存后的文件注册关联起来，再通过关闭、重开、新会话 Source 读回，持久化首次保存 Effect 与完整 Root 结果。专用审计器从 Host 当前 schema 的 Root 数据库导出有界脱敏证据，独立验证阶段顺序、Attempt 与 edit/commit Intent 分离、文件身份和重开 Source；它不会把通用单 Intent 的 `intent_mismatch` 改写为匹配。
- 普通 Main harness、生产 `product-driver.mts`、TextEdit 独立 evaluator 和 coordinator 路径已实现并通过本地模拟回归。Main 的任务创建使用冻结目录的 `catalog_id` 和 `selector`；request/reset/目标内容/评估 truth 不传给 Main。Coordinator 在驱动完成和资源检查后再开放评估；evaluator 重新读取冻结目录中的精确文件，并重新运行专用审计。普通 Main harness 没有在本批启动。
- 仅 `TEXTEDIT-01..10` 可由首次保存驱动执行。`TEXTEDIT-11..20` 仍因覆盖确认路径未实现而 fail closed，保持为 unknown/不支持的分母项；完整目录仍是 100 个 fixture + 20 个 TextEdit，共 120 个身份。

## 本地验证

以下记录均在 `artifacts/task-platform-mvp-20261017/` 下。它们证明对应本地测试或构建范围，不证明普通 Main 已实际启动。

| 检查 | 结果 |
| --- | --- |
| Engine 首次保存与 Root 回归 | `interaction-engine` 596 个单元测试和 14 个 `owned_first_save_flow` 集成测试通过，31.165 秒；见 [记录](../../artifacts/task-platform-mvp-20261017/textedit-audit-engine-regressions01.json) 与 [日志](../../artifacts/task-platform-mvp-20261017/textedit-audit-engine-regressions01.log)。 |
| 确定性 Engine/Core 数据库及文件导出 | 导出测试 1 项通过，3.833 秒；生成的 fixture 标明 `local_only=true`、`fake_native_and_main=true`、`model_execution=deterministic_local_simulation`、网络请求数未知。见 [记录](../../artifacts/task-platform-mvp-20261017/textedit-audit-engine-fixture03.json) 和 [fixture](../../artifacts/task-platform-mvp-20261017/textedit-local-chain-fixture03/fixture.json)。 |
| Engine 严格 Clippy | `interaction-engine` library 与 `owned_first_save_flow` 测试 target 的 `-D warnings` 通过，96.836 秒；见 [记录](../../artifacts/task-platform-mvp-20261017/textedit-audit-engine-clippy01.json)。 |
| 专用审计器 | 15 项测试通过；见 [记录](../../artifacts/task-platform-mvp-20261017/owned-first-save-audit-node05.json) 与 [日志](../../artifacts/task-platform-mvp-20261017/owned-first-save-audit-node05.log)。 |
| Main 消费者 | frozen catalog、IPC、NativeSession 共 105 项通过，30.755 秒；见 [记录](../../artifacts/task-platform-mvp-20261017/textedit-audit-main-consumers01.json)。 |
| MVP 脚本消费者 | 独立审计、产品驱动、Main flow、evaluator、receipt、coordinator 等共 110 项通过，53.712 秒；见 [记录](../../artifacts/task-platform-mvp-20261017/textedit-audit-mvp-consumers01.json) 与 [日志](../../artifacts/task-platform-mvp-20261017/textedit-audit-mvp-consumers01.log)。该命令未运行 `textedit-local-chain.test.mts`，所以不算最终组合门通过。 |
| 桌面及驱动类型检查、构建 | Desktop typecheck 37.603 秒、严格 driver TypeScript 检查 4.641 秒、Electron build 18.618 秒通过；见 [typecheck](../../artifacts/task-platform-mvp-20261017/textedit-audit-desktop-typecheck01.json)、[driver typecheck](../../artifacts/task-platform-mvp-20261017/textedit-audit-driver-typecheck03.json) 和 [build](../../artifacts/task-platform-mvp-20261017/textedit-audit-electron-build01.json)。 |

## 最终本地组合门和验收边界

[最终组合门](../../artifacts/task-platform-mvp-20261017/textedit-audit-real-ledger04.json) **49/49 通过，1.195 秒**；[日志](../../artifacts/task-platform-mvp-20261017/textedit-audit-real-ledger04.log) 中分别覆盖四项 Engine/Core 本地组合、15 项 Main flow、7 项 TextEdit 驱动、5 项 evaluator 及 18 项原 product-driver 回归。组合门使用真实 Engine/Core 测试写出的 SQLite 数据库和保存文件，调用专用审计器、产品驱动纯编排函数及独立 evaluator。

这组本地组合测试的 Main result、Root-bound Stop、Main PID 与操作系统清理探测由测试夹具模拟；最终 Source tuple 来自 Engine 产出的证据。测试验证 Goal 与 Root 绑定、公开候选 Source 的新鲜度、Execute 前拒绝 stale 候选、Stop ACK 必须绑定同一 Root 的新投影，以及超时/未确认不得完成。它不启动 Electron，也不驱动真实 TextEdit 或原生面板。

Engine/Core 生成的数据库和文件经过独立五阶段审计、Host trace 复核与 evaluator 文件重读。回归篡改 Host trace 关联或加入其他 Root 的孤立计划行，再重算证据、receipt 和 evaluation-input 的 SHA；即使共享结构检查仍通过、driver auditor 仍声称 passed，独立 trace 审计也返回 unknown。模型调用的 Root 约束原已由 receipt 校验保证，本批补齐所有携带 Root 的导出行检查。

独立复核还发现严格 Stop 绑定收到准入阶段旧状态的问题；现在每次同一 Root 的有效投影都会更新状态，证据导出、正常 Stop 与错误清理使用最新状态。新增 Main flow 到实际 renderer Stop helper 的 VM 组合回归，验证完整成功流程传入 `completed`，避免分层 mock 掩盖断点。另通过运行中回调保存首次观察到的 Root 身份及最新同一 Root 状态；外层 24 分钟超时先于 flow 返回时，失败回执保留已观察到的 Root，Stop 仍为 unknown，不再误标为任务未准入。对应本地回归模拟 flow 尚未返回时的超时，没有延长生产超时限制。

此前 [13 项聚焦复验](../../artifacts/task-platform-mvp-20261017/textedit-audit-main-flow-final03.json) 保留，最终以上述 49 项整合门为准，不重复计数。Engine 与专用 flow 的 [格式检查](../../artifacts/task-platform-mvp-20261017/textedit-audit-final-format01.json)、最终[脚本语法与差异检查](../../artifacts/task-platform-mvp-20261017/textedit-audit-final-integrity02.json)通过；源码封存核验见本批 checkpoint。

首轮组合尝试 [real-ledger01](../../artifacts/task-platform-mvp-20261017/textedit-audit-real-ledger01.json) 失败并保留 [日志](../../artifacts/task-platform-mvp-20261017/textedit-audit-real-ledger01.log)：审计器返回 `effect_row_projection_invalid` / `required_effect_missing`，Host 导出器拒绝当时的 PlanBundle target 形状，且一个 source-tamper 断言未改变 Source 结论。初始 Engine fixture 编译失败保留在 [fixture01](../../artifacts/task-platform-mvp-20261017/textedit-audit-engine-fixture01.json)；修正后的定向 fixture 导出在 [fixture03](../../artifacts/task-platform-mvp-20261017/textedit-audit-engine-fixture03.json) 通过。另一个 Main catalog 回归日志 [catalog-generator-main-loader01](../../artifacts/task-platform-mvp-20261017/textedit-driver-catalog-generator-main-loader01.log) 是夹具误用 `GuardFixture` 身份造成的拒绝；改为产品 `Interaction Fixture` 身份并修正 objective 分隔符后，生成 profile 到 Main loader 的回归通过。

本批没有启动桌面 GUI、发送 TextEdit 输入、调用模型 provider 或读取 Keychain 凭据。Main harness 和生产 driver 的实现及其模拟测试不等于真实 app 验收。正式原生业务成功仍为 0，完整 MVP、原 100 fixture + 20 TextEdit 业务验收及设计 §26/§28 门均未完成；[此前 Root 本地 checkpoint](../../artifacts/task-platform-mvp-20261017/first-save-root-local-checkpoint01.json) 的验收边界继续适用。最终本地差异与来源摘要见[本批 checkpoint](../../artifacts/task-platform-mvp-20261017/textedit-first-save-audit-local-checkpoint01.json)。

真实桌面测试恢复前还需准备与当前源码匹配的 Electron runtime、`cu-host`、`cu-device`、`cu-source`、Device guard 和 consent driver；本批末检查这些运行产物仍缺失，只有 Electron JavaScript 构建产物可用。本批没有为此运行原生重建或安装启动脚本。
