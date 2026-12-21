# admin service

管理与操作配置面的后端。Admin 拥有应用注册、工作区 Skill 编辑与发布、
Canvas 设置和权益包；模型 Provider、外部模型凭据、模型调用、usage 与用户 token quota
统一由 [AI Gateway](../../apps/backend/services/ai-gateway/AGENTS.md) 所有。

[插件包](../ADR/agent-plugins.md)由产品选择，执行宿主按当前资源授权装配。Admin 只提供独立的工作区内容管理。

## Owner / 责任范围

- Admin 的表结构与资源清理意图见 [Admin 迁移](../../apps/backend/services/admin/migrations)，
  HTTP 用例见[路由装配](../../apps/backend/services/admin/internal/api/http/router.go)。
- 公开 HTTP API（Gateway 前置鉴权，路径 `/api/admin-server/*`）：
  - `/skills` —— Skill 工作区、文件懒加载、验证与发布
  - Canvas 设置与权益包管理
- 内部 gRPC API（端口 `9001`，Gateway 不代理）：
  - `ConfigurationService` —— 读取已发布 Skill 与 Canvas 设置
  - `BenefitPackageService` —— 查询与推进权益包工作流
  - 调用身份由进程固定的 `x-caller-service` metadata 注入，服务端按 RPC method 做 allowlist

Provider 管理 UI 通过 Gateway 转发到 AI Gateway 的 `/api/ai-gateway-server/*`；Admin
不会代理、复制或缓存 Provider/quota 状态。应用注册使用 `seed/apps.sql`。

## 域所有权

- **Skill package** —— PostgreSQL 文件树是编辑真相源，发布时原子覆盖唯一
  `skill_published_nodes` 快照；草稿通过 node 级 API + etag 更新，没有版本历史。
  Chat 只读取已发布且启用的快照。服务启动不访问 GitHub 或同步远程 Skill。

## 不负责

- 用户身份、租户、workspace 与成员关系（→ IAM）
- 模型 Provider 配置、Provider API key、连通性探测与默认模型 seed（→ AI Gateway）
- 平台级用户 token quota、usage/计费事实与余额（→ AI Gateway）
- 外部模型 HTTP/SSE 调用和协议适配（→ AI Gateway）
- Agent Turn/Step、prompt、tool loop、取消与恢复（→ Runtime）
- MCP 执行与 cleanup（→ Runtime / Local App Server worker）

## 加密 / 密钥管理

| 配置项 | 唯一用途 | 生成方式 |
|---|---|---|
| `ADMIN_SECRET_KEY` | 加密 Admin 自有的 权益包密钥 | URL-safe base64 编码的 32-byte 随机密钥 |

Provider credential 不使用 `ADMIN_SECRET_KEY`。`AI_GATEWAY_SECRET_KEY` 与 seed-only
`ARK_API_KEY` 只注入 AI Gateway；上层服务只能获得短期 opaque invocation grant 和 Gateway URL。
轮换 `ADMIN_SECRET_KEY` 只影响 Admin 自有密文，不能用于读取或重加密 Provider credential。

## 入口文件

- `cmd/server/main.go` — Go HTTP/gRPC server
- `cmd/openapi/main.go` — 校验 Go binding 的 canonical SHA，并输出 design-first OpenAPI 3.1 artifact
- `internal/api/http/` — Admin 公开 HTTP handlers
- `internal/api/rpc/` — Skill、Canvas settings 与 benefit-package RPC adapter
- `internal/application/` — Admin 业务编排与授权
- `internal/infrastructure/crypto/` — Admin 自有 secret 的 versioned AES-256-GCM envelope
- `internal/infrastructure/aigateway/` — 只读调用 AI Gateway catalog 的 typed client；不形成 Provider facade
- `internal/infrastructure/persistence/` — Admin PostgreSQL repositories
- `internal/api/generated/adminapi/` — OpenAPI 生成的 wire types 与路由

## 关键约束

- Admin 调用 Storage 与 AI Gateway 的 `RPC_TIMEOUT` 默认为 60 秒，必须为正值。`SHUTDOWN_TIMEOUT` 仅控制停机，HTTP 请求头读取限时 10 秒。
- 入站调用方只有 Canvas 和 Chat。
- RPC adapter 校验 caller allowlist，application 同时校验 `tenant_id` 与 `workspace_id`，不允许跨作用域读取。
- Admin schema、Proto、OpenAPI 与 seed 中不得重新出现 Provider 或 quota 的第二份模型。
- Admin 不持有 `ARK_API_KEY`、不解密 Provider credential，也不直接访问外部模型站点。

## 当前实现边界

Go HTTP handler 只覆盖公开 Admin API；所有跨服务能力由生成的 gRPC server interface 显式实现。
Provider CRUD、`ProviderService`、Provider 表/seed/probe 和 consumer fallback 已删除。
