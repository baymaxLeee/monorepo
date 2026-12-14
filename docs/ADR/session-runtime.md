# Session Runtime：单一执行内核与三运行角色

状态：**accepted and implemented**。三角色与 BFF owner 已存在；统一 Session journal、shared Session Kernel、Cloud/Desktop action drivers、审批和恢复入口均使用 Turn/ModelRun/Call/Attempt/Effect/Interaction 终态，且没有并行兼容协议。

决策键：如何让交互式 Agent loop、消息、Sandbox 与 detached durable Job 具有一个 owner，同时保持执行恢复与高权限计算的进程隔离？

工具执行与审批的精确状态机由 [工具执行、授权与阻塞交互](tool-execution-and-interactions.md)定义。

## 决定

`runtime` 是唯一云端 Agent 执行 app。它拥有 Session、messages、Turn journal、云端 execution/workspace 和 durable Job；Turn/ModelRun/Call/Interaction 内核复用 `@repo/runtime-core`，与 Desktop host 共用同一状态机。`chat` 是 Web 产品 BFF，只拥有产品 conversation 元数据及 `conversation_id -> runtime_session_id` 映射。

Runtime 使用一个镜像、三个显式 command 入口。结构参照 Canvas 的 `cmd` 装配方式：入口负责选择进程角色和该角色配置，业务模块仍统一位于 Runtime 顶层 `api/application/domain/infrastructure`，不存在嵌套的 worker 子项目，也不通过 `RUNTIME_ROLE` 在运行时分支：

| 角色 | 端口 | 核心职责 | 隔离原因 |
| --- | --: | --- | --- |
| `runtime-server` | 8015 | Hono API、Session/messages、共享执行宿主、ModelRun、local calls、stream/interaction | 交互主路径；状态机在 shared package，不存在独立 `runtime-agent` |
| `runtime-worker` | 8011 | Nitro + Workflow，执行 detached durable Job、等待、重试和恢复 | 独立扩缩、部署恢复和长任务资源预算 |
| `runtime-sandbox` | 8014 | 创建、限制、查询与回收 Docker/Kubernetes guest | 单独 ServiceAccount/容器权限；不持有业务或 provider 凭据 |

三个角色复用 `runtime` image 和版本，但不共享进程内状态。生产分别部署 Pod/容器；本地分别启动三个命令。Sandbox guest 是 controller 创建的第四类临时 workload，不是 Runtime 服务角色。

配置同样按入口装配：server 使用 `getServerSettings()`，worker 使用 `getWorkerSettings()`，sandbox 使用 `getSandboxSettings()`；server/worker 只共享 PostgreSQL 基础解析。进程配置在启动时校验并缓存，业务层不得反向依赖 `bootstrap/`。不能为了“同一镜像”把三个角色的凭据、端口或启动校验合成一份全局配置。

```mermaid
flowchart LR
  Web[Web Chat] --> Chat[chat BFF]
  Chat --> Server[runtime-server\nHono + Session runtime host]
  Server --> DB[(runtime DB)]
  Server --> Worker[runtime-worker\nNitro + Workflow]
  Worker --> DB
  Worker --> World[(workflow DB)]
  Server --> Sandbox[runtime-sandbox]
  Sandbox --> Guest[isolated guest]
```

## 交互 loop 与 Workflow 边界

Cloud 和 Desktop 共用 `runSessionLoop`。已领取的 Turn 由 `createSessionRuntime` 返回的 `run()` 驱动，`SessionExecution` 读已发布的 journal 前缀，`driveKernel` 唯一决定下一动作。每个 ModelRun 只请求一次 AI SDK `streamText`。provider 工具由 provider 处理，本地工具通过 Call、Interaction 和 Effect 调度。宿主提供 journal、模型、工作区、租约和 UI 传输。浏览器断线只影响订阅。

Workflow 只用于必须跨进程、重启、部署或长等待继续的 durable operation；它不承载整个 Agent loop。durable operation 可以被 detached Job 消费，也可以由当前 tool call 持续附着直到终态。图片和视频生成采用后者：`generate_images` / `generate_video` 用稳定 owner identity 提交一次任务，断流后读取同一任务并重新订阅，直到生成结果发布为普通 Session file 才向模型一次性返回终态 `ToolOutcome`；它们没有模型可见的进度协议。只有 root 可用 `ask_user` 补齐缺失选择；child 通过 `send_message` 询问 parent 后结束当前 Turn，parent 需要用户判断时创建自己的 question Interaction，并在 child idle 后通过 `followup_task` 开启同一 ChildSession 的下一 Turn。Runtime 不再维护 storyboard、production projection、审批工作台或“提交后先跳过工具结果”的特殊路径。不得为了“可能耗时”把普通工具或整个 Agent loop 包进 Workflow，也不引入 `WorkflowAgent`。

Server 通过内部 role transport 调用 worker。Worker 先把幂等 task admission 写入 Runtime 业务库，再启动 Workflow；`owner_service=runtime` 与稳定 `owner_ref` 防止同一 tool call 重复创建任务。Workflow World 是引擎恢复数据，不是 messages 或 Job 业务真源，Runtime 代码不得查询 World 表来回答产品 API。

Worker 不可用时，普通 Turn 和 inline tools 仍可运行。确定未受理的提交可以失败；请求超时或响应丢失则必须按原幂等键查询，不能假定未受理，也不能换键重提。已有 admission 可以是 queued，不能伪装成执行中。Workflow step 的 at-least-once 语义不等于外部副作用 exactly-once；付费或不可逆操作必须使用稳定 operation ID、远端幂等键或可查询关联 ID。

Job admission 与 dispatch intent 必须在同一 Runtime 事务提交；worker 用持久派发记录恢复启动。`start()` 异常可能表示结果未知，不能直接记为确定失败。run 绑定在等待期间持续有效；重复 run 的唯一 claim 不能代替同一 run 内每次副作用的取消、冻结 execution capability 与幂等检查。完成/失败通过幂等 settlement 写入业务状态，reconciler 修复引擎终态与业务未收口的窗口，不能仅依赖内存 completion watcher。

审批和外部结果先结算持久 Interaction，再恢复 parked Turn；早到 decision、重复 settlement 和丢响应都按 subject/idempotency 对账。敏感副作用实际执行前重新验证 Call、accepted FrozenExecutionPlan、Clearance、ExecutionPermit、冻结 capability 的 operation/resource binding 与取消状态。产品用户授权由上层 App 在签发 capability 前完成，Runtime 不在恢复中反查 tenant、workspace 或用户。未知付费结果进入 reconciliation，不能由默认 retry 再次收费。

## Session 与 Chat 边界

Runtime 内部 API 以 `/v1/sessions` 为根，由受信上层 App 的 workload identity 调用。Session 只保存 messages、run/stream 状态、工具结果、文件/Artifact 引用与执行关系；用户 memory、租户配额和产品领域状态不属于 Runtime Session。

一个宿主对象可以映射一个 Runtime Session；对 Web Chat 而言，该宿主对象是 product conversation。Runtime 不保存或理解 conversation 聚合，Session 才是全部执行事实的聚合根。messages、Turn、工具、审批、Job 与 workspace 都归属于 Session；独立状态机、分表或局部版本控制不改变归属。Chat 的 product conversation 是产品入口与展示投影，不是第二份执行会话。由外部 conversation identity 确定性派生的 Runtime Session ID 使用 128-bit digest，不以短哈希承担跨产品身份隔离。上层 App 根据自己的 tenant/workspace/user 模型校验映射与 membership；Runtime 只校验 workload caller、Session 关联和宿主签发的细粒度 capability，不接收或持久化这些业务 scope。

Chat 继续向浏览器提供 `/conversations` 产品 API：

- 创建时，Chat 先在本地预留产品会话并保存 Runtime 请求，取得 Session ID 后绑定映射；
- 查询和所有 conversation 子资源按映射转发；Chat 在边界把 Session 标识、资源 URL 和上下文分类投影为 conversation-facing wire contract，不能把 `runtime_session_id` 暴露给浏览器；
- Chat 负责列表、手动命名和项目/Canvas 绑定。共享 Runtime 在接收首条用户消息的同一笔提交里记录 `session.title-set`，两端从该事件读取自动标题。
- 分叉沿用同一预留与绑定流程。Chat 将 `message_id` 和 `request_id` 连同源 Session 路径持久化，向浏览器返回新会话的 `id`、`source_conversation_id` 和 `source_message_id`。Runtime 用源 Session 和请求键确定分支身份，同键异起点拒绝。重放成功请求先返回既有分支，不受源会话后续运行或文件变化影响。
- Chat 不持久化 messages、run journal、tool execution、Sandbox 或 Job；
- Chat 或其他产品宿主负责解析 Admin/Knowledge/Storage/Canvas 的业务授权，并向 Runtime 投影短期 capability；Runtime worker/sandbox 只消费 tenant-neutral 的 Session/资源能力。

Chat 与 Runtime 分别提交各自的 PostgreSQL 事务。创建和分叉按原请求键重试，Chat 从预留记录读取请求并绑定 Runtime 返回的 Session。删除先将本地映射置为 `deleting`，收到 Runtime 的 2xx 或 404 后才删除映射。远端结果未知时保留意图并记录错误，同一请求可以继续处理。这些顺序由 [Chat 用例](../../apps/backend/services/chat/internal/application/service.go)和[失败与重试测试](../../apps/backend/services/chat/internal/application/service_saga_test.go)约束。

手动标题优先于 Runtime 自动标题。自动标题取首条消息的文本或附件名，最多 80 个 Unicode 码点。Runtime 的 Session 投影随 journal 提交一起持久化。标题先写入 journal，再通知订阅者。产品宿主在每次 Agent run 前解析业务资源、模型、skills 与 plugins，把结果投影为 tenant-neutral 的 `TurnCapabilities = { provider, media, plugins, skills, memories, client? }`；其中 `memories` 只是上层已授权内容的冻结投影，不携带用户身份，`client` 只声明该 Turn 可用的非授权性浏览器执行端（例如可信顶层页面的 UI SDK bridge）。Runtime 只冻结并消费这份执行 capability，不把 `project_id`、`canvas_id` 或其他业务 binding 升级为 Session 元数据。产品 conversation 的创建/删除/查询始终经上层已授权映射，禁止直接信任客户端传入的 `runtime_session_id`。

Runtime PostgreSQL 使用 [`v1.0.0.0` 基线](../../apps/backend/services/runtime/migrations)，Desktop 用 `LocalJournal.installSchema` 初始化新 SQLite 文件。共享契约版本为 11。此次重建范围限于这两套执行库，不提供旧结构的读取或回填路径。Desktop 核验文件应用标识与版本，发现不兼容库时保留原文件并报错。

## Messages 查询与交互恢复

Runtime 必须提供按 Session 查询持久化 messages 的能力，包含稳定 message ID、顺序、Turn 关联和官方 AI SDK parts。详情读取当前选中分支的最新一页。更早页从游标指向的父消息沿同一祖先链倒查，期间追加消息或切换 selected leaf 不影响该游标。页内按祖先到子消息的顺序返回。页大小与读取预算见[历史读取决策](chat-stream-resumption.md)。Job、审批、文件详情按关联查询，不要求一次加载会话内所有资源。

持久化历史在没有在线 worker 或没有活跃 HTTP 流时仍可查询。Delivery、ContentPart、Call 与 CallResult 是语义事实，UIMessage 是它们的确定性读取投影，实时 delta 只是传输；delta 不成为新消息。复用官方消息协议，遵守 [stream 契约](../../schemas/streaming/chat-uimessage-stream.md)。浏览器断线后先从在线 attempt 的 materialized snapshot 接回 live SSE；本地 hub 缺失则从 PostgreSQL commit journal 同步到终态。两者都是传输/语义恢复，不能描述成恢复旧 Agent 进程栈。

materialized step snapshot、分支 revision 与终态必须一致衔接；查询竞争通过下一次权威补读覆盖，不从不完整 delta 猜测消息。Session revision 保护历史结构，不能让每个 token/Job 进度推进用户命令的共同前置条件。请求 admission 持久化 canonical request fingerprint；幂等查询先于新操作的版本检查，同一 `request_id` 只有 fingerprint 相同才返回原结果，同键异参拒绝。

同一 Session 最多一个 active Turn。直接发送、排队领取和分叉导入都由共享核心根据 Session 与 Delivery 生成 32 位 Turn ID。回执进入父 Session 的收件箱，在父 Turn 的 Call 和 Interaction 处理完后送入模型。父 Turn 已结束时，回执等待下一次显式输入。每个 Turn 的首次可见回复前，定向补充可中断尚未发出工具调用的采样。Turn 结束后，两端都由共享领取逻辑检查队列。steer 进入明确目标 Turn 的 inbox，queue 等待后续 Turn，二者不自动互换；accepted 不等于 delivered。待答工具或 Interaction 恢复其 source Session 中的同一 Turn。客户端提交结构化 settlement 时必须携带真正 owner 的 source Session identity，不能提交 server tool result、完整 assistant message 或覆盖 `toolCallId`。产品路由中的 root Session 只校验 source 属于同一 Session tree，不成为 Interaction owner。已提交的 UIMessage parts 始终以 journal 为权威。进程失联后旧 owner 的迟到写入由租约/执行代际拒绝。

Runtime 从 journal 恢复中断的 Call。Runtime 撤下未返回工具结果的 Call 时，在结算提交中记录中止原因；重建模型历史时，同一 Call ID 的工具结果取该原因。已有工具执行结果保留其冻结的模型输出。

`RuntimeSession.respondToInteraction` 只在创建 Interaction 的 Session 中校验 subject、revision、选择及当前执行权，原子写入响应与结算。`response.submitted.value` 保存实际选择，权限从冻结请求和选择派生。原 owner 在线时继续同一 attempt。没有在线 owner 时，提交后的唤醒经 `runSessionLoop` 进入恢复流程，只有接管执行权才增加 epoch。联网请求只对仍存活的原连接有效。客户端无需回放 assistant message。

受理 Turn 时原子写入 Delivery、Turn、physical attempt 和去密 `recoverySnapshot`。首次宿主准备写入 `session_turn_plugin_snapshots`。接管者重取临时凭据，核对上下文来源及完整插件配置。[SessionRecovery](../../packages/runtime-core/src/harness/interrupted-attempt.ts) 统一判定取消、等待、可恢复或拒绝恢复，校验上下文来源和 provider 绑定。仅当缺少完整边界时才允许从受理快照准备宿主。完整边界与当前 Turn 或已提交历史不符时，由持有对应 epoch 的执行者结算失败。`session_turn_recovery_boundaries` 每个 Turn 仅保存当前完整边界，记录来源 attempt、历史位置与摘要、指令、工具目录、工作区、压缩版本和远端绑定。关联的 ModelRun 保留原始设置版本。接管时保留原边界的来源代际和工作区摘要。只有通过校验后提交新的采样或等待边界，才能替换该记录。`ActiveTurn.open` 按原历史位置重放并核验边界。完整边界冻结的 `compactorVersion` 与当前投影版本不符时，[恢复校验](../../packages/runtime-core/src/execution/session/checkpoint.ts)以 `resume_generation_conflict` 拒绝接管。新 Turn 从 journal 构建历史，按[检查点复用条件](agent-runtime.md#contextinstructions-与-compaction)选择本地摘要或远端替换项。跳过不匹配的检查点后，下一次压缩仍按已有 revision 条件写入。凭据、租户身份及派生权限不写入恢复快照。

变更角色指令或工具描述会改变恢复摘要。升级前应让仍需继续的活动和挂起 Turn 在原版本完成，或明确停止后再升级。新版本接管时若指令或工具目录摘要不一致，[恢复校验](../../packages/runtime-core/src/execution/session/checkpoint.ts)以 `resume_generation_conflict` 拒绝继续该代执行。保留已提交历史，后续工作通过新 Turn 发起，不加载旧工具目录。

Call 的稳定身份是 `(turn_id, call_id)`。executor 在进入 host code 前以当前 lease 原子 claim effect，并把 execution attempt 关联到不可变 Call。完整 canonical input digest 负责身份判等，redacted input 只用于观察。completed Call 可跨物理 attempt 返回已持久化结果；tool/input/authority 不一致直接冲突，任何结果未知的 started effect 都不能执行第二次。

Cloud 的 `reconcileSandboxExecutions` 在回收旧工作区后才允许接管。`listPendingSessions` 跳过仍有租约、等待条件未变或仍需清理的会话。定期扫描与普通唤醒共用 `wakeCloudSession`。Desktop 启动恢复也进入原有 Session 调度。云端后台领取和恢复直接启动执行者，只有实际 HTTP 消费者订阅 SSE。[接管者](../../apps/backend/services/runtime/src/application/agent/runs/run.ts)领取后立即注册本代执行控制器。租约检查、临时凭据续签、宿主准备和运行共用同一取消信号。准备失败或取消由领取者结算并释放租约，移交后由运行时负责清理。丢失执行权后禁止写入终态。执行权与资源清理遵守以下约束。

1. waiting Interaction 保持稳定等待；周期 orphan scan 不把它变成新的执行；
2. 旧 attempt 必须通过 exact epoch 的原子 ownership check 提交 interrupted/refused terminal facts；
3. 已存在 replacement attempt 时，旧 controller 的 semantic terminal write 被拒绝，但旧 Sandbox 清理仍继续；
4. outcome-unknown Effect 进入明确 reconciliation/terminal state，绝不猜测或重放副作用；
5. 恢复加载最新投影并重入 `SessionExecution`。`driveKernel` 选择调用模型、执行工具、等待、对账或终结。

恢复 runner 只接受已经事务 claim 的 physical attempt。它要求上层宿主续期 `TurnCapabilities`，并在 context projection 前验证 provider、plugin、skill、instruction、tool catalog、workspace、compactor 和 remote generation。它不透明续接旧 JavaScript、provider stream、进程或 shell，也不产生 `resume-next-step` / `regenerate-model` 私有命令。

Desktop 的 SQLite 和 Cloud 的 PostgreSQL 共享同一套执行权校验。浏览器断线只释放订阅。显式 Stop 锁定目标 Turn 的最新 attempt，包括已挂起的执行。取消请求持久化后阻止接管和新执行，再传播 AbortSignal 并清理资源。等待期间发生交接时，取消方重新检查当前执行者。

Stop 可以只改变 attempt 状态，journal 位置保持不变。因此[提交投影](../../packages/runtime-core/src/hosts/fenced/session-record.ts)标出交互响应和用户补充、排队输入所属的 Turn。两个宿主在提交事务中读取最新 attempt，由共享 Runtime 校验。只有 `running` 和 `waiting` 接受新输入，联网审批还要求原执行者仍然在线。停止前已受理的输入按原身份返回回执，未投递的补充随 Turn 结算。云端[取消确认](../../apps/backend/services/runtime/src/application/agent/runs/lease.ts)以逻辑 Turn 的结束时间为准。旧 attempt 已中断、恢复方尚未提交终态时，停止仍未确认。

## Sandbox 边界

`runtime-sandbox` 可以与另外两个角色使用同一 Node 镜像，但必须独立容器/Pod、Service 和 ServiceAccount。它只接受 `runtime` workload token；guest 不获得 Runtime DB、Workflow DB、Storage、模型或 provider 凭据。

controller 通过 Docker 或 Kubernetes adapter 管理 guest。生产 K8s 使用 gVisor、独立执行 namespace、网络策略、配额和 egress proxy；缺失隔离条件时启动/执行失败，不回退宿主机。未来若需要预热池、跨节点调度、快照迁移或高密度编排，可在同一 role contract 后替换 Go control plane；Go 组件仍是计算 adapter，不成为 Session 或 Agent owner。

workspace 是 Session 的持久文件状态，guest 是临时计算资源。物理 guest 可在成功 finalization 后短时 retained，但执行权从不跨 attempt：Session 原子递增 `workspace_generation`，guest 的 process/file/snapshot/retain/destroy control 必须在同一操作内校验 `{ session_id, run_id, attempt_epoch, workspace_generation }`。命令以稳定 operation ID 创建/查询，响应丢失先查原命令；checkpoint 必须协调活跃写入。Job 如需文件计算，使用不可变输入与独立输出区，发布时按路径/revision CAS，冲突保留候选结果，不能覆盖用户或前台的新修改。

根 Session 持有实际 guest，子任务与孙任务通过自己的 Turn attempt 加入并共享工作目录。命令、取消和释放按各自 attempt 校验，工作区恢复与最终发布由根 Session 协调。

[TurnStep.run](../../packages/runtime-core/src/execution/session/turn-step.ts)区分两种等待。等待子任务或已绑定工作区时，当前 owner 保留执行权并等待 journal 推进。[本地宿主](../../packages/runtime-local/src/runtime/local-kernel-host.ts)始终按已绑定处理。云端尚未绑定工作区且等待交互时，[parkTurnAttempt](../../apps/backend/services/runtime/src/application/agent/runs/physical.ts)核对日志位置和执行权，保存恢复边界并将物理 attempt 置为 waiting。位置已变化则重新决策。

响应提交给 source Session。仍在线的 owner 从原 attempt 继续。已挂起的 Turn 由新 attempt 从持久边界恢复。子任务结果按 mailbox 关系投递给 parent。接管时旧进程的执行权必须失效，不能沿用旧进程句柄。

Cloud 的 `session_turn_sandbox_executions` 区分进程执行权和环境存续期。父任务退出或失租时，只要会话树内仍有运行中的 assignment 或尚未释放的环境成员，根记录就从 `active` 进入 `detaching`。guest 确认只回收该执行者的进程后进入 `detached`。已派发但尚未使用工具的子会话也能加入原代际。最后一个成员释放且所有 assignment 已结算后，`reconcileSandboxExecutions` 才把根记录推进到 `finalizing`。该记录进入 `released` 前不能给根 Session 分配下一代。失租不会续期旧执行者，也不延长 guest 的硬期限。

[Turn 准入](../../packages/runtime-core/src/execution/session/program.ts)前，宿主发现模型与所选配置不符、能力请求被明确拒绝、能力快照不符合契约或已选本地插件缺失、无效时，返回 [`TurnPreparationRejectedError`](../../packages/runtime-core/src/execution/session/owner-boot.ts)。仅对父级委派的输入，在读取的 journal 位置未变化时，将本次待启动的父级投递一并写为 `delivery.settled` 失败，只记录可公开的原因，不创建 Turn 或 attempt。位置变化时重新读取，服从已经提交的启动或中断。配置冲突、网络故障和服务暂不可用沿用瞬时故障恢复路径。

[控制器](../../packages/runtime-core/src/agent/control.ts)从子会话最新的委派投递恢复结果。父级尚未得知启动失败时已接收的 `send_message` 随原委派失败，不会单独启动工作。即使在子端落账后崩溃，恢复时也只对仍在运行且最新投递匹配的父任务提交一次空闲状态和失败通知。随后可由 `followup_task` 在同一子会话启动新工作。

`wait_agent` 只订阅本会话的 journal。父 Turn 取消后仍在运行的直接子任务也在观察范围内。等待从发出调用的 ModelRun 起点补读采样期间的完成事件，静默完成也能唤醒等待。已入队的协作消息、发给当前 Turn 的追加输入和等待期间新到的此类消息都能唤醒等待。排到下一轮的用户消息保留在队列中，其他分支释放名额不会唤醒本会话。唤醒、超时或取消均释放订阅与定时器。

清理责任必须持久化，server/controller 重启后仍能完成 finalization、retain 或 fenced destroy。成功路径冻结 workspace、提交 Storage/effect、`retain_scope` 后，attempt 才能以 `retained` 终态释放；保存或 retain 失败保持 `finalizing` 供 reconciler 重试。物理硬期限与容量回收仍有界，达到期限不得伪造保存成功。关闭 Session 拒绝新输入与 Job，取消未完成执行，保留历史和资产；删除是独立操作。[云端分叉](../../apps/backend/services/runtime/src/application/session-fork.ts)锁定源 Session，拒绝进行中的 Turn 和未释放的沙箱执行。历史截至选定回复，分叉导入本身不产生新回复。工作区取创建分支时的[当前文件快照](editable-conversation-files.md#分支引用与回收)。创建 Session、导入历史和登记文件归属在同一事务中完成。[分支历史](../../packages/runtime-core/src/hosts/runtime/history.ts)按日志顺序保留模型步、用户纠偏、工具回执和已合并的 `data-file`。附件引用、工具展示结果、冻结的模型结果和文件标签中的发布身份同步绑定到目标 Session。模型只读取对应的模型回执，文件标签不会再次入模。导入不复制 guest、live Job、审批授权或副作用执行权。

删除时，[finalizeSessionTree](../../packages/runtime-core/src/execution/session/finalization.ts) 先结束当前 Session，再递归处理已物化的子会话，按子节点在前的顺序返回清理清单。Cloud 建子和删除按 Session ID 顺序加锁，建子必须仍有开放的父会话和运行中的 Task。删除事务复核整棵树已结束、没有有效租约、环境已释放，写入所有文件引用的释放意图并删除对应会话。Desktop 通过 SQLite 事务移除整棵子树。已排队的调度在确认父会话不存在后终止。

## 数据与部署

### Runtime server 数据库采用绿地建模

Runtime PostgreSQL 从空库建立 `v1.0.0.0` 基线。`FrozenExecutionPlan` 冻结 action、authority、policy 与 sandbox binding。`Clearance` 从被接受的 Interaction 与绑定派生，running Attempt 签发进程内 `ExecutionPermit`。

云端 PostgreSQL 和桌面 SQLite 使用同一份[持久化契约](../../schemas/runtime/persistence-core.json)。`session_commits` 按 Session 位置追加。正文、Call、Attempt、Effect、Interaction、Response 和授权通过 journal 折叠，不维护独立的可写副本。共享关系表只保存会话与设置、提交、Turn 与 ModelRun、任务和子会话、宿主操作凭据、执行权、恢复边界、上下文检查点和插件快照。UIMessage 与审查记录从相同事实投影。

[委派并发](agent-runtime.md)以 `session_child_sessions` 的 task 边确定根和全部后代，以 `session_tasks` 中运行的 agent 任务计数。子会话尚未物化时父端任务已经占位。检查与任务提交在同一事务内完成。[PostgreSQL](../../apps/backend/services/runtime/src/infrastructure/persistence/session-journal.ts) 写事务显式使用 READ COMMITTED，按根取得事务级 advisory lock 后，在下一条语句读取最新已提交的运行任务。外部事务使用其他隔离级别时拒绝新增占位，避免沿用等待锁之前的快照。[SQLite](../../packages/runtime-local/src/runtime/journal.ts) 复用 `BEGIN IMMEDIATE` 写事务。重放已提交命令不重新占位，回滚不遗留名额，恢复无需重建进程内计数。

[SessionProjectionContext](../../packages/runtime-core/src/hosts/fenced/session-lines.ts) 保留已提交视图与下一位置。宿主按游标补读其他 writer 提交的后缀，首次打开或读取较早位置时从头校验连续性与摘要。追加和重放使用同一行校验与 reducer。事务校验执行权和位置，提交 journal 与查询所需的行后公布视图。发布失败单独报告，消费者从已知位置补读。

同一次数据库提交同时保护语义事实和查询投影，完整历史供分支与审计读取。写入和冷恢复按当前事件定义严格校验字段。实时发布、写入和冷恢复均拒绝目录外的事件类型和终态。共享投影按提交复制有变动的表，检查通过后复用该次折叠的结果。旧前缀保持只读，提交失败时丢弃草稿。当前进程的投影可随 Session 上下文释放。

Session 当前设置通过 revision 指向不可变配置，每个 ModelRun 记录实际采样设置。相同设置的重复提交不分配版本，也不发送通知。更改配置只影响后续新采样，恢复已请求的模型调用时沿用原版本。模型与凭据的绑定、版本捕获和通知顺序见[采样与设置](agent-runtime.md#turnmodelrun-与设置)。

契约列出共享表、列、物理类型和事实顺序。云端另保存租约、工作区文件、沙箱归属和产物发布记录。显式发布由 Turn、attempt、tool call 和产物序号定位，文件保存事务记录对应的不可变 Storage revision。跨服务保存失败由文件所属流程对账。核对两端实现可从 [PostgreSQL 契约测试](../../apps/backend/services/runtime/src/infrastructure/persistence/schema-contract.test.ts)和 [Desktop journal 测试](../../packages/runtime-local/test/journal.test.ts)进入。

每个 Session 同时至多一个活动 Turn。每个 Turn 的 attempt epoch 唯一递增，租约和沙箱精确绑定 owner。工作区在实际准备时获取 generation，旧 writer 不能推进当前文件。共享 journal 校验 Call 身份和不可变输入。产物记录关联受执行权保护的文件版本。跨服务的结果由各自 owner 对账。

Cloud 恢复事务与 journal 写入事务都先锁定同一条 Session，再读取或锁定 Turn、attempt 和 lease。等待恢复不能先占住正在提交的 Turn 行。

admission `recoverySnapshot` 与完整 `recovery boundary` 都是上述权威行的 reconstruction snapshot，不复制 UIMessage transcript 或第二份可变状态机：前者与 physical attempt 原子持久化，仅用于完成 Host 准备；后者在 attempt 入口、每次 ModelRun 前及 live physical owner 进入 attached wait 前冻结，才允许模型或 Effect 继续。attached wait 不转移 ownership：原 owner 保留 workspace、process service 和 journal subscription，响应到达后在同一 attempt 上重新检查 next action。只有 owner loss 才由 fenced replacement 继承最后一个 durable 等待点；它不继承 PID、PTY、stream、输出 handle、内存 registry 或旧 Sandbox generation。恢复时交叉核对 Turn/attempt/journal/effect 与最后一个完整 boundary，并在进入模型前重新计算 context generation；stream chunk、Redis replay、provider response id、PID 与 Sandbox session id 都不能成为恢复真源。UIMessage 从 commit、Delivery、ContentPart、Call 与 CallResult 投影；客户端不能反向写入这份投影。

Interaction 结算沿用原 Turn，只有更换物理 owner 才增加 `session_turn_attempts`。已结算的 ModelRun、Call、Attempt 和 Effect 不能重置为运行中。同一身份重写不同参数时拒绝提交，未知结果的 Effect 只能对账或由显式新操作推进。

Chat 的数据库保存产品映射、用户记忆和消息评价，详见 [Chat 业务说明](../微服务/chat.md)。

Workflow 使用自管理 PostgreSQL World 和官方 schema setup；Runtime 业务迁移与 World migration 分开执行、备份和恢复。

同一 Runtime image 必须同时包含：

- server TypeScript source 与共享 runtime libraries；
- Nitro 编译的顶层 `.output`；
- sandbox controller 所需的 Docker/kubectl client；
- worker durable Job 与其冻结 capability。

角色启动命令分别为：

- server：`node --import tsx src/cmd/server/main.ts`
- worker：`node --import tsx src/cmd/worker/production.ts`
- sandbox：`node --import tsx src/cmd/sandbox/main.ts`

源码入口分别位于 `src/cmd/server`、`src/cmd/worker`、`src/cmd/sandbox`。worker 的开发入口负责加载 Workflow 开发产物；Nitro production build 生成 `.output/server/index.mjs` server，由 `production.ts` 在加载前固定 application-managed shutdown 模式。HTTP listener 与 Runtime bootstrap 各有一个明确 owner，但共享同一进程和 bundle lifecycle；不得从 bundle 外再次导入一份 bootstrap。`src/index.ts` role dispatcher、`RUNTIME_ROLE` 环境分支和 `/runtime/worker` 子包都属于禁止恢复的旧结构。

部署使用同一个 `runtime:<immutable-tag>`，但分别配置 readiness、资源和凭据。Sandbox controller 不挂 Runtime/Workflow DB secret。Server、worker、sandbox 可以独立扩缩；发布必须同时验证三角色构建，不能只验证 server。

独立 database 不等于独立故障域：同 PostgreSQL 集群仍共享容量和故障。World retention 覆盖活跃 Job、Hook 等待及恢复窗口；业务结果先持久化，不能靠仍未清理的引擎日志提供历史。备份恢复必须核对业务/引擎时间点和外部 operation，缺失 run 不自动触发重做。

Postgres World 是自托管 reference implementation。flow route 必须只接受受保护的内部 delivery，Gateway 不公开转发，业务 middleware 不得消费其请求体；不假定引擎自带鉴权或端到端加密。shutdown 保持 flow handler/数据库可用直到 `world.close()` 收口，再关闭依赖。并发、队列积压、补偿 backlog、未知结果与资源回收均需可观测。

durable Job 必须能跨正常部署继续：绑定 definition/release，兼容变更验证 replay；不兼容变更保留旧代码及其 delivery 路由直到旧 Job 收口。reference World 不自动提供版本路由；未验证该能力前采用兼容发布或停收 drain，不能用同一镜像标签掩盖恢复代码已经消失。

## 被否决方案

| 方案 | 结论 |
| --- | --- |
| 单独 `runtime-agent` | 本阶段不采用。server 内运行 loop 简化交接；未来若有资源/扩缩证据可拆进程，Session ownership 与协议保持不变 |
| 每个 Turn 使用 Workflow/WorkflowAgent | 否决。增加 replay、版本与 World 耦合，且普通 artifact/Bash 没有 durable Job 需求 |
| 保留独立 Executor/Sandbox 服务，Runtime 只做 facade | 否决。继续存在多执行 owner、独立数据库和跨服务胶水 |
| 三角色放在一个进程 | 否决。worker 的恢复/扩缩与 sandbox 的权限边界需要进程隔离 |
| Runtime server 同时用 Node 和 Go | 否决。单进程不混合语言；未来 Go 只作为独立 sandbox control-plane adapter |

## 实现与验证边界

事实入口：

- Runtime server 与 Turn host：[server entry](../../apps/backend/services/runtime/src/cmd/server/main.ts)、Session journal adapter 与 [agent application](../../apps/backend/services/runtime/src/application/agent)
- Runtime worker：[production wrapper](../../apps/backend/services/runtime/src/cmd/worker/production.ts)、[Nitro app and lifecycle owner](../../apps/backend/services/runtime/src/cmd/worker/app.ts)、[task application](../../apps/backend/services/runtime/src/application/tasks)、[workflows](../../apps/backend/services/runtime/workflows)
- Sandbox controller：[sandbox app assembly](../../apps/backend/services/runtime/src/bootstrap/sandbox-app.ts)、[engine](../../apps/backend/services/runtime/src/sandbox/engine.ts)
- 启动装配：[bootstrap](../../apps/backend/services/runtime/src/bootstrap)
- 进程配置：[config](../../apps/backend/services/runtime/src/config)；配置解析不属于 bootstrap，底层模块不得导入启动装配层
- Chat BFF：[HTTP composition](../../apps/backend/services/chat/internal/api/http/router.go)、[conversation projection](../../apps/backend/services/chat/internal/application/projection.go)
- 服务图：[services.yaml](../../services.yaml)
- K8s 三角色：[runtime base](../../infra/k8s/base/runtime)

完成门槛包括 Runtime/Chat tests 与 builds、三份 OpenAPI contract、transport codegen、fresh migration integration、service graph、K8s render、Single-VPS Compose、同一 Linux image 启动三个角色。类型检查或 mock 单测不能替代 Workflow World、Docker/gVisor/Kubernetes 与多进程故障验证。

当前实现已要求 Chat 与 Runtime 复用稳定 `request_id`。Runtime 先按 workload caller 与请求键查询既有 Session：同键同 canonical fingerprint 返回原结果，同键异参明确冲突；该键不含 tenant/workspace/user，也不把 workspace 当进程锁、并发锁或请求唯一键。durable task 的 `(owner_service, owner_ref)` 同时绑定 type 与规范化 payload。业务 task row 也是持久 dispatch intent：`start()` 结果未知时保持 queued，周期恢复可启动候选 run，首个 `claimTaskStep` 原子绑定唯一 run，其他候选在副作用前失败。

PostgreSQL integration case 需要启用集成环境。真实 Postgres World 恢复、Docker/gVisor/Kubernetes guest 生命周期和同一 Linux image 三入口启动属于部署验收项。

最低故障验收覆盖：创建映射中途崩溃、同键异参、跨 Session 引用、分页与追加竞争、断线后 step 补读、steer 与终态竞争、旧 owner 迟到写入、start 丢响应、step 重投、早到审批、取消/成功竞争、文件 CAS 冲突、保存失败回收及跨版本恢复。文档检查不能替代这些实现测试。

## 公开实践与适用边界

- [会话调度](../../packages/runtime-core/src/execution/session/program.ts)按 Session 日志恢复活动 Turn。[执行宿主](../../packages/runtime-core/src/hosts/fenced/fenced-actor.ts)管理当前执行者的资源。释放计算资源后，日志仍可独立回放。
- [AI SDK](https://ai-sdk.dev/docs/agents/overview)：复用模型/provider、标准消息、ToolCall、ToolResult、provider tool 与 UI stream 原语；本地工具执行和 durable Interaction 由 shared Runtime 拥有。
- [Workflow 幂等](https://workflow-sdk.dev/docs/foundations/idempotency)、[版本管理](https://workflow-sdk.dev/docs/foundations/versioning)：区分 run 去重与副作用幂等；接口必须核对安装版本，托管版本路由不能套用于自托管 World。
- [Postgres World](https://github.com/vercel/workflow/blob/main/packages/world-postgres/README.md)、[Hono integration](https://workflow-sdk.dev/docs/getting-started/hono)：验证自托管鉴权、shutdown、重投与官方构建路径。

三角色、Session 聚合、执行权限与上层业务状态的分界是本项目决策；公开实践用于验证边界，不替代代码和目标环境验收。
