# Agent Runtime 内核与宿主

云端 Runtime server 与 Electron utility process 共用 TypeScript 内核。一次用户输入属于一个持久化 Thread，宿主为本次执行创建 RuntimeTurn。Turn 管理取消信号、运行中输入和资源回收。模型调用、工具步骤、审批消息和流由同一 Vercel AI SDK `ToolLoopAgent` 驱动。Workflow worker 承接脱离交互轮次的持久任务。

本项目采用经过源码验证的 Agent harness 架构，包括 Session/Turn/Item、context replacement、权限、取消、Sandbox、完整 core prompt、prompt layering、tool exposure/router、可恢复 loadout、多语言 tool search、小核心、窄 host port、Bash-first 和“完整输出另存、模型只看有界尾部”。AI SDK 仍是唯一 loop、消息、tool execution、approval 和 stream 协议，不引入第二套 agent loop 或 permission/tool wire format。

## 所有权与模块边界

`@repo/agent-runtime` 只拥有跨宿主必须一致的 control plane：

```text
packages/agent-runtime/
├── src/index.ts          # 唯一公开入口；宿主不感知内部文件
├── src/turn/             # Turn 生命周期、输入队列、消息收尾、薄 AI SDK adapter
├── src/context/          # journal 投影、budget、compaction、usage、instructions
├── src/tools/core/       # manifest、registry、router、outcome 与 loadout
├── src/tools/discovery/  # tool_search 与多语言 ranking
├── src/tools/interaction/ # ask_user、planning 与 client UI tools
├── src/tools/research/   # web 与 code mode
├── src/tools/delegation/ # 独立 child Turn 与 delegation 工具
├── src/tools/files/      # 文件读取、写入与 patch
├── src/tools/publication/ # 产物发布
├── src/tools/skills/     # skill discovery 与按需加载
├── src/execution/        # 权限、命令/文件 admission、进程与会话句柄
└── src/plugins/          # 冻结 snapshot、验证与 MCP 连接
```

这是一个 npm package、一个编译边界和一个 `src/`。不为了外观复制其他语言的 workspace 形态，没有伪 crate，也没有嵌套 `src`。类型、schema 和算法跟随真正的责任 owner；只有真正的跨服务 wire contract 才进入根 `schemas/`。包根显式导出宿主需要的 API，Backend 和 Desktop 只从 `@repo/agent-runtime` 导入，内部重构不再波及宿主。

宿主拥有事实来源和受信能力，不能反向进入 shared kernel：

| 边界 | Backend Runtime | Desktop |
| --- | --- | --- |
| Session/Thread authority | PostgreSQL Session、run、message journal、lease | scope 隔离的 SQLite Thread/Turn/Item journal |
| Turn host | `application/agent/runtime/cloud-turn.ts` | `electron/runtime/session-manager.ts` |
| Context adapter | PostgreSQL checkpoint、文件授权投影、provider lineage | SQLite checkpoint、本地 journal、relay model |
| Execution | Runtime Sandbox/Storage/领域 tools | Seatbelt workspace、local file/command adapters |
| Product tools | shared manifest factory + Cloud implementation port | 同一 shared manifest factory + Desktop implementation port |
| Transport | 原生 UIMessage SSE + Redis 活跃流重放 | 原生 UIMessageChunk + 受限 IPC |

Backend 和 Desktop 只能准备 model、tools、environment、sandbox、persistence 与 observation capability；不得再实现 `ToolLoopAgent`、input queue、context budget/compaction、tool batch planner 或另一套 approval/message protocol。浏览器、Redis 和 provider cursor 都不是 Session authority。

`apps/backend/services/runtime` 与 shared runtime kernel 属于同一 tenant-neutral scope：前者只是把 Session/Turn 持久化、恢复和共享执行能力暴露为内部服务，不是多租户产品宿主。Runtime Server 的 API、数据库、recovery boundary、插件上下文和并发策略都不认识 tenant、IAM workspace、用户角色、套餐或产品额度；Web Chat、Canvas 等上层 App 拥有业务映射、membership、配额和逻辑隔离。

上层 App 在进入 Runtime 前完成业务授权，只投影已授权且冻结的 model、plugin、tool、permission 与 execution capability。跨进程时使用 workload identity 与短期、受 audience/operation/resource/expiry 约束的 opaque capability，不能把 `tenantId`/`workspaceId` 换个字段名继续下沉，也不能把可猜测的 Session/Asset ID 当作授权。插件 snapshot 只保留内容身份、digest、manifest/activation 与瞬时 connection grant。执行环境中的 `workspaceRoot` 是文件系统能力事实，与 IAM workspace ID 无关。

shared kernel 只拥有产品工具的 model-facing contract 和窄 implementation port，不读取 Admin、不选择 provider，也不获取 credential。Chat/Desktop 等上层产品宿主先从 authority owner 解析并冻结媒体、模型和插件 capability，再把具体 adapter 注入 Cloud/Desktop Turn。Backend Runtime 或 shared package 反向调用 Admin 获取配置会破坏 tenant-neutral 边界，禁止采用。

云端配置 OTLP 时为同一个 ToolLoopAgent 注入官方 `@ai-sdk/otel` integration。模型和工具 span 复用宿主 tracer provider 并关闭输入与输出正文采集。媒体任务使用 Workflow 5 和 PostgreSQL World；交互 Turn 的 lease、审批与恢复仍由 Session journal 驱动。参见 [AI SDK 遥测](https://ai-sdk.dev/docs/ai-sdk-core/telemetry) 与 [Workflow SDK 5](https://vercel.com/blog/workflow-sdk-5)。

浏览器可按 Turn 声明非授权性的执行能力，例如可信顶层页面的 `ui-sdk` bridge。Runtime 只在该 Turn 装配官方语义对应的 `snapshot`、`query`、`act` 客户端工具，结果经原生 UIMessage tool part 和既有 client-tool continuation 回到同一个 AI SDK loop；Cloud 与 Desktop 的 recovery boundary 都固定这项声明并保持冻结的 tool catalog。声明只表示客户端能够执行，不能授予业务权限，且 WebMCP 不创建第二个 Runtime、journal 或工具协议。

本次绿地切换不保留旧 Runtime Session 数据或旧 API 兼容层。Runtime Server 的 Session/Turn schema、HTTP admission、recovery boundary 和 Storage 调用只使用 Runtime 自有身份；Chat/Desktop 在调用前完成产品授权、Admin 解析和业务资源映射，并把冻结的 `TurnCapabilities` 交给 Runtime。裸 Session/Asset ID 仍不是授权凭据，跨进程访问必须同时满足 workload identity 与对应 capability。

### 证据优先级

本文不是旧方案的兼容说明。设计判断按以下顺序取证：

1. 已核对的参考实现源码、AI SDK 安装版本的 types/source 和上游公开一手资料；
2. 本仓库 Cloud/shared/Desktop 的实际实现、schema 与测试；
3. 由前两项推导并在本文明确标记的 target/proposed 决策。

本仓库此前的 ADR、计划和目录形状不作为事实源或保留约束；与源码冲突的旧结论直接原地改写。上游实现也不是天然正确答案，只有能解释本项目故障边界、且不破坏 AI SDK 单 loop 与 owner 边界的语义才会吸收。

### 设计吸收矩阵

| 语义面 | 吸收的核心 | 在本项目中的落点 | 明确不吸收 |
| --- | --- | --- | --- |
| Loop | Turn 边界、薄 loop 和 request 前 canonical context | `RuntimeTurn` 包住唯一 AI SDK `ToolLoopAgent`；`prepareStep` 在每次采样前捕获设置并投影上下文 | 第二个 agent loop、planner 或 router |
| Session journal | 稳定 Thread/Turn/Item 身份、append-only history 和旧 owner fencing | PostgreSQL/SQLite journal、history revision、attempt epoch、不可变 plugin snapshot | 外部 rollout wire、JSONL 文件格式、provider cursor 作为真源 |
| Context | 完整 journal 与 bounded projection 分离、replacement fail closed；每次请求从 canonical transcript 派生 | shared projection、统一 budget、history/step compaction、checkpoint CAS | 修改原 journal、provider 隐式截断、host 自建 context loop |
| Tools | registry → exposure policy → router finalization、六态 exposure、可恢复 loadout、多语言 BM25 与 Bash-first | portable sources + `AgentToolRegistry`/`AgentToolRouter` + host manifests、`ToolOrchestrator`、`CommandSessions` | 按 Agent 配能力、第二套 tool result 或 host 自建 catalog |
| Sandbox | permission → policy → approval → attempt → process cleanup 不变量 | shared admission；Cloud/Desktop 各自实现隔离与持久化 port | 外部实现布局、wire 字段和未隔离宿主文件假设 |
| Recovery | generation/owner 校验、未知副作用不重放、append-only session projection | 两端共享不可变 model-step recovery boundary 与 tool-effect ledger；Cloud 另有 lease/generation fencing | 恢复 JS 指令位置、透明续跑 shell、把重新生成冒充原调用续传 |

选择标准是“是否强化本仓库已有边界”，不是“上游是否存在”。上游能力只有在能映射到 AI SDK 单 loop、shared kernel 与 Cloud/Desktop host port 时才采用；否则记录为有意差异。异步/推测压缩、复杂分支 UI 和上游进程拓扑都没有足够收益证据，不进入当前基座。

## Session、Turn、Item 与 lifecycle

这个映射采用经过验证的职责形态，但不复制外部 wire format：

| 通用概念       | 本项目语义                                                                      |
| -------------- | ------------------------------------------------------------------------------- |
| Thread/Session | 宿主持久化的执行会话及其 canonical journal                                      |
| Turn           | 一次用户任务；可包含多个 model step 和 tool call                                |
| Item/rollout   | journal 中可恢复的原生 UIMessage/工具状态与 runtime fact                        |
| TurnContext    | Turn 固定工具目录与宿主能力，每个 model step 捕获模型、推理深度、策略及对应指令 |
| InputQueue     | 宿主持久化逻辑 Turn 的输入，内核在 SDK 步骤边界取队                             |
| tool runtime   | manifest 元数据、authorization mode 与公平、可取消的执行 admission              |

用户随时可修改模型、推理深度与执行权限。Cloud PostgreSQL 与 Desktop SQLite 都把选择不可变追加到 `thread_settings(thread_id, revision)`；`threads.current_settings_revision` 只指向未来 Turn 的当前选择，活动 physical attempt 另以 `turn_attempts.next_settings_revision` 指向下一 model step，既不复制字段，也不再用“最大 revision”猜测 owner。两个指针有独立命令边界：Thread 更新不暗改活动任务，活动任务更新必须携带精确 `thread_id + turn_id + attempt_epoch`，若产品交互希望两者同时变化，上层必须显式提交两次而不能依赖隐式耦合。Cloud Session detail 与 active stream header 返回当前 attempt epoch 作为 fencing token；Chat 只接受浏览器的 `provider_id` 选择并重新解析权威 provider/model 后，才向精确 Turn 命令投影绑定。Cloud 由提交事务内 `NOTIFY` 把带 Turn/attempt 身份和单调版本的完整设置快照推送到对应 Runtime tracker；Desktop 从同一 journal pointer 产生事件。AI SDK 在同一逻辑 Turn 的下一次 `prepareStep` 捕获当时的选择，并把精确 revision 与 step 一起持久化。已发出的请求、该请求产生的工具调用、待审批动作，以及同一 step 的传输重试沿用签发时的设置。修改设置本身不会创建消息、启动采样或中断当前请求；相同设置也不产生新 revision 或通知。foreign Thread、其他 attempt、旧 Turn context 和未归属的权限不能升级当前 owner 的 authority。

Cloud 的 Thread 创建只建立持久 Session/journal 容器并保存默认选择，不创建 Turn、不启动执行，也允许此时尚未解析完整 provider capability。Turn 创建是独立的 admission 事务：上层先解析并授权完整 capability，Runtime 再原子创建 Turn/attempt/lease，并返回完整、带版本的 next-step 设置来直接初始化执行 tracker；禁止从 admission 前的 Thread 行构造半初始化 Turn 快照，再依赖通知或后续查询补齐模型。Turn admission 若同时把已解析 provider/model 持久化为 Thread 默认选择，必须同步推进设置版本。tool continuation 则明确分开签发该工具步骤时的冻结执行策略与 Thread 当前的 next-step 设置：前者完成原审批/客户端工具边界，后者供下一次模型采样捕获。这是对 Codex `TurnContext.initial_settings` 与 `next_step_settings` 的 Cloud 持久化适配，不把 Thread 创建和 Turn 创建合并成一个生命周期。

本地 Codex `1145028ae4` 的 `app-server/src/request_processors/turn_processor.rs::turn_settings_update` 提交带 Turn ID 的更新。`core/src/session/turn_context.rs::make_turn_context` 用同一份已解析设置初始化 `initial_settings` 和 `next_step_settings`；`core/src/session/step_activation.rs::apply_turn_settings` 校验仍是原活动任务后才替换 `next_step_settings`，`core/src/session/mod.rs::capture_step_context_inner` 在每次模型采样前原子捕获该快照及环境。`core/tests/suite/step_settings.rs::settings_updates_preserve_turn_identity_and_target` 比较同轮下一次请求与下一 Turn 的实际请求。TUI 的 `thread/settings/update` 单独更新线程默认值。pi `edfe6b2ef` 在 `packages/coding-agent/src/core/agent-session.ts::_installAgentNextTurnRefresh` 注册刷新，在 `packages/agent/src/agent-loop.ts` 的下一次 assistant 采样前读取模型与思考深度。本仓库将会话选择持续保存，并采用活动 Turn 的 step 边界；Codex 该实验接口接受的 `approvalsReviewer` 指定审批者，本仓库在相同边界原子切换单一 `authorizationMode`，内部 sandbox profile 由该 mode 派生。

`new RuntimeTurn(parentSignal?)` 在任何异步准备前同步创建 input queue，因此 run-input admission 不依赖 sandbox/provider 初始化是否已经完成。一个 `RuntimeTurn` 只能 `start()` 一次；prepare 之后由 kernel 创建唯一 AI SDK loop，宿主消费其原生 stream；turn 结束、失败或取消后，宿主必须调用 `dispose()`，而 kernel 保证已取得的 host resource 只释放一次。Session lease、stream journal finalizer 和进程级 recovery 仍由宿主拥有。前端 transport 持有自己的流订阅，页面切换或重新连接会释放此前已交给 renderer 的订阅。显式 Stop 才向宿主请求取消执行。

one-active-Turn 只约束同一个 Session，不是进程、账号或目录级全局锁。多个 Session 可以并发运行，也可以绑定同一文件系统 workspace；每个 Session 独立持有 `active_turn`。共享目录的写冲突通过工具 CAS、文件现状重读、workspace change observation 和真实文件系统结果暴露；内存中的目录锁既不能覆盖其他 App/CLI，也不能充当事务隔离。

两个宿主都在 `start(prepare)` 中通过 `scope.defer()` 登记每项已取得的资源。准备中途失败或正常结束时按获取的逆序释放。云端 Sandbox 使用本次执行的取消信号并先于工具 catalog 完成释放。任一释放动作失败时仍继续释放其余资源，并将失败交给 journal finalizer。

逻辑 Turn 与物理 invocation/attempt 必须分离。用户任务、同一任务的 approval/client-tool waiting、模型断流重试和崩溃后的边界恢复都属于同一个逻辑 Turn；每次重新取得进程 owner 才创建递增 attempt。Cloud 与 Desktop 都让 `tool-continuation` 保留原 `thread_turns.id` 并追加 epoch；model step、tool effect 的签发来源与 recovery boundary 精确绑定原 `(turn_id, attempt_epoch, step_index)`，恢复后的实际工具执行则由新 attempt 的 lease fencing。Cloud 的 Sandbox execution 绑定当前 owner epoch，不能为了满足外键伪造 continuation model step。

AI SDK 继续拥有 model/tool loop、stable tool ordering、approval、`prepareStep`、stream 和原生流式取消。TurnScope 将宿主取消与本轮资源的生命周期绑定。kernel 不复制 planner、router、failure counter、repair model 或另一套 stop state machine。主 Turn 和委派的 child Turn 统一使用 SDK 的 `isLoopFinished()`，由工具结果驱动后续采样，不设固定步数上限。模型给出最终回复、等待外部输入、取消或失败时交回宿主。普通工具失败作为观察结果回到同一 loop；持久化、权限或协议破坏则 fail closed。

### 恢复不是序列化 loop

`ToolLoopAgent`、AbortController、进程句柄和 stream writer 都不持久化。宿主只持久化 canonical journal、frozen Turn snapshot、committed step/waiting item、tool effect、input settlement、context checkpoint 与 workspace generation；恢复时构造新的 `RuntimeTurn`，由 AI SDK 从这些原生消息重新进入下一个安全 boundary。shared kernel 已定义纯持久事实输入的 boundary classifier；数据库 claim、attempt fencing、workspace 恢复与 finalizer 仍由宿主拥有。

Cloud 与 Desktop 可以增加不同的宿主表，却必须共享核心 recovery schema 并得到同样的判定：`resume-next-step | resume-waiting | regenerate-model | reconcile-effect | interrupt`。任何 `running` 记录本身都不足以选择 resume；缺少冻结 snapshot、journaled SDK step 或确定 effect 时必须 fail closed。shared classifier 及 waiting/committed/unknown-effect/cancellation 测试已实现。

两端都把该判定接入宿主恢复。`turn_recovery_boundaries` 以 `step_index=-1` 冻结 physical attempt 入口，并在每次模型请求前以非负 step index 冻结精确的 settings、instructions 与 provider binding；它同时绑定 Session、history item/revision/digest、resolved tool catalog、workspace、compactor version 和 remote binding。恢复选择最后一个完整 boundary，而不是把 attempt 初始模型冒充整轮模型。Cloud reconciler 原子递增 epoch、复制 boundary 并领取 lease；Desktop 启动 claim 同样递增 epoch并构造新的 `RuntimeTurn`。取消、缺 boundary、unconfirmed effect，以及 committed effect 没有 journaled SDK step 都转为 `interrupted`。

Cloud runner 必须取得上层宿主为该 recovery attempt 续期的 `TurnCapabilities`，并验证 provider binding、plugin/skill snapshot 与 instruction/tool/workspace/compactor/remote generation；Runtime 不凭 Session 中的业务身份回查 Admin。Desktop relay capability 由本地宿主重新解析，并与同一无 secret boundary 核对。验证通过后才构造新的 `RuntimeTurn`；任何 `running` tool effect 都中断并等待对账。两端都不恢复旧 JavaScript 指令位置、stream、Sandbox、PID 或终端；纯模型重生成也是显式的新 attempt。完整边界见 [Session Runtime](session-runtime.md#messages-查询与交互恢复)。

### 网络故障恢复

Cloud 与 Desktop 共用当前采样恢复语义。`@repo/agent-runtime` 的 `ModelStreamRetryPolicy` middleware 是流式模型重试的唯一 owner；宿主只提供 AbortSignal 和 transient 状态发布，不配置 AI SDK `streamRetries`，也不通过 SDK `onError` 请求重放。主 Turn、独立 child Turn 的每个 model step 和自动上下文压缩遇到明确的瞬时网络错误、HTTP 408/409/429 或 5xx 时，仅在本次 model call 尚未提交语义内容时重启该调用，最多重试 3 次，退避为 200/400/800 ms 并带少量 jitter；服务端 `Retry-After` 优先决定等待时间，但不增加重试次数。`stream-start`、response metadata 和 transport ping 只是可丢弃的 attempt prelude；正文、推理、tool-input、tool call/result、file/source/custom/raw part 或 finish 任一出现即提交该 attempt。提交后的分片立即透传，后续断流成为当前 step 的终态错误，保留已展示的部分内容，不再换一次采样。只有完整且通过 SDK 校验的 tool call 才进入执行；半截 tool-input 不执行、不重试，也不进入 journal 伪装成功。

模型流、Code Mode、`web_search`、`web_fetch` 和交互式 Bash 在 Desktop、Gateway、Chat relay、Runtime、provider fetch 和 AI SDK loop 各层都不设置请求总时长、首 chunk、chunk idle 或 response-header deadline；其生命周期只由调用者 AbortSignal、显式 Stop、宿主退出、协议终态或真实网络失败结束。relay 的 heartbeat 只维持中间网络设备和提供可观察进度，不参与超时判定。只读网络工具复用同一分类与退避策略，普通业务 HTTP 和显式 one-shot helper 仍可设置自己的 deadline。已经完成的 model step、工具调用、数据库写入和其他副作用不会重放；Bash/curl 也不会自动重放。取消会立即打断退避。HTTP 400/401/403、输入或协议错误、provider-hosted tool execution 等终态失败不进入重试。

该边界来自 focused source trace。Codex `1145028ae47e` 的 `codex-rs/core/src/session/turn.rs::{run_sampling_request,try_run_sampling_request,drain_in_flight}` 显式拥有 request retry，而 `codex-rs/core/src/tools/parallel.rs::handle_tool_call` 只消费完成的 output item；Pi `edfe6b2ef322` 的 `packages/agent/src/agent-loop.ts::{streamAssistantResponse,executeToolCalls,executePreparedToolCall}` 实时发布 partial tool-call delta，但 assistant stream error/abort 直接结束采样，只有 finalized assistant message 才进入工具执行。本仓库保留“分片可见、完整后执行”的共同不变量，并因当前 UI 无法撤回已展示内容而采用更严格的 pre-semantic retry cutoff。当前安装的 AI SDK `7.0.183` 在启用 `streamRetries` 时会把 tool-input part 缓存到 model-call 结束，并允许在部分正文后重新采样；这两项行为都不符合本项目边界，因此该选项必须保持省略。

主 Turn 与自动压缩的重试通过 transient `data-model-retry` 发布 `retrying/recovered/failed` 和脱敏原因枚举 `dns | timeout | connection_reset | incomplete_stream | provider_unavailable`，两个宿主的会话界面显示同一套重连进度；事件不写入 journal 或模型上下文，也不暴露 hostname、URL、request id 或 provider 原文。Desktop 的 HTTP relay 显式保持 chunked response，并把上游未完成流规范化为 retryable model error，避免代理层把它降级为不可分类的 `ERR_INCOMPLETE_CHUNKED_ENCODING`。这套策略适用于首个采样及工具后的后续采样，不重启整个 Turn。child Turn 保持同一个 subagent progress item，后台标题与 memory extraction 不制造主会话状态。

所有 manifest 声明为非流式 `effect: read` 的 Tool 都采用相同的 3 次瞬时网络失败重试边界，包括内置读取、公共 Web 工具和 MCP 只读工具。`web_fetch` 还把结构化的 408/409/429 和 5xx 结果纳入重试；403 等权限错误立即返回。`subagents` 是 streaming read tool，因此禁止从 manifest 外层重放整个工具；其 child Turn 只恢复中断的 model call，已完成的 child Web tool 不会再次执行。`write/add/update/destructive/unknown` Tool 可能包含 POST、上传、扣费或其他副作用，只有各自拥有幂等键或恢复协议时才可在工具内部重试。任意 Bash/`curl` 命令同样不透明重放；失败作为工具结果交回模型，由模型结合命令语义决定下一步。

## 运行中输入与取消

运行中只有三个不同动作：

- `follow-up` 调用 `steer()`，在当前 turn 的下一个安全 model boundary 进入上下文；
- `next-turn` 调用 `queue()`，等待当前任务终答后创建下一 turn；
- Stop/interrupt 使用宿主的 AbortSignal，取消当前执行，不伪装成一条输入。

宿主以逻辑 Turn 和消息 id 持久化输入。内核在准备完成后及 SDK 的 `onStepEnd` 读取队列。后一次读取与关闭本次 admission 边界原子执行，发生在 SDK 判断是否继续之前。携带 expected Turn 的并发发送若撞上已关闭的 step decision boundary，立即返回可重试的 `agent_run_input_boundary_closed`，不得轮询数据库等待边界重开；客户端保留同一草稿和消息 id，在下一次权威 run 状态到达后重试。该语义对应 Codex explicit steer 对 finishing/no-active target 的立即拒绝；普通新消息的 start-or-steer 降级由上层会话 admission 决定，不能在 Runtime 的定向 `/inputs` 请求里暗中换 Turn。等待工具期间可接收和保留补充。终态拒绝新入队，输入框保留草稿。投递只依赖 SDK 回执或 journal 中相同 id 的官方 part。允许重放的云端故障恢复会补回已确认投递但晚于恢复检查点的消息。结果不明的输入保留供用户核对。历史投影和压缩保留本步新增输入的原始顺序和重复正文。

本地 Codex `1145028ae4` 的 `session/turn_input.rs` 校验目标 Turn，`session/turn.rs` 在采样前取队，`tasks/mod.rs::on_task_finished` 在释放 active Turn 前持锁复查待处理输入。pi `edfe6b2ef` 的 `agent.ts` 区分 steer 与 follow-up 队列，`agent-loop.ts` 在准备、工具完成和结束判断处读取队列。Codex 的 `turn_processor.rs::turn_steer_inner` 按顺序转换输入项，绑定 expected Turn 和客户端消息 ID。`resolved_user_input.rs::into_message` 将文本和图片投影到模型消息。pi 的 `AgentSession._queueSteer` 将正文和图片组装为同一条 user message，`agent-session-queued-images.test.ts` 同时断言采样内容和历史内容。本仓库采用相同的多段输入语义，宿主负责持久接收、授权与文件解析。活动 Turn 的 composer 保留附件和配置入口，待上传文件可在上传完成后发送。

普通提交与运行中补充都保留有序的 AI SDK `text` / `file` parts。Cloud 保存会话授权的文件引用，模型投影解析图片或工作区文件，已启动的沙箱在投递前引入新增附件。Desktop 沿用本地文件引用与内联图片。运行中补充通过服务端 steering 进入 SDK loop，投递后以原 id 的 `steering-message` 进入 transcript；回放时由 `convertToModelMessages` 还原 user 消息。应用层负责跨进程 admission、审批续接和持久化回执。[AI SDK Chatbot](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot) · [AI SDK Loop Control](https://ai-sdk.dev/docs/agents/loop-control#steering)

普通用户 follow-up 不抢占正在采样的 response，也不抑制该 response 已生成的 tool call；AI SDK 在当前 step 及其工具完成后的安全 boundary 注入 steering message。补充输入改变后续决策，但不会被解释成对原任务的停止。只有显式 Stop 使用 run AbortSignal。前端在 admission 成功后展示待投递补充，并在官方 `steering-message` 以同一 id 到达时去重；该乐观投影不是 journal authority，刷新后仍以持久 input 状态和 stream 为准。

## Journal、模型上下文与压缩

PostgreSQL/SQLite journal 是唯一可重建的会话事实源。provider response id 只是同 provider/model 且与 journal 直接相邻时可用的优化；切换模型、分支、cursor 缺失、lineage 不匹配或到达水位后都从 journal 重建。不能把 provider cursor、Redis replay 或内存中的 `ToolLoopAgent` 当作历史。

shared context manager 将完整 UIMessage journal 投影为 bounded ModelMessage：

- token estimation 可把尚未展开的宿主相对文件引用替换为不含文件内容的绝对占位 URL；只有保持原样的当前输入、压缩请求和需要发送给 provider 的 replay 才通过宿主 `prepareRecent` 解析授权文件。占位只服务于 AI SDK 的结构转换，不能进入最终模型请求；
- `steering-message` 中的有序 text/file parts 与普通 user parts 同样参与估算、replacement 和 compaction，不能因其嵌套在 assistant journal item 中被丢弃；

1. `contextWindow` 是 provider 的完整窗口，`maxOutputTokens` 是独立输出上限，二者不得相减。shared runtime 直接采用 Codex 的 Total-scope window status：默认 `fullContextWindowLimit = floor(contextWindow * 95%)`，`autoCompactScopeLimit = min(显式模型水位, floor(contextWindow * 90%))`，任一限制到达即压缩；`inputCapacity` 是 effective full limit，UI `autoCompactAt` 展示两者较小值。活动 token 采用 Codex 的 usage-boundary 语义：同一 provider/model/window 的最近 provider-confirmed 活动上下文只覆盖到一个明确 journal message，边界之后新增的 user/tool tail 继续本地估算，并与完整 ModelMessage 投影取较大值。当前 journal 投影必须先完成正式 UIMessage -> ModelMessage 转换和 reasoning/data pruning；原始 UIMessage JSON、历史 reasoning、`step-start` 和 host-only data 不得直接触发压缩。stored lineage 到达同一 status 水位时从 journal 重建。UI、history projection 和轮内 step compaction 必须调用同一套 status/usage 函数，不能各自维护公式。
2. 到达水位后重建整个已完成 model window，不再按接近 `compactAt` 的预算保留 assistant/tool recent tail。history projection 只把本次最新 journal 输入留在 replacement 之后；轮内 step compaction 只把尚未采样的 steering suffix 留在 replacement 之后。两条入口调用同一个 replacement primitive：普通文本摘要前按原顺序重放较新的用户原文，固定上限 20,000 个估算 token（含消息封装），随后放置唯一 summary；OpenAI 原生 remote compaction item 已是完整 provider replacement，不得并行重放旧明文用户历史。summary 独立限制在最多约 6000 token，用户原文与 summary 都不随压缩前窗口大小增长，因此压缩后回到有界低水位，不能保留 50%–90% 的旧 window 再靠频繁压缩续命。单条超长已覆盖用户消息保留首尾并标记省略，附件不进入用户原文副本；最新输入和 steering suffix 保持原始 ModelMessage。单条超长压缩输入按连续 chunk 全量送给 compactor；工具与 `data-*` 的大 payload 可以有界截断，保留调用 ID、首尾内容和截断标记。最终 replacement 若仍超过 `inputCapacity` 就拒绝调用，不能依赖 provider 隐式截断。
3. Provider dialect adapter 独占 `providerOptions`、stored continuation、response metadata、远程 compaction wire 和能力判定；shared runtime 只消费注入的 `StoredModelContinuation` 与 `RemoteCompactionAdapter`，宿主和 kernel 都不得按模型名或 base URL 猜协议能力。Cloud chat 默认使用 stored Responses：`previous_response_id` 只有在 journal 最近 assistant、provider、model、规范化 endpoint 和 continuation 协议 revision 全部匹配时才可复用；opaque binding 随完成的 model step 持久化，旧部署中没有 binding 的 cursor 只触发一次完整 journal replay。`StoredResponseChain` 是唯一 cursor 状态机：完成响应后才推进 response id，history replacement、context limit、stateless replay、缺失 response id 或非增量输入都会先清空 cursor；每步只记录 `incremental|full|stateless` 和有界 reset reason，不把 response id 或请求内容写入诊断标签。增量请求只发送最后一个 assistant 之后的 user/tool suffix，并重新发送本次 instructions/tool configuration；lineage 缺失时移除旧 `itemId` 并物化完整本地 prompt，禁止发送悬空 `item_reference`。当前 Cloud adapter 对 OpenAI 一方 Responses 端点使用 `compaction_trigger`，以 `store: false` 请求和重放加密的 `compaction` item；remote checkpoint 使用同一 endpoint/model/protocol binding，切换后从完整 journal 投影。其他端点和 Desktop relay 采用普通文本摘要，不要求 provider 支持结构化输出或 JSON schema；Cloud 与 Desktop 都为 history/step compaction 注入当前会话同 provider/model/reasoning effort 的无状态 binding。压缩请求使用 provider 的独立输出上限（最多为上下文窗口四分之一），让 reasoning 与摘要正文共享充足预算；只有最终摘要正文会按 summary budget 截断后进入 checkpoint。后续压缩把旧 summary 与新完成历史合并成一份新 summary，持久化 `runtime-context-v1`，不会在 replacement 中保留旧 summary 或第二条明文历史路径。
4. checkpoint 记录 `coveredThroughMessageId` 和 revision。两端先完成当前输入转换、replacement 输入窗口校验与取消检查，再由 PostgreSQL/SQLite 通过 CAS 安装；compaction 或 checkpoint 写入失败会终止本次主模型调用，不能假装压缩成功或推进 coverage。Cloud 把 `upload_artifacts` 保留为普通 tool part，并将其 terminal result 投影为 `data-file` 写入当前助手消息；两端也把已持久化的生图/生视频 terminal result 投影到同一 part。Cloud 以 turn 租约约束 journal 写入，终态复用同一 item 和 ordinal。Desktop 不提供上传工具，普通本地文件直接保留在用户选择的 workspace。轮内压缩覆盖完整工具步骤时，`step-compaction-v2` checkpoint 记录输入消息、助手消息、该步的工具调用 ID 和唯一 compacted state；读取时会验证工具结果已终态、消息身份和远程模型 binding，不匹配就从原 journal 重新投影。v1 partial-tail checkpoint 不再解析或写入。这个 checkpoint 只证明“可以重建模型上下文”，不是进程崩溃后的 Turn recovery boundary。
5. 文件授权/字节加载是 host 的 `prepareRecent` adapter；shared manager 不访问 Storage、数据库或本地文件系统。持久 journal 从不因 projection/pruning/compaction 被改写。

压缩是可能持续数秒的可见 runtime item。history projection 和轮内 step compaction 都通过 transient `data-context-compaction` 发布 `started/completed` 及 `history|step` phase；UI 在 started 后立即显示状态，在 completed 后清除。轮内工具结果使活动上下文越过水位时，Runtime 必须先发布包含该结果的最新 estimated `data-context-usage`，再发布 compaction `started`，与 Codex 在工具完成后先发送 `TokenCountEvent`、随后判断并执行 auto compact 的产品顺序一致；不能让 UI 在压缩期间继续展示上一 model step 的旧比例。Cloud 在主 SSE writer 建立前发生的 history 事件先按序缓冲，writer 建立后立即发送；Desktop 直接实时发送。失败不会伪造 completed，而是终止本次模型调用并保留原 journal/checkpoint。

replacement generation 校验是必须保留的语义。当前 projection 在单 active Turn 内同步完成，checkpoint revision CAS 和 Cloud lease 阻止旧 owner 安装结果；因此暂不引入 speculative/background compaction。checkpoint 已绑定 source history revision/digest、instruction/catalog/workspace digest、compactor version、remote binding 和 estimated usage；恢复时还必须与选中的 model-step recovery boundary 完全一致。若以后为降低延迟并行生成摘要，proposal 还必须绑定精确 checkpoint revision；安装时原子验证 generation，并把生成期间新增的 live suffix 保留在 replacement 后。任一身份变化都丢弃 proposal，仍结算已发生的 usage。没有这些条件不得上线后台压缩。

上游对齐证据（2026-12-01 本地源码核验）：Codex `1145028ae47e` 的 `codex-rs/protocol/src/openai_models.rs` 定义默认 95% effective full window 和 90% auto-compact limit；`codex-rs/core/src/context_manager/history.rs` 用最后一次 server usage加其边界后的未上报 item 估算活动 `total_token_usage`；`codex-rs/core/src/session/context_window.rs` 的默认 Total scope 对 auto limit 与 effective full limit 分别判定；`codex-rs/core/src/session/turn.rs` 在工具完成后先发布 token count，再读取 status 并执行 auto compact。`codex-rs/core/src/compact.rs::build_compacted_history_with_limit` 不保留 assistant/tool recent tail，而是用最多 20,000 token 用户原文和单份 summary 重建历史；`compact_remote_v2_installation.rs` 安装 provider replacement。以上职责已迁为统一 TS replacement primitive，并用持久 journal message id 代替 Rust 内存 item index 作为 usage boundary。两类 Codex replacement 都只在匹配 generation 上安装；本仓库以 checkpoint revision、source history digest、Cloud lease 和 Desktop 单 active Turn 提供等价且更持久的 fence。Codex 的 `reasoning_effort_for_request(..., RequestEffortUsage::Compaction)` 会维持该窗口固定的请求 effort；本仓库采用相同模型与 effort，同时把原先 4096-token 压缩请求硬上限改为 provider 输出上限内的独立预算，避免高推理耗尽摘要正文空间。Codex 的 `BodyAfterPrefix`、token-budget fallback、非零 post-turn threshold 和 `async_compaction.rs` 都是非默认可选策略，本仓库当前没有对应产品配置，不能偷偷启用；若未来引入，必须扩展同一 status/window state，而不是另写触发公式。Pi `edfe6b2ef322` 的 `packages/coding-agent/src/core/compaction/compaction.ts::{estimateProjectedContextTokens,prepareCompaction}` 交叉验证按活动 context 判断和 canonical projection；它默认保留 20,000-token recent tail 的产品策略会维持较高压后水位，本仓库为满足低频深压缩目标有意不采用。

同一 Codex revision 的 `codex-rs/core/src/client.rs` 还验证了 continuation 的核心不变量：只有当前 input 是上一 request + response 的严格追加且 request 属性兼容时才发送增量；response 未完成、ID 缺失、连接/auth owner 改变、input shortened/mismatch 或属性变化都会回退完整请求，并用有限枚举记录原因。这里迁移的是“显式状态机、完成后推进、身份 fence、失败回退和 bounded diagnostics”，不是照搬其 turn-scoped WebSocket 生命周期：本仓库的 Cloud REST lineage 可跨物理 Turn 持久化，但必须与 canonical journal 直接相邻；installed AI SDK 明确允许 `previousResponseId` 请求重新提供 instructions，而本仓库的动态工具目录也是每 response 重新声明，所以 instructions/tool selection 变化不单独使 REST cursor 失效。endpoint、provider/model 或 wire revision 改变仍必须失效。

ContextUsage 表示最近一次活动模型上下文，不是会话累计花费：每个 model request 在 middleware 完成最终 prompt/tool 组装后立即通过 transient `data-context-usage` 发布 portable estimate；该 step 完成后再用 provider input usage 加上会留在后续上下文中的非 reasoning 输出发布 confirmed snapshot。它不按文本 delta/token 高频更新。分类始终是估算，分类和等于展示总量。Cloud 从两个 model-step 边界实时暴露该值；Desktop 使用相同边界，并在 step 完成时把 confirmed snapshot 持久化到 thread。两端都展示原始 model window、统一自动压缩水位和是否已有 checkpoint，且压缩不会删除原始 journal。

Desktop relay 不使用 stored provider lineage，但使用同一个 journal projection、budget、checkpoint、recovery boundary 和 tool-effect 机制。其 authority 是 Desktop 宿主数据目录中的 `runtime-v3.sqlite`，`user_version=11`；核心表/列与 Cloud 的关系模型由 [`schemas/runtime/persistence-core.json`](../../schemas/runtime/persistence-core.json) 约束，本地展示元数据单独位于 `local_thread_state`，Turn 状态与错误从 `thread_turns` 派生而不重复保存。SQLite 只接受空库或 v11；其他 `user_version` 明确要求 reset，不迁移旧 journal。编辑和重新生成追加同级候选，切换历史在同一事务内清除原路径 checkpoint。上层应用可以为不同登录态选择隔离的数据目录，但 shared runtime schema 不保存 tenant/workspace/user identity。旧 `runtime.sqlite`、`runtime-v1.sqlite`、`runtime-v2.sqlite`、`sessions.sqlite` 和 Electron `userData` journal 不读取、不迁移、不覆盖。

## 工具 runtime

工具 schema/description 是输入和局部规划约束的事实源。前置条件与限制附着在对应 manifest，core instructions 不复制一套工具路由或产品工作流。`ToolOutcome`、native approval、UI metadata 和 streaming semantics 保持 AI SDK 原语。

主会话的中途沟通由模型生成。core prompt 中的 commentary contract 直接进入共享 base prompt：多步任务在首个工具前说明切入点，通常每一至三个实质步骤更新一次，任务仍在运行时不得超过六个步骤或十次工具调用没有正文；长工具执行前说明它要解决什么，失败后先说明影响和路径变化。客户端直接显示模型正文。AI SDK 保留模型提供的 phase，缺省时仍正常显示；`useChat` 继续消费官方 `UIMessage.parts`，不增加前端合成状态或另一套 SSE 协议。

工具先进入 source registry，再应用 Turn policy，最后冻结为不可变 router。manifest exposure 明确区分 `direct`、`deferred`、`direct-model-only`、`deferred-model-only`、`code-mode-only` 和 `hidden`。router 独立产出 executable `tools`、model `activeTools`、稳定 `toolOrder`、Code Mode caller map、source map 与公共 `tool_search`。宿主不能靠删除 ToolSet 或另建清单表达同一语义。

初始步骤保持小而稳定的热工具面。核心工具只有两类装配来源：共享 runtime 内置提供与宿主无关的常规能力，registry/router 自带 `ask_user` 和 `tool_search`，portable catalog 提供 `web_search`/`web_fetch`、`code_mode`、`subagents` 和 `update_plan`；执行宿主按真实沙箱实现贡献 `bash`、`request_permissions`、`read_file`、`apply_patch` 和 `write_file`。执行 admission 只组合 `authorizationMode`、由其派生的 active permission profile、exec policy 和已批准的附加 authority；宿主不得再用初始 workspace 前缀或工具参数组合增加第二套权限判定。`workdir` 与文件工具路径可以位于初始 workspace 之外，最终访问能力由同一 profile 和宿主 sandbox 强制执行。`request_permissions` 把精确文件或宿主可实施的 HTTP(S) target authority 加到当前 Turn 或 Session；Session grant 由 session-lifetime services 复用并从当前 journal 分支恢复，销毁 Session 时撤销，Turn grant 只从当前 approval continuation 恢复。Cloud 另外贡献 `upload_artifacts` 和 source refresh，Desktop 不注入上传能力且在没有精确网络 broker 时拒绝 network grant。

Media 与 plugin/MCP 是可选扩展而非第三套核心工具装配。Media 的 name、Zod schema、description、planning、policy、UI metadata 和 lifecycle 由 shared factory 唯一定义并直接导出严格 JSON Schema；Cloud 和 Desktop 分别注入发布到 Session Storage、或经上层授权代理执行并校验下载到本地 workspace 的 adapter。两端始终注册相同的 `generate_images` 和 `generate_video`，不暴露模型枚举工具，图片使用上层已解析的 Seedream capability，视频使用上层已解析的 Seedance capability。两端的模型入参统一为 `reference_paths`：Cloud 的每个 live Session file 都先按权威 `workspace_path` 和固定 revision hydrate 到当前 `RunSandbox`，调用时重新校验 sandbox 字节 SHA 后冻结为 Storage `asset_id + revision_id`；Desktop 只接受当前 workspace 或会话附件根内的普通文件，使用 `O_NOFOLLOW` 打开并流式计算 SHA，再通过短期 signed upload URL 把字节直接 PUT 到 Storage。Desktop→Chat→Runtime 的媒体请求只携带 path、hash、size 与 upload session 元数据，禁止 Base64 或其他大二进制 JSON；`file_id` 只承担 UI/公开文件身份，不再是模型媒体入参。按 [Ark Image Generation API](https://docs.volcengine.com/docs/ark/image-generation-api?lang=en)，生图将完整 prompt 和最多 10 张按用户意图排序的图片 delivery URL 送入 `image: string|string[]`；视频/音频不能伪装成 Seedream 输入。按 [Ark Video Generation API](https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh)，生视频将完整 prompt 作为 `content.text`，再把固定 revision 的 delivery URL 按同模态顺序映射为 `reference_image`、`reference_video`、`reference_audio`，显式发送 `generate_audio`、`output_format=mp4`，有参考素材时发送 `omni_reference_task_type=reference`；具体 Seedance adapter 按冻结模型能力校验格式、逐类数量和纯音频输入支持。Workflow 对生成输出只保留 Ark 返回的短期下载 URL、文件名与 MIME，不下载、不创建 generated-output asset/revision/claim，也不把 URL 写入 model journal。宿主在 durable task 完成后消费这个内部 URL：Cloud 先写入 active run sandbox，再调用与 `upload_artifacts` 相同的 `RunSandbox.save` 发布链；Desktop 原子写入用户 workspace。只有这一次宿主持久化完成后，生成工具才返回完整公共文件显示契约，shared stream projector 为每个文件生成一个持久 `data-file`；tool part 保留生命周期和诊断，但不再拥有第二套媒体预览卡。每个媒体工具的结果回到同一 AI SDK loop，模型可以引用当前会话中已发布的文件继续执行剩余请求。Codex 的 `codex-rs/core/src/session/turn.rs`（`run_turn`、`run_sampling_request`、`try_run_sampling_request`、`drain_in_flight`）与 `codex-rs/core/src/tools/parallel.rs`（`ToolCallRuntime::handle_tool_call`）把唯一工具结果写回 Turn，并在取消时排空或终止在途调用；Pi 的 `packages/agent/src/agent-loop.ts`（`runLoop`、`executeToolCalls`、`executePreparedToolCall`、`createToolResultMessage`）将结果放回上下文，只有显式 `terminate`/`finishTurn` 才结束。本仓库有意偏离仅在 artifact version freezing：Codex/Pi 不拥有 Storage revision，故由 host/runtime 路径边界完成。shared loop 使用 SDK 的 `isLoopFinished()`，媒体发布只结束当前工具调用。调用任一生成工具前必须通过共享 `ask_user` 确认分辨率、宽高比及图片数量，或视频时长与是否输出音频。Media、source refresh 和 plugin/MCP 等低频或大 schema 能力在两个宿主都是 deferred：首个 model step 只有 `tool_search` 的可搜索摘要，没有完整媒体 schema；发现后按第一次加载顺序追加，后续 Turn 从 canonical UIMessage journal 恢复。延迟加载不改变授权、审批、执行或可用能力。

Cloud/Desktop 的产品交互一致性是强约束：共享产品工具必须具有相同发现结果、调用参数、approval/terminal outcome 和 Chat 卡片。前端复用同一 Conversation 组件；host 只决定 file reference 如何打开（Cloud file id 或 Desktop workspace path）。任何一端新增或修改产品工具，都必须在同一变更中完成另一端 adapter 和 parity regression；禁止以“本地暂不注册”或复制一份近似 schema 作为降级。

首步需要区分“知道有这项能力”和“可以直接调用”。批量读取同构公开资料、去重和汇总交给 Code Mode；需要分开取证、各自判断再综合时可用 subagents。普通查询保留直接检索。`tool_search` 是共享运行时的公共核心工具，每个 Turn 都直接可见；宿主只提供待检索 manifest，不能按环境开关搜索能力。它公布可搜索的内建能力名称和 MCP namespace，检索索引覆盖名称、描述、planning summary、namespace、schema property 与 description；排序使用 Unicode 分词、名称/namespace 加权和 BM25。匹配后 AI SDK 在下一步提供完整 schema。[OpenAI Tool Search](https://developers.openai.com/api/docs/guides/tools-tool-search)是延迟加载和 append-only cache 语义的事实基线。

每个 subagent 是父 Turn 创建的独立 child `RuntimeTurn`：只接收冻结后的委派任务，不继承父 Turn transcript、provider response lineage、input queue 或 context checkpoint；模型步骤、网络重试、上下文预算、轮内压缩、取消和资源回收全部复用 shared `createAgentLoop` 装配。`ToolLoopAgent` 只能在该 shared factory 中实例化，delegation tool 不拥有第二套 loop。child 的工具调用和完整消息仅存在于 child context，父 Turn 的 tool result 只接收有界进度、终态元数据和最多 8000 个估算 token 的最终报告，因此 child 的 Web 抓取正文不会再次进入父模型上下文。它不是新的 Session/Thread，也不拥有独立持久化聚合根；若以后需要 background/resume，应持久化 child Turn 及其父子关系，而不是把 child transcript 塞回父 Turn 或在 delegation 模块内新建 loop。

Artifact publication 与 workspace persistence 是两条不同责任链。`upload_artifacts({ paths })` 是 Cloud adapter 独有的模型工具：它把尚未发布的 Cloud workspace 路径当前字节提交为 Session file/immutable Storage revision，再用 `toolCallId + artifactIndex` 记录内部 occurrence。occurrence 必须引用同一 attempt 已提交的 `workspace_effect`，精确固定 asset/revision/hash/path，但这些字段不进入 `PublishedWorkspaceFile` 或 `data-file`；公开引用仍以稳定 `file_id` 和可选 `workspace_path` 为准，`data-file.id = file_id`。Media host adapter 自己就是生成文件的唯一持久化边界：Cloud 在同一个生成工具执行内部复用 `RunSandbox.writeFile → RunSandbox.save`，但绝不发起第二个 `upload_artifacts` 模型工具调用；Desktop 校验下载后原子写入本地 workspace。两端都只从工具 terminal result 投影一次 `data-file`，该文件的 `workspace_path` 同时是后续媒体工具的模型引用。`upload_artifacts` 在读取 sandbox 字节或调用 Storage 前检查路径所有权；已是 live Session file 的路径属于流程违规并直接失败，不存在按 hash 复用、第二次上传、第二个 occurrence 或覆盖分支。同一助手消息的 projector 仍按 `file_id` 对 replay chunk 做一致性合并，但它不是重复发布补偿。除此之外，Desktop workspace 不做二次上传或普通文件的 `data-file` 投影。`workspace-reference` execution environment 要求终答把其他已完成成果写成 `./` 工作区相对 Markdown 链接；只有带本地 workspace opener 的 Chat 会把该相对 href 解析为预览动作，云端与外部链接不进入这条路径。普通 workspace create/update/delete 即使从未 publication 也必须持久化；下次 Turn 只恢复 workspace 文件，不恢复 Cloud occurrence 或把旧 publication 重新发到 stream。

“小核心”在这里是 exposure contract，不是固定一组工具名。完整 catalog 在 Turn 开始时冻结并持久化 digest，initial exposure 保留读、改、执行、检索、规划和澄清闭环，`tool_search` 与 `ask_user` 始终直接可见，其余能力通过同一 AI SDK `tool_search` 激活。六态 exposure、稳定 order 和 journal loadout replay 已实施；初始 schema tokens、激活命中率和无效选择仍需补生产观测，后续按数据调整 hot surface，不能借此移除用户已获授权的能力。

`bash({command})` 返回退出码或可继续交互的 `session_id`；后续仍调用同一个 `bash({session_id,stdin?})` 写入终端或轮询增量输出，不向模型暴露第二个进程工具。PTY 输入、进程所有权、审批、取消与句柄回收遵循共享执行内核。模型用 `max_output_tokens` 控制当前读取窗口，默认 10,000；超过窗口时返回 UTF-8 安全的有界 head/tail 和截断提示。桌面终端归 Thread 所有，正常 Turn 结束后可接回；停止会话、切换执行权限、删除会话或宿主退出会撤销句柄。云端物理 guest 以 Session 为复用键，执行权仍按 Turn attempt/workspace generation 分配；结束时冻结工作区、持久化实际 checkout 变更并 retain，下一 generation 重绑时清除 attempt-local 状态。显式交付文件与普通工作文件共用文件身份和写入检查。

完整输出通过窄 host port 落地：shared `CommandSessions` 只接收 `ProcessIO.retainOutput()` 提供的 model-readable path，并且仅当**本次读取窗口实际截断**时在 `full_output` 中暴露引用；模型仍用同一个 Bash 按 byte offset/limit 读取，不增加第二个 output tool。shared package 不导入数据库、Electron 或宿主文件系统。

两个宿主都从进程启动起串行保存 stdout/stderr 原始字节，而不是在截断发生后才补写。Cloud trusted guest supervisor 写入独立的 root-owned `/run/output/<id>.log`；该挂载对受限命令只读、不进入 `/workspace` 业务快照，并在 guest rebind 前随 attempt-local 状态清理。Desktop 写入 `<attachmentRoot>/.runtime-output/<id>.log`，Seatbelt 允许模型进程读取但拒绝替换，生命周期随 local Thread，删除 Thread 时与 attachment root 一起清理。写盘失败会终止命令并拒绝发布不完整引用。当前边界保证执行 attempt 内的完整输出可追查，不承诺 Cloud 后续 Turn 仍可访问，也不把完整日志自动提升为交付文件或长期会话历史。

SDK 可以并发发出 tool call，但实际执行必须经过每个 catalog 实例的 `ToolExecutionScheduler`：

- 默认工具独占，只有 manifest 明确 `planning.parallelizable: true` 才共享读 admission；
- 排队顺序公平，独占项形成 barrier，后到的并行调用不能越过；
- 排队期间的 AbortSignal 会在执行前移除 waiter，已取得 admission 的操作在 `finally` 释放；
- async iterable 工具必须声明 `policy.streaming`，scheduler 持有 admission 直到 terminal yield；
- local tool caller 是编排壳，不重复取得 scheduler admission；它绑定的叶子工具仍逐个经过同一 scheduler，避免外层等待排在自身 admission 后的内层调用；
- duplicate tool name 启动即失败，不允许宿主静默替换 shared capability。

Code Mode 没有 wall-clock deadline，Turn AbortSignal 负责取消；QuickJS CPU、内存、bridge 数量和输入输出大小仍受独立资源限制。Code Mode 编排壳不持有 catalog admission，沙箱中实际调用的 `web_search`、`web_fetch` 等叶子工具持有 admission。

ToolLoop 中间件不通过删除 provider tool call 来制造串行；并发、权限和副作用边界在 executor admission 执行。Portable registry 只含已证明跨 Backend/Desktop 共用的基础能力。shared Media factory 把图片/视频 provider 的长任务声明为普通 durable tool：scheduler 在宿主 Promise 终态前始终持有 admission，具体 host adapter 负责幂等 operation、结果持久化和 AbortSignal 到 durable Job cancel 的传播。`generate_images` / `generate_video` 不发布伪进度；它们阻塞当前 tool call，直到终态文件已发布后一次性返回统一 `ToolOutcome`，也不暴露 production/workbench 投影。Knowledge、Canvas 和外部 MCP 都通过同一套 catalog/release/installation/activation/Turn snapshot/connection lifecycle 注入，Runtime 不再持有固定服务 tool client 或第二套插件 adapter。产品 memory 由上层宿主投影。完整 ownership、去密持久化、lazy discovery、MCP fail-closed 与当前仅 `knowledge_search`/`get_canvas_context` 的能力面见 [Agent plugins](agent-plugins.md)。

长任务工具的终态边界来自本地上游源码核验，而不是 UI 推断。Codex `1145028ae47e` 的 `codex-rs/core/src/tools/parallel.rs` 让 `handle_tool_call` 返回单个 `Future<Output = Result<ResponseItemEnvelope, CodexErr>>`，工具结束后才把唯一 output 交回 Turn；运行事件属于独立 lifecycle。Pi `edfe6b2ef322` 的 `packages/agent/src/agent-loop.ts` 在 `executePreparedToolCall` 中直接 `await prepared.tool.execute(...)`，可选 `onUpdate` 只是旁路事件，最终只创建一个 `toolResult` message。当前安装的 AI SDK `7.0.183` 在 `src/generate-text/tool-call-concurrency.ts` 默认用 `Promise.all(items.map(execute))` 等待同一 step 的全部 tool result，`execute-tool-call.ts` 再为每个调用收集唯一 final output。本仓库有意沿用这套终态语义：durable Workflow 可以在 host 内部等待、重连和恢复，但模型 journal 与 Chat 媒体卡片只消费一次 terminal result。AI SDK async iterable 仍只保留给确实定义了 preliminary output 的工具；外围 lease/effect/telemetry wrapper 必须保持其同步返回 AsyncIterable 的形态，不能将其改成 `Promise<AsyncIterable>`。

## Instructions 与 runtime facts

system instructions 在一个 Turn 内固定。`InstructionPlan` 按稳定顺序冻结 model base、完整 core prompt 和可替换 world-state sections，并提供 section identity、digest 与 diff。core prompt 包含协作人格、写作、工具前和工作中沟通、最终答复、端到端所有权、权限、持续执行、编码、文件工具、project instructions/skills 与格式契约。Skill listing/activated body、Memory、日期和 `<execution_environment>` 作为独立 world-state section，工具特定 workflow 继续放在 declaration。Cloud 与 Desktop 共用同一 builder，不能各自拼 prompt。

`<execution_environment>` 是 turn snapshot，由 shared renderer 从宿主结构化 capability 生成。运行中 workspace change 是 transcript 中的 `<runtime_context type="workspace_changes">` user-role runtime fact，不修改 system prompt，也不冒充新的产品用户请求。路径是不可信数据；模型只重读与当前任务相关的文件。

## 取舍与一手证据

实现基线覆盖 model prompt、session/turn、world state、tool runtime、exposure、router finalization、structured prompt section、loadout replay、Unicode BM25、文件工具、output spill 与 Bash 观察窗口。外部 loop、provider protocol、approval wire format、JSONL session、权限和 host filesystem 假设不进入本仓库；职责分层按 TypeScript shared kernel 边界实现。插件治理与执行边界由 [Agent plugins](agent-plugins.md) 单独维护。公开依据包括 [OpenAI Tool Search](https://developers.openai.com/api/docs/guides/tools-tool-search)、[prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) 和 [Vercel AI SDK `ToolLoopAgent`](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent)。

实际 loop、消息、approval、stream 和 tool execution 仍由本仓库已采用的 [Vercel AI SDK `ToolLoopAgent`](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent) 提供；shared kernel 只实现 SDK 没有拥有的 Session/Turn control-plane boundary。云端与本地使用不同持久化/隔离 adapter，但遵守同一 lifecycle contract。

被否决：按外部实现布局做目录级复刻、一个 npm package 内保留多个嵌套 `src`、将实现路径作为公开 API、保留旧 `agent/` facade、host 各自维护 loop/context/prompt、provider cursor 作为事实源、静默压缩失败、通过 middleware 丢弃 tool call、为了迁移旧 SQLite 建双轨 adapter。

## 当前实现状态与架构缺口

| 能力 | 状态 | 代码事实 / 下一边界 |
| --- | --- | --- |
| 单一 AI SDK loop、Turn input queue、逆序资源释放 | implemented | Cloud/Desktop 都经 `RuntimeTurn`；`steer`、`queue`、Stop 分离 |
| Thread/Turn/Item journal、one-active-Turn、attempt fencing | implemented | Cloud 与 Desktop 共用十二表核心及 immutable `thread_settings` owner/revision；Cloud 另有 attempt-bound lease/Sandbox/workspace journal |
| logical Turn 与 invocation/attempt 分离 | implemented cross-host | 两端的 continuation 都复用 `thread_turns.id`、结算旧 attempt 并追加 epoch；waiting Turn 不被启动扫描误领 |
| tool effect consistency | implemented cross-host | execute wrapper 在进入 host code 前原子 claim；`(turn_id, tool_call_id)` 在逻辑 Turn 内稳定，完整 canonical input digest 判等、redacted input 仅供观察；completed 可跨 attempt replay，重复 claim、异参或 unconfirmed 一律 fail closed |
| journal → bounded model context、统一 replacement 的 history/step compaction、checkpoint CAS | implemented with limits | 两端能 fail closed 重建上下文；Cloud checkpoint 已绑定 history/instruction/catalog/workspace/compactor/remote generation，并参与 recovery 校验 |
| 冻结 model/tool/plugin/permission snapshot | implemented cross-host | 两端使用 attempt-entry + per-model-step immutable recovery boundary；Cloud 恢复另要求上层宿主续期 `TurnCapabilities` |
| tool exposure 与小热工具面 | implemented with observability gap | 六态 exposure、registry/router、公共 search/interaction、稳定 order、Unicode/schema BM25 和 journal loadout replay 已实施；缺少生产 schema token 与激活质量 SLO |
| Cloud/Desktop 产品工具一致性 | implemented for media | shared factory 唯一定义生图/生视频 contract；两端均 deferred 并由 `tool_search` 激活，支持同样的参考图片/视频/音频语义，各自注入 execution/persistence port，并投影为同一 `data-file` + ArtifactPanel 路径 |
| Sandbox 进程、取消、工作区 finalizer | implemented with environment gaps | 代码路径已存在；真实 macOS 签名包、gVisor/Kubernetes 和网络 broker 仍按 Sandbox ADR 验收 |
| 五类 recovery boundary classifier | implemented; host-specific execution | shared 只从持久事实判定；两端均原子 claim 安全 model boundary，未确认 effect 均 fail closed |
| 进程崩溃后的同 Turn 恢复 | implemented cross-host with fail-closed branches | 两端只恢复 `resume-next-step`/`regenerate-model`，waiting 保持稳定；取消、缺 boundary 与 unknown/unreconstructable effect 中断；Cloud 额外校验 lease/Sandbox generation |
| Bash 完整输出 + 有界模型窗口 | implemented with lifecycle limits | shared 只暴露实际截断时的引用；Cloud 保留到 attempt finalize/rebind，Desktop 保留到 Thread 删除 |

剩余边界不授权在 shared kernel 中增加第二套 loop 或直接重放副作用：

1. Cloud 的 `reconcile-effect` 仍需要各副作用 owner 提供可查询 operation ID，无法证明结果时继续中断而不是扩大自动恢复；
2. Desktop retained output 尚需按真实线程规模补充配额、GC 与可观测性；Cloud/desktop 的环境验证仍按 Sandbox ADR 执行；
3. 最后用 tool schema token、deferred activation 和选择质量数据收紧热工具面；无延迟证据前不做 speculative compaction。

## 实现与验证边界

- shared kernel：[public API](../../packages/agent-runtime/src/index.ts)、[RuntimeTurn](../../packages/agent-runtime/src/turn/turn.ts)、[recovery classifier](../../packages/agent-runtime/src/turn/recovery.ts)、[context projection](../../packages/agent-runtime/src/context/history.ts)、[tool scheduler](../../packages/agent-runtime/src/tools/core/scheduler.ts)
- Backend host：[run repository](../../apps/backend/services/runtime/src/application/agent/runs/repository.ts)、[lease](../../apps/backend/services/runtime/src/application/agent/runs/lease.ts)、[cloud turn](../../apps/backend/services/runtime/src/application/agent/runtime/cloud-turn.ts)、[model context](../../apps/backend/services/runtime/src/application/agent/context/model-context.ts)
- Plugins：[plugin lifecycle](agent-plugins.md)、[shared manager](../../packages/agent-runtime/src/plugins/manager.ts)、[Runtime catalog](../../apps/backend/services/runtime/src/application/agent/tools/catalog.ts)
- Desktop host：[session manager](../../apps/frontend/apps/desktop/electron/runtime/session-manager.ts)、[journal](../../apps/frontend/apps/desktop/electron/runtime/journal.ts)

最低验证包括 shared、Backend、Desktop tests/typecheck/build，checkpoint 冲突、queued tool cancel、turn 资源只释放一次、steer/queue、非抢占式 follow-up、interrupted recovery 和 host finalizer。PostgreSQL/Redis integration skip、真实 provider、Docker/gVisor/Kubernetes、macOS 版本矩阵和发行签名仍是独立环境验收，不能由 mock 单测或类型检查替代。
