# 当前架构决策

这里是按主题压缩后的当前决策集。每篇文档原地维护，不再累积编号 ADR 或追加
“更新覆盖上文”。旧版本通过 Git 追溯，工作树只保留当前决定及必要理由。新决策
若有独立检索键且跨边界、改变生命周期/权威来源或包含长期取舍，应按
[ADR instructions](AGENTS.md) 新建描述性主题，不能因为已有宽泛文档就把它埋进去。

| 主题 | 决策 |
|---|---|
| 服务组成、分层、共享与事务边界 | [architecture](architecture.md) |
| Go workspace、统一依赖、sqlc/pgx 与 AI-native 技术基线 | [go-service-platform](go-service-platform.md) |
| Node.js、Python、Go 服务的内部 API 契约、生成 client 与 transport policy | [inner-api-transport](inner-api-transport.md) |
| 主 Agent 的 Turn/Step、上下文、工具 catalog 与流 | [agent-runtime](agent-runtime.md) |
| ToolCall、执行 Attempt、阻塞 Interaction、授权与恢复 | [tool-execution-and-interactions](tool-execution-and-interactions.md) |
| Agent 插件的 catalog、release、installation、activation、Turn snapshot 与 MCP 生命周期 | [agent-plugins](agent-plugins.md) |
| Runtime App Server：统一 Session journal、Cloud/Desktop 持久化语义与 durable Job | [session-runtime](session-runtime.md) |
| 本地/云端 Sandbox、文件、attempt fencing 与恢复边界 | [sandbox-execution-modes](sandbox-execution-modes.md) |
| Web、Desktop 与 CLI 的产品矩阵、业务路径隔离设计、会话归属与安装边界 | [client-resource-boundaries](client-resource-boundaries.md) |
| 本地共享宿主的发现、独占执行、身份分区、故障恢复与退出 | [local-app-server](local-app-server.md) |
| 本地 Session 的多客户端订阅、并发输入、审批与停止 | [local-session-clients](local-session-clients.md) |
| Chat UIMessage 协议、消息操作与呈现 | [chat-ui-protocol](chat-ui-protocol.md) |
| Chat 活跃流的 materialized snapshot、live subscription 与 journal fallback | [chat-stream-resumption](chat-stream-resumption.md) |
| Tools 搜索与媒体、Workflow、持久任务与取消 | [durable-execution](durable-execution.md) |
| Asset、Knowledge、Canvas 与文件生命周期 | [files-and-assets](files-and-assets.md) |
| 会话文件原文件编辑、同 Asset Revision 保存与跨 run 恢复 | [editable-conversation-files](editable-conversation-files.md) |
| Canvas 快照、增量事件与断线恢复 | [Canvas 事件投影](0077-canvas-event-projection.md) |
| Web、CLI 与 Desktop 单点登录（SSO）、浏览器授权、凭据存储、续期与退出 | [single-sign-on](single-sign-on.md) |
| IAM、scope、caller identity 与 Admin 配置 | [identity-and-configuration](identity-and-configuration.md) |
| MFE、路由、包、AI UI 与设计边界 | [frontend](frontend.md) |
| 数据基线、部署、密钥与观测 | [operations](operations.md) |
| 容器镜像增量构建、原子 release、镜像同步与部署门禁 | [container-image-delivery](container-image-delivery.md) |
| AI 开发入口、增量验证与文档维护 | [engineering](engineering.md) |
| Agent 本地 CI、失败修复与受控推送 | [verified-push](verified-push.md) |

业务细节从 [docs/index.md](../index.md) 进入；字段、版本、端口以 schema/manifest
为准。决策文档不再复制完整清单、代码教程和任务执行日志。

这是本仓库的快照约定，区别于传统不可变 ADR。追溯使用
`git log -- docs/ADR` 和 `git show <commit>:docs/ADR/<old-file>`。
修改当前决策时同时更新代码、所属业务规范和验证入口；尚未实现的提案必须明确标记，
不能以“已接受”掩盖实现缺口。
