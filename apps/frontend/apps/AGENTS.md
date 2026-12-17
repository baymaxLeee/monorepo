# 微前端

- Platform 提供唯一浏览器入口、RouterProvider、认证、远程加载和全局主题。远程应用通过 `./routes` 暴露具名相对 `RouteObject[]`，懒加载模块导出 `Component`。禁建独立页面、第二个路由器或调用 `useRoutes`。
- 各应用自管业务壳、状态、API 和发布产物。跨应用只用 URL、`@repo/shared/platform` 事件或后端权威状态。远程应用只消费宿主认证能力，不读私有状态、不持久化宿主凭据。
- 使用 `@repo/shared/mf-shared` 定义的单例，远程应用不打包备用副本。UI/API 保持普通按需依赖。组件与第三方 CSS 跟随所有者或懒加载入口，不建第二套 Tailwind/PostCSS。
