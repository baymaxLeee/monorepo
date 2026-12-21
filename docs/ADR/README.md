# 当前架构决策

按问题选一项，再查目标文章的小标题。修改遵循[决策规则](AGENTS.md)，业务说明见[规范索引](../index.md)。历史用 `git log -- docs/ADR/<主题>.md`。

## 工程与部署

- [工程入口](engineering.md) · AGENTS、技能、ADR 检索、增量验证与代码质量
- [受控推送](verified-push.md) · 本地 CI、失败修复与 Git 引用
- [运行环境](operations.md) · 数据基线、部署、密钥与观测
- [镜像交付](container-image-delivery.md) · 增量构建、原子 release、跨区同步与部署门禁

## 服务与身份

- [服务架构](architecture.md) · 服务组成、分层、共享、装配与事务边界
- [Go 平台](go-service-platform.md) · workspace、依赖、sqlc 与 pgx
- [内部 API](inner-api-transport.md) · Go、Node、Python 的生成客户端、RPC、HTTP 与传输策略
- [授权与配置](identity-and-configuration.md) · IAM、scope、caller identity、Admin 与 AI Gateway
- [单点登录](single-sign-on.md) · Web、CLI、Desktop 的 SSO、浏览器授权、凭据、续期与退出

## Agent 与执行

- [内核](agent-runtime.md) · Turn、ModelRun、Step、上下文、压缩、工具目录与流
- [长期记忆](long-term-memory.md) · 跨会话复用、按需加载、维护、隔离与恢复
- [会话持久化](session-runtime.md) · Session journal、Cloud 与本地宿主、交互恢复与 Job 边界
- [工具交互](tool-execution-and-interactions.md) · Call、Attempt、阻塞 Interaction、审批与恢复
- [插件](agent-plugins.md) · catalog、release、安装、激活、Turn 快照与 MCP 生命周期
- [执行模式](sandbox-execution-modes.md) · 本地与云端 Sandbox、工作区、attempt fencing 与恢复
- [搜索与媒体](durable-execution.md) · Tools、Workflow、持久任务与取消

## 客户端与交互

- [产品边界](client-resource-boundaries.md) · Web、Desktop 与 CLI 的资源、会话归属与安装
- [本地宿主](local-app-server.md) · 发现、独占、身份分区、故障恢复与退出
- [多客户端](local-session-clients.md) · 本地订阅、并发输入、审批、停止与终端
- [前端](frontend.md) · MFE、路由、包、AI UI 与设计边界
- [消息协议](chat-ui-protocol.md) · Chat UIMessage、消息操作与呈现
- [流恢复](chat-stream-resumption.md) · 活跃流快照、实时订阅与 journal 回退

## 文件与画布

- [文件归属](files-and-assets.md) · Asset、Storage、Knowledge、Canvas 与回收
- [原文件编辑](editable-conversation-files.md) · 会话文件、Revision 保存与跨 run 恢复
- [Canvas 事件投影](0077-canvas-event-projection.md) · 快照、增量、cursor 与断线恢复
