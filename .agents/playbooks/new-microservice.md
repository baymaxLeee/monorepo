# 接入后端服务

先明确独立部署的理由、职责、运行时、公开性、出站授权、数据归属和失败恢复。仅整理目录不拆服务。对照[服务规则](../../apps/backend/services/AGENTS.md)与[架构决策](../../docs/ADR/architecture.md)选同运行时的现有服务，先用 `just check-repo` 检查依赖方向。

## 建立项目

在 `apps/backend/services/<name>` 保留独立依赖清单、配置样例、Dockerfile 与 AGENTS。将脚手架说明换成本地数据归属、关键约束、决策链接与验证入口。仅在拥有数据库且任务包含结构变化时加迁移。

- Python 用 `just new-service <name>` 建未注册骨架。`src/main.py` 暴露服务，bootstrap 装配，`api/http/routes` 做适配，application 按资源组织用例和契约。domain 只放真实领域策略，infrastructure 放存储与外部客户端。配 pytest 和离线 OpenAPI 导出。
- Go 遵循[服务模板](../../docs/开发规范/go-services.md)与[平台决策](../../docs/ADR/go-service-platform.md)。每个进程角色独立命令。数据库服务需 pgx 池、sqlc 配置、命名 SQL 与生成代码。不要复制旧 ORM、替代路由器、手动环境解析或自建追踪。
- Node 使用根 Oxlint、仓库锁定的 `@typescript/native/bin/tsc` 与 `node:test`。不要添加本地工具配置。

## 注册与验证

1. 在 [services.yaml](../../services.yaml) 登记端口、角色、路由、绑定与协议、数据库和 OpenAPI。同步语言 workspace、后端 justfile、Procfile.dev、开发地址、配置样例和按需数据库初始化。仅公开服务接网关，内部接口仍须认证。
2. 按[契约规则](../../schemas/AGENTS.md)同步 OpenAPI、Proto 或事件。复用生成客户端。按[部署规则](../../infra/AGENTS.md)更新 K8s base 与两套 overlay、单 VPS Compose 和 DB 初始化、镜像工作流、回退与排空策略。更新[服务索引](../../docs/微服务/index.md)和所属说明。
3. 运行下列检查，实际走通适用的网关路由、绑定调用与拒绝路径。避免只有编译通过，没有行为测试。

```text
just install
just up
just sync
just lint
just test backend/<name>
just build
just dev
```

部署清单单独验证，Compose 解析结果不输出凭据。

```sh
kubectl kustomize --load-restrictor=LoadRestrictionsNone infra/k8s/overlays/dev
kubectl kustomize --load-restrictor=LoadRestrictionsNone infra/k8s/overlays/prod
docker compose -f infra/single-vps/docker-compose.prod.yml config --quiet
```
