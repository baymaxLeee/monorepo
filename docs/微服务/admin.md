# admin service

管理与操作配置面的后端。Admin 拥有应用注册、Skill 编辑与发布、插件目录与安装、
Canvas 设置和权益包；模型 Provider、外部模型凭据、模型调用、usage 与用户 token quota
统一由 [AI Gateway](../../apps/backend/services/ai-gateway/AGENTS.md) 所有。

[本地插件解析](../ADR/agent-plugins.md)使用受鉴权的 `POST /agent-plugins/resolve`。只解析用户显式选择的可用平台 release，拒绝系统插件及需要工作区密钥的插件，响应禁止缓存。空选择和个人插件在本机完成。云端继续使用内部 RPC。

## Owner / 责任范围

- Admin 的表结构与资源清理意图见 [Admin 迁移](../../apps/backend/services/admin/migrations)，
  HTTP 用例见[路由装配](../../apps/backend/services/admin/internal/api/http/router.go)。
- 公开 HTTP API（Gateway 前置鉴权，路径 `/api/admin-server/*`）：
  - `/skills` —— Skill 工作区、文件懒加载、验证与发布
  - `/agent-plugins` —— immutable release 发布、workspace 安装/启停/卸载；secret 只写不回显
  - Canvas 设置与权益包管理
- 内部 gRPC API（端口 `9001`，Gateway 不代理）：
  - `ConfigurationService` —— 读取已发布 Skill 与 Canvas 设置
  - `AgentPluginService` —— 按当前 actor/workspace 解析 activation 为 Turn snapshot 与内存 grant
  - `BenefitPackageService` —— 查询与推进权益包工作流
  - 调用身份由进程固定的 `x-caller-service` metadata 注入，服务端按 RPC method 做 allowlist

Provider 管理 UI 通过 Gateway 转发到 AI Gateway 的 `/api/ai-gateway-server/*`；Admin
不会代理、复制或缓存 Provider/quota 状态。Admin seed 只发布 Admin 自有的系统插件，不再
写入模型 Provider。

## 域所有权

- **Skill package** —— PostgreSQL 文件树是编辑真相源，发布时原子覆盖唯一
  `skill_published_nodes` 快照；草稿通过 node 级 API + etag 更新，没有版本历史。
  Chat 只读取已发布且启用的快照。服务启动不访问 GitHub 或同步远程 Skill。

- **Agent plugins** —— Admin 只拥有 catalog/release/installation/configuration authority，不执行 MCP。
  release 由 canonical manifest digest 寻址且不可变；installation 固定 workspace、release、enabled、
  config、加密 secrets 与单调 revision。Chat/renderer 只能提交 `pluginId` 和 manifest 声明的非秘密
  bindings；resolve 校验 scope 后返回 Turn-frozen snapshot，connection grants 只供 Runtime/Desktop
  执行进程内存使用。本地和部署前的一次性 Admin bootstrap 使用 Admin 的发布逻辑将 Knowledge 和
  Canvas 两个内置 release 加入目录。工作区管理员管理安装与启用，重跑同一版本保留选择。
  详见 [Agent plugin ADR](../ADR/agent-plugins.md)。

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
| `ADMIN_SECRET_KEY` | 加密 Admin 自有的 plugin installation 与 benefit/config secrets | URL-safe base64 编码的 32-byte 随机密钥 |

Provider credential 不使用 `ADMIN_SECRET_KEY`。`AI_GATEWAY_SECRET_KEY` 与 seed-only
`ARK_API_KEY` 只注入 AI Gateway；上层服务只能获得短期 opaque invocation grant 和 Gateway URL。
轮换 `ADMIN_SECRET_KEY` 只影响 Admin 自有密文，不能用于读取或重加密 Provider credential。

## 入口文件

- `cmd/server/main.go` — Go HTTP/gRPC server
- `cmd/seed/main.go` — 一次性发布系统插件
- `cmd/openapi/main.go` — 校验 Go binding 的 canonical SHA，并输出 design-first OpenAPI 3.1 artifact
- `internal/api/http/` — Admin 公开 HTTP handlers
- `internal/api/rpc/` — Skill、Canvas settings、plugin 与 benefit-package RPC adapter
- `internal/application/` — Admin 业务编排与授权
- `internal/infrastructure/crypto/` — Admin 自有 secret 的 versioned AES-256-GCM envelope
- `internal/infrastructure/aigateway/` — 只读调用 AI Gateway catalog 的 typed client；不形成 Provider facade
- `internal/infrastructure/persistence/` — Admin PostgreSQL repositories
- `internal/api/generated/adminapi/` — OpenAPI 生成的 wire types 与路由

## 关键约束

- Admin 调用 Storage 与 AI Gateway 的 `RPC_TIMEOUT` 默认为 60 秒，必须为正值。`SHUTDOWN_TIMEOUT` 仅控制停机，HTTP 请求头读取限时 10 秒。
- 入站调用方只有 Canvas 和 Chat。Knowledge 的[资源授权](../ADR/agent-plugins.md)使用 `KNOWLEDGE_INTERNAL_API_TOKEN`。Compose 与 Kubernetes 引用现有 Knowledge 凭据，本地凭据同步工具一并更新。轮换时同步重启签发端和接收端。

- 插件 installation secret 永远不出公开 list/install response 或 Turn snapshot；只有 Admin resolve
  在受限内部 RPC 上生成 connection grant。
- RPC adapter 校验 caller allowlist，application 同时校验 `tenant_id` 与 `workspace_id`，不允许跨作用域读取。
- Admin schema、Proto、OpenAPI 与 seed 中不得重新出现 Provider 或 quota 的第二份模型。
- Admin 不持有 `ARK_API_KEY`、不解密 Provider credential，也不直接访问外部模型站点。

## 当前实现边界

Go HTTP handler 只覆盖公开 Admin API；所有跨服务能力由生成的 gRPC server interface 显式实现。
Provider CRUD、`ProviderService`、Provider 表/seed/probe 和 consumer fallback 已删除。
