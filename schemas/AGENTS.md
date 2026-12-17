# 跨服务与跨栈契约

字段和协议归这里，实现归服务或声明的库。对具体 Proto 或 OpenAPI 文件运行 `just context <path>` 查可编辑源、生成物和调用方。改契约同步迁移两端，删除旧定义，运行 `just sync` 与双方测试，`just sync-check` 查漂移。

- HTTP 仅 `openapi/admin-server.json` 直接编辑。其余从生产服务导出。用 `just openapi-changes <base>` 审查差异。
- Proto 编辑版本包，通过 Buf lint 和格式检查，`just gen-proto` 生成各语言绑定。适配器留在基础设施边界。新事件在 `events/` 用版本文件名，从服务规范链接。
- Chat 流、SSE 自定义字段、`data-*` 或 `onData` 先读[消息协议](streaming/chat-uimessage-stream.md)。优先原生 AI SDK parts 和 metadata，不复制类型或自建合并协议。确需扩展时同步登记协议与 [运行时 schema](streaming/chat-ui.ts) 并重生成两端。
- 画布 SSE 走独立[事件协议](streaming/canvas-events.md)。事件与流须验证 schema、生产映射、消费、失败与未知版本。
