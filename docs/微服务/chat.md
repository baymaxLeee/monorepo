# Chat

Chat 是 Web 产品边界，不是 Agent Runtime。它保留产品 conversation 元数据、手动标题（自动标题由 Runtime 提供）、
以及 product conversation 到 Runtime Session 的映射；消息投影、Turn、Session
journal、工具、文件执行、Sandbox 和 detached durable Job 都由 [Runtime](runtime.md) 持有。

## 模块结构

Chat 沿用后端服务的模块聚合规范，但每层只保留产品层职责：

- `cmd/server/`、`cmd/openapi/`：服务与 OpenAPI 导出入口；
- `internal/api/http/`：`/conversations` 路由、请求校验、Gateway 身份解码、Runtime 请求与事件流转发、错误编码；
- `internal/api/rpc/` 仅接受 Runtime 对[记忆服务](../../schemas/proto/chat/v1/memory.proto)的读写请求。每次按就绪根会话核验当前成员和数据归属。
- `internal/application/`：产品 conversation 用例编排、Runtime Session 映射、代理授权与轮次接纳后的活跃时间更新；
- `internal/bootstrap/`：配置、依赖装配、健康检查与进程生命周期；
- `internal/infrastructure/`：Chat PostgreSQL repository。Runtime HTTP client 与能力解析由[共享宿主适配层](../../apps/backend/libs/inner-api-go/sessionhost)提供。

HTTP route 不直接访问 PostgreSQL 或拼装 Runtime workload identity；application 负责用例顺序，
infrastructure 负责数据库与内部 HTTP adapter。Chat 变薄只减少业务所有权，不取消原有 server
的 composition root、错误处理、健康检查和模块边界。

禁止在 Chat 中重新引入模型、`ToolLoopAgent`、run lease、Redis stream、Sandbox controller 或
Workflow。Chat 的执行类路由校验 product conversation scope 后，以 `X-Caller-Service: chat`
调用 Runtime `/v1/sessions`，使用 `KNOWLEDGE_MCP_GRANT_KEY` 签发[知识库资源授权](../ADR/agent-plugins.md)，与模型、Media、工作区 Skill 及 Memory 共同构成 tenant-neutral
Turn capability，并透明转发响应流和取消信号。proxy adapter 不向 Runtime 转发任何 `X-Auth-*`；
有需要时，Chat 从已鉴权的 scope 单独设置 `X-Authenticated-User-ID`。客户端请求头只透传 `Content-Type`、`traceparent` 与 `tracestate`，并始终覆盖调用方传入的
`X-Caller-Service`、`X-Internal-Token`，避免浏览器输入伪造 workload identity。

[会话续签](../../apps/backend/services/chat/internal/application/service.go)根据就绪会话的映射向 IAM 查询当前成员角色。恢复 Turn 时，与首次提交一样投影常用偏好和主题目录，供 Runtime 校验恢复摘要。[路由测试](../../apps/backend/services/chat/internal/api/http/router_test.go)覆盖角色变更、成员失效和记忆恢复。

## 数据与 API

Chat 升级至 `v1.0.0.2` 时移除旧画布主会话标记及相关索引和约束。`v1.0.0.1` 的 UP 和 DOWN 都保留供历史审计与重放。历史画布记录留在原库，只有 `plugin_bindings_source = none` 的个人会话允许查询、修改、分叉、执行与续签。画布从空会话开始，独立绑定见 [Canvas](canvas.md)。

Chat PostgreSQL 保存产品会话及其 Runtime 映射（`conversations`）和按租户、工作区、用户、主题隔离的文档（`memory_documents`）。[迁移 v1.0.0.3](../../apps/backend/services/chat/migrations/v1.0.0/v1.0.0.3.up.sql) 将原表封存为 `retired_user_memories`。新应用不读取、迁移或写入旧记录。新表有数据时禁止直接回滚。部署需一起更新 Chat、Runtime、Canvas 与 Web 的契约，先应用 Chat 迁移并开通内网 RPC。

云端助手评分使用已鉴权的 `GET/PUT /feedback/{session_id}`。本地评分由 App Server 存放在本机 SQLite，不创建产品 conversation 或访问 Chat 数据库。[Chat 基线](../../apps/backend/services/chat/migrations/v1.0.0/v1.0.0.0.up.sql)中的评分与待投递事件只引用云端 conversation，分析事件由云端产品直接标记来源。

写票、改票和撤销在同一事务中更新 `message_feedback_outbox`。配置 ClickHouse 导出的环境由 Chat 后台批量投递；不可用时保留待发送记录。分析读取 `chat_analytics.message_feedback`，该视图按版本取最新评分并排除撤销，含投票的云端会话删除后也会移除相应评分。该表独立于 OTel trace 保留策略。

- `POST /conversations`：先持久化带请求键的产品会话和 Runtime 请求，再绑定返回的 Session ID；分叉沿用同一流程。`POST /conversations/{conversation_id}/forks` 需要 `message_id` 和 `request_id`，重试复用同一请求键。成功返回分支 `id`、`source_conversation_id` 和 `source_message_id`。
- `GET/PATCH /conversations/{id}`：按用户、tenant、workspace 查询产品会话；详情合并 Runtime 投影，手动标题写入 Chat；
- `DELETE /conversations/{id}`：先保存删除意图，Runtime 确认成功或返回 404 后才移除映射。失败保留意图，重试仍定位同一 Session；
- `/conversations/{id}/*` 执行路由：把 product id 映射为 Runtime Session id 后流式代理；
- `GET /memories` 返回当前用户的云端文档，`DELETE /memories/{version}` 只清除所见版本。工具通过内网 RPC 维护文档，按[共享记忆规则](../ADR/long-term-memory.md)加载。
- Chat 只代理云端产品会话。原生本地执行沿[本机平台路径](../ADR/local-app-server.md)访问各资源所有者。

Chat 对外保留 `/conversations` 契约；Runtime 内部契约使用 `/v1/sessions`。边界、生命周期和三角色
部署见 [Session Runtime ADR](../ADR/session-runtime.md)。

验证：`just test backend/chat`、`just build chat`、`just sync` 和 `just check-repo`。
