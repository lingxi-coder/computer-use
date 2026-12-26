# 当前 Host 数据库的本地结果读取

2026-10-24。本批接续 [TextEdit 关闭重开本地批次](textedit-close-reopen-product-local.md)，修复后续结果读取的共同阻断：Engine 已有 13 次数据库迁移，但业务证据导出器和工作流完成结果读取器仍只接受 schema 9。

两个读取器现在只接受当前 schema 13。导出器要求新增的行编辑、弹窗、文档权限列及关闭重开来源列存在，继续只读、按 Root 限定并脱敏导出；权限值、文档内容、路径和重开挑战、完成、来源 JSON 均不进入结果。普通控件工作流只有在行选择、行编辑、弹窗、专用文档权限列全部为空时，才可接受原本的控件结算结果，不能借此次升级扩大权限。

独立复核进一步修复工作流读取器：编译 Goal 的应用标识必须与准入时固定的 `allowed_scope_app` 一致，缺失或错配拒绝；SQLite 查询在返回 JavaScript 前按 UTF-8 字节限制所有文本字段，专用权限仅投影存在位，避免先取回完整大载荷才拒绝。JSON 继续沿用原 16 KiB 限制，目标任务文字限制与普通入口的 8 KiB 一致。

本地回归直接执行生产 `schema.rs` 的完整迁移 SQL 来创建 SQLite 数据库，验证当前 Root 的读取，避免手写旧结构夹具与旧读取器一起通过。另保留未知版本拒绝、混合权限拒绝及文件只读和隐私反例。

## 验证与边界

- [导出器、当前迁移及业务脚本消费者](../../artifacts/task-platform-mvp-20261017/ledger-current-schema-script-consumers03.json)：71 项通过，9.385 秒。
- [工作流结果及直接消费者](../../artifacts/task-platform-mvp-20261017/ledger-current-schema-workflow-consumers02.json)：21 项通过，3.271 秒。覆盖真实迁移创建的数据库、控件结果读回、额外权限边界、应用标识与字节上限、Host adapter、授权、Bridge 和执行 IPC。最后仅修正测试夹具可选字段的 TypeScript 空值类型，再次[聚焦复验](../../artifacts/task-platform-mvp-20261017/ledger-current-schema-workflow-focused03.json) 9 项通过，0.353 秒；不重复计数。
- [桌面 Main 类型检查](../../artifacts/task-platform-mvp-20261017/ledger-current-schema-node-typecheck03.json)通过，3.620 秒；[Electron 生产构建](../../artifacts/task-platform-mvp-20261017/ledger-current-schema-electron-build02.json)通过，2.618 秒。独立复核的两项问题已修复并复查，无剩余可操作问题。

本批 [checkpoint](../../artifacts/task-platform-mvp-20261017/ledger-current-schema-local-checkpoint01.json)记录检查、源码及父批次差异。父批次 Rust/Native 代码没有修改，不重复编译或执行桌面输入。初始回归已真实复现 `Expected Host schema 9; found 13`，失败记录保留。原 `node_modules` 缺失，离线缓存恢复因 `ENOTCACHED` 失败；之后使用 `npm ci --ignore-scripts --no-audit --no-fund` 从注册表按原锁文件恢复依赖，104.594 秒，未变更锁文件或运行 Electron 安装脚本。该依赖恢复有注册表网络请求，不是离线检查或模型调用。一次 Node 内建 strip-only 兼容性尝试未运行到测试，随后使用正常 `tsx` 验证，失败日志保留。

此次修复仅恢复数据库结果读取。首次保存的最后一个 Attempt intent 属于 CommitSave，而完整 Root 的 effect 关联最初的编辑 intent；通用单 intent 审计仍明确给出 `intent_mismatch` 和 `partial_or_unknown`。后续需要独立验证专用五阶段回执及关闭重开链，再接通 TextEdit 专用业务驱动，不能放宽通用关联检查来宣称验收通过。现有产品驱动仍拒绝 TextEdit；01–10 的普通 Main 本地链路已完成，11–20 的覆盖确认仍未接通。

未操作桌面、读取凭据或调用真实模型；原 100 fixture +20 TextEdit、正式原生成功数 0 及完整 MVP 未完成的状态保持。未提交或推送。
