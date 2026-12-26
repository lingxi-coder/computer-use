# TextEdit 保存后关闭重开：普通任务本地链路

2026-10-21。本批接续[首次保存普通任务批次](textedit-first-save-product-local.md)，范围为保存后关闭、重开、独立 Source 验证及完整冻结 Root 的本地结算。桌面测试按用户要求稍后进行。

首次保存 Attempt 由五个专用 Device/Core 回执和保存后的新文件 Source 证据结算；Engine 随后保留原 Root，发出一次关联 Root、修订、epoch、注册和内容摘要的私有关闭重开挑战。首次保存事实以独立 origin 保存，不伪造通用输入或保存步骤。文档专用 Source 使旧通用窗口证据失效后，先排空相应依赖更新，再准入关闭重开挑战。

Main 保留首次保存来源的命名空间与时钟作为原始链路事实；只有精确 Root、注册、会话、五阶段回执与原生时钟校验通过，才一次性采用私有 Engine 已验证的保存后新 Source 命名空间。Main 使用不透明注册句柄，先检查文件内容与身份，再关闭原文档并重开同一个文件。关闭前、关闭后及重开后的路径、文件身份和摘要必须一致，重新注册必须属于新的进程身份。Host 在挑战期限内连接轮换 token 的新只读 Device/Source，会话 epoch 递增；Ready 排在新 Source 事件之前。只有匹配 refresh ACK 后的新会话、新命名空间和重开后新读证明同一文件内容，Engine 才写入持久验证结果并完成原 Root。当前原生 peer 使用 `macos/{epoch}/wall` 标签：旧 challenge 与 Main 边界保持原会话标识，重开 Source 必须匹配新 manifest 的新 epoch 标识，不能复用旧标签；私有重连保持同一 SharedClock 起点。

冻结目录采用显式 catalog 来源，限定 TextEdit 01–10 的确切目标、用户所有权、目录与文件 dev/ino、不可由组或其他用户写入，以及单硬链接的普通文件。普通临时文档继续使用原私有目录规则，不能根据文件名自行获得 catalog 权限。重开后的会话不授予输入权限。

Stop、人工接管、超时、错误文件身份或内容、旧会话证据和迟到回调均不能完成 Root。只有已结算且来源为 Supervisor 的计划内 Stop 可以用于会话切换。Host 的整个本地连接、Hello 和 Ready 共用剩余期限，涵盖监听队列拥塞及部分帧等待。

## 验证记录

- [普通 Root 链路](../../artifacts/task-platform-mvp-20261017/first-save-root-flow-tests11.json)：13 项通过，15.688 秒。覆盖五次专用输入、首次保存 Attempt 结算、关闭重开、新会话只读验证、Root 持久完成；以及错误内容／文件身份、旧会话、Stop、迟到回调、Attempt 期限与依赖 ACK 超时不重放。
- [Rust workspace 整合](../../artifacts/task-platform-mvp-20261017/first-save-root-workspace-tests01.json)：70 个 target 共 1831 项通过、2 忽略，218.410 秒。之后的原生时钟修正仅影响 Engine/Host，二者 [all-target 复验](../../artifacts/task-platform-mvp-20261017/first-save-root-engine-host-tests02.json)覆盖 20 个 target、918 项全部通过，107.194 秒；其余八包未变证据继续适用。
- [严格 Clippy](../../artifacts/task-platform-mvp-20261017/first-save-root-clippy05.json)：workspace all-target 通过，42.121 秒；[专用模块格式检查](../../artifacts/task-platform-mvp-20261017/first-save-root-scoped-format-check04.json)通过。Source 混合文件仍有此前格式差异，未批量重排。
- [Host 回归](../../artifacts/task-platform-mvp-20261017/first-save-root-host-tests01.json)：117 项通过，33.998 秒，包括私有控制帧、连接总期限、拥塞与部分帧、超时后迟到回调。
- [Rust Source 回归](../../artifacts/task-platform-mvp-20261017/first-save-root-source-rust-tests01.json)：127 项通过，49.797 秒。
- [Main 回归](../../artifacts/background-ax-5bcdf9e4-2d3d-4468-adf0-9a7f92675a2e/first-save-root-main-clock-ts-suite02.json)：186 项通过，实耗 11.82 秒；同目录最终 Node 类型检查 `first-save-root-main-clock-node-typecheck02`、web 类型检查 `first-save-root-main-clock-web-typecheck01` 及 Electron 生产构建 `first-save-root-main-clock-electron-build04` 通过，分别实耗 4.88、2.17、2.37 秒。
- Native [Source](../../artifacts/task-platform-mvp-20261017/first-save-root-native-source-tests02.json) 330 项、[Device](../../artifacts/task-platform-mvp-20261017/first-save-root-native-device-tests01.json) 1566 项、[文档启动器](../../artifacts/task-platform-mvp-20261017/first-save-root-native-launcher-tests01.json) 21 项纯自测及严格 Swift 编译通过，分别耗时 40.785、44.907、2.780 秒。
- [Supervisor 真实进程回归](../../artifacts/task-platform-mvp-20261017/first-save-root-supervisor-tests02.json)：13 项通过，29.632 秒；新增取消方法补齐测试替身后通过，Stop 关联断言保持。
- [生成一致性](../../artifacts/task-platform-mvp-20261017/first-save-root-generated-check01.json)通过，1.743 秒。

本批最终检查与源码哈希由[checkpoint](../../artifacts/task-platform-mvp-20261017/first-save-root-local-checkpoint01.json)汇总。此前失败日志与父 checkpoint 保持原样。整合中修复了首次保存完成后的 Root 派发死路、旧通用依赖输出尚未确认时过早准入，以及测试夹具沿用旧 Source 身份、时钟与无关表格数据的问题。一次 Rust 编译因磁盘不足中断；仅清理本项目可再生成的旧测试可执行文件和已完成 Swift 构建的模块缓存，清理清单另行保存。

## 验收边界

本地测试使用真实 Engine/Core、确定性 Main/Source 和模拟原生后端；原生 Swift 检查为编译及纯自测。没有读取凭据、真实模型调用或桌面业务输入，不能据此声称实际 TextEdit 成功。真实保存面板目前仅支持严格闭合的英文同进程 sheet；其他布局及真实关闭重开仍待桌面验收。当前 SharedClock 仍使用系统时间与共享起点；系统校时、睡眠和真正单调时钟迁移不在本批通过范围。

正式原生业务成功仍为 0，原 100 fixture + 20 TextEdit、完整设计 §26/§28 与发行门不变，MVP 未完成。本批未提交或推送。
