# 微前端

## 架构

Module Federation 2.0 + Rspack，配合 React Router data router。platform 是
唯一浏览器入口和唯一 `RouterProvider`，按需加载多个 mfe-\* remote。

Platform 从 Admin 应用注册中心取得 remote 的 manifest 和挂载路径。Admin、Chat 和 Canvas 独立构建，业务页面由 Platform 按导航加载。Electron 开发模式可加载 Platform URL，打包版从包内加载 Platform 和 remotes，两种入口复用同一套路由。[注册中心适配](../../apps/frontend/apps/platform/src/router/app-registry.ts) · [桌面发行说明](../../apps/desktop/README.md)

## 通用规则

应用间的约束见[微前端规则](../../apps/frontend/apps/AGENTS.md)，包依赖见[前端规则](../../apps/frontend/AGENTS.md)。

- MFE 之间禁止互相 import(走 `@repo/shared/platform` 事件总线)。该约束由 `turbo boundaries`
  的 `app` tag 规则强制执行（`dependents.allow: []`），不只是文档约定
- 普通 HTTP 操作从 `@repo/api/<service>` 导入。原始协议按 [API 包规则](../../apps/frontend/packages/api/AGENTS.md)处理。
- Platform 提供 React、Router 和跨应用共享的状态与运行时依赖。编辑器运行时由使用它的 remote 按需提供，具体分组见 [buildShared](../../apps/frontend/packages/shared/config/mf-shared.mjs)。
- UI 包(`@repo/design-system` / `ai-elements` / `editors` / `viewers`)**不进 MF shared**,
  保持普通 workspace 依赖,让每个 app 按需 tree-shake
- remote 使用 `import: false` 消费共享依赖，不打包 React、Router 或平台基础包的 fallback
- 跨 MFE 状态原语放在 `@repo/shared/platform`；Zustand 版本由 workspace catalog 管理，实际消费者声明依赖
- 子应用私有 store 可以存在于各自 `src/store/`，`create` / `useShallow` 直接从 `zustand` 包导入；MF shared 保证运行时仍消费 host 提供的同一份库
- remote 产物保留业务代码、服务 API client、业务直接依赖以及 federation entry/chunks
- Tailwind 仅 platform 构建全局 CSS；remote 不另建 Tailwind/PostCSS，组件自有第三方 CSS 可在 lazy 入口导入

## 路由契约

应用注册中心保存 `base_path`、`remote_name`、`expose_key` 和 manifest
`entry`。remote 统一暴露 `./routes`：

```ts
import type { RouteObject } from "react-router-dom";

export const routes: RouteObject[] = [
  {
    id: "reports-root",
    lazy: () => import("../pages/layout"),
    children: [{ index: true, lazy: () => import("../pages/home") }],
  },
];
```

页面入口遵循 React Router `route.lazy` 模块约定，命名导出 `Component`。
remote 的路径必须相对 `base_path`，不得创建自己的 router、调用
`useRoutes`，也不得依赖 platform 的业务路由实现。

platform 使用 `patchRoutesOnNavigation` 在首次访问 app 路径时加载远程
route module，并将其挂载到 `/platform` 路由树。这样直接访问、浏览器前进
后退和客户端跳转共享同一套路由状态、loader、pending UI 与错误边界。
platform 的静态父路由 middleware 负责认证重定向；动态路由发现只在会话有效后
访问应用注册中心，未登录的深链不会先触发受保护的 registry 请求。
认证、组织准入和 app 可用性策略集中在 platform router，remote 页面不得
自行实现登录态首屏重定向。

应用注册表拓扑、remote 注册和已经 patch 的路由按页面生命周期缓存。子路由导航、
session 或 active org 变化都不得清除拓扑缓存或重新注册 remote；route middleware
使用当前 session 判断已发现 app 的访问权限。新增 app、可见性扩大和路由配置变更
在刷新页面后生效。page-view 采集由无 UI 的 location observer 完成，不让
platform Layout 订阅子应用路由状态。

应用注册中心是远程元数据的唯一真源；新增 app 不需要修改 platform 的
静态 import、类型声明或 Rspack remotes 配置。

## 添加新 MFE

见[新增微前端 playbook](../../.agents/playbooks/new-mfe.md)。
