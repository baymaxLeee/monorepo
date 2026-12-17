# Telemetry

按[观测边界](../../../../docs/ADR/operations.md#观测)区分 PostgreSQL 的 RUM 写入与看板、ClickHouse 的运维 trace 查询。保留各自的存储和留存策略。导出路径归[采集器](../../../../infra/single-vps/otel-collector.yaml)。

- 仅 `/rum/batch` 允许匿名写。身份来自 Gateway，不信任前端报送的用户字段或管理员标记。看板与 `/ops/*` 必须鉴权并限制作用域。
- 校验、脱敏、采样与指纹归应用层。HTTP 处理器不直接查询数据库。覆盖匿名与登录态、脱敏和存储故障。
