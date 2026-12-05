# Session Runtime：单一执行内核与三运行角色

状态：**accepted and implemented**。三角色与 BFF owner 已存在；统一 Session journal、shared Session Kernel、Cloud/Desktop action drivers、审批和恢复入口均使用 Turn/ModelRun/Call/Attempt/Effect/Interaction 终态。旧数据库形状和旧 continuation 不是兼容边界。

决策键：如何让交互式 Agent loop、消息、Sandbox 与 detached durable Job 具有一个 owner，同时保持执行恢复与高权限计算的进程隔离？

工具执行与审批的精确状态机由 [工具执行、授权与阻塞交互](tool-execution-and-interactions.md)定义。

## 决定

`runtime` 是唯一云端 Agent 执行 app。它拥有 Session、messages、Turn journal、云端 execution/workspace 和 durable Job；Turn/ModelRun/Call/Interaction 内核复用 `@repo/agent-runtime`，与 Desktop host 共用同一状态机。`chat` 是 Web 产品 BFF，只拥有产品 conversation 元数据及 `conversation_id -> runtime_session_id` 映射。

Runtime 使用一个镜像、三个显式 command 入口。结构参照 Canvas 的 `cmd` 装配方式：入口负责选择进程角色和该角色配置，业务模块仍统一位于 Runtime 顶层 `api/application/domain/infrastructure`，不存在嵌套的 worker 子项目，也不通过 `RUNTIME_ROLE` 在运行时分支：

| 角色 | 端口 | 核心职责 | 隔离原因 |
| --- | --: | --- | --- |
| `runtime-server` | 8015 | Hono API、Session/messages、shared `SessionProgram` host、ModelRun、local calls、stream/interaction | 交互主路径；状态机在 shared package，不存在独立 `runtime-agent` |
| `runtime-worker` | 8011 | Nitro + Workflow，执行 detached durable Job、等待、重试和恢复 | 独立扩缩、部署恢复和长任务资源预算 |
| `runtime-sandbox` | 8014 | 创建、限制、查询与回收 Docker/Kubernetes guest | 单独 ServiceAccount/容器权限；不持有业务或 provider 凭据 |

三个角色复用 `runtime` image 和版本，但不共享进程内状态。生产分别部署 Pod/容器；本地分别启动三个命令。Sandbox guest 是 controller 创建的第四类临时 workload，不是 Runtime 服务角色。

配置同样按入口装配：server 使用 `getServerSettings()`，worker 使用 `getWorkerSettings()`，sandbox 使用 `getSandboxSettings()`；server/worker 只共享 PostgreSQL 基础解析。进程配置在启动时校验并缓存，业务层不得反向依赖 `bootstrap/`。不能为了“同一镜像”把三个角色的凭据、端口或启动校验合成一份全局配置。

```mermaid
flowchart LR
  Web[Web Chat] --> Chat[chat BFF]
  Chat --> Server[runtime-server\nHono + SessionProgram host]
  Server --> DB[(runtime DB)]
  Server --> Worker[runtime-worker\nNitro + Workflow]
  Worker --> DB
  Worker --> World[(workflow DB)]
  Server --> Sandbox[runtime-sandbox]
  Sandbox --> Guest[isolated guest]
```

## 交互 loop 与 Workflow 边界

每个 Turn 由 shared `SessionProgram` 的 durable projection 驱动，不是 Workflow run。`SessionProgram` 是内部唯一 next-action owner，公开 `SessionRuntimeHandle` 只允许宿主运行完整 `run()`；每个 `invoke-model` action 通过共享 ModelRun adapter 只调用一次 AI SDK 模型采样，再把官方 ToolCall part 接纳为 Runtime Call，由下一次 Kernel decision 调度 executor。AI SDK 内部的 `step` 只存在于 model adapter 边界，不拥有循环，也不进入 Runtime 领域或表名。AI SDK/provider 自己完成 provider tools，本地工具和阻塞 Interaction 则由 shared Runtime 持久化、调度和恢复。Host 只实现 journal、model transport、Effect executor、lease/fencing 和 UI sink；Delivery、context projection/compaction、tool admission 与 semantic finalization 由 shared Kernel 拥有。浏览器断线只影响订阅，不改变已经受理的 Turn。

Workflow 只用于必须跨进程、重启、部署或长等待继续的 durable operation；它不承载整个 Agent loop。durable operation 可以被 detached Job 消费，也可以由当前 tool call 持续附着直到终态。图片和视频生成采用后者：`generate_images` / `generate_video` 用稳定 owner identity 提交一次任务，断流后读取同一任务并重新订阅，直到生成结果发布为普通 Session file 才向模型一次性返回终态 `ToolOutcome`；它们没有模型可见的进度协议。模型在调用前用 `ask_user` 补齐缺失选择；Runtime 不再维护 storyboard、production projection、审批工作台或“提交后先跳过工具结果”的特殊路径。不得为了“可能耗时”把普通工具或整个 Agent loop 包进 Workflow，也不引入 `WorkflowAgent`。

Server 通过内部 role transport 调用 worker。Worker 先把幂等 task admission 写入 Runtime 业务库，再启动 Workflow；`owner_service=runtime` 与稳定 `owner_ref` 防止同一 tool call 重复创建任务。Workflow World 是引擎恢复数据，不是 messages 或 Job 业务真源，Runtime 代码不得查询 World 表来回答产品 API。

Worker 不可用时，普通 Turn 和 inline tools 仍可运行。确定未受理的提交可以失败；请求超时或响应丢失则必须按原幂等键查询，不能假定未受理，也不能换键重提。已有 admission 可以是 queued，不能伪装成执行中。Workflow step 的 at-least-once 语义不等于外部副作用 exactly-once；付费或不可逆操作必须使用稳定 operation ID、远端幂等键或可查询关联 ID。

Job admission 与 dispatch intent 必须在同一 Runtime 事务提交；worker 用持久派发记录恢复启动。`start()` 异常可能表示结果未知，不能直接记为确定失败。run 绑定在等待期间持续有效；重复 run 的唯一 claim 不能代替同一 run 内每次副作用的取消、冻结 execution capability 与幂等检查。完成/失败通过幂等 settlement 写入业务状态，reconciler 修复引擎终态与业务未收口的窗口，不能仅依赖内存 completion watcher。

审批和外部结果先结算持久 Interaction，再恢复 parked Turn；早到 decision、重复 settlement 和丢响应都按 subject/idempotency 对账。敏感副作用实际执行前重新验证 Call、accepted ApprovalPlan、Clearance、ExecutionPermit、冻结 capability 的 operation/resource binding 与取消状态。产品用户授权由上层 App 在签发 capability 前完成，Runtime 不在恢复中反查 tenant、workspace 或用户。未知付费结果进入 reconciliation，不能由默认 retry 再次收费。

## Session 与 Chat 边界

Runtime 内部 API 以 `/v1/sessions` 为根，由受信上层 App 的 workload identity 调用。Session 只保存 messages、run/stream 状态、工具结果、文件/Artifact 引用与执行关系；用户 memory、租户配额和产品领域状态不属于 Runtime Session。

一个宿主对象可以映射一个 Runtime Session；对 Web Chat 而言，该宿主对象是 product conversation。Runtime 不保存或理解 conversation 聚合，Session 才是全部执行事实的聚合根。messages、Turn、工具、审批、Job 与 workspace 都归属于 Session；独立状态机、分表或局部版本控制不改变归属。Chat 的 product conversation 是产品入口与展示投影，不是第二份执行会话。由外部 conversation identity 确定性派生的 Runtime Session ID 使用 128-bit digest，不以短哈希承担跨产品身份隔离。上层 App 根据自己的 tenant/workspace/user 模型校验映射与 membership；Runtime 只校验 workload caller、Session 关联和宿主签发的细粒度 capability，不接收或持久化这些业务 scope。

Chat 继续向浏览器提供 `/conversations` 产品 API：

- 创建时，Chat 先在本地预留产品会话并保存 Runtime 请求，取得 Session ID 后绑定映射；
- 查询和所有 conversation 子资源按映射转发；Chat 在边界把 Session 标识、资源 URL 和上下文分类投影为 conversation-facing wire contract，不能把 `runtime_session_id` 暴露给浏览器；
- Chat 负责列表、手动命名和项目/Canvas 绑定。共享 Runtime 在接收首条用户消息的同一笔提交里记录 `session.title-set`，两端从该事件读取自动标题。
- 分叉沿用同一预留与绑定流程，持久化请求指向源 Session 和消息。浏览器收到新 conversation ID 及来源标识；
- Chat 不持久化 messages、run journal、tool execution、Sandbox 或 Job；
- Chat 或其他产品宿主负责解析 Admin/Knowledge/Storage/Canvas 的业务授权，并向 Runtime 投影短期 capability；Runtime worker/sandbox 只消费 tenant-neutral 的 Session/资源能力。

Chat 与 Runtime 分别提交各自的 PostgreSQL 事务。创建和分叉按原请求键重试，Chat 从预留记录读取请求并绑定 Runtime 返回的 Session。删除先将本地映射置为 `deleting`，收到 Runtime 的 2xx 或 404 后才删除映射。远端结果未知时保留意图并记录错误，同一请求可以继续处理。这些顺序由 [Chat 用例](../../apps/backend/services/chat/internal/application/service.go)和[失败与重试测试](../../apps/backend/services/chat/internal/application/service_saga_test.go)约束。

手动标题优先于 Runtime 自动标题。自动标题取首条消息的文本或附件名，最多 80 个 Unicode 码点。Runtime 的 Session 投影随 journal 提交一起持久化。此处采用 Eve `execution/session/turn-step.ts` 的首条输入命名时机，以及 Codex `state/src/extract.rs::apply_user_message` 的默认标题语义。Codex `thread_set_name_response_inner` 和 Pi `AgentSession.setSessionName` 均先记录名称再向订阅者通知。这里将自动命名明确记录为 journal 事件，传输沿用现有的标题通知。产品宿主在每次 Agent run 前解析业务资源、模型、skills 与 plugins，把结果投影为 tenant-neutral 的 `TurnCapabilities = { provider, media, plugins, skills, memories, client? }`；其中 `memories` 只是上层已授权内容的冻结投影，不携带用户身份，`client` 只声明该 Turn 可用的非授权性浏览器执行端（例如可信顶层页面的 UI SDK bridge）。Runtime 只冻结并消费这份执行 capability，不把 `project_id`、`canvas_id` 或其他业务 binding 升级为 Session 元数据。产品 conversation 的创建/删除/查询始终经上层已授权映射，禁止直接信任客户端传入的 `runtime_session_id`。

Runtime PostgreSQL 与 Desktop SQLite 的基线重建范围仅限各自的执行数据库。当前部署使用 [Runtime 版本迁移](../../apps/backend/services/runtime/migrations)，已有数据库按已执行步骤升级。Desktop 打开既有 journal 时核验应用标识和 schema 版本，遇到不兼容的库会报错，保留原文件。

## Messages 查询与交互恢复

Runtime 必须提供按 Session 查询持久化 messages 的能力，包含稳定 message ID、顺序、Turn 关联和官方 AI SDK parts。详情读取当前选中分支的最新一页。更早页从游标指向的父消息沿同一祖先链倒查，期间追加消息或切换 selected leaf 不影响该游标。页内按祖先到子消息的顺序返回。页大小与读取预算见[历史读取决策](chat-stream-resumption.md)。Job、审批、文件详情按关联查询，不要求一次加载会话内所有资源。

持久化历史在没有在线 worker 或没有活跃 HTTP 流时仍可查询。Delivery、ContentPart、Call 与 CallResult 是语义事实，UIMessage 是它们的确定性读取投影，实时 delta 只是传输；delta 不成为新消息。复用官方消息协议，遵守 [stream 契约](../../schemas/streaming/chat-uimessage-stream.md)。浏览器断线后先从在线 attempt 的 materialized snapshot 接回 live SSE；本地 hub 缺失则从 PostgreSQL commit journal 同步到终态。两者都是传输/语义恢复，不能描述成恢复旧 Agent 进程栈。

materialized step snapshot、分支 revision 与终态必须一致衔接；查询竞争通过下一次权威补读覆盖，不从不完整 delta 猜测消息。Session revision 保护历史结构，不能让每个 token/Job 进度推进用户命令的共同前置条件。请求 admission 持久化 canonical request fingerprint；幂等查询先于新操作的版本检查，同一 `request_id` 只有 fingerprint 相同才返回原结果，同键异参拒绝。

同一 Session 最多一个 active Turn。直接发送、排队领取和分叉导入都由共享核心根据 Session 与 Delivery 生成 32 位 Turn ID。回执进入父 Session 的收件箱，在父 Turn 的 Call 和 Interaction 处理完后送入模型。父 Turn 已结束时，回执等待下一次显式输入。每个 Turn 的首次可见回复前，定向补充可中断尚未发出工具调用的采样。Turn 结束后，两端都由共享领取逻辑检查队列。steer 进入明确目标 Turn 的 inbox，queue 等待后续 Turn，二者不自动互换；accepted 不等于 delivered。待答工具或 Interaction 恢复同一 Turn。客户端只提交当前 waiting subject 的结构化 settlement，不能提交 server tool result、完整 assistant message 或覆盖 `toolCallId`。已提交的 UIMessage parts 始终以 journal 为权威。进程失联后旧 owner 的迟到写入由租约/执行代际拒绝。

上述投递边界沿用 Eve `f96304c72` 的 `harness/kernel.ts` 和 `harness/generation-steering.ts`：已发布的回复保护当前 Turn，工具输入保护当前采样。Agent 回执采用 Codex `1145028ae4` 的默认唤醒语义，`core/src/agent/control/completion.rs` 发出的结果带 `trigger_turn=false`，`core/src/session/input_queue.rs` 将其保留在邮箱。Codex 在 `core/src/context_manager/normalize.rs` 为中断的工具调用配对模型输出。本项目以 journal 为恢复依据。Runtime 撤下未返回工具结果的 Call 时，在结算提交中记录中止原因；重建模型历史时，同一 Call ID 的工具结果取该原因。已有工具执行结果保留其冻结的模型输出。

一个用户任务始终保持唯一 `session_turns.id`。Interaction settlement 不新建 Turn，也不依赖浏览器重放 assistant message。live physical owner 仍存在时，它结算 Interaction 后唤醒原 owner，不追加 `session_turn_attempts.attempt_epoch`。只有原 owner 已丢失并完成 fencing/cleanup 时，才为同一 logical Turn claim replacement attempt：Cloud 可以在回复事务中原子 claim；Desktop 必须先由 startup/wake recovery 建立 live `recovery` owner，再接受回复，不能用回复创建 attempt 或复用旧进程 service。`session_model_runs` 与 `session_calls` 保存模型签发事实， `session_execution_attempts` 保存实际执行 owner 和 authority。lease、execution 和 workspace writer 绑定当前物理 attempt；只有匹配 subject、clearance 和 epoch 的 settlement 可以推进 waiting Turn。

Turn admission 在同一事务写入 Delivery、Turn、physical attempt 和不可变、无 secret 的 `recoverySnapshot`。它保证 accepted 请求即使在 Host 准备前崩溃，也能被新 owner 识别为 provisional recovery，而不是因缺失 boundary 直接失败。snapshot 的 `contextSourceDigest` 冻结 skills、memory、媒体 catalog、client capability 和 canonical plugin projection，但明确排除 resolver 实例身份与 connection grants；首次 Host 准备写入的 `session_turn_plugin_snapshots` 是 logical Turn 的完整 plugin projection authority。宿主续期 secret-bearing capability 后必须先核对 digest，并把 fresh plugin projection 与该 Turn snapshot 比较，再准备或重绑 workspace。得到当前 generation 后，必须在首次模型或 Effect 前写入完整 `session_turn_recovery_boundaries`：`boundary_ordinal=-1` 是 attempt 入口，非负值是在每次模型请求前冻结的精确 step。完整 boundary 绑定 Session、history item/revision/digest、instruction/tool catalog/workspace digest、compactor version、remote binding，以及 provider/model、operation、reasoning、skills/plugin activation、单一 `authorizationMode`、非授权性 client capability 和 assistant item identity。tenant/workspace/user、派生的 sandbox profile 或产品 auth scope 不进入 snapshot/boundary；secret-bearing capability 由宿主在恢复前重新解析或签发。

Call 的稳定身份是 `(turn_id, call_id)`。executor 在进入 host code 前以当前 lease 原子 claim effect，并把 execution attempt 关联到不可变 Call。完整 canonical input digest 负责身份判等，redacted input 只用于观察。completed Call 可跨物理 attempt 返回已持久化结果；tool/input/authority 不一致直接冲突，任何结果未知的 started effect 都不能执行第二次。

`reconcileOrphanedRuns()` / Desktop startup recovery 对失去 owner 的 Turn 先锁定 journal owner、latest attempt 和 Effect 状态。Cloud replacement owner 必须先完成旧 workspace finalization/reconciliation，再刷新新 attempt 的 workspace digest 和完整 boundary，最后才进入 Kernel；旧 finalization 失败不能被吞掉后继续使用 stale generation。physical reconciler 只能做 ownership/fencing 与资源清理，不能自行选择语义下一步：

1. waiting Interaction 保持稳定等待；周期 orphan scan 不把它变成新的执行；
2. 旧 attempt 必须通过 exact epoch 的原子 ownership check 提交 interrupted/refused terminal facts；
3. 已存在 replacement attempt 时，旧 controller 的 semantic terminal write 被拒绝，但旧 Sandbox 清理仍继续；
4. outcome-unknown Effect 进入明确 reconciliation/terminal state，绝不猜测或重放副作用；
5. 恢复只加载最新 projection 并重新进入同一个 `SessionProgram`；Kernel 决定 `invoke-model`、`execute-call`、`await-interaction` 或终结 Turn。

恢复 runner 只接受已经事务 claim 的 physical attempt。它要求上层宿主续期 `TurnCapabilities`，并在 context projection 前验证 provider、plugin、skill、instruction、tool catalog、workspace、compactor 和 remote generation。它不透明续接旧 JavaScript、provider stream、进程或 shell，也不产生 `resume-next-step` / `regenerate-model` 私有命令。

Desktop 使用 SQLite 实现同一 journal 与 interrupted-attempt ownership contract；Cloud 使用 PostgreSQL 实现相同 contract。浏览器断线仍只释放订阅；显式 Stop 从 journal 中的 active Turn 判断所有权，包含等待子任务但没有 open Interaction 的 parked Turn。持久取消先在 Session-row ownership 下阻止 replacement/新执行，再传播 AbortSignal 和清理责任；若等待态在竞争中换了 attempt，取消方重读当前 owner，而不是把 stale-epoch 失败当作已经停止。

## Sandbox 边界

`runtime-sandbox` 可以与另外两个角色使用同一 Node 镜像，但必须独立容器/Pod、Service 和 ServiceAccount。它只接受 `runtime` workload token；guest 不获得 Runtime DB、Workflow DB、Storage、模型或 provider 凭据。

controller 通过 Docker 或 Kubernetes adapter 管理 guest。生产 K8s 使用 gVisor、独立执行 namespace、网络策略、配额和 egress proxy；缺失隔离条件时启动/执行失败，不回退宿主机。未来若需要预热池、跨节点调度、快照迁移或高密度编排，可在同一 role contract 后替换 Go control plane；Go 组件仍是计算 adapter，不成为 Session 或 Agent owner。

workspace 是 Session 的持久文件状态，guest 是临时计算资源。物理 guest 可在成功 finalization 后短时 retained，但执行权从不跨 attempt：Session 原子递增 `workspace_generation`，guest 的 process/file/snapshot/retain/destroy control 必须在同一操作内校验 `{ session_id, run_id, attempt_epoch, workspace_generation }`。命令以稳定 operation ID 创建/查询，响应丢失先查原命令；checkpoint 必须协调活跃写入。Job 如需文件计算，使用不可变输入与独立输出区，发布时按路径/revision CAS，冲突保留候选结果，不能覆盖用户或前台的新修改。

云端委派沿用 Codex 的执行环境继承。根 Session 持有实际 guest，子任务和孙任务带自己的 Turn attempt 加入该 guest，共用同一个工作目录。每个成员的命令、取消和释放按自己的 attempt 校验。根 Session 负责工作区恢复与最终发布；Interaction 或运行中子任务让 Turn park 时，根 owner 写入完整 recovery boundary 后继续持有环境并等待 journal 活动。发给该 live owner 的 Interaction 回复或任务结果直接投递，同一 physical attempt 继续执行。只有 owner loss 才先终止并 fence 旧进程 authority，再由 replacement attempt 从 durable boundary 恢复；replacement 不接管旧进程句柄。

`wait_agent` 从当前 journal 位置订阅输入。投递给当前 Turn 的 follow-up 或子任务寄回的消息可以唤醒等待。排到下一轮的用户消息保留在队列中。

清理责任必须持久化，server/controller 重启后仍能完成 finalization、retain 或 fenced destroy。成功路径冻结 workspace、提交 Storage/effect、`retain_scope` 后，attempt 才能以 `retained` 终态释放；保存或 retain 失败保持 `finalizing` 供 reconciler 重试。物理硬期限与容量回收仍有界，达到期限不得伪造保存成功。关闭 Session 拒绝新输入与 Job，取消未完成执行，保留历史和资产；删除是独立操作。fork 只复制完整历史切点及对应文件快照，不复制 guest、live Job、审批授权或副作用执行权。

## 数据与部署

### Runtime server 数据库采用绿地建模

Runtime PostgreSQL 从 `v1.0.0.0` 基线顺序应用版本迁移。它一次建立 logical Turn/physical owner、immutable settings、ModelRun、ContentPart、recovery boundary、Call、CallResult、ExecutionAttempt、Interaction、Response、PermissionGrant、Effect、Task、ChildSession、ContextChange、workspace/finalization 与 artifact facts；不存在运行时兼容链。ApprovalPlan 在 Interaction 打开时冻结 exact action/authority/policy/sandbox binding；Clearance 从已接受 Interaction 与该 binding 派生，running Attempt 再签发进程内 ExecutionPermit，三者都不另建可写真源。

云端 PostgreSQL 和桌面 SQLite 使用同一份[持久化契约](../../schemas/runtime/persistence-core.json)。`session_commits` 按 Session 内的位置追加，一次状态转换的事实在同一事务提交。Turn、ModelRun、Call、Interaction 和正文的关系投影随提交更新。UIMessage 和 transcript 从这些事实重建。

活跃 Session 在共享的 [SessionProjectionContext](../../packages/agent-runtime/src/session/live-projection.ts) 中保留已提交视图与下一条 position。宿主读取数据库头部，按游标补读其他 writer 提交的后缀；首次打开或读取早于当前游标的位置时，从头校验连续性与 digest。一次追加由同一个 reducer 产生新视图和实际变动的行，包括 ModelRun 对 Turn 的计数、工具调用关联和子会话投递坐标。宿主在原有 ownership 和 position 校验下提交 journal 与这些行，事务成功后公布视图。commit observer 或 transport publication 失败通过独立错误通道报告，不能逆转 durable commit 或让调用方误以为 append 失败；失败时仍可从上次已知位置补读。

这里沿用 Eve `2a0e63c44` 的 `harness/session-machine/current.ts::recordPublishedLine` 及 `execution/publish-session-events.ts::reconcilePublishedSessionLines` 的实时推进与后缀对账；Codex `8e5955ebab` 的 `core/src/session/mod.rs::record_conversation_items` 与 `session/rollout_reconstruction.rs::reconstruct_rollout` 区分运行态历史与恢复重建。pi `edfe6b2ef` 的 `core/session-manager.ts::_appendEntry` 在写入失败时恢复索引。此处的数据库提交同时保护语义事实和查询投影，完整历史供分支与审计读取。当前进程的投影可随 Session 上下文释放。

Session 当前设置、Turn 下一次采样的设置和已执行 ModelRun 的设置分别绑定明确的 revision。Web 端一次设置请求在同一事务内追加设置并推进有效指针，历史回复的模型归因由生成它的 ModelRun 决定。

契约列出共享表、列、物理类型和事实顺序。云端另保存租约、工作区文件、沙箱归属和产物发布记录。显式发布由 Turn、attempt、tool call 和产物序号定位，文件保存事务记录对应的不可变 Storage revision。跨服务保存失败由文件所属流程对账。核对两端实现可从 [PostgreSQL 契约测试](../../apps/backend/services/runtime/src/infrastructure/persistence/schema-contract.test.ts)和 [Desktop journal 测试](../../apps/frontend/apps/desktop/test/journal.test.ts)进入。

当前由数据库约束/事务承担的不变量包括：每个 Session 至多一个 `waiting/running/cancel_requested` logical Turn；每个 Turn 的 attempt epoch 唯一且递增；每个需要 guest 的 attempt 原子取得更大的 Session workspace generation；lease、step 和 Sandbox 精确绑定 attempt；tool-call identity 只在 logical Turn 内稳定且输入不可变；live workspace path 在 Session 内唯一，旧 writer/attempt 不能推进当前文件；artifact occurrence 在受执行权保护的事务中记录发布的文件版本，发布内容相同的文件复用既有 revision；只有持有完整 immutable boundary 且 generation 未漂移的 replay-safe attempt 才能 claim recovery。跨 Storage/Sandbox/Workflow 的结果继续通过 intent + reconciliation 收敛，不伪造跨服务事务。

Cloud 恢复事务与 journal 写入事务都先锁定同一条 Session，再读取或锁定 Turn、attempt 和 lease。等待恢复不能先占住正在提交的 Turn 行。

admission `recoverySnapshot` 与完整 `recovery boundary` 都是上述权威行的 reconstruction snapshot，不复制 UIMessage transcript 或第二份可变状态机：前者与 physical attempt 原子持久化，仅用于完成 Host 准备；后者在 attempt 入口、每次 ModelRun 前及 live physical owner 进入 attached wait 前冻结，才允许模型或 Effect 继续。attached wait 不转移 ownership：原 owner 保留 workspace、process service 和 journal subscription，响应到达后在同一 attempt 上重新检查 next action。只有 owner loss 才由 fenced replacement 继承最后一个 durable 等待点；它不继承 PID、PTY、stream、输出 handle、内存 registry 或旧 Sandbox generation。恢复时交叉核对 Turn/attempt/journal/effect 与最后一个完整 boundary，并在进入模型前重新计算 context generation；stream chunk、Redis replay、provider response id、PID 与 Sandbox session id 都不能成为恢复真源。UIMessage 从 commit、Delivery、ContentPart、Call 与 CallResult 投影；客户端不能反向写入这份投影。

一个用户任务只有一个 `session_turns.id`。Interaction settlement 沿用该身份；只有更换物理 owner 时才追加 `session_turn_attempts`。`session_model_runs`、`session_calls`、`session_execution_attempts` 和 `session_effects` 不允许恢复时把 terminal row 重置为 running；相同 identity 的异参写入直接冲突，unknown effect 只有对账或显式新操作可以推进。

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

- [Anthropic Managed Agents](https://www.anthropic.com/research/managed-agents)：借鉴 Session、harness、Sandbox 的生命周期分离；会话聚合与计算隔离可以同时成立，不照搬托管内部保证。
- [AI SDK](https://ai-sdk.dev/docs/agents/overview)：复用模型/provider、标准消息、ToolCall、ToolResult、provider tool 与 UI stream 原语；本地工具执行和 durable Interaction 由 shared Runtime 拥有。
- [Workflow 幂等](https://workflow-sdk.dev/docs/foundations/idempotency)、[版本管理](https://workflow-sdk.dev/docs/foundations/versioning)：区分 run 去重与副作用幂等；接口必须核对安装版本，托管版本路由不能套用于自托管 World。
- [Postgres World](https://github.com/vercel/workflow/blob/main/packages/world-postgres/README.md)、[Hono integration](https://workflow-sdk.dev/docs/getting-started/hono)：验证自托管鉴权、shutdown、重投与官方构建路径。

三角色、Session 聚合、执行权限与上层业务状态的分界是本项目决策；公开实践用于验证边界，不替代代码和目标环境验收。
