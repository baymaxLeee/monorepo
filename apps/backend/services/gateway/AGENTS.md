# Gateway

无状态公网入口，只做鉴权、[身份传递](../../../../docs/ADR/identity-and-configuration.md)、CORS、限流、日志、追踪和反向代理。不存业务状态，不聚合业务。

- 按 `/api/<service-name>/*` 剥离服务前缀再代理，不枚举业务路由，不暴露 Runtime 内部角色。保留 W3C traceparent、tracestate 和 baggage。
- 仅 `/api/telemetry-server/rum/*` 允许匿名写，有有效令牌仍传身份。验证匿名、鉴权失败与跨作用域拒绝。
- 代理与流式请求禁止重试，验证取消和已发出响应。仅请求所有者可重试幂等、非流式连接故障。边缘错误用 RFC 7807，保留 Retry-After 等必要头。
