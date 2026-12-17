# Admin 管理界面

维护 `/platform/admin/*` 的二级菜单、子路由与页面状态。Platform 只发现路由。不要加独立状态壳或可配置 Agent 装配页面。

- 按[配置归属](../../../../docs/ADR/identity-and-configuration.md)选客户端。供应商和额度走 AI Gateway，工作区 Skill、集成与应用配置走 Admin。
- 页面专用组件与转换留在路由内。仅无关页面也使用时提到 `src/components/`，跨应用复用走公共 UI 包。
- 验证操作权限、失败回显与路由直达。
