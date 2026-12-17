# 云端 Runtime 宿主

维护 [Session、Turn、Item 与工作区事实](../../../../docs/ADR/session-runtime.md)。通过 `createSessionRuntime` 注入云端执行与持久化，不复制共享内核，不把交互 Turn 交给 Workflow。产品呈现归 Chat。

- 先查幂等再判断冲突，同键异参拒绝。每个 Session 最多一个活动 Turn。日志事务原子消费 Delivery、启动 Turn、认领 attempt。只有获胜者启动执行。
- 按 attempt epoch 隔离写入。进程丢失不足以撤销写权限。验证竞争、旧写者、取消与恢复，未跑 PostgreSQL 集成须说明。
- 普通工具和产物走 Sandbox，访客无业务凭据。搜索与生成走 [Tools](../../../../docs/ADR/durable-execution.md)。分别使用 Chat 取得的模型和工具授权。只传不透明工具授权，不从 Admin 查媒体凭据。
- 异步工具保持准入至终态，取消传到持久任务。跨 Storage 和 Tools 保留素材类型、操作身份与归属，联验本地宿主。
