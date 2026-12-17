# 前端

- UI、主题、组件或浮层先按 [DESIGN 快速路由](../../DESIGN.md#agent-快速路由)读相关章节。新增微前端用[接入流程](../../.agents/playbooks/new-mfe.md)。
- 按[包边界](../../docs/ADR/frontend.md#包与运行时)和 `turbo.json` 维护依赖，新包声明标签。用 `workspace:*`、真实包名与公开 exports，禁止穿透 src。重能力用子路径。
- 普通 HTTP 用 `@repo/api/<service>` 的生成操作。刷新和默认报错走共享传输层，不复制 DTO、请求包装或全局提示。原始协议例外见 [API 规则](packages/api/AGENTS.md)。
- 可独立恢复的功能用共享 `ErrorBoundary`，整页故障用路由边界，其余交给宿主。说明失败操作，提供恢复动作，资源改变时重置。请求与事件错误在操作处处理。让子组件抛错，验证回退、导航与关闭仍可用。
- 显式导入 Vitest，用 React Testing Library 和无障碍查询测交互。跑相关类型检查和 `just -f apps/frontend/justfile boundaries`。联邦入口、构建配置、全局 CSS 输入或产物变化要构建受影响应用，按需验集成与渲染。
- 只用根 Oxc 配置。不改依赖目录、`dist/`、`.rspack/` 或生成客户端。
