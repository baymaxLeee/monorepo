# 后端

- 按[服务分层](../../docs/ADR/architecture.md)维护依赖边界。[services.yaml](../../services.yaml)决定角色、端口、公开路径、出站绑定、数据库和 OpenAPI 产物。新增服务先读[接入流程](../../.agents/playbooks/new-microservice.md)。
- 类型化调用按[内部 API](../../docs/ADR/inner-api-transport.md)走 Proto/gRPC。HTTP、流、MCP 保留原协议。异步事件走共享契约。生成类型止于适配层。
- `libs/` 只共享有两个真实使用方的基础能力，安全或协议必须集中时记录理由。不为语言对称建包，不共享业务模型。
- Go 遵守[平台决策](../../docs/ADR/go-service-platform.md)、`go-platform.json`、`go.work` 和独立 `go.mod`。保持 `GOWORK=off go mod tidy -diff` 有效，改查询重生成 sqlc。Node 用根 Oxc 与 TS7，无 DOM。Python 用根 Ruff 与逐项目 strict mypy。禁加平行工具栈。
- 测试跟随实现放 `*_test.go`、`*.test.ts` 或 `test_*.py`。单测不依赖本地环境文件、计费模型或运行中的数据库。SQL、事务、迁移与传输另验真实边界。
