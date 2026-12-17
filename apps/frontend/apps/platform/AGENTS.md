# Platform 宿主

拥有浏览器入口、顶层访问策略、全局 providers 与错误边界、外层应用栏。业务菜单、第二栏和私有状态归远程应用。

- 只从 Admin 注册表发现启用的应用。由宿主路由挂载到登记的 `/platform/` 基路径，不在源码维护静态表。跨应用启动走 URL。
- [认证入口](src/auth/)统一处理会话初始化、单次并发刷新、登录注册、退出、工作区切换与桌面绑定。页面不直接调生成的生命周期操作。按[单点登录](../../../../docs/ADR/single-sign-on.md)向 `@repo/shared/platform` 注册能力，不外泄凭据。
- 路由、认证、联邦或全局 provider 变化跑 `just build platform`，覆盖禁用应用和会话失效。
