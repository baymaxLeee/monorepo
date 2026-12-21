# 共享执行内核

本包任何变更，包括小修复，提案、实现和验收前都须完成[三方源码核验](../../.agents/skills/refactor/references/core-runtime.md)。先报告版本、符号与证据，缺核验停止对应路径。

## 只保留一套决策

- 按[内核职责](../../docs/ADR/agent-runtime.md#所有权与模块边界)维护 Turn、ModelRun、Call、Interaction、投递、上下文与工具。禁止可配置 Agent/Bot、工厂、profile、解析后的 Agent 契约、按 Agent 选能力，以及第二套循环、权限、提示词或工具协议。
- [Session](../../docs/ADR/session-runtime.md#决定) 由 `runSessionLoop` 受理或恢复。`SessionExecution.next` 等待发布方追到已提交的日志前缀，`driveKernel` 决定下一步。两端按日志位置跟进其他句柄的提交。
- 模型每次只采样一步。保留 AI SDK 原生模型、消息、工具调用与结果、供应商工具、UIMessage、产物和取消语义。本地审批按[持久交互](../../docs/ADR/tool-execution-and-interactions.md#规范生命周期)恢复，不靠 SDK execute 续跑。
- 终端与进程归一个逻辑 Turn。停止、失败和完成都关闭句柄。后续 Turn 不复用旧 `session_id`，仅显式持久 Job 可跨 Turn。

## 宿主接入

- 云端和本地经 `createSessionRuntime` 注入模型、沙箱、持久化、进程、观测与真实领域能力。内核不引服务源码、数据库、Electron、凭据、配置查询、Storage 或宿主文件系统。仅公开根 API，测试入口限宿主测试。
- 内核定义规划、Code Mode、[插件发现](src/tools/discovery/load-plugin.ts)、[技能加载](src/tools/discovery/load-skill.ts)和工具搜索。只接收获准的元数据与读取端口，按调用签发时的日志位置投影工具，不识别具体插件。
- [插件声明、技能资源和执行适配](../../docs/ADR/agent-plugins.md#插件作者入口)归 `@repo/agent-plugins`。插件注册、宿主授权范围内的选择与生命周期、默认能力组装和产品示例归 `@repo/agent-product`。
- [长期记忆](../../docs/ADR/long-term-memory.md)的文档、工具、上下文与维护提示归内核。宿主绑定授权范围和存储端口，不经插件目录。
- [产品工具](../agent-product/src/catalog.ts)共享名称、输入输出、暴露、发现文本、策略、UI 元数据和可见生命周期。重名拒绝，宿主不重列、遗漏或重定义清单。长媒体工具经 `tool_search` 发现后调用。图片接受图片参考，视频接受图、视频和音频参考。共享层只处理句柄与 MIME，供应商限制归实现端。
- 工具变更联验两端目录与交互。公共生命周期、清单或协议变化跑 `just test shared/runtime-core`、两端宿主测试与构建、`just lint`。
