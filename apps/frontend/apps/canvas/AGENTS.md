# Canvas 微前端

维护 `/platform/canvas/*`。使用 design-system、lucide 和生成客户端，不引旧物料库。保留需求和验收截图中的交互。

- 默认 `projects`，按 `projects → videos → studio` 逐页返回。资产库从视频工具栏进入，Studio 保留内部资产面板，不另建应用侧栏。
- Studio 按 ProjectID + CanvasID 挂载独立 Zustand vanilla [Store](src/pages/studio/store/index.ts)。正式图只由 CanvasReplica 安装快照或 SSE 投影，故事板、素材详情与节点从中派生。XYFlow 只存展示状态。
- 按[事件投影](../../../../docs/ADR/0077-canvas-event-projection.md)和[流协议](../../../../schemas/streaming/canvas-events.md)串行发命令，等 SSE 观察到 `X-Canvas-Cursor`。命令响应和 Chat 完成不回填、不重拉。仅初载或异常恢复用 `getCanvasGraph`，旧快照不覆盖新游标。
- 草稿不写正式图。切换前提交，失败保留编辑器和草稿。右侧可折叠、调宽的 Chat 复用 `@repo/ai-elements/conversation`，消息、恢复和审批不进 Studio Store。
- 验证并行画布、重连与编辑失败。流变更联跑 `just test frontend/@repo/api`。
