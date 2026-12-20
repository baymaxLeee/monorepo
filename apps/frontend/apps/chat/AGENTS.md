# Chat 微前端

维护 `/platform/chat/*`。Web 与 Electron 复用云端路由、历史、会话框架、编辑器、消息与检查器。路由可注入本地或云端状态，不替换共享界面和审批行为。

- 使用 `useChat`、`DefaultChatTransport` 和[原生消息](../../../../docs/ADR/chat-ui-protocol.md#5-消息模型校验与持久化)。流传输和响应元数据才用自定义 fetch。改 `data-*` 或 `onData` 先读[流契约](../../../../schemas/streaming/chat-uimessage-stream.md)。
- [云端恢复](../../../../docs/ADR/chat-stream-resumption.md#生命周期与故障语义)以 PostgreSQL journal 为准。持久消息加载后只续活动 run。`active-detached` 重试轻量 GET，`idle` 水合一次。不引入浏览器消息缓存、Redis 重放或第二份流日志。
- 刷新或切路由只解订阅，主动停止才请求取消。问答和审批通过 Runtime 的交互接口提交给发起请求的会话，不回传整条助手快照或服务端工具结果。
- 高频消息订阅留在 transcript，外壳、面板、输入框和 Store 只读必要派生状态。联跑 `just test frontend/@repo/ai-elements` 验证恢复与取消。
