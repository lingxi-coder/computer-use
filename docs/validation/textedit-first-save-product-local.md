# TextEdit 首次保存：普通任务本地链路

2026-10-21。本批接续[独立模块批次](textedit-first-save-local.md)，范围是普通任务入口至首次保存 Attempt 结算；桌面测试按用户要求稍后进行。

普通冻结任务经 Main 查表、私有未命名文档注册和 Host 创建 Root，确认 Goal 后创建有界 Attempt。Engine 将五个阶段逐次送入专用 Source 观察、Core 许可及 Device 派发；Main 复验每次真实回执后才能推进。私有目标路径与待写内容不进入模型规划上下文，通用提交不能替代此专用权限。

保存后的 Source 证明触发 Main 文件检查和注册转换。Main 检查目标目录、文件身份及精确 UTF-8 内容，退休旧注册；Host 换成新 epoch、轮换 token 的只读 Device/Source 会话。只有该会话提供保存之后的新文件绑定和精确内容证明，首次保存 Attempt 才结算。完整冻结 Root 还包含关闭、重开，不能因此标记完成。

未知结果、超时、Stop、旧 Source 或 Main 拒绝均关闭推进，不重放输入。已经提交的最终回执即使在停止后到达，也只能写入匹配原 Root/Attempt/session/intent 的最小持久审计，不能恢复任务。Main 接管共享 4 秒单调时钟预算，包含取消和清理，低于 Host 的 5 秒等待预算。

实际 Core 回执使用 `atomic input returned; effect not verified`，输入返回时间与命令权限结束时间含义不同。本批对齐 Rust/Main 校验，仍要求命令权限覆盖输入，并继续依赖独立 Source 和文件证明确认效果。

## 本地验证

- [普通链路测试 09](../../artifacts/task-platform-mvp-20261017/first-save-product-ordinary-flow-tests09.json)：6 项通过。使用真实 Engine 和 ExecutionCore、模拟原生后端及确定性 Source/Main 夹具，覆盖五次专用提交、一次注册转换、新会话新读、Attempt 结算且 Root 未完成，以及 stale Source、Stop、Unknown、Main 拒绝与停止后审计。
- [Rust workspace 最终回归 05](../../artifacts/task-platform-mvp-20261017/first-save-product-workspace-tests05.json)：70 个测试 target 合计 1819 项通过、0 失败、2 忽略，耗时 478.205 秒，包含当前 Host、Device、Source、Core、契约及 Engine 消费者。
- [Main TypeScript 09](../../artifacts/task-platform-mvp-20261017/first-save-main-ts-final09-checkpoint.json)：177 项相关测试、Node/web 类型检查及 Electron 生产构建通过；[生成一致性 02](../../artifacts/task-platform-mvp-20261017/first-save-product-generated-check02.json)通过。
- [严格 Clippy 04](../../artifacts/task-platform-mvp-20261017/first-save-product-clippy04.json)：workspace all-target 检查通过，耗时 37.527 秒。全量测试之后仅有等价的错误传播/条件表达式、测试断言和夹具 lint 整理，首次保存链路另补最终聚焦复验。
- [首次保存最终复验 10](../../artifacts/task-platform-mvp-20261017/first-save-product-ordinary-flow-tests10.json)：6 项全部通过，耗时 38.849 秒；最后的测试代码排版由[格式检查 04](../../artifacts/task-platform-mvp-20261017/first-save-product-scoped-format-check04.json)覆盖。
- [Supervisor 消费者回归 02](../../artifacts/task-platform-mvp-20261017/first-save-product-supervisor-ts-tests02.json)：13 项通过，耗时 47.859 秒。旧歧义目标用例首次返回 `unverified`，未修改生产完成条件后，整组与[单项复验 03](../../artifacts/task-platform-mvp-20261017/first-save-product-supervisor-ambiguity-tests03.json)均通过；首次结果原因尚未定位，保留失败记录。两个 Stop 测试替身补齐新增取消方法后通过，未放宽 Stop 关联断言。
- Native Device 严格类型检查及 1566 项纯本地自测、Native Source 严格类型检查及 329 项纯本地自测通过，证据沿用本批未变源码的 `first-save-product-device-*` / `first-save-product-source-*` 记录。
- 其余整合检查与源码哈希汇总在[product checkpoint](../../artifacts/task-platform-mvp-20261017/first-save-product-local-checkpoint01.json)；此前失败日志及旧 sealed checkpoint 保留。

独立复核未发现本批权限或结算阻断。初次整合曾发现旧示例/测试夹具漏接新增枚举分支、契约测试依赖 JSON 字段遍历顺序，以及磁盘不足导致的链接失败；均保留原日志，修复或限定清理后由上述最终 workspace 回归覆盖。本批专用模块的格式检查通过；全仓格式检查仍报告历史浏览器、MODAL 等文件的格式差异，未扩大本批范围批量重排。

## 尚未验收

没有调用真实模型、读取凭据或操控桌面业务窗口。上述测试不证明实际 TextEdit 保存成功。原生保存面板仅支持严格闭合的英文同进程 sheet 布局；其他布局、覆盖确认、关闭重开及完整 Root 完成仍需后续实现或桌面验收。

原 100 fixture + 20 TextEdit、完整设计 §26/§28 及发行门不变；正式原生业务成功仍为 0，MVP 未完成。本批未提交或推送。
