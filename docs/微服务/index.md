# 微服务

查服务端口、数据库、公开路径与出站协议，读取 [services.yaml](../../services.yaml) 对应服务项。
查业务归属，读取[领域模型](../领域模型/index.md)。修改服务前运行 `just context apps/backend/services/<service>` 获取目录规则和测试入口。

## 开发入口

- [服务规则](../../apps/backend/services/AGENTS.md)与[服务分层决策](../ADR/architecture.md)定义依赖方向和装配边界。
- [内部 API 传输决策](../ADR/inner-api-transport.md)说明 RPC、HTTP、SSE 与 MCP 的适用边界和调用方身份。
- [数据库迁移规范](../开发规范/database-migrations.md)说明增量升级、回退和恢复流程。
- [新服务 playbook](../../.agents/playbooks/new-microservice.md)列出注册、部署与验证入口。

## Gateway

- 服务目录和服务名统一为 `gateway`。
- gateway 负责路由、认证边界、CORS、结构化请求日志、反向代理、边缘限流
  和 trace 传播。鉴权拒绝、鉴权依赖不可用、限流或计数失败时，中间件终止 Gin 处理链。
  这些请求不会进入下游代理。限流窗口由中间件定义，Redis 适配器执行计数。
- 日志关联与跨服务 trace 统一使用 W3C `traceparent`；gateway 生成或透传后
  写回响应并继续传给下游服务，不维护私有 trace header。
## Telemetry

前端观测 SDK 把 RUM 事件写入 `/rum/batch`，Telemetry 在 PostgreSQL 保存事件并提供错误与性能查询。运维 trace 通过 Collector 导入 ClickHouse，Telemetry 的 `/ops/traces` 读取这条链路。排查缺失事件时，应按数据类型定位存储和采集入口。[Telemetry 路由](../../apps/backend/services/telemetry/internal/api/http/router.go) · [单 VPS Collector 配置](../../infra/single-vps/otel-collector.yaml)

## 服务文档

- [iam](./iam.md)
- [admin](./admin.md)
- [canvas](./canvas.md)
- [storage](./storage.md)
- [chat](./chat.md)
- [knowledge](./knowledge.md)
- [runtime](./runtime.md)
- [ai-gateway](./ai-gateway.md)
- [tools](./tools.md)
- [Runtime Sandbox 运行规范](./sandbox.md)
