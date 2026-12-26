# TextEdit 首次 Save As 本地实现批次

用户要求继续本地实现首次 Save As 和保存后注册转换，桌面测试稍后进行。本批不进行 GUI、AX 业务输入、模型调用或凭据读取；原 100 fixture +20 TextEdit 与完整设计 §26/§28 验收门保持不变。

## 本地实现

- 独立五阶段契约：编辑 receiver、打开 Save 面板、设置目录、设置文件名、提交 Save。每步绑定当前 Root/revision/epoch、Attempt、同一 Source watch/read/身份边界、原未保存文档注册、精确进程出生身份及窗口。
- 每阶段一次性授权与实际 Completed receipt 绑定；Unknown、过期、顺序错误和重放不推进。Source 读必须发生在上一动作及 receipt 之后；提交时间与动作期限均须落在 grant 窗口内。
- 保存完成证明以两次 AXDocument 读取夹住最终 AXValue 读取：`document_before <= value_observed <= document_after`，还需没有活动 Save 面板和连续观察身份。绝不从 `.txt` 扩展名推断纯文本格式。
- Main 用原可信目录身份、固定目录项、精确 UTF-8 内容、稳定文件身份及安全权限复核磁盘结果；拒绝符号链接、多硬链接和目录替换。核验前后再检查文件，签发新 file-backed 注册，撤销旧 untitled 注册。相同 untitled 注册最多签发一个 first-save flow，失败后不会自动重新授权。
- Source 使用独立 typed first-save event，不将局部 AX 读升级为完整通用 StructureSnapshot。原生 watch 在首次保存后保持同一进程及身份边界，不因初始的“目标文件不存在”条件消失而重启。

## 产品边界

这些是本地模块与私有协议能力，当前普通 Tasks/Root admission、DeviceMain 专用派发及 NativeSession 调用者尚未全部接通。目录仍保持首次保存任务不可执行；不能将纯模块测试视为真实 TextEdit 完成。当前原生面板 reader 仅支持英文、同 PID、owner 的唯一直接 AXSheet，以及目录/文件名可读写 AXTextField 和唯一 Save 按钮；常见系统布局如果没有这样的目录字段会明确拒绝，需要后续真实观察后实现对应交互。原生面板布局、跨进程 sheet、富文本转纯文本和实际关闭重开尚无桌面验收。本批不开放通用 AX 输入或借用 file-backed Save 权限。

## 验证

最终检查、耗时、源码摘要和保留失败以本批 checkpoint 为准；所有产物位于 `artifacts/task-platform-mvp-20261017/first-save-*`。当前业务成功数仍为 0，MVP 未完成。

已通过的本地检查：

| 范围 | 结果 | 耗时与证据 |
| --- | --- | --- |
| Main 冻结目录、授权流与文件转换 | 77 项通过 | `first-save-main-focused-tests03.json`，0.869s |
| 桌面 Node/Web 类型与构建 | 通过 | `first-save-main-final-typecheck04.json`，5.237s；`first-save-desktop-build02.json`，1.864s |
| Rust contracts / Engine / Host | 单元分别 285（另2 ignored）/596/99 通过；对应 integration 阶段通过 | `first-save-final-rust-tests04.log`；本次整体退出非0源于后续 Source 两处字段顺序断言，不能称为单次全绿 |
| Source Rust 最终完整回归 | 124 项通过，包含 edited receiver 的 Unix→会话时间转换 | `first-save-source-final-tests05.json`，47.535s；显式启用 `serde_json/preserve_order` 覆盖联合特性 |
| 四个受影响包 all-target 严格 Clippy | 通过 | `first-save-final-clippy03.json`，11.405s |
| TS 生成一致性 | 通过 | `first-save-types-check02.json`，0.490s；schema/fixture一致性由上方契约 integration 覆盖 |
| Native Source 严格构建与纯自测 | 328 项通过 | `first-save-source-native-check06.json`，33.736s |
| Native Device 严格构建与纯自测 | 1560 项通过 | `first-save-device-native-check06.json`，35.376s |

独立评审推动修复：Main 同注册重复建流、Source 嵌套内容时间戳漏转换、Device Root/会话/snapshot/evidence ID 未完全绑定、Source/Device 标签与角色比较不一致，以及 panel 阶段缺少当前未保存状态和内容复验。Device 当前还需普通专用 purpose/admission/派发接入；其私有授权接口和纯测试不能替代此缺口。

初始失败全部保留，包括 disk ENOSPC、Rust exhaustive match/契约 fixture、旧互斥文案断言、JSON字段顺序、TS narrowing、Swift SDK常量/闭包声明顺序/类型与自测入口错误。后续结果只覆盖明确修复后的相关检查。按用户此前授权清理本项目闲置 `.rlib/.rmeta`，保留源码、依赖、原生二进制和所有验收证据；删除清单为 `first-save-clean-build-manifest01.json` 与 `02.json`，清理前后 Git status 相同。
