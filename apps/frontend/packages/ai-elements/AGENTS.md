# AI 界面组件

`src/AiChat` 放上游组件，`src/Conversation` 负责[会话与流组合](../../../../docs/ADR/chat-ui-protocol.md#12-ai-elements-的组合边界)，`src/PromptInput` 独立导出。保留 AI SDK 原生 parts。改流先读[Chat 协议](../../../../schemas/streaming/chat-uimessage-stream.md)。

- 按 [CLI 流程](README.md)用 `just ai-add @ai-elements/<name> --dry-run` 或 `--view` 查官方源，不凭记忆重写。
- 旧注册表的 Radix hooks 和 `asChild` 需人工适配到 Base UI 和公开导入。审全量差异，不覆盖共享组合、主题或弹层。
- 改公开属性或子路径联验消费者。验证恢复、工具交互和失败状态中实际受影响的分支。
