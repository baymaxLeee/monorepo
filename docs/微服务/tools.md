# Tools

平台工具服务以单独身份运行。接口见 [OpenAPI](../../schemas/openapi/tools-server.json)，任务持久化、交付及切换见[任务决策](../ADR/durable-execution.md)。公网用户从 Gateway 的 `/api/tools-server` 进入，云端 Runtime 使用内部 HTTP。两者均须通过工作负载和操作主体校验。任务归属同时包含调用服务、用户、租户、工作区及操作引用。同一用户在两个入口使用相同引用时，各自受理和取消，互不覆盖。

| POST 操作 | 行为 |
| --- | --- |
| `/search` | 使用服务端的搜索配置，返回受限结果 |
| `/generations/references` | 为给定操作及素材槽生成 Storage 上传计划 |
| `/generations` | 校验输入和上传，受理或等待同一任务并返回终态 |
| `/generations/cancel` | 按调用方与主体取消，涵盖先取消后受理 |

开发由 `pnpm --dir apps/backend/services/tools dev` 启动。生产通过 `just build tools` 生成独立的 Nitro 产物。生产镜像仅包含产物和 Node 启动入口，同一份 World 依赖用于数据库初始化和运行。服务监听 8011。`/readyz` 报告启动状态、PostgreSQL 与 Workflow World。音视频参考要求 `PUBLIC_GATEWAY_URL` 对供应商可达，无公网入口时图片可用授权的内联缩略图。在独立的已迁移 PostgreSQL 上以 `TOOLS_POSTGRES_INTEGRATION=1 just test backend/tools` 验证并发取消和主体隔离。搜索配置由 Tools 持有，外部生成模型密钥由 AI Gateway 持有。不得把素材、签名地址或凭据写进日志。
