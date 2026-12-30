# 当前决策：基于 Vercel AI SDK 的 Chat 协议与交互

Chat 和 Desktop 共用 AI SDK 的 UIMessage、transport 和工具状态。Chat 校验产品会话与资源权限，Runtime 将 Session 事实写入 journal，并投影出客户端读取的消息。

本主题负责 `useChat ↔ Cloud / Desktop ↔ Session Runtime` 的消息、传输、工具交互与呈现语义。模型循环和上下文策略仍归 [Agent runtime](agent-runtime.md)，会话耐久性归 [Session Runtime](session-runtime.md)，独立后台任务归 [Durable execution](durable-execution.md)，文件所有权归 [Files and assets](files-and-assets.md)，视觉与组件约束归 [DESIGN.md](../../DESIGN.md)。跨栈字段与自定义 part 的唯一契约入口是 [Chat UIMessage stream](../../schemas/streaming/chat-uimessage-stream.md)；本文记录职责和取舍，不成为第二份 wire schema。

## 1. 决策与目标

采用 AI SDK 原生 `UIMessage`、`UIMessageChunk`、`DefaultChatTransport`、 `Chat/useChat` 与工具调用状态机。AI Elements/shadcn 负责呈现；Chat service 校验身份和资源权限，将产品会话映射到 Runtime Session。浏览器端的传输、消息校验和 part 识别统一从 `ai/ui` 引入。应用扩展只表达官方类型没有表达的业务语义。

“能力完整”具体指：每一种相关原生 part 都有明确的接收、校验、存储、重放、模型投影及 UI 处理规则；每一种用户操作都有明确的请求语义和失败恢复路径。它不要求每种 part 都显示卡片，也不要求每个模型提供所有多模态能力。

协议保证以下行为。

1. 正常接收、刷新历史和断线恢复得到一致的消息语义；已完成内容不被迟到请求覆盖。
2. 工具输入流、进度、授权、问答、成功和失败使用官方状态，不另造执行协议。
3. 引用能够对应证据；文件能够从受权资源打开；工具生成的产物保留调用上下文。
4. 编辑、重新生成、续跑和恢复是不同操作；读取历史或切换分支不会触发工具执行。
5. 服务端保存权威消息，客户端只能提交用户输入、问答回复或审批决定。
6. 页面断开只释放订阅者；显式停止才取消执行；一次逻辑请求不会因重试重复产生副作用。
7. SDK 拥有协议解析和消息状态归并，应用拥有产品和资源边界，不手写第二套 SSE parser。

## 2. 官方依据与使用方式

依赖版本由 workspace catalog 和 lockfile 管理。修改协议时同时检查当前官方文档和安装包的 types/source，避免复制其他主版本示例。

| 官方资料 | 本设计采用的能力或原则 |
| --- | --- |
| [UI Message Stream Protocol](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol) | 原生 chunk/part、消息与 step 边界、SSE 响应格式 |
| [useChat](https://ai-sdk.dev/docs/reference/ai-sdk-ui/use-chat) | 发送、编辑、重新生成、工具回填、审批、错误和恢复入口 |
| [Transport](https://ai-sdk.dev/docs/ai-sdk-ui/transport) | 通过 request preparation 接入业务路由与认证，保留 SDK 请求语义 |
| [Message persistence](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-message-persistence) | 保存 UIMessage，服务端读取权威历史并验证消息 |
| [Resume streams](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams) | GET 恢复、无活动流返回 204、断开与显式取消分离 |
| [Chatbot tool usage](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage) | 工具调用、人工交互、自动续跑和动态工具 |
| [Tool calling](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling) | 工具输入/结果 schema、审批与多模态 `toModelOutput` |
| [Subagent progress](https://ai-sdk.dev/docs/agents/subagents) | preliminary results 与终态结果的区分 |
| [Sources and citations](https://ai-sdk.dev/docs/ai-sdk-core/generating-text#citations) | 检索来源与正文证据分离，原生 `TextUIPart.citations` |
| [Message metadata](https://ai-sdk.dev/docs/ai-sdk-ui/message-metadata) | 消息级信息使用 metadata，不用并行的 data part |
| [Streaming custom data](https://ai-sdk.dev/docs/ai-sdk-ui/streaming-data) | 持久/瞬时 data parts、同 ID 更新 |
| [createUIMessageStream](https://ai-sdk.dev/docs/reference/ai-sdk-ui/create-ui-message-stream) | 聚合输出与传递本次流的 outcome |
| [Reading UIMessage streams](https://ai-sdk.dev/docs/ai-sdk-ui/reading-ui-message-streams) | 服务端需要消息快照时复用 SDK 的组装器 |
| [shadcn AI Elements](https://ui.shadcn.com/docs/ai-elements) | 从官方组合构建 Message、Trace、Sources、Confirmation 等界面 |

SDK API 与协议机制属于官方能力。下文的权限校验、文件发布、历史分支、请求去重及数据库事务是本仓库的设计决定，不声称由 SDK 自动提供。官方示例中的简单存储也不替代本项目的资源权限和并发控制。

协议签名以安装包的 `ai/src/ui/`、`ai/src/ui-message-stream/` 和 `@ai-sdk/react/src/use-chat.ts` 为准。客户端 `onFinish` 处理消费结果。持久化由 Runtime 在发布对应终态之前完成。

## 3. 产品能力与实现入口

| 能力 | 当前实现与边界 |
| --- | --- |
| 原生 SSE 与多 step | [共享消息流](../../packages/runtime-core/src/hosts/runtime/ui-message-stream.ts) 负责公开的 start 和 finish。云端 [transport](../../apps/frontend/packages/ai-elements/src/Conversation/lib/transport.ts) 使用 `DefaultChatTransport`。断线后先恢复活动快照，再订阅同一执行的后续输出。 |
| 权威历史与分支 | Runtime 的 Session journal 持有历史与分支选择。云端写入 PostgreSQL，本地写入 SQLite。两端按相同规则投影 UIMessage。 |
| schema 与交互响应 | [共享 metadata/data schema](../../schemas/streaming/chat-ui.ts) 经 `just sync` 生成双端校验器，与 SDK `validateUIMessages` 校验结构；[Session response machine](../../packages/runtime-core/src/harness/hitl/responses.ts) 持有不可变 subject、响应 schema、去重与 settlement，Cloud/Desktop 只提交结构化 command。 |
| 来源与引用 | 搜索 ToolOutcome 保留给模型并投影原生 source part；正文消费原生 citations。文档来源只通过 workspace ACL resolver 和 journal 关系生成可打开链接。 |
| 文件与产物 | 用户附件用 `FileTag`，助手输出用带文件类型图标的 `FileLink`。共享 Runtime 将工具交付的文件投影为持久 `data-file`。引用保留在正文原位，未引用的交付文件放在文末。授权和读取归宿主。 |
| 工具生命周期 | static/dynamic、preliminary、provider-executed、审批和问答使用 SDK 原生状态；业务 ToolOutcome 只承载业务成功/失败数据。委派工具返回任务受理、等待或中断结果。 |
| 并发与持久化 | [云端准入](../../apps/backend/services/runtime/src/infrastructure/persistence/physical.ts)校验请求身份与历史版本。工具结果按调用提交。Runtime 在同一事务中结算 Turn 和物理 attempt。 |
| 恢复与取消 | 断连只释放订阅。显式 Stop 请求取消指定 Turn。恢复依据见[活动流恢复](chat-stream-resumption.md)。 |
| 客户端状态 | 一个 `Chat<ChatUIMessage>` 持有实时消息；完整 hydration 和完成回读都检查会话/操作身份与 revision，迟到响应不能覆盖新 run。 |

## 4. 终态架构与职责

```mermaid
flowchart LR
  UI[AI Elements / shadcn 组合] <--> C[Chat 实例 / useChat]
  C <-->|UIMessage SSE| T[DefaultChatTransport]
  T <--> R[Chat 认证与产品会话映射]
  R <--> H[云端 Runtime 宿主]
  C <-->|本地传输| L[Desktop 宿主]
  H --> A[共享 Session 执行]
  L --> A
  A --> M[AI SDK 单步采样]
  A -->|提交事实| DB[(Session journal)]
  DB -->|已提交前缀| S[共享 UIMessage 投影]
  M -->|生成中预览| S
  S --> H
  S --> L
```

| 所有者 | 职责 | 不拥有的职责 |
| --- | --- | --- |
| `ai` / `@ai-sdk/react` | 模型与 provider 原语、SSE 解析、chunk 校验、part 归并、工具 UI 状态、Chat 状态、消息操作 | Turn/Call 生命周期、审批权威、会话权限、数据库事务、文件权限 |
| Chat service | 请求认证后的 scope、产品会话映射与 Runtime transport | Runtime 数据库、工具执行、另一套模型工具循环 |
| Shared Runtime | Turn/Step/Call/Interaction、工具响应验证、run 生命周期、原生流投影与持久化 | 产品会话权限、前端本地状态 |
| `@repo/ai-elements/conversation` | Chat 实例生命周期、业务请求参数、操作 UI、资源解析与工作区 | 自制消息 reducer、JSON/SSE parser、工具执行调度器 |
| `@repo/ai-elements` 根入口 | `src/AiChat` 中接受原生 parts/普通 props 的上游原子与展示组合 | 网络请求、会话存储、服务端权限 |
| Knowledge / Asset / Storage | 文件所属关系、不可变字节、资源授权与访问 URL | Chat 消息状态 |
| `schemas/` | 自有业务 metadata/data/request 字段契约 | 复制 AI SDK 全量类型定义 |

同一会话由一个 `Chat<ChatUIMessage>` 实例持有实时状态。`ChatStream` 是高频 `useChat` 订阅者，保留 `throttle` 与一致的 deferred snapshot；停止、审批和问答读取实时 Chat 实例。Zustand 只保存面板、选中资源等应用状态，不复制消息正文。

## 5. 消息模型、校验与持久化

### 5.1 原生 part 覆盖

`ChatUIMessage` 基于 `UIMessage<Metadata, DataTypes, Tools>` 定义。静态工具利用 SDK 的推导类型；动态工具使用 `dynamic-tool`。跨栈共享业务 schema，不从前端导入后端 service 源码，也不手写一份 SDK 的联合类型。

| 原生内容 | 终态处理 |
| --- | --- |
| `text` | Markdown 正文、逐 part streaming 状态、citations 与 provider metadata 完整保留 |
| `reasoning` | [共享适配器](../../packages/platform-client/src/index.ts)过滤原始推理，只让供应商公开摘要填充原生 part。仅活动消息末尾的流式 part 可更新[思考状态](../../apps/frontend/packages/ai-elements/src/Conversation/components/ThinkingStatus.tsx)，按 part ID 切换。等待首段输出或没有可用摘要时只显示图标和「正在思考」 |
| `reasoning-file` | 作为推理附件单独展示，复用受权文件预览，不冒充最终交付物 |
| `tool-<name>` / `dynamic-tool` | SDK 归并输入和结果；统一完整状态展示；业务卡是其呈现方式 |
| `file` | 规范文件引用，区分用户输入、模型直接输出与工具产物；规则见第 9 节 |
| `source-url` / `source-document` | 检索来源集合；文档来源通过受权 resolver 打开，不把 sourceId 猜成 URL |
| `step-start` | 保留顺序与自动续跑边界；可不显示独立行 |
| `custom` | 保留 provider-specific 原生内容，例如 compaction；不把 opaque 元数据输出成普通文本 |
| 已注册 `data-*` | 按 schema、持久性和 renderer 处理；同一对象使用稳定 id |
| 消息 `metadata` | 独立于 parts 保存；用于消息级展示及观测，不作为权限依据 |

`text-start/delta/end`、`reasoning-start/delta/end`、工具输入/输出 chunk、 `start-step/finish-step`、`start/finish`、`error/abort`、`message-metadata` 是流事件；由 SDK 归并为消息和状态，不能要求每个事件都落成一个持久化 part。SSE 的 `[DONE]` 是传输结束标记，不是业务成功证明。

App、Web 和子会话共用[消息分组](../../apps/frontend/packages/ai-elements/src/Conversation/components/tool-groups.ts)。同一条 assistant 消息内，正文、补充消息和子任务分隔工具组。相邻顶层调用跨过推理和步骤标记合并。推理状态随正文、工具、终止或过程收起而消失，历史回放不显示。单次调用保留工具原名，可附上路径、网址或 SDK 标题。完整脚本保留在详情里。同类调用显示次数，重复路径只在标题中合并。混合操作优先显示待处理项或正在执行的动作，其次显示实际检索目标或网页，最后才选最近的动作。每个调用按原有 toolCallId 保留参数、状态和回执。

[运行时](../../packages/runtime-core/src/hosts/runtime/ui-message.ts)将子调用的 `owner.callId` 投影为 `toolMetadata.agent.parentCallId`。[可见消息](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatPlanState.ts)在分组前排除同条消息中属于 `workflow` 的子调用。工作流只计一次，状态由它自己的回执决定，展开直接显示 `input.js` 和结果或错误。独立调用保留。审批卡仍从原始消息和交互绑定中读取真实操作。

每条助手消息至多有一个过程标题和一处计时，只有本轮顶层能创建它。整轮过程、每组操作和单次详情可以分别展开。只有同一原生 step 内确实发起工具的前置说明才归入过程。执行中保留说明正文，完成且后面有答复时默认收起过程，单独成段的结论、带引用或文件链接的正文、补充消息、交互式 MCP App 和子会话留在外面。失败或停止提示始终可见。工具组保留失败和拒绝数，单条命令失败时可显示退出码。用时取运行时的 durationMs，进行中的计时只由 startedAt 推导。

[会话视图](../../apps/frontend/packages/ai-elements/src/Conversation/components/message-blocks.ts)按消息保存整轮过程的开关，每个工具组另用首个调用区分。补充消息保留在原位置，不启动新计时，也不重置手动开关。流式更新、重连与历史使用同一投影，展开状态只在当前视图内生效。新审批或问题按其身份自动展开所在过程和工具组，审批提交仍由根输入区负责。[消息测试](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageView.test.tsx)覆盖混合操作、独立答复、失败和新请求。[会话测试](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatTranscript.test.tsx)覆盖补充前后的计时、折叠和历史回放。

渲染器对原生联合类型做穷尽处理。`custom`、`step-start` 的“不展示”是明确规则；不能通过默认 `return null` 隐藏新增的文件、工具或引用类型。需要诊断的信息进入按需展开的界面，不默认倾倒 provider metadata。

### 5.2 三层校验

1. **传输结构**：`DefaultChatTransport` 使用 SDK 原生 chunk schema；服务端请求通过 `validateUIMessages` 验证原生结构，不自行解析 delta 或 partial JSON。
2. **业务结构**：在 `schemas/` 维护 metadata、自有 data parts 和交互绑定契约，metadata/data 的运行时 schema 唯一源码为 [chat-ui.ts](../../schemas/streaming/chat-ui.ts)， `just sync` 生成双端模块，`just sync-check` 检查漂移。服务端提供 `metadataSchema/dataSchemas` 和适用的 tool schemas；客户端配置 `messageMetadataSchema/dataPartSchemas`。完整历史也通过 `validateUIMessages`；无消息的会话允许空数组，普通用户消息允许没有 metadata。有 metadata 时严格验证 run/fork 结构，不能用空数组代替失败的历史校验。
3. **业务权限和状态**：验证消息/工具/审批所属会话、tenant/workspace、当前允许的状态转换及数据来源。结构验证通过不代表允许执行或允许覆盖已存内容。

自定义数据按[流契约](../../schemas/streaming/chat-uimessage-stream.md)区分持久内容与瞬时通知。例如 Runtime 将自动标题作为 `session.title-set` 写入 journal，同时投影标题通知。Chat 转发 SSE 并在列表中读取标题，手动命名优先。客户端提交的通知和 run metadata 不具备写入权。

完整工具集合可能含运行时加载的工具。输出验证使用该次调用的权威定义/schema，不能只因历史工具当前不可调用就丢弃它的结果，也不能让客户端提供自己的验证 schema。

### 5.3 从同一份 Session 历史投影 UIMessage 和 ModelMessage

[projectSessionUIMessages](../../packages/runtime-core/src/hosts/runtime/ui-message.ts) 根据已提交的输入、内容、工具和交互事实还原所选路径。当前 Turn 的 assistant 消息以 Turn ID 为标识。审批等待、接管、重连和历史读取使用相同的消息身份。

[projectSessionModelMessages](../../packages/runtime-core/src/harness/messages.ts) 从同一 Session 投影组装模型历史。裁剪、摘要、工具输出压缩及文件加载只作用于模型请求。UI 进度、瞬时通知和客户端缓存不能成为新的模型输入。

### 5.4 流的发布与执行结算

[单步采样](../../packages/runtime-core/src/execution/model-port/call/run.ts)通过 `streamText` 发起请求，`onStepEnd` 记录模型步骤。`toUIMessageStream` 关闭子流的 `sendStart`、`sendFinish` 并启用原生来源。公开消息的起止由 [SessionUIStream](../../packages/runtime-core/src/hosts/runtime/ui-message-stream.ts) 管理。

每个物理 attempt 从一致位置开始。`attach` 先发布快照，[提交发布器](../../packages/runtime-core/src/execution/session-events/session-publisher.ts)按 journal 位置将后续记录及其提交后的投影交给 `deliver`。流式预览允许在持久化前显示。恢复以已提交事实为准。工具结果和已发布文件在新的模型步骤之前进入有序流。

[settleOwnedTurn](../../packages/runtime-core/src/execution/session/finalization.ts)在存储事务内校验执行权，写入 Turn 和 attempt 的终态。工具回执和交互响应有各自的提交点。Chat 服务与 SDK 的流回调均无结算权。

[driveClaimed](../../packages/runtime-core/src/hosts/fenced/fenced-actor.ts)在完成、失败或取消后等待发布器覆盖终态记录，再调用 `finish`。等待交互可以结束一次流而保留逻辑 Turn。执行退出时在 `finally` 关闭资源并调用宿主的释放钩子。

[云端宿主](../../apps/backend/services/runtime/src/application/agent/runs/run.ts)通过 `writer.setOutcome` 映射执行返回值。[SSE 传输](../../apps/backend/services/runtime/src/application/agent/streams/live.ts)只负责响应和订阅。连接中断、EOF 或某个错误 chunk 都不足以判定持久化结果。

必须发布的文件只有在所属服务确认后才可展示为已保存。可选标题更新或 trace 写入失败不能改写 Turn 终态。断线后按[活动流恢复决策](chat-stream-resumption.md)接续或回读已提交状态。

## 6. 请求、编辑、重新生成与分支

### 6.1 请求语义

使用 `DefaultChatTransport` 的 `prepareSendMessagesRequest` 接入现有业务路由，保留 SDK 的 `id`、`trigger`、`messageId` 含义。服务端保存完整历史，因此网络只需发送当前操作必要的原生 UIMessage；不能因为精简载荷而丢掉操作类型。

| 用户操作 | SDK 入口 | 服务端行为 |
| --- | --- | --- |
| 新消息 | `sendMessage`，`submit-message` | 接受新的 user message，接在选中历史末端，创建 run |
| 编辑用户消息 | `sendMessage` 的目标 `messageId` 与新消息 id | 验证目标是所属 user message，以原父节点创建新版本；后续回复不进入新分支上下文 |
| 重新生成 | `regenerate({ messageId })`，`regenerate-message` | 以目标 assistant 的父历史生成新回复，不把被替代回复当作输入 |
| 问答回复 | SDK tool part + Runtime Interaction response | 提交 source Session identity 与 interaction subject/revision 匹配的结构化结果；Runtime 投影官方 output 并恢复 source Turn |
| 审批 | SDK approval part + Runtime Interaction response | root 页面可响应 Session tree 中 child/grandchild 的 open approval；决定只写入 source Session，实际执行或拒绝由该 Runtime Call executor 处理 |
| 恢复接收 | `resumeStream` / `useChat` 的 `resume` | GET 原子返回 active snapshot + live tail，不产生新模型调用；`204 active-detached` 只重试轻量 GET，`204 idle` 才一次性从 journal 补读 |
| 显式停止 | 取消接口 + `chat.stop()` | 取消指定服务端 run，并断开本地接收 |

准备请求时按 SDK 提供的目标 `messageId` 定位操作对象。`submit-message` 只发送用户消息。问答和审批通过交互接口提交。`id` 必须与路由 conversationId 一致。仅凭 role 或数组末项无法区分新消息与重新生成。

业务请求携带以下并发控制信息。

- 选中历史的期望 revision：防止另一标签页或迟到请求覆盖当前分支。
- 稳定的逻辑请求 id：区分同一次提交的网络重试与用户主动发起的新生成。

这些是应用并发与去重约束，不是新的 SSE part。接收时在同一事务中校验 revision、认领请求并关联 run；重复请求不能创建第二个 run。本进程仍持有 active hub 时重复 POST 订阅同一 Run；Run active 但 hub 不在本进程时返回 `409 active_run_detached` 以及 run id/state headers，客户端转入 GET resume，而不是把空成功 SSE 当成完成。对“POST 可能已被接收”的网络错误，先查询/恢复，不能盲目重发一个新的生成请求。事务和唯一约束表达此约束，不增加通用 Agent scheduler。

### 6.2 历史分支终态

[Runtime 历史选择](../../apps/backend/services/runtime/src/application/session-runtime.ts)持有选中路径。Chat 校验产品会话权限并转发命令，客户端只把所选路径的线性 `UIMessage[]` 提供给 SDK。

重新生成产生同一父历史下的新 assistant 候选；编辑用户输入产生同一父节点下的新 user 消息及其后续路径。原有完成消息保留，选择其他候选只改变展示和后续上下文，不会重放工具。MessageBranch/MessageActions 负责交互，不承担存储或执行。

一次 run 绑定接受请求时的历史路径。运行中不切换该 run 的历史根；修改或重新生成先结束当前 run，再发起明确的新操作。前端不能将两个候选的 delta 写入同一个消息。

工具产生的文件和外部任务不会因编辑/切换分支自动回滚。新 run 的副作用仍需满足服务端策略和审批，已完成调用不会因挂载历史再次执行。

## 7. 工具状态、问答与审批

### 7.1 统一识别与呈现

使用 `isToolUIPart` 和 `getToolName`，不靠 `startsWith('tool-')` 判断完整工具集合。工具行用原始名称识别调用，`title` 可补充说明。`toolMetadata.agent.uiKind` 只选择业务视图，不能决定权限。

| 原生状态                                 | 用户可见含义与允许动作                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------- |
| `input-streaming`                        | 参数生成中；保留 SDK 的 partial input/rawInput/inputEncoding，不能执行 |
| `input-available`                        | 服务器工具待执行/执行中，或等待用户回答；由权威 execution 定义区分 |
| `approval-requested`                     | 展示具体工具和影响；手动授权可允许/拒绝，自动策略检查不伪装成用户选择  |
| `approval-responded`                     | 已提交决定、等待服务端处理；不标为执行完成                             |
| `output-available` 且 `preliminary=true` | 中间结果/进度；仍在执行，禁止当成终态触发续跑                          |
| `output-available` 且非 preliminary      | 工具终态结果；业务成功、部分成功或失败由其结果表达                     |
| `output-error`                           | SDK 执行/输入/协议错误或取消收口；展示可理解原因                       |
| `output-denied`                          | 工具被拒绝；保留拒绝事实，不伪造成功 output                            |

`preliminary` 描述工具输出是否终态，业务 ToolOutcome 描述业务结果和进度。两者不能互相取代。[共享执行器](../../packages/runtime-core/src/tools/registry.ts)把流式工具的 running 快照、MCP 请求和随包扩展的进度发布为同一 toolCallId 的 `tool-output-available`，标记 `preliminary: true`。SDK 遍历流式工具时也会先交出最后一个值，只有 journal 结算才发布终态。进度不写入模型历史，不触发续跑。需要累计的 stdout、文件列表或子任务结果由工具在当前快照中表达。

[浏览器程序和桌面连续点按](agent-plugins.md)通过同一通道显示当前步骤与等待原因。`progress` 表示已完成的步数，`message` 是正在执行的动作或等待原因。折叠工具行后仍能看到当前状态。终态替换临时进度。

Chat 按 `toolMetadata.agent.source` 识别 MCP，在同一工具行展示 running 快照内的 `progress`、可选的 `total` 和 `message`。进度达到总量时仍由 `preliminary` 决定是否等待。中间快照不会替换已确认计划、标记交付完成、刷新 Canvas 或挂载 MCP App。AI SDK 首次发布的工作消息仍可能原地变化，渲染投影为未结束的工具、流式文本和推理保留浅快照，已完成的内容继续复用。

应用 ToolOutcome 承载业务数据和 `partial`、`blocked`、`failed` 等结果，`toModelOutput` 控制给模型的表示。对于 `partial`，Call 保持失败终态，流、重连和历史用非 preliminary 的 `output-available` 同时保留可用结果与失败原因。不能用 ToolOutcome 吞掉 Abort、审批拒绝或原生输入错误，也不能把 SDK `toolSearch` 的原生协议结果套入业务 envelope。

委派工具共享 `uiKind: subagent`。`spawn_agent` 的 terminal tool output 返回 taskId、childSessionId 与 durable acceptance 状态。Subagent 卡片通过 root 授权的会话树订阅读取各 ChildSession 的独立游标，复用主消息 renderer，持续展示多个 child Turn 的正文、工具和 source-owned Interaction，推理状态遵循同一规则。卡片按[本次委派的结果](../../packages/runtime-core/src/agent/completion.ts)展示完成、失败或取消。[流帧](../../schemas/streaming/chat-uimessage-stream.md)只用一个状态字段。委派成功后可以在同一子会话再次派发。启动被拒、执行失败或取消会终结任务并释放订阅，关闭会话时仍保留失败或取消状态。首条任务气泡由 `spawn_agent` 输入提供，[消息投影](../../packages/runtime-core/src/hosts/runtime/ui-message.ts)按投递来源排除继承的父会话历史与框架生成的初始委派，保留所有实际追问，即使第一条可见消息就是追问。列表和等待操作中的任务状态只代表工具返回时的快照。

[会话树](../../apps/frontend/packages/ai-elements/src/Conversation/lib/agent-tree-stream.ts)由根会话持有。Cloud 的共享连接失败统一在输入区提供重连，Desktop 的独立订阅失败在对应卡片提供重连。两端按各自子会话的模型配置版本提供 providerId，由[共享消息投影](../../packages/runtime-core/src/hosts/runtime/ui-message.ts)生成每轮的状态、开始时间和用时。卡片状态描述整次委派，子会话里的过程标题只读对应轮次的消息元数据。两端在重连期间保留最后一帧，只接受同一子会话游标更大的快照。[子任务卡片](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatDelegatedTask.tsx)折叠时只订阅展示状态，展开后读取最新子会话内容。主会话的审批区按来源绑定和待审批操作更新，卡片折叠或移出虚拟窗口均不影响审批。

每层子会话复用主会话的消息布局和文件打开入口。子消息只匹配自己的文件。云端主会话只能只读预览子任务已经发布且当前版本仍匹配的文件，不能借此编辑或挂载子会话的工作区。卡片用 `spawn_agent` 的输入展示唯一的首条右侧气泡，排除导入历史和框架派发指令。后续按子会话快照中的顺序和消息类型呈现。`followup_task` 开启新 Turn 的 `role:user` 输入靠右。运行期间送达的 `send_message` 在当前回复的 `steering-message` 位置靠左显示为虚线「补充」。发送工具的回执不生成子会话消息，任务状态变化也不改变已有消息的位置。

子任务成功时通过 `send_message(parent)` 主动汇报文字。Runtime 结算时随任务通知传递文件更新。只有文件时正文为空，父级消费后更新回复，不要求模型再次作答。失败或取消时，Runtime 向 parent mailbox 投递 typed `task_result` framework message，由后续 parent ModelRun 消费。

工具以 `uiKind: artifact` 声明可以发布文件。只有 `upload_artifacts`、`generate_images` 和 `generate_video` 分别对应计划里的文件、图片和视频交付步骤。截图与工作区写入不会消耗计划中的上传步骤。调用、审批、进度和错误仍由工具 part 表达。[计划清单](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatPlanState.ts)按最近一次有效 `update_plan` 的 `deliverable` 区分普通文件、图片和视频。每次后续调用只对应同类的一个未完成步骤，按步骤顺序匹配，整批图片算一次。成功且非空的有效批次才计为完成。部分成功的批次保留失败提示，已发布文件仍可打开。拒绝审批会取消对应步骤，取消 Turn 只把仍待处理或执行中的步骤标为已取消。

### 7.2 人工问答

只有 root Agent 可调用 `ask_user`。child 需要用户判断时先通过 `send_message` 询问 parent，然后结束当前 Turn。root 在自己的 Session 创建 question Interaction，收到答案后可通过 `followup_task` 在同一 ChildSession 开启新 Turn。

`ask_user` 接收 `questions[{id,header,question,options:[{label,description}]}]`，返回 `{answers:{[id]:{answers:[text]}}}`。同一 Turn 的恢复只在 Runtime 已接受实际 InteractionResponse 后发生；用户在流结束前作出的响应必须先进入 source Session 的持久 settlement，再投影到当前 Chat。每个 committed `interaction.opened/settled` 都发布 transient `data-interaction-binding`；opened 直接 upsert 可答绑定，settled 精确退休它，断线恢复从 Session detail 读取同一投影。前端不得根据 tool part 轮询详情猜测 binding 到达时间。用户提交后，presentation controller 立即把卡片收起，并在 Runtime 接受响应后保持 `accepted` 状态，直到正式 tool output 到达；binding 退休不允许重新解释成 loading。

SDK 的 `lastAssistantMessageIsCompleteWithToolCalls` 和 `lastAssistantMessageIsCompleteWithApprovalResponses` 仅可辅助判断 UI part 是否完整，不能自行触发新的逻辑 POST 或成为恢复权威。

人工问题和待审批状态从原生 parts 推导。`Chat.status === 'ready'` 只说明当前传输可交互，不说明全部业务问题已解决。历史加载只恢复 UI，不自动执行已完成工具。

### 7.3 服务端 Interaction settlement 校验

服务端从持久 Interaction 与冻结 subject 验证响应，客户端整条 assistant 消息不能直接替换它：

1. 路由中的 root Session 只作为产品会话和 Session tree authorization boundary；请求必须携带真正 owner 的 source Session identity，并验证 source 属于该树。Interaction 必须属于 source Session、当前用户、scope、conversation、Turn 和可响应路径；`interactionId`、subject ID 与 subject revision 必须匹配。
2. Interaction 必须仍为 opened，且冻结的 toolCallId/attemptId 确实等待该类型的问答回复或审批。
3. 输入、工具类型/名称、tool metadata、providerExecuted、Action 与非响应 parts 均来自服务端；客户端不能提交或修改这些字段。
4. 问答只接受与 `ask_user` 问题 ID 一一对应的答案。Runtime 负责写入工具结果，浏览器不能直接提交 output 或 output-error。
5. 审批只接受该 Interaction schema 允许的 decision 与可选 reason；不能以提交 output 绕过审批，也不能通过浏览器伪造 reviewer 结论。
6. 按 Interaction response schema 验证结果。`ask_user` 按问题 ID 接收一个选项标签或自填答案。
7. 只在 source Session journal 中原子认领响应、追加 InteractionResponse、结算 Interaction 并唤醒 source Turn；不向 root/parent journal relay 或复制。重复点击、并发响应和请求重试只得到同一个 settlement，不会执行两次。

拒绝响应保留原权威 Interaction 和 UIMessage 投影并返回可识别错误；不能为了“继续聊”接受任意 assistant 消息或忽略无效 subject。Call approval 只为该精确 Action 派生一次性 Clearance；持久 PermissionGrant 必须由独立、明确的 grant Interaction 创建。

## 8. 引用与来源

Sources 是检索来源集合，citations 是支持某段生成文本的证据。终态同时支持两者，不把“出现于搜索结果”解释为“已被这句话引用”。

Provider 提供的来源由 `sendSources: true` 进入原生 parts；原生 citations 直接从 `TextUIPart.citations` 消费，不能要求它必须在独立 sources 数组中再次出现。自有 web/knowledge search 在服务端执行边界将验证后的结果投影为 `source-url/source-document`，通过第 5.4 节的同一条流发送并持久化。工具输出仍保留模型需要的搜索数据，不增加 `data-sources`。

引用渲染规则：

- 有可靠的生成文本位置时，按 provider 的字符索引语义映射到对应 text part；Markdown 使用 Streamdown 的公开 `BlockComponent` 扩展，先把 text part 全局偏移换算为块内 AST 偏移；标记在清洗后的 AST 中插入，不改写原始 Markdown。同一块的引用位置未变时保持插件身份，后续 delta 不重解析已经完成的引用块。
- 无范围或无法可靠解释范围时，引用附在所属文本块旁；不猜测数字引用或任意匹配句子。
- 支持同一来源的多个证据位置，不通过 URL 去重把不同引用折叠成一个。
- 保留 URL 查询参数和 fragment；`citedText` 是来源证据，不能当作生成文本位置。
- `source-document` 和文档 citation 由 Chat 持有的来源引用关系解析到可访问文档、revision 和可用定位信息。没有授权映射时显示来源名称及不可打开状态，不猜 document id。
- 原生 citations 可在 `text-end` 才到达，来源也可能晚到；正文不重置、不重复追加，来源更新不更换 Markdown renderer 身份。文档点击由 `@repo/ai-elements/conversation` 经鉴权 POST 申请 `/sources/{sourceId}/delivery`，再打开短期 capability；`@repo/ai-elements` 只接收通用的打开回调，显示等待和可重试错误。不能把 Bearer 保护的 API URL 直接赋给新标签页链接，也不将临时访问能力写回 journal。
- 一条回复存在任何原生 citation 时，不再把正文显式 URL 再提升成 citation；URL 仍是普通安全链接。定位和未定位 citation 共用原 citation/source 序号，不各自从 1 重新编号。

对没有原生 citations 的模型，保留“正文显式 URL 与来源匹配”的展示方式；它是能力降级规则，不制造缺失证据。Source 标签区分检索来源与正文引用。

## 9. 文件、产物与多模态

### 9.1 文件身份与正文引用

| 情况 | 使用的原生表达 | 产品行为 |
| --- | --- | --- |
| 用户上传附件 | user `file` part | 上传/授权成功后发送一个稳定引用；Cloud 与 Desktop 都用共享 `FileTag` 展示；草稿和历史图片通过 ImagePreview 查看原图，其他历史文件进入受权文件面板，由 context host adapter 决定模型读取方式 |
| 模型直接输出图片/文件 | assistant `file` part | 保留 MIME、filename 和原生 metadata，通过文件链接打开预览或下载 |
| `generate_images` / `generate_video` 发布媒体 | 一个普通 `tool-*` 终态 `files[]` output + 每文件一个 `data-file` | 与其他产物使用同一文件结果；工具结果保留生命周期和诊断，预览只由 MIME 决定 |
| `browser__screenshot` 和 `desktop__screenshot` 发布图片 | 一次成功调用返回一个文件，投影一个 `data-file` | 视觉复核的像素仅进入模型回执。父级消费子任务结果时沿用已发布的图片引用 |
| 云端 `upload_artifacts` 发布产物 | 一个批量 `tool-*` 终态 output + 每文件一个 `data-file` | 工具结果保留调用、审批、失败与执行记录；成功文件在正文引用处显示文件链接 |

[共享投影](../../packages/runtime-core/src/tools/publication/artifacts.ts)只从声明了发布能力的工具已提交的 `files[]` 产生持久 `data-file`。Desktop 的文件端口在工作区内写入成功后返回文件身份，`write_file` 和 `apply_patch` 随结果提交它。本地删除成功后用同一 ID 的 `deleted: true` 更新撤下文件，移动操作先提交新文件，原路径删除成功后再撤下。撤下的路径不参与正文打开、图片预览或总结，重新写入后恢复。云端普通写入只修改沙箱文件。媒体生成和浏览器截图工具直接发布结果，内部下载地址只用于宿主交接。同一轮中无需重复上传未变的内容。新一轮需要再次交付云端文件时，模型调用 `upload_artifacts` 在当前消息建立引用，内容未变时沿用既有版本。同一提交内按照工具结果的完成顺序更新文件，首次出现的位置不变。分支沿用消息中已合并的文件顺序。共享投影只允许已声明并校验通过的持久数据进入分支，按完整的 `(type, id)` 区分不同类型的同名结果。文件身份、版本和同 ID 更新遵循[流协议](../../schemas/streaming/chat-uimessage-stream.md#file-identity-and-placement)。同一工具调用只展示一次执行详情，文件展示由消息统一处理。

[产品交付策略](../../packages/agent-product/src/instructions/communication-policy.ts)要求模型在正文中用 Markdown 引用文件。用户中途要求查看文件或截图时，模型在文件发布后的下一段进度回复里用文件名作链接文字、用已发布的 `workspace_path` 作目标，再继续调用工具。前端在原句中渲染可打开预览的 `FileLink`。仅发布文件不会自动把它插入进度回复。巡检先给结论，再逐项写明实际与预期表现，在对应问题旁放上能说明画面内容的截图链接。过程截图无需逐张列出。每次采样按[剩余输入空间](agent-runtime.md#文件artifact-与命令输出)补充本轮仍有效的链接。正文保留原文和 citation 偏移。模型不生成业务 part、特殊协议或 HTML 控件。

- [正文解析](../../apps/frontend/packages/ai-elements/src/Conversation/lib/markdown-file-references.ts)对形如 `report.md:12:3` 的 Markdown 目标先转义数字位置中的冒号，避免清洗器将文件名当成协议。Streamdown 清洗后、URL 规范化前保留路径。Markdown 路径链接和图片语法变成无网络请求的候选节点。匹配成功后两者都在原位生成文件链接，图片使用替代文字。原生引用落在链接内部时仍显示在链接旁边。行内代码只按完整字面值匹配。代码块、公式、原始 HTML 属性、外部链接的标签和未写完的链接不形成文件操作。流恰好停在标签末尾时，标签里的反引号也不单独触发文件操作。外部 URL 继续通过 harden，受阻目标只保留可读文字。
- [文件匹配](../../apps/frontend/packages/ai-elements/src/Conversation/lib/message-files.ts)只查当前 assistant 消息。链接目标按 URL 解码一次，依据宿主传入的工作目录匹配相对路径和绝对路径。先匹配完整工作区路径，未命中时才去掉 `:行号` 或 `:行号:列号`。只写文件名时必须唯一。显式路径不按末段猜测，歧义、越界或非法路径不触发文件操作。Desktop 的 shell 文件可能没有发布记录，此时只接受明确的 `./` 路径或工作区内绝对链接，仍由宿主受限 helper 授权读取。
- [报告图片](../../apps/frontend/packages/ai-elements/src/Conversation/lib/report-images.ts)由用户打开文件时按需读取。两端支持报告目录内的相对配图。云端使用当前消息的图片发布记录，由 Runtime 校验报告版本和图片归属。Desktop 还可引用当前分支已加载的助手消息里路径唯一的已发布图片，通过已授权的工作区读取。正文链接本身不授予文件权限。见[文件预览](editable-conversation-files.md)。
- 云端和本地共用[文件组件](../../apps/frontend/packages/ai-elements/src/FileTag.tsx)。用户输入附件用 `FileTag`，助手原生文件和正文引用用 `FileLink`。链接文字描述用途，前置图标按真实文件名选择，行列号和显示文案不参与判断。
- [消息视图](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageView.tsx)在运行和等待期间只展示正文已引用的交付文件。收到完成、失败或取消标记，且消息流和宿主执行均已结束后，[未引用文件](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatFileLink.tsx)只在正文之后补充一次。只在进度中出现的文件也遵循这一规则。有最终文字时，其余图片折叠在「其他图片」中，其他文件直接显示，各组保留发布顺序。没有最终文字时，直接按发布顺序列出所有有效文件链接。文件 part 不占独立虚拟行。未挂载的文本也用相同的 Markdown 块与语法树规则计算。文件先到或后到、断线重连、终止与重新打开均按当前消息计算。图片按原始 part 位置进入 ImagePreview，视频、音频、文档和代码进入对应宿主的 ArtifactPanel。

### 9.2 文件发布与访问

原生 `file.url` 可以承载 hosted URL 或 data URL，但平台的持久消息使用稳定、受权的业务资源引用。模型直接返回的文件在发送最终 file part 前，通过所属服务保存原始字节并建立会话所属关系；data URL 解码发生在受控服务端。发布逐新 file chunk 执行并保留原始顺序，不重扫 continuation 中已经存在的文件。模型投影按会话权限读取 user image、assistant file 与 reasoning-file 的字节，再传给 SDK；相对业务 URL 不能直接进入 `convertToModelMessages`。不把临时签名 URL、大段 base64 或任意远端地址当作长期会话资源。

当前发布入口接收 SDK data URL 或已有受权会话资源，拒绝任意远端 URL。后续 provider 如需 hosted output，必须提供可验证的来源与现有网络边界，不能凭模型给出的 URL 增加通用服务器代取能力。前端点击时经资源 owner 解析访问能力，复用图片、音视频、PDF 和文件工作区。刷新、链接过期和取消加载都有明确状态。实际存储、授权与字节交付遵循 [Files and assets](files-and-assets.md)，不在 Chat 增加第二套签名或文件数据库。

`reasoning-file` 保留自己的 part 类型，通过独立的「推理附件」入口预览。服务端从 provider 产生的 `providerReference` 按 provider 语义保存和投影，不当作公开下载地址；客户端提交的 user file 不得自带 providerReference 绕过会话文档授权，入口与 context host adapter 都拒绝。Desktop 的用户附件同样只持久化一个原生 file ref，不另写包含 `workspace_path` 的 UI text part；Desktop context host 在模型调用前才从该 ref 派生工具可用的路径提示，并只把图片 hydrate 为模型媒体输入。图片投影通过 Cloud 的 Knowledge/Storage 或 Desktop host 的受权读取生成模型输入，不把原始图片的 base64 写入 journal；journal 只保存稳定资源引用。模型上下文预算把图片作为媒体项独立预留，不把最后一跳的 base64 传输编码计作文本 token。工具、附件和文档来源可以引用同一不可变资源，UI 通过资源身份避免重复交付展示。

附件 admission 大小与文件预览 transport 是两个边界。Desktop 继续在模型附件 admission 处执行文件大小限制；本地二进制预览不经 bridge 搬运完整 base64，而由主进程为 sandbox 已验证的 file identity 签发不透明 capability URL，并以 Range response 提供给共享 ArtifactPanel。capability URL 不暴露本地路径，绑定会话与 `device + inode`，身份变化、会话删除或登录 scope 变化后失效。正文文件链接采用模型文案或文件标题，Tooltip 在需要时展示完整路径并允许长路径换行。云端用受权文件 ID 打开，本地用工作区引用打开。草稿文本附件的在线预览同样受 2 MiB 上限保护，超过上限只提供下载，进行中的读取在预览关闭时取消。

### 9.3 给模型的多模态工具结果

用户能打开文件预览时，模型仍可能没有读过文件内容。截图检查、图片复核等确有需要的工具，使用 `toModelOutput` 将受权读取的内容转换为官方多模态 tool result；其 UI output 仍保留稳定文件引用。根据所选 provider 的真实能力决定图片/文档输入表示，不能只把 document id 返回给模型就声称完成视觉检查。此能力需要 provider 集成测试；不支持的模型显示明确能力限制，不静默降成“模型已看过”。

## 10. metadata、业务 data 与 Context

消息 metadata 保存 run/model/usage/finishReason 等消息级信息。run metadata 与 fork provenance 分别有明确 schema，不能用断言将只含 fork 的历史消息当作完整 run。前端 hydration、完成刷新和恢复都保留 metadata；message-level 展示不另开 data channel。

`status`、SDK `finishReason` 与具体 part 状态共同解释结果：一次 run 已结束可以仍有等待客户端回答的工具；不能由 `ready`、EOF 或 token usage 推断整个任务完成。单条消息 usage 与整个会话可用上下文不是同一指标，ContextUsage 使用 context manager 的最近一次活动投影快照和模型容量；不把所有历史 token 简单相加当作当前窗口占用。它区分 provider 精确总量与预调用估算，显示 model window、`autoCompactAt`、距自动压缩的余量和 checkpoint 状态；分类占比明确标为估算。Cloud 经 conversation context API 提供，Desktop 经 LocalSessionSnapshot 提供，二者使用同一 shared estimator 和 budget。

对没有原生对应类型的业务动态数据，使用注册的 `data-*`：需要重放的对象给稳定 id，更新同一对象使用同一 id；瞬时通知使用 `transient: true` 和 `onData`。持久数据渲染从 `message.parts` 读取，不能在 `onData` 中另维护一份会与历史漂移的对象集合。标题、Plan、Skill 的具体字段仍归 stream 契约；不为 token、来源、文件、工具进度再发明 data part。

`data-context-compaction`、`data-model-retry` 和待生效的 `data-session-settings` 由共享会话视图在输入框上方展示。压缩完成、重连恢复各自撤销对应提示，重连次数和原因取自事件。重连进度的 `failed` 只表示重试结束，最后一次请求也可能遇到额度拒绝。该区域不写入消息，不触发续跑。当前轮已确认失败时只在一处显示宿主给出的安全原因。历史消息从同一份 metadata 恢复提示。

[终态提示](../../schemas/streaming/chat-uimessage-stream.md#1b-message-metadata-messagemetadata-message-level-not-a-part)使用 `metadata.notice`，保留稳定的 `code`、展示级别 `level` 和可直接显示的 `message`。Runtime 决定级别和文案，页面不匹配错误字符串。平台额度阻塞以 `finish` 携带警告，SDK 可继续提交，不触发断线恢复。重试耗尽、输出中断等故障先发送 `message-metadata`，再发携带同一文案的原生 `error`，最后以 `finishReason: error` 结束。遇错即停的读者也能拿到原因。

工具结果已能表达的表格/图表/任务快照直接使用工具 UI。只有独立于某次工具调用的业务对象才采用持久 data part。结构化输出若使用 SDK Core 的结构化生成能力，进入主聊天时仍必须选定官方消息承载方式；不把独立 `useObject` 流伪装成 useChat SSE。

## 11. 恢复、取消、错误与并发

### 11.1 恢复传输

Runtime 不保存 active run 的累计原生 SSE。`GET /conversations/{id}/stream` 在进程内 active hub 中原子取得 materialized UIMessage chunk projection 并登记 subscriber，返回从 `start` 开始的完整 replay，再转发同一 Run 的 live tail；`DefaultChatTransport` 使用默认 replay reset 语义。网络失败先保留内存中的部分消息，恢复 replay 到达后以同 message id 重建。hub 缺失且 Turn 正在执行或取消 时返回 `204 active-detached`，客户端只周期重试轻量 GET `/stream`；`204 idle` 才触发一次 从 PostgreSQL 回读已提交的 Session 投影。精确重复 POST 已无可订阅的执行时返回 `409 run_settled` 并读取 journal；正在执行但无本地 hub 时返回 `409 active_run_detached` 并转入同一 GET resume。显式重试先确认服务端 revision 未前进且无活动 run，只有确认未被 claim 的请求才重新 POST，并复用原始请求内容、目标、revision 和 request_id。revision 已前进时只恢复/同步。停止接口未确认终态时保留“停止未确认”及重试动作。

历史加载并通过 schema 验证后，由一个 `useChat` 订阅者仅在权威 detail 指出活动 run 时发起 SDK resume；空闲会话不建立连接。补充输入被接纳、活动轮次切换授权模式成功或交互响应已过期时，若本页已无活动订阅，按[活动流恢复](chat-stream-resumption.md)重新订阅。active-detached 期间不轮询完整 conversation/journal，只重试 GET `/stream`，直到重新附着 live hub 或收到 idle；显式“恢复与同步”在 transport 无状态 header 的兼容外壳下仅保留一次权威 history fallback，不形成周期 replay 路径。

页面卸载仅终止当前 HTTP subscriber；生产者由服务端 Runtime consumer 持续消费，确保断开时仍能完成持久化。补读只恢复已提交语义，不宣称恢复丢失的进程栈；Runtime 只从 durable Turn/Step/Call/Interaction facts 恢复。进程丢失后的 run 必须由服务端权威状态解释为可见的终态/故障，而不是永久 streaming。

### 11.2 显式停止

[会话控制器](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.ts)在停止请求返回前忽略重复点击。浏览器先等待 `chat.stop()` 结束接收，再核对会话的 `active_run_id`。POST 已被认领、响应头尚未到达时，详情提供目标身份。已有目标时只取消匹配的 Turn。目标已结束时直接同步详情。已有下一轮时，重新订阅该轮的流。

取消回执的 `cancelled` 表示服务端是否已确认目标 Turn 结束。未确认或请求失败时显示“停止未确认”，保留重试入口和现有消息。确认后重新读取持久化结果，展示实际结局。此时读取失败只提示重新同步消息。执行权与提交顺序见[交互恢复](session-runtime.md#messages-查询与交互恢复)。

### 11.3 错误与完成刷新

前端使用 SDK `error`、`isAbort`、`isDisconnect`、`isError`、finishReason 与服务端 run 状态区分失败；不用错误字符串是否含有 `abort` 作为唯一依据。

| 情况                   | UI 与后续操作                                                           |
| ---------------------- | ----------------------------------------------------------------------- |
| 正常完成               | 保留当前消息；读取权威元数据/资源变化，防止覆盖较新的交互               |
| 等待问答/审批    | 保留 SDK 内存中的 parts 和未提交选择。 |
| 网络断线或活动流提前结束 | 保留可见内容，恢复活动订阅或从 journal 补读已提交状态，禁止自动创建新 Turn |
| 显式取消               | 显示权威取消结果，后续新请求由用户明确发起                              |
| provider/协议/存储失败 | 保留已产生内容和失败事实；根据 run 状态提供恢复、重新生成或新请求       |
| schema 校验失败        | 显示可识别错误，保留原历史和诊断信息；不清空消息继续执行                |

错误采用持久可见的消息级反馈和明确动作，toast 不能是唯一恢复入口。`clearError` 只清理客户端错误显示，不等于执行已经恢复。SDK onError/onFinish 的通知避免重复。

所有异步 history/detail 响应都绑定会话身份、操作身份和期望 revision；只有仍与当前状态一致时才能应用。需要替换 Chat.messages 时验证期间没有新发送、工具回填、审批或分支切换。`onFinish` 不能无条件把 active_run_id 置空，数据库事实是权威来源。初次 hydration 未完成或校验失败时禁止所有 history mutation，不能发送缺失 `expected_revision` 的请求。history selection 和显式 retry 各自只允许一个进行中的操作；selection 应用响应前还要核对 SDK 消息快照，避免迟到响应覆盖本地操作。

## 12. AI Elements 的组合边界

使用当前官方 shadcn AI Elements 组合与本仓库 Base UI 底座，不引入第二套 primitive。组件存在不等于相应协议或业务已经实现，必须先有真实数据和操作。

| 数据/操作          | 组合与行为                                                         |
| ------------------ | ------------------------------------------------------------------ |
| 消息与流式正文     | Message/MessageContent/MessageResponse，稳定 renderer 与滚动锚点   |
| 工具与过程         | 过程与工具组独立展开，Tool 展示原生调用详情，推理只显示临时状态    |
| 审批、提问         | SessionApproval 由来源交互控制器驱动，提问使用 Questionnaire          |
| 来源与证据         | Sources、InlineCitation；文档引用可解析，迟到 citations 可补充     |
| 文件与产物         | FileTag、FileLink、Artifact 和 FileWorkspace                    |
| 编辑与候选         | MessageActions、MessageBranch 直接读取服务端选中的分支                |
| 使用量             | ContextUsage；区别每条回复计量与当前模型上下文占用                 |
| 错误与恢复         | 消息级错误反馈及恢复/取消/重新生成动作，不假装网络恢复等于重新执行 |
| 子任务、终端、测试 | ChatDelegatedTask、Terminal、TestResults 展示真实执行结果                |

正文、推理和工具组共享会话滚动视口。参数和结果各预览最多 4,000 个字符，超高内容在详情内滚动。终端日志独立虚拟化，复制保留完整输出。审批依据使用完整授权内容。媒体按需加载；Markdown 保持 sanitize/harden，不通过插入任意 HTML、远程图片或 provider metadata 来实现引用/文件能力。

语音、独立结构化表单、额外建议按钮等有官方可用组合，但没有对应产品需求时不纳入基础 Chat 协议的完成判据。这里的全量覆盖针对原生消息与操作语义，不以安装全部 registry 文件作为验收。

## 13. 不采用的设计与代价

| 不采用                                   | 原因与采用的方案                                           |
| ---------------------------------------- | ---------------------------------------------------------- |
| 自定义 SSE event 名、手写 parser/reducer | 与官方校验/状态机分叉；使用原生 chunk 与 SDK transport     |
| 将所有业务对象包装为 `data-*`            | 文件、来源、工具和 metadata 已有语义；只对独立业务对象扩展 |
| 从工具输出和正文链接分别渲染文件卡 | 两处会重复展示并可能指向不同版本。持久 `data-file` 提供身份，Markdown 只决定位置和标签。 |
| UIMessage 原样信任客户端覆盖             | 客户端不是历史/权限所有者；按操作验证后合并权威消息        |
| 每次 onFinish 全量回读替换               | 与新输入、审批、续跑存在竞争；按身份和 revision 应用结果   |
| 为重连重发 POST 或另开业务进度 SSE       | 容易重复副作用和分叉状态；恢复同一 native stream           |
| 用 provider response id 代替会话记录     | 无法完整表达本地交互与分支；保留 journal 并按需投影        |
| 直接复制演示项目的数据库/权限策略        | 官方示例解释机制；生产并发、授权和资源边界由本项目负责     |

消息历史、请求身份、执行结算与文件发布各有明确的所有者。[Tools](durable-execution.md) 执行媒体任务。宿主只将发布后的文件引用与工具终态呈现给客户端。

## 14. 实现入口与验收

### 14.1 代码职责

| 入口 | 当前职责 |
| --- | --- |
| [agents route](../../apps/backend/services/runtime/src/api/http/routes/agents.ts) | 识别官方操作、scope/归属校验、恢复与取消响应 |
| [云端执行接入](../../apps/backend/services/runtime/src/application/agent/runs/run.ts)、[共享结算](../../packages/runtime-core/src/execution/session/finalization.ts) | 宿主接收请求和输出 SSE，共享运行时结算 Turn 与 attempt |
| [Session response machine](../../packages/runtime-core/src/harness/hitl/responses.ts) 与 [RuntimeSession](../../packages/runtime-core/src/execution/session/session.ts) | Runtime Interaction settlement 拥有不可变 subject、响应 schema、去重、attempt fencing 和状态转换 |
| [model file tests](../../apps/backend/services/runtime/src/infrastructure/host/context/model-files.test.ts)、[Backend context adapter](../../apps/backend/services/runtime/src/infrastructure/host/context/model-context.ts)、[shared context projection](../../packages/runtime-core/src/context/history.ts) | journal 与模型表示分离、数据引用、多模态输入 |
| [tool manifest](../../packages/runtime-core/src/tools/core/manifest.ts) | 原生工具定义、业务 outcome、展示 metadata 与 toModelOutput |
| [active stream](../../apps/backend/services/runtime/src/application/agent/streams/live.ts) | active message materialized replay、snapshot/subscription 原子交接、subscriber fan-out |
| [frontend transport](../../apps/frontend/packages/ai-elements/src/Conversation/lib/transport.ts) | 精简但完整的操作语义、认证、官方完整 replay reconnect |
| [useConversationChat](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.ts) | 实例生命周期、完整 hydration、active resume、journal fallback、错误恢复、过期响应拒绝 |
| [ChatStream](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatStream.tsx) | 单一订阅与恢复入口，消息/状态快照和性能 |
| [ChatMessageView](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageView.tsx) | 原生 part 穷尽处理、引用/文件/工具呈现 |
| [AI Elements compositions](../../apps/frontend/packages/ai-elements/src/AiChat) | Base UI 组合和无业务副作用的展示 API |

### 14.2 行为验收矩阵

所有协议用例使用真实 SDK producer/consumer 或官方确定性 transport；不能通过 mock 掉 SDK 状态机来证明协议正确。下表同时维护要求、实现入口与验证证据；真实 provider 和浏览器交互仍须在可用环境中执行，不能由单元测试替代。

| 范围 | 必须区分的行为 | 实现与验证证据 |
| --- | --- | --- |
| 原生协议 | SSE 分片、Unicode、text/reasoning、多 step、finish/error/abort、无效 chunk 拒绝 | [模型流投影](../../packages/runtime-core/src/execution/model-port/stream/emission.node.test.ts)、[SDK 回放测试](../../packages/runtime-core/src/hosts/runtime/ui-message-stream.integration.test.ts)、[前端传输测试](../../apps/frontend/packages/ai-elements/src/Conversation/lib/transport.test.ts) |
| 生命周期 | 每次 HTTP 响应流只有一套消息 start/finish；Interaction settlement 后的新流继续原消息 id；新候选获得新 id | [SDK 回放测试](../../packages/runtime-core/src/hosts/runtime/ui-message-stream.integration.test.ts)、[Session runtime tests](../../apps/backend/services/runtime/src/application/session-runtime.test.ts) |
| 合成流 | 模型正文、额外 source、file、持久 data 和 metadata 全部在最终 journal 中；瞬时通知不进入 parts | [run](../../apps/backend/services/runtime/src/application/agent/runs/run.ts)、[SDK 回放测试](../../packages/runtime-core/src/hosts/runtime/ui-message-stream.integration.test.ts)、[message schemas](../../schemas/streaming/chat-ui.ts) |
| 历史一致性 | 流完成、刷新与恢复所得 parts/metadata 语义一致；custom/provider metadata 不被泛化删除 | [useConversationChat tests](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.test.tsx)、[UIMessage 投影测试](../../packages/runtime-core/src/hosts/runtime/ui-message.node.test.ts) |
| 动态工具 | static/dynamic 的输入流、providerExecuted、所有审批与输出状态；文字编码工具输入由 SDK 正确处理 | [Session execution tests](../../packages/runtime-core/src/harness/session-machine/host-transitions.node.test.ts)；[ChatMessageView tests](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageView.test.tsx) |
| preliminary | 并发 MCP 快照独立更新，进度达到总量仍等待终态。中间结果不触发续跑。委派受理与完成按任务状态展示 | [消息](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageView.test.tsx)、[虚拟列表](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatTranscript.test.tsx)、[SDK 订阅](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.test.tsx) |
| delegation actor | spawn Call 立即终态回执；assignment/message/result framework 投影、mailbox/follow-up/QueueOnly、retry 与恢复保持一个 canonical child | [agent tool tests](../../packages/runtime-core/src/tools/delegation/agent-tools.test.ts)、[framework message tests](../../packages/runtime-core/src/agent/prompt.test.ts)、[子任务投递测试](../../apps/backend/services/runtime/src/infrastructure/persistence/delegation.test.ts) |
| Interaction 恢复 | 人工回答与浏览器结果成功/失败；篡改名称、input、metadata、subject revision、重复 ID、伪造 server output 全部拒绝 | [Session runtime tests](../../apps/backend/services/runtime/src/application/session-runtime.test.ts)；[useConversationChat tests](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.test.tsx) |
| 审批 | 允许、拒绝、重复点击、并发提交、reviewer 检查；拒绝不会执行工具 | [AI Elements transport test](../../apps/frontend/packages/ai-elements/src/AiChat/transport.test.tsx)、[执行与审批测试](../../packages/runtime-core/src/tools/orchestrator.node.test.ts)、[Chat page tests](../../apps/frontend/packages/ai-elements/src/Conversation/pages/chat/Chat.test.tsx) |
| citations | 无独立 source chunk 的 citation、晚到 citation、同源多位置、原生/URL fallback 不重复、全局编号、文档来源、emoji 索引与 Markdown 结构不破坏 | [citation tests](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatFeaturePatterns.test.tsx)、[source relationship tests](../../apps/backend/services/runtime/src/application/message-branches.test.ts) |
| 文件 | 用户附件、模型 file/reasoning-file、工具 Artifact；用户 providerReference 拒绝、图片投影预算、发布失败、链接过期、资源越权、取消预览、行内引用、进度与最终总结 | [model file tests](../../apps/backend/services/runtime/src/infrastructure/host/context/model-files.test.ts)、[模型流投影](../../packages/runtime-core/src/execution/model-port/stream/emission.node.test.ts)、[正文文件测试](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageFiles.test.tsx)、[ChatMessageView tests](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageView.test.tsx) |
| metadata/data | schema 验证、fork provenance、metadata 合并、同 ID 更新、不同 ID 独立对象、瞬时通知不持久化、非法业务类型拒绝 | [real SDK producer/consumer tests](../../packages/runtime-core/src/hosts/runtime/ui-message-stream.integration.test.ts)、[共享校验器](../../packages/runtime-core/src/protocol/generated/chat-ui.ts)、[frontend schemas](../../apps/frontend/packages/ai-elements/src/Conversation/lib/chat-message.ts)、[hydration tests](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.test.tsx) |
| 编辑与重新生成 | 正确选择历史前缀，原候选保留，刷新可选，新回复不混入旧分支 delta；副作用不因选择历史执行 | [transport tests](../../apps/frontend/packages/ai-elements/src/Conversation/lib/transport.test.ts)、[message branch tests](../../apps/backend/services/runtime/src/application/message-branches.test.ts)、[history selection tests](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.test.tsx) |
| 请求并发 | 双提交、模糊网络失败、同请求单 replay、旧 revision、迟到 history/detail 响应、pointer/graph 一致快照、陈旧 lease 回收；只认领一次执行 | [Session journal integration](../../apps/backend/services/runtime/src/infrastructure/persistence/session-journal.integration.test.ts)、[transport tests](../../apps/frontend/packages/ai-elements/src/Conversation/lib/transport.test.ts)、[late response tests](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.test.tsx) |
| 恢复与停止 | 初始加载、空闲不探针、部分流断开、active-detached 轻量探针、idle 一次 hydration、duplicate POST 409、durable failure、切换会话、响应头前 Stop；旧取消不影响新 run | [active stream tests](../../apps/backend/services/runtime/src/application/agent/streams/live.test.ts)、[useConversationChat tests](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.test.tsx)、[ChatMessageView tests](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageView.test.tsx) |
| 异常收口 | provider 失败、critical persistence 失败、取消、进程丢失的权威 run 状态；已提交内容可恢复 | [Session Program tests](../../packages/runtime-core/src/execution/session/program.node.test.ts)、[SDK 回放测试](../../packages/runtime-core/src/hosts/runtime/ui-message-stream.integration.test.ts)、[recovery tests](../../apps/backend/services/runtime/src/application/agent/runs/run-recovery.test.ts) |
| 模型投影 | 仅当前分支进入模型；data part 是否入模按定义；多模态工具确实发送受权内容而不只是文件 ID | [run history tests](../../packages/runtime-core/src/harness/messages.node.test.ts)、[message branch tests](../../apps/backend/services/runtime/src/application/message-branches.test.ts)、[model file tests](../../apps/backend/services/runtime/src/infrastructure/host/context/model-files.test.ts)、[Backend context adapter](../../apps/backend/services/runtime/src/infrastructure/host/context/model-context.ts)、[shared context tests](../../packages/runtime-core/src/context/history.test.ts) |
| UI | 错误与待交互状态可访问，键盘操作、滚动稳定、窄屏、媒体按需加载、完成消息不随无关 delta 重渲染 | [ChatMessageView tests](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageView.test.tsx)、[stream performance tests](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatStreamingPerformance.test.tsx)、UI contracts 和真实浏览器验收 |

从仓库根目录执行相关验证：

```bash
just test backend/runtime
RUNTIME_POSTGRES_INTEGRATION=1 just test backend/runtime src/infrastructure/persistence/session-journal.integration.test.ts
just test frontend/@repo/ai-elements
just test-affected HEAD all --list
just typecheck-ts
pnpm lint:ui-contracts
just build runtime
just build canvas
just build platform
just check-repo
```

共享能力的消费者以 `just context` 和 affected graph 为准；实际代码变更还需按根规则执行 `just lint`。REST/共享契约改变时运行 `just sync` 并验证生产者、消费者，不手改生成结果。真实数据库的恢复、幂等和事务，以及 provider 的多模态与 citations，要分别做边界集成验证；缺少运行条件属于未验证，不能由单元测试替代。纯文档更新只执行链接、命令与一致性检查。
