# 当前决策：微前端与 AI 界面

状态：当前。React + Rspack + Module Federation，按真实 workspace 包名消费能力。

Platform 是 Web 与 Electron 共用的渲染入口、RouterProvider 和身份/应用准入边界。Remotes 暴露相对 `RouteObject[]`，页面 lazy module 导出 Component，不另建 Router。Admin 应用注册中心提供 base path、remote name、expose key 和 manifest entry；Platform 按导航发现并挂载路由，不静态导入 remote 业务代码。本地启动 Platform 无需等待其他应用的 manifest，访问相应路由时才需要该应用在线。

认证和 workspace/app 策略在 host router 执行，可见页面外壳由各 remote 自己拥有。[Platform 入口](../../apps/frontend/apps/platform/src/router/index.tsx)与 [Chat 首页](../../apps/frontend/apps/chat/src/router/index.tsx)在路由加载阶段重定向。初次导航等待身份恢复和远程页面就绪时持续显示宿主加载视图，Chat 布局与新会话页面并行加载。拓扑按页面生命周期缓存；scope 切换重新判断访问权，不重复注册 remote。新增应用和可见性扩大在刷新后生效。

## 包与运行时

`app`、`feature`、`ui`、`data`、`runtime`、`util` 的允许依赖由 [turbo.json](../../turbo.json) 管理，每包声明标签；应用无源码消费者。共享包使用 package exports，不从另包的 src 深入导入。[平台客户端](../../packages/platform-client/turbo.json)只依赖外部库。原生客户端、本地宿主和运行时内核可以使用它，浏览器应用通过自己的数据包访问平台。

前端通用资源由 `@repo/shared` 发布。根入口只包含浏览器安全的运行时工具。[`/typescript-config`](../../apps/frontend/packages/shared/typescript-config.json) 为[浏览器构建](../../apps/frontend/packages/shared/config/rspack.mjs)定义 ES2024 基线。`/rspack` 与 `/mf-shared` 仅供 Node 构建配置使用。Desktop、CLI 和本机服务共用[独立的 Node 类型配置](../../packages/runtime-local/typescript-config.json)与[构建脚本](../../packages/runtime-local/scripts/build.mjs)，编译目标也是 ES2024。仅浏览器启用 DOM 类型。[编译探针](../../scripts/typescript-environments.test.mjs)同时验证原生数组方法、分组、Promise 以及环境隔离。

`@repo/shared/platform` 是 Platform 提供的联邦单例，集中导出 Zustand 平台状态、事件总线和鉴权能力注册。各 remote 禁用本地副本，统一调用 Platform 注册的[单点登录能力](single-sign-on.md)，不自行管理凭据和续期。`@repo/shared/desktop` 只检查原生桥接版本并导出类型，无共享实例。Node 客户端与 App Server 在浏览器 workspace 之外构建。

Host 提供 React、Router 与需要跨 MFE 身份一致的运行时单例。remote 不打包这些依赖的 fallback。Platform 唯一挂载的 Toaster 和各 remote 的 `toast` 共用[通知管理器](../../apps/frontend/packages/design-system/src/utils/toast-manager.ts)。编辑器运行时由 remote 按需提供，具体共享方式由同一份构建配置决定。UI/API 能力包保持普通 workspace 依赖，按需 tree-shake。重型编辑器/预览/终端通过子路径懒加载。共享清单以 [mf-shared](../../apps/frontend/packages/shared/config/mf-shared.mjs) 为准。

普通 API 经 `@repo/api` 的 axios 单例执行认证、刷新和错误通知，流式请求经 authFetch。两者收到 401 都把请求实际使用的令牌交给 [Platform](../../apps/frontend/apps/platform/src/auth/session.ts)，取得不同的令牌才重试一次。Web 和 [Desktop 桥接](../../schemas/desktop/bridge.ts)均区分临时故障与登录失效。临时故障只允许复用当前页面内仍有效且未被拒绝的令牌及其对应用户。退出时由 Platform 统一清理页面身份，撤销请求失败通过全局通知报告一次。

根 `just sync` 从各服务 OpenAPI 直接生成 `packages/api/src/<service>-server.ts`（每服务一个文件，包含 operation、interface 和 enum）以及根入口，不经过模板或手写 facade。应用从 `@repo/api/<service>` 消费生成 API；只有认证刷新、SSE、blob、redirect/signed URL 等 OpenAPI 客户端不能替代的传输行为保留显式运行时代码。业务层不重复全局错误 toast。UI primitives 不反向依赖 API 或 runtime，业务 orchestration 放 feature/app。

Platform 持有唯一 `QueryClient`，各 MFE 以本域共置的 TanStack Query options 直接调用生成客户端；Query Cache 是普通 HTTP 服务器状态在浏览器中的唯一投影。查询 key 覆盖资源和全部可变参数，query function 向生成客户端传递取消信号；创建、更新和删除通过 mutation 更新或失效同一 key。页面不得再把查询结果镜像到 `useState`、Zustand 或另一套分页/轮询缓存。表单草稿、选择和浮层仍是本地 UI 状态；Chat 流、Canvas 正式图、上传队列、文件编辑冲突与认证 session 继续由各自生命周期 owner 管理，不进入普通 Query Cache。

## 设计与 AI UI

[DESIGN.md](../../DESIGN.md) 是唯一完整 UI 规范。Base UI/shadcn 原语、theme 和 Tailwind 全局 CSS 由 design-system/host 负责；不混入第二套 primitive。remote 可在 owner 或 lazy 入口加载组件自己的 CSS Modules、生成 DOM 样式与第三方 CSS，但不另建 Tailwind 全局构建。所有层级 Tailwind-first；原生 CSS 保留为复杂组件的正式表达能力，样式必须跟随 owner。design-system 全局入口不持有 Editor、Viewer、AI Elements、Chat 或 app 选择器。仓库不保留 Less 语言、依赖或 app 私有 loader。

Platform 在当前来源的 localStorage 中用 `comer.theme` 记录主题偏好，`comer.store` 只保存侧栏折叠状态，`comer.user` 保存用户展示信息。微前端通过文档根节点消费实际外观，可跨 Federation 边界继承 CSS 变量或订阅明暗变化，无需共享 UI 包的 React Context 实例。见 [主题契约](../../DESIGN.md#主题从浏览器到微前端)。

Overlay 层级按 React 所有权和 portal-layer 管理，不维护业务 z-index 表。AI UI 消费原生消息/工具/审批/来源/文件部分，依据 metadata 选择展示，不靠工具名称硬编码另一套协议。AI Elements 保持源码组合和重型子路径边界。

Canvas Studio 独占 [UI SDK Agent Bridge](../../apps/frontend/apps/canvas/src/pages/studio/agent/bridge.tsx)。Chat 的云端和本地页面均不注册页面工具或声明页面能力。Studio 打开助手仅查询当前画布绑定，首次提交才创建共享会话。界面不提供会话切换、分叉或 Chat 反馈。两个应用分别注入自己的生成客户端，组件只使用两份生成契约共有的会话操作。缺少宿主时在请求前报错。详情、附件授权、消息、子任务和审批均使用当前产品的端点。Chat 自行接入分叉导航、反馈和侧栏摘要更新。Runtime 按受信 Canvas 服务身份启用 `snapshot`、`query`、`act`，浏览器无法声明这一能力。只有发起请求的页面能通过 POST 流取得本轮页面执行资格。[会话恢复](chat-stream-resumption.md)时，原页面可从续流或详情补读中接收同一轮尚未处理的调用，核对开放的 Runtime Interaction 和工具元数据后执行并回传结果。刷新后的页面、其他标签页和历史轮次仅展示状态。停止或卸载会撤销执行资格并取消待确认操作。

[画布控件](../../apps/frontend/apps/canvas/src/pages/studio/agent/CanvasAgentBoard.tsx)按调用读取 Studio 的正式节点、位置、版本、正文或提示词、文本结果、连接关系以及 XYFlow 选区和当前编辑节点标识。它不发送屏幕图像、媒体签名地址或未保存的正文。页面状态来自[画布事件投影](0077-canvas-event-projection.md)，模型需要时重新读取。后台的只读 Canvas MCP 与页面动作分工独立。

画布视图支持选中并定位、创建文本或生成节点、改名、修改正文或提示词、移动、连线、整理布局及删除普通节点。创建生成节点不会提交生成任务。视图切换和当前分镜改名继续使用编辑器入口。改名、正文修改、移动及删除要求传入节点版本，进入命令队列后在发送前再检查本地投影。未保存的正文阻止覆盖和删除，生成中或关联生成任务的删除仍受原业务规则约束。所有写入复用现有命令及服务端授权，成功后由增量事件更新正式图。自定义动作通过组件的 `pending` 和 `error` 暴露命令完成或失败，SDK 等待超时后报告仍在执行，不能据此重复提交。整理布局的显示坐标也由该投影更新，保存失败时不展示未提交的布局。本地检查不能保证跨客户端原子写入，多步动作失败也不撤回已提交步骤。

项目列表的搜索表单采用 WebMCP 声明式 API。浏览器可以按关键词查询当前身份可见的项目，复用项目列表 API 的权限和分页，以结构化数据返回结果。[Chrome 声明式表单](https://developer.chrome.com/docs/ai/webmcp/declarative-api)。

Studio 页面检测到 `document.modelContext.registerTool` 时，为浏览器注册同一组 WebMCP 工具，离开时注销。应用内助手和 WebMCP 共用一个 Bridge。动作只接受已声明的画布操作、视图切换与分镜改名，并按参数结构校验。WebMCP 没有会话授权，只有该入口通过注册时的 `allow` 逐步展示操作对象和改动内容，确认后再次检查页面是否仍挂载、动作是否在允许范围内。UI SDK 在文档内保留离开页面的控件记录，跨画布导航加载新文档以隔离字段。

Cloud、Canvas 和 Desktop 共用会话中的 MCP App renderer。宿主从已完成的 MCP 调用取出验证过的 HTML，将结果通过官方 JSON-RPC bridge 传入两层 opaque sandbox。内嵌应用可以读取本次调用的资源，也可提出文字追问。用户在宿主确认后文字追加至原草稿，随后由现有输入框提交。应用还可请求共享选中片段作为下一条用户消息的上下文；宿主展示内容，用户同意后按调用保存最新取值，发送成功后消费。宿主不向 iframe 提供连接凭据。参见 [AI SDK MCP Apps](https://ai-sdk.dev/docs/ai-sdk-core/mcp-apps)。

Studio 助手通过 `snapshot` 和 `query` 直接读取画布和选区。`act` 整批使用[会话审批](tool-execution-and-interactions.md)。请求批准时每次调用询问一次，帮我批准时由审核器根据本次动作与授权裁决，完全访问时直接执行。页面不再另设权限或附加选区消息。页面工具返回的标签、字段值和动作步骤警告按 `private-untrusted` 数据处理。自定义控件通过 `definePrimitive` 的 `agent` 声明动作，共用的 `allow` 校验动作和参数，业务服务负责授权与保存。参见 [UI SDK Agent 指南](https://ui-sdk.dev/docs/agents/connect-an-agent/guide)和 [WebMCP 注册与工具标注](https://ui-sdk.dev/docs/agents/connect-an-agent/webmcp)。

原生 part 全量处理、消息操作与恢复遵守当前 [Chat UI 协议](chat-ui-protocol.md)。

Cloud 与 Desktop Local 共用 `@repo/ai-elements` 的 `ChatTranscript`。宿主只提供 `readHistory(cursor, signal)` transport adapter；AI SDK `Chat.messages` 只持有最新页和实时增量，TanStack Query `useInfiniteQuery` 是较早历史页的唯一前端缓存，后端 journal/database 仍是持久化事实源。向上接近视口顶部时按 cursor 读取全部可达历史页，不保留手写双页窗口、新旧页槽位或 scrollTop 补偿。会话侧栏的 Cloud、Local 与 Local Project cursor 列表同样由 TanStack Query 管理分页、取消、错误和短期缓存。Platform 仅在 user/tenant/workspace 数据作用域变化时清空共享 QueryClient；同作用域 token 刷新保留缓存。

`ChatTranscript` 使用 TanStack Virtual 的动态测量、稳定 key、end anchor 和 append follow，独占滚动视口、位置恢复和 DOM 挂载窗口。用户消息是一行；assistant 的可见 text、reasoning、tool 与 durable data part 分成独立虚拟行，因此单条超大 tool-use 回复也只挂载视口和 overscan 范围内的节点。不存在固定 40 条消息的截断上限；已加载数据可完整访问，DOM 数量由虚拟窗口约束。正文、展开的推理和工具详情仍共享这一个视口；Reasoning 与工具沿用 shadcn Trace 折叠结构。浏览器原生 scroll anchoring 关闭。显式发送和“回到底部”只调用 virtualizer 的 `scrollToEnd`。视口变矮时由同一测量回调判断此前是否贴底，手动展开、收起或向上阅读时保留阅读位置。[执行过程](../../apps/frontend/packages/ai-elements/src/Conversation/components/turn-parts.ts)按已结束的 Turn 折叠，开关和正文各有稳定的测量行。展开状态属于当前会话的视图，展开和收起都不触发跟随底部。工具详情的高度过渡中，测量结果跨过底部阈值只更新“回到底部”的可见性，不恢复贴底。普通工具的原始输入输出、Bash 完整命令与日志默认折叠，摘要保留执行状态；授权、待回答问题和错误反馈保持可见，手动展开选择不被流式更新覆盖。展开内容以及消息代码块、表格随会话纵向增长，宽内容仍可横向滚动。Chat 以“左侧会话记录—中间会话流—右侧 Artifact 检查器”组织工作区，采用 [桌面 sidebar/detail/inspector 模式](https://learn.chatgpt.com/use-cases/macos-sidebar-detail-inspector)。外壳只订阅面板可见性，不持有会话列表、消息或预览内容。左栏自行管理 CRUD、标题事件与分批展示；右栏自行订阅当前产物，按需加载文档/代码编辑器和视频工作区。辅助的记忆、轨迹是按需挂载的 Sheet，不进入主工作区的高频更新路径。布局使用已有 shadcn Base `Sidebar`、`Resizable`，收起后的左栏不可获得焦点；窄屏通过 Base UI Sheet 展示侧栏和预览，正文保持挂载。列宽、键盘缩放与尺寸保存交给官方组件，不保留旧的像素宽度键、自制 pointer/RAF 拖拽状态机或列宽动画。侧栏切换提供 Ctrl/⌘ B 和可见按钮。全局 Toaster 仍由 platform 唯一挂载。

`useConversationChat` 拥有 AI SDK `Chat` 实例与加载、恢复、停止和结束持久化流程，不订阅消息；高频 `useChat` 订阅下沉到 `ChatStream` 的 transcript 内容叶子，保留 SDK 消息更新节流。文本增量只更新共享虚拟 transcript 中变化的 part 行，不重新渲染未变化的历史行；生成状态变化才通知输入区，不触发会话容器或编辑器重渲染。`ConversationSessionView` 把待回答客户端工具、人工审批和问题回答统一规范化为结构化 Runtime Interaction response；每个 binding 和 response 都必须携带真正发起 Interaction 的 `sourceSessionId`。root 会话页可以递归展示并响应 child/grandchild execution approval，但只把 root Session 交给 transport 做 tree authorization，settlement 仍写入 source Session。Cloud 和 Desktop 控制器只提供 `settleInteraction` transport、共用的 pending ref 与各自 transport options，不得在页面控制器重复包装 `ask_user` 输出、提交整条 assistant message、以 root Session 回退 source、直连私有审批 IPC 或另建续接协议。SDK `addToolOutput` / `addToolApprovalResponse` 只更新官方 UI part，不拥有服务端执行状态。等待点可以结束当前物理 stream；Runtime 接纳 response 后恢复 source Session 的同一逻辑 Turn，Desktop 的 segment replay 与 Cloud 的持久化 journal 负责覆盖订阅间隙。正文通过 AI SDK 的消息更新 throttle 与 React `useDeferredValue` 消费消息和状态的一致快照；正在生成的 tool input 必须直接消费已 throttle 的实时 snapshot，不能进入 deferred 路径，否则连续 delta 会反复中断后台渲染，使用户只能在参数结束后看到结果。异步工具和重型内容在各自消息内部收口，不能用一个 `Suspense` fallback 替换完整 transcript；停止和 Interaction settlement 直接读取实时 SDK 状态，Canvas 完成通知在实时订阅内处理。历史消息按 SDK 引用、操作回调与小型任务/计划上下文复用，不深比较正文和工具载荷；真实文档、任务或回调变化仍更新消息。已加载历史由 virtualizer 的稳定 row key 维持阅读锚点；追加轮次只更新 DOM 虚拟窗口，不删除 journal 记录。模型可见的历史由[共享 Runtime](agent-runtime.md#contextinstructions-与-compaction)按上下文预算独立投影。消息直接组合 AI Elements Message/Content/Response、Reasoning 和 Tool，去掉多余的逐消息包装；工具卡实现按需加载。错误、授权和待回答问题仍可见，手动展开状态不被流式更新覆盖。

输入区的 mention/slash 菜单使用所属 React 树的 Base UI Popover，避免独立 React root 丢失 modal 层级和焦点边界。附件状态由 UI 的 generic token 表达，文件服务字段由 `@repo/ai-elements/conversation` 映射。草稿恢复不改变 token 的 inline 位置和空行。Base UI 的 Meter、NumberField、Toolbar 补齐容量、数值配置和检查器键盘操作；Toast 继续使用已有 Base UI 命令式入口，不引入第二套 Sonner 通知。输入区懒加载占位保持与最终编辑器相同的静态高度；新会话自动聚焦只移动焦点，不请求浏览器滚动外层页面。

Streamdown 使用 sanitize + harden，禁止模型 Markdown 图片自动发起网络请求；真正媒体走已有受权文件预览。原生 sources 只在明确 URL 匹配时生成行内引用。宿主 Tailwind 同时扫描 Streamdown/plugin 分发文件，保持上游控件样式。 `@shadcn/helpers/ai-sdk` 仅用于确定性测试传输，测试真实 `useChat` 的授权拒绝和历史加载；生产传输仍由 feature 层持有。

Desktop 复用 Platform 与 Chat 的界面资源。新会话直接加载[输入框](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatPromptInput.tsx)，进入会话后由 [ChatPrompt](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatPrompt.tsx)接入审批、子任务和计划。[侧栏](../../apps/frontend/apps/chat/src/components/ChatConversationSidebar.tsx)在 Web 只查云端，在 Desktop 并行展示云端和本机摘要，任一端可独立加载、失败和重试。正文、模型设置、评分与文件操作按会话所属位置注入。详见[客户端边界](client-resource-boundaries.md)。

创建云端会话分支时，Chat 校验产品权限并映射新会话，Runtime 执行 Session fork。见 [Chat 分支用例](../../apps/backend/services/chat/internal/application/service.go)。UI 组合不创建运行时：Subagent 依赖实际工具 outcome，FileTree 打开受权资源，TestResults 只识别完整 TAP 13 标准输出。

高频内容继续遵守单一订阅、单一滚动 owner 与有界 DOM。每个会话 UI 只有 `ChatStream` 中一个带 SDK throttle 的 `useChat` 订阅者；Canvas 页面工具由原页面按 SDK 消息与对应的 Interaction 绑定交付，不另挂无节流订阅。展开的 delegated transcript 复用最近的会话滚动 viewport 做窗口化，不创建嵌套滚动区；working 正文 frame 以 50 ms 短批次发布，审批、错误和状态变化即时发布。展开的 Bash 日志在自己的既有滚动区窗口化行 DOM，完整原文仍供复制。右侧 Artifact 检查器不代理内部滚动，预览或编辑器是唯一纵向滚动 owner，只显示其细滚动条。

内容处理避免重复全量扫描。原生 citation marker 复用 Streamdown 同一次 block 切分；Markdown AI 润色按追加 token 维护增量 JSON 游标，预览按 animation frame 合帧，结束时仍以完整协议解析校验。PDF 主页面和缩略图分别使用各自既有滚动 viewport 的虚拟窗口，页面总数只决定虚拟尺寸，不决定 `Page`、高亮层或 `Thumbnail` 的挂载数。Canvas Studio 派生投影对未变化节点复用 presentation、asset detail 和 snapshot 引用，单节点正文追加不得使无关卡片失效。

## 取舍与验证

独立 remote 构建/部署带来 host 单例和路由契约的协调成本；统一准入、依赖标签、公共 API 与设计原语使 AI 能在有限上下文里确定修改位置。React Compiler、原生 TypeScript checker 和依赖版本以已安装配置为准。

验证 `just test frontend/<package>`、UI contracts、typecheck、`turbo boundaries` 及受影响 Rspack build。单元测试不能证明 federation、CSS 或真实 overlay 交互。
