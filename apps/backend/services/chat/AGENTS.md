# Chat 服务

拥有云端会话产品元数据、反馈和到单一 [Runtime Session](../../../../docs/ADR/session-runtime.md) 的持久映射。创建跨服务会话须使用 Runtime 幂等机制。

- 鉴权后代理消息、文件、审批和执行请求。透传[消息流](../../../../schemas/streaming/chat-uimessage-stream.md)，测试断连与取消。禁本地执行工具、保存运行日志或引入模型、沙箱和工作流实现。
- 解析产品选择，获取不透明的模型与工具授权。设备推理和媒体请求不得经 Chat 转发。
- 服务和 OpenAPI 入口分别在 `cmd/server` 和 `cmd/openapi`。改打包入口跑 `just build chat`。
