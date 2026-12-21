# Admin 服务

拥有工作区 Skill、集成和应用注册。[插件包](../../../../docs/ADR/agent-plugins.md)由执行宿主装配。模型供应商和额度归 AI Gateway，身份与成员归 IAM。按[配置边界](../../../../docs/ADR/identity-and-configuration.md)处理资源授权和审计。

- Skill 文本内联可编辑。二进制与导入 ZIP 只存 Storage 精确版本引用，发布快照用 snapshot Claim 固定版本。
- 应用层控制事务，外部 IO 放在事务外，提交前加锁复查。验证并发发布、Claim 失败及恢复。
- OpenAPI 类型只在传输层使用。应用错误经统一 problem writer，禁止暴露基础设施错误。
