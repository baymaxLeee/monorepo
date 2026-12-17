# 浏览器与构建基础设施

- 根导出保持浏览器安全。业务代码用 `randomId()`，只有做过能力检测的回退实现可直接处理 `randomUUID`。Node 配置只在显式构建子路径暴露，浏览器不得导入。
- `/typescript-config` 提供 TS7 基线，禁另设基础配置或依赖 Node 全局。`/rspack` 统一 SWC、React Compiler、宿主和远程 CSS 规则，应用调用工厂，不复制 loader。
- `/mf-shared` 维护[联邦单例](../../../../docs/ADR/frontend.md#包与运行时)。保持 React、Router 和身份相关运行时一致，UI 和 API 不设为宿主单例。
- 改公开导出或构建配置须联验消费应用类型、边界及构建。
