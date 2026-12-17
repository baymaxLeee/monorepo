# Canvas 服务

维护项目、画布正式图、媒体作业及事件顺序。改图先读[投影决策](../../../../docs/ADR/0077-canvas-event-projection.md)与[事件协议](../../../../schemas/streaming/canvas-events.md)。

- 服务端与 worker 写入都经过[同一事务](internal/infrastructure/persistence/transaction/transaction.go)。外层提交前每个有变化的画布写一次事件。事件失败回滚业务写入，保存点回滚不留事件。
- 快照负责初始化和恢复，SSE 只传增量。签名地址不写持久日志。断开订阅不取消生成任务，Chat 流不承载图复制。
- 用[事务与事件测试](internal/infrastructure/persistence/canvasnode/events_integration_test.go)验证回滚、顺序和重连，协议变化联验前端 Canvas。
