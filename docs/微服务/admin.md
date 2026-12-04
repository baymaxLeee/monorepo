# admin service

管理 & 配置面板的后端。除了技能等业务对象外，admin 还是
"第三方集成"的唯一所有者 —— 当前最重要的就是 LLM Provider。

## Owner / 责任范围

- Admin 拥有应用注册、模型 Provider、Skill 编辑与发布、插件目录与安装、Canvas 设置和权益包。表结构与资源清理意图见 [Admin 迁移](../../apps/backend/services/admin/migrations)，对应 HTTP 用例见[路由装配](../../apps/backend/services/admin/internal/api/http/router.go)。

- 公开 HTTP API（gateway 前置鉴权，路径 `/api/admin-server/*`）：
  - `/providers` —— LLM Provider 管理（CRUD、`set-default`、`test`）
  - `/skills` —— Skill 工作区、文件懒加载、验证与发布
  - `/agent-plugins` —— immutable release 发布、workspace 安装/启停/卸载；secret 只写不回显
- 内部 gRPC API（端口 `9001`，gateway **不**代理）：
  - `ProviderService` —— 读取工作区 provider 快照与模型目录
  - `ConfigurationService` —— 读取已发布 Skill 与 Canvas 设置
  - `AgentPluginService` —— 按当前 actor/workspace 解析 activation 为 Turn snapshot 与内存 grant
  - `BenefitPackageService` —— 查询与推进权益包工作流
  - 调用身份由进程固定的 `x-caller-service` metadata 注入，服务端按 RPC method 做 allowlist

## 域所有权

- **Skill package** —— PostgreSQL 文件树是编辑真相源，发布时原子覆盖唯一
  `skill_published_nodes` 快照；草稿通过 node 级 API + etag 更新，没有版本历史。
  Chat 只读取已发布且启用的快照。服务启动不访问 GitHub 或同步远程 Skill。

- **`model_providers`** —— 所有 LLM 凭据的真相之源
  - `(tenant_id, workspace_id)` 作用域内多 provider 共存，聊天模型单个 default
  - `api_key` 以带版本 envelope 的 AES-256-GCM 密文落库（`api_key_enc`）；公开响应返回 `api_key_masked`
    （前 4 + 后 4 + 中间 `****`），明文仅在受 caller allowlist 保护的 ProviderService RPC 回传给 sibling
    服务消费
  - Provider 以 `model` 作为唯一模型标识与展示名，不保存独立名称或 vendor-specific
    请求体扩展；运行时请求参数由对应调用路径的显式契约负责。
  - 公开 Admin API 与表单用 `context_window_k` / `max_output_tokens_k`
    配置 chat 推理模型（`1K = 1024 tokens`，0.25K 步进）；非 chat Provider
    必须为空。数据库和内部 Proto 契约仍使用精确 token 整数，避免运行时单位换算。
  - `source=system_seed` 的 7 条 Ark Provider 由一次性 Admin bootstrap 原子 reconcile；
    仓库只保存模型、能力和 API root，统一 `ARK_API_KEY` 由部署密钥注入并在落库前加密。
    `source=operator` 的自定义 Provider 不受 seed 集合删除影响。

- **Agent plugins** —— Admin 只拥有 catalog/release/installation/configuration authority，不执行 MCP。
  release 由 canonical manifest digest 寻址且不可变；installation 固定 workspace、release、enabled、
  config、加密 secrets 与单调 revision。Chat/renderer 只能提交 `pluginId` 和 manifest 声明的非秘密
  bindings；resolve 校验 scope 后返回 Turn-frozen snapshot，connection grants 只供 Runtime/Desktop
  执行进程内存使用。本地和部署前的一次性 Admin bootstrap 使用 Admin 的发布逻辑将 Knowledge 和 Canvas 两个内置 release 加入目录。工作区管理员管理安装与启用，重跑同一版本保留选择。[Agent plugin ADR](../ADR/agent-plugins.md)

## 不负责

- 用户身份（→ iam）
- 业务流量本身（→ chat / 后续 LLM 消费服务）
- 大模型调用编排（→ runtime） —— admin 只配置 + 测连通
- MCP 连接、tool loop、取消与 cleanup（→ runtime / desktop utility process）

## 加密 / 密钥管理

| 配置项 | 用途 | 生成方式 |
|---|---|---|
| `ADMIN_SECRET_KEY` | AES-256-GCM 密钥；加密 Provider API key 与插件 installation secrets | URL-safe base64 编码的 32-byte 随机密钥 |
| `ARK_API_KEY` | Admin bootstrap 使用的统一 Ark 凭据；只存在于本地忽略配置或 SOPS operator secrets | 火山 Ark 控制台签发 |
非开发环境启动时的配置安全校验拒绝开发数据库配置与样本密钥。**轮换 `ADMIN_SECRET_KEY` 会让所有
已存 provider/plugin credential 不可解密** —— 必须配合"清空 + 重新录入"或自定义 re-encrypt 任务。

## 入口文件

- `cmd/server/main.go` — Go HTTP server
- `cmd/seed/main.go` — 一次性发布系统插件并 reconcile Ark Provider baseline
- `cmd/openapi/main.go` — 校验 Go binding 的 canonical SHA，并输出 design-first OpenAPI 3.1 artifact
- `internal/api/http/` — 公开 HTTP handlers
- `internal/api/rpc/` — Provider、Skill、Canvas settings 与 benefit-package RPC adapter
- `internal/application/` — 业务编排与授权
- `internal/infrastructure/crypto/` — versioned AES-256-GCM envelope 与脱敏
- `internal/infrastructure/persistence/` — PostgreSQL repositories
- `internal/api/generated/adminapi/` — OpenAPI 生成的 wire types 与路由

## 关键约束

- API key 永远不出公开 API 表面；前端的"编辑"对话框对 `api_key` 字段空值
  表示"保留旧值"。
- 插件 installation secret 永远不出公开 list/install response 或 Turn snapshot；只有 Admin resolve
  在受限内部 RPC 上生成 connection grant。
- `set-default` 在一个事务里把同 user 的旧默认置为 false。
- RPC adapter 校验 caller allowlist，application 同时校验 `tenant_id` 与 `workspace_id`，不允许跨作用域读取。

## 当前实现边界

Go HTTP handler 只覆盖公开 Admin API；所有跨服务能力由生成的 gRPC server interface 显式实现。
旧 internal HTTP path、token map 和 consumer-specific OpenAPI client 已删除。
