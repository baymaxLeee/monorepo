# Canvas 微前端

- 负责 `/platform/canvas/*`，使用 monorepo 的 design-system、lucide 和 OpenAPI 生成客户端；不引入 Arco 或旧物料库。
- `App` 不持有 Canvas 第二栏菜单；`projects` 是默认入口，`projects → videos → studio` 通过各页返回按钮回退，项目资产库从视频列表工具栏进入，Studio 保留内部资产面板。Platform 应用栏负责跨 App 切换，Canvas 不再建立平行侧栏。
- Studio 以 `ProjectID + CanvasID` 为 key 挂载独立的 Zustand vanilla Store；不得使用模块级全局 Store 保存画布业务状态。
- `src/pages/studio/store/index.ts` 是当前页面状态的唯一所有者。正式图只能由 `CanvasReplica` 安装 HTTP 快照或 SSE reducer 投影；故事板、素材详情和节点快照均从该投影派生，不得另存正式图副本。编辑草稿和页面交互状态可以同 Store 分区保存，但不得回写正式图。XYFlow 仅保留拖动、选择等展示状态。
- Store 的 mutation queue 串行发送命令；请求层等待 `X-Canvas-Cursor` 被 SSE 投影观察后完成。普通命令及 Chat 完成不得回填正式状态或重新拉图。`getCanvasGraph` 保留为首次加载与异常恢复入口，旧快照不得覆盖新 cursor。参见 `schemas/streaming/canvas-events.md`，验证 `just test frontend/canvas` 与 `just test frontend/@repo/api`。
- 切换节点或视图前完成编辑；失败保留草稿与当前编辑器。正式 revision 只来自快照/SSE；组件草稿不写入正式 Store。
- Chat 放在画布右侧可收起、可调宽面板，复用 `@repo/ai-elements/conversation`；UIMessage、流恢复和工具审批由共享 Chat/AI SDK 管理，不复制到 Studio Store。
- 页面交互以当前产品需求和用户验收截图为准；重构基础组件不得删减既有交互。
