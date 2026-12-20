# chat MFE

对话域 micro-frontend，挂载于 `/platform/chat/*`，后端为 chat service。

## 核心约定

- Chat 的云端和本地会话不提供页面操作入口。[Canvas Studio](../ADR/frontend.md) 右侧助手可读取当前画布和选区，动作沿用会话的请求批准、帮我批准或完全访问设置。

- 云端使用 AI SDK `useChat` 与 `DefaultChatTransport` 消费 UIMessage SSE。[本地会话](../../apps/frontend/apps/chat/src/pages/local/LocalSession.tsx)通过[本地传输](../../apps/frontend/apps/chat/src/pages/local/transport.ts)接收同一 UIMessage 协议。初始快照提供交互绑定，`onData` 接收后续变化。
- 云端与本地会话共用[运行状态区](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatRuntimeStatus.tsx)。压缩和模型重连独立结束，提交补充不会清除重连进度。状态区显示后端的实际次数和原因，保留配置待生效通知。已确认失败的请求不再提供连接恢复或请求重放。
- App 与 Web 共用[会话列表](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatTranscript.tsx)。每轮结束后可通过“执行过程”查看中间步骤，失败或停止提示始终可见。展开和收起保留阅读位置，复制回复只复制最终正文。
- [消息视图](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageView.tsx)按 `metadata.notice.level` 展示宿主提供的文案。额度警告留在对应消息上，允许继续输入。本地首个输出前收到警告时，仅在输入框仍为空时恢复原草稿。重试耗尽、输出中断等故障在当前状态区或对应历史消息上显示一次。断线后若会话详情确认同一轮已失败，优先展示该轮保存的提示。
- 恢复云端消息流时，持久化消息加载并确认 `active_run_id` 后才调用 `resumeStream()`；空闲会话不做探针。`GET /conversations/{id}/stream` 先完整 replay 当前 active message 的语义投影，再接同一 Run 的 live tail；`204 active-detached` 只以 2 秒起步、最长 30 秒退避重试轻量 GET，不轮询完整会话，`204 idle` 才从 PostgreSQL journal 补读一次已提交状态。若两次探测之间出现新的页面调用，[原 Canvas 页面](../ADR/chat-stream-resumption.md)仍可按同一轮的开放绑定执行一次。重复 POST 遇到 `409 active_run_detached` 时转入同一 GET resume 流程。
- 新会话、云端和本地输入框通过[同一查询](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useChatModels.ts)读取启用的对话模型。模型列表按用户、租户和工作区隔离，沿用平台 QueryClient 的有效期。切换会话复用新鲜数据，首次加载失败可原地重试。各会话独立保留所选模型、推理深度和授权策略。
- 新建会话时，云端和此计算机各自默认「请求批准」。每个位置都需单独确认「完全访问」。切换位置保留当前草稿和各自的选择，创建请求只使用所选位置的策略。
- [工具行](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatToolPart.tsx)展示浏览器程序和桌面连续点按当前的步骤和等待原因，折叠后保留状态。只显示最新进度，收到终态时清除。
- 普通 MCP 调用和知识库检索复用[工具进度](../../apps/frontend/packages/ai-elements/src/Conversation/components/MCPToolProgress.tsx)。同一调用只显示最新的进度数值、可选总量和消息，总量未知时不推算百分比。进度达到总量后仍等待终态。失败或取消时移除进度，保留可查看的原因。
- 窄屏下输入区工具可以换行。侧栏和文件预览切换为 Sheet 时，正文与输入草稿保持挂载。云端执行标识确认前允许编辑，确认后由用户发送补充。等待投递和正文中的补充共用[会话样式](../../DESIGN.md)，已投递内容只显示一次。
- 展开[子任务](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatDelegatedTask.tsx)即可按对话顺序阅读委派、补充和回复。每层都以当前子会话为准，新一轮输入靠右，轮内补充靠左。主会话中的发送回执只说明投递状态，子会话按实际收到的消息展示。
- 云端和本地输入框在执行中及等待工具响应时均可修改模型、推理深度与授权策略。菜单显示已保存的选择。同一 Turn 下一次调用模型时读取最新选择，也接收已送达的补充输入。当前模型请求及其待审批工具调用沿用发起时的设置。
- [显式停止](../ADR/chat-ui-protocol.md#112-显式停止)只取消对应的云端 Turn。服务端尚未确认结束时保留消息并显示“停止未确认”，用户可以重试。仅断开订阅不会停止服务端 Turn。
- 确认结束后重新读取持久化消息。即使同步失败，输入框也结束该轮的忙碌状态，用户可以单独重试同步。取消时未完成的 HTML/image/video/tool 卡片使用 `output-error`，todo 使用 `cancelled`，不得从历史消息继续渲染 loading。
- 会话路由按 conversation id 隔离 `useChat` 实例；切出会话时只 abort 旧实例的 subscriber，防止多个 running 会话占满浏览器连接池，切回后从 journal 补读已提交状态 并继续跟踪 active run。
- `ask_user` 与 UI client tools 只进入 root Agent 的目录，child 的语义或 UI 阻塞先通过 mailbox 询问 parent。它们由 Runtime 持久化为 Interaction。页面完成明确注册的本地能力后，提交 `sourceSessionId + interactionId + subjectRevision + idempotencyKey + value`；Cloud wire 使用 `source_session_id`。Root 页面也可展示 child/grandchild execution approval，但 root Session 只作为 tree authorization boundary，Runtime 只在 source Session 中结算 Call 并恢复其逻辑 Turn。一个 `ask_user` 卡片可展示多个带稳定 ID 的问题，全部回答后只提交一次结构化 response。AI SDK `addToolOutput` 只能更新当前 Chat 的官方 UI part 投影，不能触发 run 或成为执行权威。
- Interaction response 的 401 先由 `authFetch` 刷新 token，再以完全相同的 response identity 重放；网络失败也保留同一 `idempotencyKey` 供用户重试，不构造 assistant-message continuation。全部认证重放失败表示 refresh session 已失效，由全局 session 事件触发路由重新认证。失败回调不得用持久化读取覆盖尚未被 Runtime 接纳的用户输入。
- active POST 与恢复 GET 返回 `x-agent-run-id`，用于 Stop 和执行轨迹查询；无本地 hub 时同时用 `x-agent-run-state: active-detached|idle` 消除 204 歧义。stream 内容仍完全遵循 AI SDK UIMessage 协议。
- Cloud Plan 由 `tool-upload_artifacts` 批量结果投影成 `data-file`，携带稳定的运行时文件引用；后续 run 从服务端会话历史和 conversation-file registry 恢复。后端把该不可变 Plan 导入 `/workspace/sources/saved/<file_id>/`，runtime contract 要求先用 Bash 完整读取。Desktop Plan 直接保存在用户选择的本地 workspace，不经过上传或 `data-file`。执行结束后按钮变为“再次执行”而不是永久禁用，后续点击仍携带稳定 id，不依赖长对话里的旧计划内容。
- 截图、生成媒体、Cloud 发布的文件和 Desktop 工作区写入都使用同一种[正文文字链接](../ADR/chat-ui-protocol.md#91-文件身份与正文引用)。模型可在段落、列表或表格里写 Markdown 链接。消息内明确的路径或唯一文件名也可用行内代码引用。工具详情保留执行状态，部分成功的批次仍可打开已发布的文件。运行中只在正文引用处显示文件。轮次结束后，遗漏或只在进度中引用的文件在最终总结开头各显示一次。子任务沿用根会话的文件打开入口，各条回复独立匹配。云端分支使用自己的文件 ID，Desktop 分支继续使用选定工作区，并复制会话附件。图片打开 ImagePreview，其他文件在对应宿主的 ArtifactPanel 中预览、下载或按权限编辑。Desktop 的 shell 产物可用 `./` 工作区相对链接打开。
- 右侧面板按需读取[报告配图](../ADR/editable-conversation-files.md)。Markdown 和 HTML 共用宿主传入的图片加载函数。云端使用已发布的会话文件，Desktop 还可以读取报告目录内的相对图片。解析配图后的 HTML 通过静态沙箱展示，不传入预览地址。其他 HTML 保留原来的脚本沙箱，云端用签名地址解析相对资源。见[预览组件](../../apps/frontend/packages/ai-elements/src/AiChat/artifact-preview.tsx)和[预览测试](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatArtifactPreview.test.tsx)。

- [Tools](../ADR/durable-execution.md#媒体生成) 返回媒体结果，云端在沙箱内写入并登记会话文件，本机原子写入工作区。临时地址不进入会话，已发布文件共用展示组件。
- [本地页面](../ADR/local-session-clients.md)的模型标签取自宿主快照，评分由本地 bridge 读写。`?location=local` 指定新会话的执行位置。[插件](../ADR/agent-plugins.md)由执行宿主默认启用，页面不收集或发送激活列表。本机桥不可用时保留执行位置并拒绝本地发送，只有用户主动切换才能向云端提交。配置、评分、历史与重连不向 Chat 请求本地数据。
- [会话侧栏](../../apps/frontend/apps/chat/src/components/ChatConversationSidebar.tsx)在 Web 只调用云端列表。在 Desktop，云端列表和本机 `listSessions` 分别分页，先返回的先显示。「最近」按更新时间合并，使用各自路由区分相同 ID，云端记录显示云标。「项目」与新会话选择器共用本机 `listProjects`，跳过失效目录。「最近」保留这些目录的会话记录。两边都已返回空列表才显示「暂无会话」。失败时可单独重试，切换执行位置保留两边的记录。

普通 CRUD 使用 `@repo/api`；禁止跨 MFE import，跨域通信使用 `@repo/shared/platform` 事件总线。
