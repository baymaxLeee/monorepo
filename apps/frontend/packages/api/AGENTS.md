# 前端 API

- `index.ts`、`src/*-server.ts` 是生成物。普通操作从 `@repo/api/<service>` 导入，包根仅提供运行时辅助。按[契约规则](../../../../schemas/AGENTS.md)改源，离线 `just sync` 校验、格式化后原子发布。用 `just sync-check` 查漂移。
- [共享 Axios](../../../../docs/ADR/frontend.md#包与运行时)统一请求、刷新协调与默认错误通知。会话和凭据归 Platform。禁另建端点常量、类型、包装、兼容别名、响应重塑或服务聚合。
- 仅生成操作无法表达的 SSE、流、blob、跳转或签名地址等保留专用辅助。验证错误传播、并发刷新、取消和消费方类型。
