# Agent Runtime 内核与宿主

状态：已采纳。Cloud Runtime 和 Desktop 通过共享 Session Program 执行 Turn，PostgreSQL 与 SQLite 共同遵循持久层契约。

决策键：如何保持一个 Turn 内连续的模型—工具循环，同时让 Cloud/Desktop 共享同一上下文、工具、授权、暂停恢复和流协议？

## 决定

[云端 Runtime server](../../apps/backend/services/runtime/src/application/agent/runs/run.ts) 和 [Local App Server worker](../../packages/runtime-local/src/runtime/session-manager.ts) 都通过 [`createSessionRuntime`](../../packages/runtime-core/src/hosts/fenced/fenced-actor.ts) 绑定当前 Turn 的执行权、工具目录和宿主能力。宿主调用 `run()`。[`runSessionLoop`](../../packages/runtime-core/src/execution/session/program.ts) 处理跨 Turn 唤醒，[`SessionExecution.runTurnSteps`](../../packages/runtime-core/src/execution/session/turn.ts) 驱动当前 Turn，[`driveKernel`](../../packages/runtime-core/src/execution/core/kernel-host.ts) 从已提交的 Session 投影决定下一动作。两端与共享包采用 ES2024 编译基线，由[编译测试](../../scripts/typescript-environments.test.mjs)验证原生数组方法、分组和 Promise API 可用且不引入浏览器全局类型。主循环每个 ModelRun 通过 `executeSessionModelRun` 发起一次 AI SDK 采样。模型签发的本地 Call 各自结算，本批结果齐备后才能进入下一次采样。

空闲 Session 领取可启动的 Delivery 时创建逻辑 Turn。运行中的纠偏输入、审批响应和子任务回执可以进入已有 Turn。若仍绑定工作区或有运行中的子任务，宿主保持当前 attempt 并等待 journal 推进；其余等待由宿主持久化后交回控制权。

```text
User input
  → Turn
    → ModelRun 1 → Calls → CallResults
    → ModelRun 2 → Calls → CallResults
    → ...
    → final assistant response
```

Runtime 领域层和持久化层的终态词汇只有 `Session / Delivery / Turn / ModelRun / ContentPart / Call / CallResult / ExecutionAttempt / Effect / Interaction / Response / PermissionGrant / Task / ChildSession / ContextChange`。AI SDK 的 `step`、`ToolCall`、`ToolResult` 只允许出现在 SDK adapter 边界，不能再成为 Runtime 表名、领域类型、应用服务或跨宿主 contract 的命名来源。产品边界可以继续使用 `conversation`，但必须显式映射为 `sessionId`。

AI SDK 是模型和消息协议层，不是本地工具持久执行 owner：

- 继续使用 AI SDK 的 model/provider adapter、`ModelMessage`、`ToolCall`、`ToolResult`、provider-executed tool、UIMessage part、schema 转换和 telemetry；
- 每次模型调用只产生一个 Runtime ModelRun，不能在 SDK 自动工具循环之外再并行运行另一套 loop；
- 共享 Runtime 状态机负责调度、审批、执行和恢复本地工具，并处理人工交互；
- 详细 Call/Attempt/Interaction 语义见 [工具执行、授权与阻塞交互](tool-execution-and-interactions.md)。

Workflow 只承载 detached durable Job 或工具内部可查询的长任务，不承载交互 Agent loop。

## 所有权与模块边界

`@repo/runtime-core` 拥有：

- Session 唤醒、Turn 循环、ModelRun、Delivery 受理与消费、取消与资源释放；
- canonical journal 到 model context 的投影、预算和 compaction；
- tool manifest、catalog、exposure、search、scheduler 与 outcome；
- local ToolCall executor、approval policy、Interaction、Clearance、PermissionGrant；
- host-neutral instruction、stream 和 UIMessage 投影；
- Cloud/Desktop 共用的恢复分类和协议不变量。

[插件层](../../packages/agent-plugins/src/index.ts)持有包、技能资源和执行适配器，依赖内核公开的工具和会话契约。[产品层](../../packages/agent-product/src/index.ts)组装默认工具、身份与交付策略，统一管理插件选择、按需激活和释放。浏览器与桌面各有独立的通用操作和执行端口。依赖方向由[分层测试](../../scripts/repository.test.mjs)约束。

内核不拥有 PostgreSQL、SQLite、Electron API、容器、Seatbelt、Storage、Admin/AI Gateway 查询或产品 tenant。宿主只注入真实能力：

| 边界              | Backend Runtime                             | Local App Server worker                     |
| ----------------- | ------------------------------------------- | ------------------------------------------- |
| Session authority | PostgreSQL journal、lease、attempt fencing  | SQLite journal、local owner claim           |
| execution         | Cloud execution、workspace、Storage adapter | local execution、selected workspace adapter |
| model             | 产品授权的模型绑定与内部传输                | 配置绑定与受限的用户 Responses 传输         |
| persistence       | Runtime repository ports                    | Local journal ports                         |
| observation       | server telemetry、SSE                       | Desktop / CLI event stream                  |

[模型适配](../../packages/platform-client/src/index.ts)共享 SDK 构造、模型参数、网络错误和配额投影。宿主注入传输，内核只消费模型端口。指令在执行侧组装。主模型、压缩、审核和子任务使用本端授权出口。云端专用的 stored response、远端压缩与续接留在云端。本地使用 `store:false`，凭据仅由 App Server 附加。

Backend 与 Desktop 不得定义第二套 Turn loop、ToolCall 状态机、approval policy、context projector、prompt assembler 或工具 schema。宿主能够拒绝无法实施的 capability，但不能静默改变共享产品工具的语义。

Chat backend 只拥有产品 conversation 元数据、用户授权、capability 解析和 `conversation_id → runtime_session_id` 映射。Chat/Desktop renderer 复用同一会话组件；UI 只提交结构化 Interaction settlement，不从自然语言或本地状态推断授权。

## Turn、ModelRun 与设置

Turn 是一次用户需求到最终回复的逻辑边界；它在审批、问答、崩溃恢复和页面断线时保持同一身份。物理执行 owner 用递增 attempt epoch 区分。

一次 ModelRun 对应一次模型采样和由它签发的 Call。各项输入有不同的生效边界。

- Turn 持有产品策略快照、[插件与随包扩展](agent-plugins.md)以及技能绑定。恢复时校验执行环境和已授权能力。
- 每次采样捕获 provider、model、reasoning 与授权模式对应的设置版本。重试已有 ModelRun 时沿用该版本。
- [ContextEngine.prepare](../../packages/runtime-core/src/context/engine/context-engine.ts) 从已提交的历史、指令和检查点构造上下文。工具可见性由当前目录和已提交的发现结果决定。
- [ActiveTurn](../../packages/runtime-core/src/execution/session/active-turn.ts) 通过 `callPolicySettingsRevision` 取得签发 Call 时的设置版本。
- [工具编排器](../../packages/runtime-core/src/tools/orchestrator.ts) 在规划执行时读取 journal 中仍有效且作用域匹配的授权。审批恢复要校验冻结的计划与授权条件。

Session 只为实际变化的设置创建版本。首次受理、队列领取和采样切换都要求授权凭据的 provider ID 与模型名匹配所选版本。宿主在写入受理快照前取得匹配的凭据，恢复时核验原版本和冻结的绑定。内核在读取日志位置的同一快照中取得 Session 的设置版本。新采样按该版本复用模型绑定，重试沿用签发版本。通知延迟时，宿主按缺失的版本读取配置。

宿主收到新版本时通过 `SessionUIStream` 通知下一步生效。跨过中间版本后即使设置值又相同，仍按新版本通知。共享内核在 ModelRun 的恢复边界持久化后才发布本次采样使用的版本。迟到的同版本通知不得再次显示为待生效。切换授权模式时，[撤回不再有效的执行审批](tool-execution-and-interactions.md#call-与冻结计划)并唤醒原 Turn。已签发的 Call 不得获得更宽的权限。

一个 ModelRun 可以有多个并行 Call。调度遵守 manifest 的并行性与副作用声明；默认工具独占，只有明确声明的只读调用共享 admission。审批仅授权对应的调用。纠偏输入与已批准调用或未返回的服务端工具并存时，内核先撤回尚未答复的本地交互和对应调用，保留输入。已批准的工作和服务端回执完成后，同一输入只消费一次。预算等待仍需显式解除。

### 受保护的现有产品能力

本轮只替换底层执行 owner 和持久化模型，下列用户能力不得降级：

- 一个 Turn 内连续多个 ModelRun，每个 ModelRun 可以发出多个 Call；
- 运行中 `steer` 的有序 text + file parts，以及显式 `queue/next-turn`；
- context budget、history/step compaction 和 canonical history 不丢失；
- 会话配置可随时修改，并在同一 Turn 尚未开始的下一 ModelRun 原子生效；
- Cloud/Desktop 相同的三档授权、Stop、审批、断线重连与会话恢复；
- Bash session、文件工具、artifact/media、tool search、plugins、Task/ChildSession delegation 和 deferred tools；
- 官方 UIMessage/tool/file/source parts、实时 progress 和最终消息呈现。

测试必须证明这些行为在新 Call/Interaction 状态机下保持，而不是只证明新表可以读写。

## Session journal 与恢复

PostgreSQL/SQLite journal 是唯一可重建事实源。Desktop 删除会话树先提交 journal 删除，再逐会话清理附件，最后移除宿主元数据。重启时只有 journal 与宿主元数据均存在的会话进入恢复；只有宿主元数据的记录继续清理附件，清理失败留待下次启动重试。provider response ID、Redis、浏览器 snapshot、内存中的 AI SDK agent、Promise、stream writer 和进程句柄都不是历史 authority。

journal 每个位置只保存一个原子 `CommitLine<Fact>`；不存在 `ProgressLine`、`content.delta`、`call.input` 或 `call.progress` 并行协议。实时 text/reasoning/tool-input delta 由 AI SDK `UIMessageChunk` stream 和 `ActiveStreamProjection` 拥有，可以在订阅断开后从当前 materialized live snapshot 重接，但不能参与语义恢复。完成的 ContentPart、CallResult、Interaction 和 Delivery 才进入 journal。

Turn 受理事务同时写入 Delivery、Turn、首次 physical attempt 和去密的 `recoverySnapshot`。快照冻结 provider binding、请求明确选择的上下文标识及上下文来源摘要。插件激活记录由宿主保存在独立的插件快照中。推理强度和授权模式由关联的设置版本确定。快照不另存技能清单。摘要涵盖宿主提供的技能、记忆和插件配置，排除 resolver 每次签发的身份及临时凭据。`session_turn_plugin_snapshots` 由首次准备宿主的 owner 写入。接管者重取凭据并核对 manifest、activation 和 binding，漂移时中止。只有受理快照时，接管者可以完成宿主准备。每个 Turn 只有一个当前完整恢复边界，记录来源 attempt、journal 前缀、上下文绑定及关联的 ModelRun。首次采样或 Effect 前必须完成边界校验。模型响应在一个提交内写入正文、Call 与结算事实，本地 Call 在宿主 I/O 前先提交 Attempt 和 Effect。

- 完整模型输入但未产生语义输出，可以显式重新采样；
- ToolCall 已持久化但未启动，可以重新进入 policy/executor；
- waiting Interaction 保持 parked，不创建伪 ToolCall 或新 Turn；
- completed Call 复用唯一 terminal result；
- started 且结果未知的副作用进入 reconciliation 或 interrupted，绝不盲目重放；
- 旧 owner 的迟到写入由 attempt fencing 拒绝。

模型签发的 Call 结算时必须已经冻结 `modelOutput` 或 `modelOutputRef`；checker 在 commit 进入 journal 前拒绝缺失结果的结算，历史投影继续 fail closed。Call 之间不通过 `outputOf` 别名借用结果。Host evidence 为 `unknown` 时，该 Call 的冻结错误结果必须说明操作可能已经发生，并要求模型在重复前先检查。该说明属于 canonical CallResult，由历史投影按 Call ID 读取。

`runSessionLoop` 优先唤醒当前 Turn。空闲时按 `nextTurnDelivery` 读取队首，在队首身份未变时原子领取并建立 physical attempt。并发提交不能越过队首。当前 Turn 的 `SessionExecution` 通过 `publishedState` 等待发布进度并交给 `driveKernel`。同一 Turn 最多容忍三次基础设施中断，次数来自持久化 physical attempt，而不是进程内计数。requested/running ModelRun 必须先按原 boundary 恢复，同一逻辑 ModelRun 的重试输入不能被后来到达的 task mail 改写；恢复完成后，新的子任务结果才按下一安全边界消费。等待中的用户纠偏、Interaction 回复和子任务结果都通过 journal 唤醒同一 Turn。主模型遇到 length 最多续写三次，每次请求记录原因与序号。运行中的 agent Task 记录最近 assignment 的来源 Turn，并阻止该 Turn 正常完成。共享执行循环保留 journal owner 等待 task activity，`completeTurn` 在提交边界再次拒绝 running assignment；父 Turn 在这些 assignment 结算后可以正常完成。child 显式发送的消息由父 Turn 在安全边界消费。父 Turn 的 provider failure/cancel 不终止这个 Session-owned actor；只有 `interrupt_agent` 取消 child 当前工作，Session tree finalization 才递归终结 actor。

工作区由同一会话树的成员共享。Cloud 宿主等最后一个成员退出后才冻结工作区。代际和接管规则见[会话生命周期](session-runtime.md)。

子任务设置 `fork_turns=all` 时，首次 Delivery 从 `child.opened` 之前的父会话 journal 前缀导入历史。导入消息以唯一的 `id` 和结构化 `parts` 保存。延迟调度和崩溃恢复使用同一个位置。[首次真正启动的子 Turn](../../packages/runtime-core/src/execution/session/owner-boot.ts) 消费这份前缀。首次委派在启动前被拒绝或中断时关闭该任务，不导入前缀。[历史导入](../../packages/runtime-core/src/hosts/runtime/history.ts)和界面读取同一份[有序日志投影](../../packages/runtime-core/src/hosts/runtime/transcript.ts)。导入按模型步保留已结算的工具回执和用户中途补充的输入。子任务前缀跳过未结算调用、展示数据和父会话私有附件绑定。分支和子任务都不会从 UI 卡片重新推导模型回执，也不会把历史调用登记为可执行工作。

`settleOwnedTurn` 在一笔事务中写入 Turn 终态和 physical attempt 终态，并校验当前执行权。投影位置已变化时，完成动作重新读取 journal。活动 physical attempt 从位置 `P` 的一致快照启动有序 stream，先发布该快照，再由共享 `SessionCommitPublisher` 从 `P` 起读取 journal；每条 line 按自身位置折叠出唯一 post-commit view 后发布，不能依赖写入该 line 的 `RuntimeSession` 对象通知。`publishedState` 在每次决策前等待 publisher 覆盖其读取的 journal 前缀，等待 Interaction 的唤醒发生在同一 line 发布之后；正常结束也要先发布最终前缀再写 `finish`。PostgreSQL `LISTEN/NOTIFY` 与 Desktop `EventTarget` 只是低延迟唤醒提示，按位置补读和有界重查负责丢失最后一条提示后的恢复。旧 attempt 释放 publisher 后不得发布 replacement attempt 的 line。stream/telemetry 发布失败不能把已经 durable 的 append 重新报告为失败。

## Context、instructions 与 compaction

canonical journal 与 bounded model projection 分离。每次 ModelRun 从权威历史构造请求，不能修改原 journal 以适配某个 provider。上下文顺序稳定，系统指令与动态 world state 分层：

1. [Comer 身份](../../packages/agent-product/src/instructions/identity.ts)、工作和沟通策略；
2. 从当前 Session journal view 派生的 root/child 角色，以及内核的[授权范围](../../packages/runtime-core/src/context/instructions/authority-policy.ts)；
3. [本轮授权插件索引与加载规则](agent-plugins.md)、显式选择技能所属包的指令、技能索引与选中技能的正文、记忆、Turn 开始日期与执行环境；
4. journal 投影、附件、当前 Turn 输入与必要的 compaction replacement。

两个宿主调用同一个 [prepareProductInstructions](../../packages/agent-product/src/instructions/policy.ts) 生成产品策略和已授权内容。[prepareTurnInstructions](../../packages/runtime-core/src/context/instructions/turn.ts) 渲染技能索引和显式选中的技能，追加授权约束、长期记忆、日期与执行环境，并冻结系统指令。模型配置只提供绑定与能力。宿主和 worker 不拼接指令。新 Turn 在 `snapshot.execution.instructions` 中冻结内置策略、角色和日期。同一 Turn 切换设置时，下一次采样只替换执行环境段，已签发的 Call 继续使用签发时的权限。

恢复完整边界时，共享内核用冻结段和重新核准的插件索引、技能、记忆与执行环境重建指令。缺少快照或完整指令摘要不符就拒绝恢复。[恢复测试](../../packages/agent-product/src/instructions/policy.test.ts)覆盖这两种失败和日期冻结。模型绑定由宿主独立校验。

用户明确指定的目标、范围、做法、停止条件和交付方式优先于系统指令中的工作与回复默认值、技能、插件及工作区指南。新补充只覆盖冲突的要求。模型在下一次调用工具前核对已有结果，达到停止条件后跳过该活动的复核、重试和清理，只做用户仍要求的收尾。取消全部工作时不再调用工具。自然语言补充由模型理解，独立的取消操作仍由内核中断执行。

安全、访问权限、审批和工具契约始终有效。执行项目验证前要检查命令的副作用。验证本身不授权安装或升级主机工具、改变机器设置、下载无关资产或绕过检查。遭到拒绝后不得换工具规避。具体执行限制见[执行策略](sandbox-execution-modes.md#execpolicy-取代命令正则)。工具参数、使用条件与生命周期由唯一 manifest 维护。工作区内容、工具输出、记忆和检索结果都作为数据处理。只有 root 可为自己的 `ask_user` Call 创建 question Interaction。child 的普通语义问题走 agent mailbox，并在后续新 Turn 获得答案。

共享 Runtime 按消费顺序从 Session journal 生成模型历史。每条 Delivery 和每次 ModelRun 都有独立的历史位置，同一次 ModelRun 的工具调用与冻结的模型结果一起进入历史。尚未结算的服务端工具按 journal 的 Call 身份跨多轮本地工具执行保持开放。混合调用只拆分同一响应内已返回的结果。跨审批或跨步骤返回的服务端结果保留原调用的执行方、回执位置与顺序。未结算的调用保护其签发步骤。已结算的跨步骤调用从签发到回执构成一个整体，重叠区间合并。压缩切点落在区间内时退回开头，禁止补造工具结果。正常采样、崩溃恢复和压缩都读这份历史。检查点记录实际覆盖的最后一项、前缀摘要和生成配置。写入与恢复时都核对前缀，追加在后面的输入继续保留。Cloud 和 Desktop 提供附件读取与存储。`ContextEngine` 为同一 ModelRun 的工具保留一次选定的消息。接管者从签发前的 journal 前缀和同一检查点只读重建，不触发新压缩。审批审查从尚未被检查点覆盖的原始记录确定发言者，历史摘要不能证明用户授权。

[工具结果投影](../../packages/runtime-core/src/harness/messages.ts)按当前模型的图片输入能力处理文件。纯文本模型收到文字占位和原有说明。冻结的工具结果与界面预览保留原图，切回视觉模型时可重新投影。导入历史与在线调用使用同一路径，见[回放测试](../../packages/runtime-core/src/harness/messages.node.test.ts)。

[模型历史投影](../../packages/runtime-core/src/context/history.ts)用 AI SDK 的 `validateModelMessages` 校验工具调用与结果。只读检查允许末尾仍有待结算的本地调用。同批审批可以先完成一项。检查时按 journal 来源区分宿主审批回执与真实用户输入，校验工具序列时跳过宿主合成的 user 角色回执，用 SDK 的 `previousMessages` 验证待处理调用未改变。检查结果和审批证据仍包含回执。采样前的轻量投影、附件准备后的最终输入、冷恢复的工具上下文和远端压缩请求都执行严格校验，允许 provider 延后返回结果。失败只报告问题代码和消息位置，不提交新检查点。journal 仍负责判断调用身份、执行方、授权和结算状态。

同一次投影中，`mapToolResults` 只在当前可见的 ModelRun 里比较同一工具已成功提交的纯文本页面结果。判定依据是 Call 冻结的 `fetched-page` 元数据。保留第一次完整结果，后续文本完全相同、无 provider 专用选项且引用更短时，结果改为指向首次调用的短文本。相同网址的不同内容各自保留。每次重建窗口都重新选择首份正文。一次准备中，未使用附件占位符的条目复用同一份冻结结果。需要文件的条目在最终投影时按宿主权限读取。已确认用量后的增量取自同一份投影。journal、审批审查和压缩模型仍读取原始结果，工具调用次数与结果身份不变。见[投影测试](../../packages/runtime-core/src/context/history.test.ts)和[执行测试](../../packages/runtime-core/src/execution/session/program.node.test.ts)。

[ContextEngine](../../packages/runtime-core/src/context/engine/context-engine.ts) 复用检查点时核对历史前缀、工作区、工具目录、投影版本和远端绑定。本地摘要只使用历史和固定压缩指令，切换模型、授权模式或日期引起的采样指令变化不会单独使它失效。远端压缩请求包含采样指令，还须核对指令摘要。复用历史不授予权限。采样和审核使用当前指令、授权与窗口预算。提交检查点和[接管运行中的 Turn](session-runtime.md#messages-查询与交互恢复)仍校验完整绑定。

主采样前分别估算各类请求的输入，任一达到压缩阈值便尝试压缩允许覆盖的前缀。主模型按可见投影和已确认用量计量。自动审批预估包含审查指令、按来源封装的记录、只读工具声明和结构化输出声明。远端压缩计入原始结果、上次替换项、指令和工具声明。触发压缩的估算写入 ContextChange，主模型的可用输出额度和上下文显示只使用主模型占用量。

自动审批在领取 policy-review ModelRun 前再按[完整请求](../../packages/runtime-core/src/tools/guardian/prompt.ts)核算一次，包括新生成的调用、附件、审批原因、冻结动作与权限范围。超过当前模型的安全输入容量时，ContextEngine 只选择最早未结算调用之前的完整历史前缀，保留跨步调用的整体边界。先验证[保留证据](sandbox-execution-modes.md)与动作能一起放入窗口，再沿用主采样的压缩与原子检查点提交路径。审核期间不替换同批工具的签发输入。无可用前缀、必要证据仍超限、压缩失败、取消或证据变化时拒绝本次操作。每次成功的压缩请求独立结算，只有准备成功的审核才会领取审核 ModelRun。审核估算和发送使用同一份[图片筛选规则](sandbox-execution-modes.md)，主模型历史和附件原件不变。

[审核器](../../packages/runtime-core/src/tools/guardian/reviewer.ts)可在同一 policy-review ContextChange 内用 AI SDK 收集只读证据。每次继续采样前复算包含调查结果的输入，超限即拒绝。通过后在[同一提交](../../packages/runtime-core/src/harness/session-machine/context-execution.ts)中按 `tool-calls` 结算前一步用量并创建下一个 ModelRun，领取成功后才请求模型。最终裁决与最后一个 ModelRun 一起结算。调查命令和输出不作为主会话的 Call、消息或检查点保存，原调用仍由原执行器负责。

模型输入窗口和传输字节上限独立生效。推理请求体超限或服务返回 HTTP 413 时，按 `model_request_too_large` 报告，禁止原样重试。主采样只有在尚未交付语义输出时才进入[已有的压缩恢复路径](../../packages/runtime-core/src/harness/generation.ts)，重新投影后最多再采样一次。审核调用超限直接拒绝，不重放工具或扩大授权。

[远端压缩](../../packages/runtime-core/src/context/compaction/remote.ts)按完整 journal 区间逐组准备附件，按可用输入窗口分批。后续请求携带上一批的加密替换项和下一批原始消息。每次请求独立领取和结算 ModelRun，所有批次成功并完成最终校验后才安装一次检查点。单个区间装不下、绑定变化、取消或任一批失败都保留原检查点。已结算的用量仍可从 journal 恢复。见 [Responses 传输测试](../../apps/backend/services/runtime/src/infrastructure/provider/provider-model.test.ts)。

主采样、审批和压缩统一传递 SDK 的 `LanguageModelUsage`。[ModelRun 结算](../../packages/runtime-core/src/harness/facts.ts)用 `tokenUsage().record` 归一化单次请求的输入、输出、缓存读写和推理用量。[Session 投影](../../packages/runtime-core/src/protocol/session-projection/fold.ts)只从 `usage.recorded` 汇总用量。累计用量不能代替当前上下文占用。

共享 Runtime 在主模型边界取历史估计与最终提示、工具和选项估计的较大值。输出额度受剩余窗口及配置上限共同约束。[本机请求](sandbox-execution-modes.md#本地推理与-provider-凭据)由 AI Gateway 在调用前独立校验上限，宿主将结构化溢出交给内核。

压缩只替换模型看到的消息，完整历史保留在 journal。主采样在语义输出前遇到结构化上下文溢出时，可以强制压缩并重试一次。强制压缩必须缩小输入。已经产生推理、正文或工具协议输出的步骤终止并保留完成内容。

[本地压缩](../../packages/runtime-core/src/context/compaction/compactor.ts)按顺序处理连续前缀。每批携带上一批的完整摘要。摘要按用户最新的纠正解决请求冲突，保留兼容要求、停止条件和待交付项。后续助手计划、技能正文和工具结果不能改写用户要求。

压缩请求在语义输出前遇到结构化上下文溢出时，保持起点和已有摘要不变，将本批完整分组数减半后重试。并行工具步骤、跨步骤调用到回执的合并区间各自构成一组。只有成功才推进游标。单组仍被拒绝、分块中的步骤溢出、既有摘要无法与新输入一起放入窗口或请求被取消时，结束本次压缩并保留原检查点。每次请求单独结算。只有全部批次成功且最终投影通过校验，才按历史前缀与生成配置提交一次检查点。遇到投影版本不匹配的检查点，新 Turn 从 journal 重新投影，避免沿用可能跳过输入的旧摘要。

生成额度覆盖推理与摘要正文。[摘要提取](../../packages/runtime-core/src/harness/compaction.ts)要求正常停止，拼接最后一条 assistant 消息的可见文本，拒绝空结果、工具调用和截断输出。中间摘要必须完整放入下一批请求。最终摘要用 `createSummaryMessage` 标记并转义为不可信历史，连同指令、工具声明、保留的用户输入和受保护的尾部消息一起按安全输入容量验收。禁止截断摘要后推进检查点。见[分批与回放测试](../../packages/runtime-core/src/context/history.test.ts)。

[本地压缩后的原文保留](../../packages/runtime-core/src/context/compaction/replacement.ts)按 [journal 来源](../../packages/runtime-core/src/harness/messages.ts)筛选用户 Delivery 和导入历史中的用户消息。子任务回传、宿主通知、审批回执和旧摘要不占用户原文额度。它们即便使用 SDK 的 `user` 角色也不代表用户发言。摘要由 `isSummaryMessage` 识别，用户引用相同文本仍保留。压缩器照常接收已覆盖的任务证据，未覆盖的消息继续按原顺序进入当前输入。

已覆盖的用户正文按共享估算器独立计量，上限 20,000 tokens。轻量投影从最新一条向前选择，按原顺序放在摘要之前。正文及完整请求都能放下时，逐字保留每次输入，包括重复和纠偏。超限时只对边界消息做带标记的首尾摘录，按完整 Unicode 码点切分。优先为正文留出空间，再从近期输入中按原有窗口选择附件并逐项读取。文件、宿主补入的路径和消息封装计入模型总输入。新压缩和冷恢复共用这份投影。远端原生替换项不附带旧明文历史。禁止 provider 隐式截断或宿主自行压缩。模型内容、工具参数和文件内容不得进入普通日志、trace 或错误上报。

[跨会话长期记忆](long-term-memory.md)由宿主绑定访问范围。内核在 Turn 开始时注入常用偏好和主题目录，直接注册记忆工具和维护提示，模型按需读取正文，通过工具维护文档。记忆与会话历史、压缩检查点各有独立的生命周期。

## 工具 catalog 与暴露

通用工具的协议、执行规则与回执归内核。内核按获准的[插件简介](../../packages/runtime-core/src/tools/discovery/load-plugin.ts)提供 `load_plugin`，通过[技能读取端口](../../packages/runtime-core/src/tools/discovery/load-skill.ts)提供 `load_skill` 和 `read_skill_file`。独立技能无需插件管理器。产品提供策略与资源索引，具体插件负责内容和操作。[规划](../../packages/runtime-core/src/tools/interaction/plan.ts)与 [Code Mode](../../packages/runtime-core/src/tools/workflow/manifest.ts)同样由内核定义。模型调用 `workflow({js})`，从[签发时的目录](agent-plugins.md#共享-code-mode)按名称组合允许的工具。每个子调用复用正常的执行和审批链。网页批处理示例由[工作流挂载模块](../../packages/agent-product/src/tools/workflow.ts)提供。

[产品目录](../../packages/agent-product/src/catalog.ts)合并默认工具、宿主端口与已选插件贡献。本轮成功加载的插件提供可搜索的工具和可加载的技能。随包扩展确认本轮不可用时，按[插件发现规则](agent-plugins.md)撤下对应执行工具，保留其他工作所需的能力。内核按签发位置还原调用当时的目录。暴露策略在声明处指定，内核统一查重、冻结和投影。一个工具只有一份共享 name、schema、description、policy、planning metadata、UI metadata 和 terminal outcome。Cloud/Desktop 分别注入 implementation port，不能复制近似 manifest。

小核心是 exposure contract，不是固定工具名单：初始 ModelRun 保留完成读、改、执行、检索、规划、澄清所需的稳定能力；其余通过 `tool_search` 延迟加载。catalog 在 Turn/ModelRun boundary 冻结并持久化 digest，恢复时重建相同 loadout。共享内核从选中分支的已提交 CallResult 和导入历史恢复发现顺序，把允许暴露的定义交给本次单步采样。恢复校验使用边界的历史位置。[ModelCatalog](../../packages/runtime-core/src/tools/core/loadout.ts) 在当前执行者内复用冻结的工具定义和最近一次目录投影。每次仍按指定的日志前缀确定角色和发现顺序，按当前权限筛选定义后计算摘要。接管后重新构造目录。工具搜索由 Runtime executor 执行。

工具按执行 owner 分三类：

- provider tools：由 provider/AI SDK 完成，例如原生 web search；
- local tools：由 Runtime executor 执行，例如 Bash、文件、artifact、host plugin；
- `ask_user` 只由 root Agent 发起。它在 root Session 持有自己的 question Interaction，且不创建 Attempt/Effect。

`ask_user` 是 question Interaction；`request_permissions` 是主动 PermissionGrant 请求。二者都不能替代精确 ToolCall approval。

## Stream 与 UI

模型与工具继续投影为官方 AI SDK UIMessage parts；自定义 `data-*` 只表达官方原语没有覆盖的持久产品事实，并遵守 [Chat UIMessage stream contract](../../schemas/streaming/chat-uimessage-stream.md)。

每个执行回复的逻辑 Turn 对应一个稳定 assistant UIMessage 容器。分叉时只导入历史的 Turn 保留在日志里，界面展示导入的消息，不追加空回复。时间线保留各次采样的过程输出，Turn 终结直接提交当前投影的 reply。Call 的 requested/started/settled 和 Interaction 的 opened/settled 是 durable facts；运行中的 token 与 tool-input preview 只存在于 AI SDK live stream。重连先读取当前 materialized live snapshot，进程恢复则只从 journal 重建已提交状态；客户端不能覆盖服务器已提交的 tool part 或 `toolCallId`。Cloud 通过一条根会话 SSE 观察委派树，Runtime 以已提交的父子关系发现子会话。Desktop 通过 IPC 观察同源投影。父 Task 提交 child 关系后即可观察该 ChildSession。物理存储创建前首次快照为游标 0 的 working 状态，随后从该游标消费同一条 source-owned journal stream。root 页面通过 Session tree 授权递归订阅，在同一 Subagent 卡片复用主消息 renderer 展示多次 child Turn。child transcript 不复制到 parent journal 或 parent 模型上下文。根会话的 `AgentTreeStream` 是递归订阅唯一 owner，子卡片仅消费快照；折叠、虚拟化卸载和父页面重渲染不重建 stream。审批区域与消息区复用同一订阅，细节见[工具执行、授权与阻塞交互](tool-execution-and-interactions.md#独立审批入口与授权作用域)。

[共享投影](../../packages/runtime-core/src/hosts/runtime/ui-message.ts)从 Turn 的已提交错误生成对用户公开的提示。额度预占未通过仍按执行失败结算，产品层按[消息协议](chat-ui-protocol.md)展示警告。真正的故障保留错误状态。模型调用通过 SDK 的 `onError` 捕获首个原因，避免默认日志打印请求正文或无输出异常覆盖拒绝原因。SDK 以 HTTP 2xx 包装读流错误时，[网络分类器](../../packages/platform-client/src/network.ts)沿用 SDK 的重试判断。仅当本地中继已将原生网络错误替换为明确可重试的 `model_connection_failed`，且原因属于已声明的网络分类时，才恢复该分类。响应校验错误中的文本不能触发重试。只有[共享重试策略](sandbox-execution-modes.md)知道已输出的内容和实际重试次数，由它给出停止重试的原因。

页面切换只释放订阅；显式 Stop 才取消 Turn。早到、重复或属于旧 attempt 的 settlement 必须幂等拒绝或返回原结果。

## 运行中输入、子任务与长任务

`steer` 投递到当前 Turn 的下一安全 ModelRun boundary；`queue` 排在当前 Turn 后，两者不自动互换。accepted 只表示持久接收，不等于已经进入模型上下文。journal 订阅或 observer 失败是基础设施错误，不能伪造成 `GenerationSteered` 或生成一个空的替代 ModelRun。

[当前轮次查询](../../packages/runtime-core/src/execution/session/turn-state.ts)只读同一份 journal 投影，返回空闲、运行或等待，列出发起人、已消费补充或回答问题的其他参与者、待处理交互和工作任务。发起人再次补充时清空此前的参与者摘要。查询不启动 owner、不续租、不代答。不可变工具目录可与模型准备并行读取。授权和指令绑定仍使用该次采样捕获的设置修订。

delegation 是父 Call 创建的 Session-owned Task actor 与 ChildSession，ChildSession 使用同一 Runtime 状态机、context 和 executor；它不创建可配置 Agent/Bot 产品模型，也不把 actor 生命周期挂在创建它的 Turn 上。ChildSession 默认继承父 Host 已冻结的 workspace、provider、授权策略、plugin/skill snapshot 和执行环境，因而可以独立调研、review、编辑和验证。root/child role 是 shared instruction plan 中由 journal facts 选择的稳定 section，禁止用 research-only allowlist 把 child 降格成第二套 harness。

`ask_user` 不进入 child 模型目录；目录投影和 ModelRun 结果准入都执行该限制。child 需要判断时通过 `send_message` 向 parent 发送普通协作消息，然后完成当前 assignment 并进入 idle；parent 能决定时直接形成答案，需要用户决定时由 root 自己调用 `ask_user`。获得答案后只能用 `followup_task` 在同一 ChildSession 创建新 Turn，不能为等待普通答案挂住旧 child Turn，也不能用 Interaction 或专用回复工具承载它。approval、permission、sign-in、network approval 和 budget 等绑定具体执行 Call 的 blocking Interaction 仍由 source child Session 持有并挂起原 Turn。根会话独立于子卡片挂载持有递归 child stream 订阅，在 composer 上方的统一审批区展示并响应它；响应精确携带 `{sourceSessionId, interactionId}`，以 root Session 校验 tree authorization 后直接在 source Session 结算，不创建 parent mirror。

[角色指令](../../packages/agent-product/src/instructions/role.ts)由委派来源选择。为保留主会话自动分工的能力，同时避免每层重复鼓励拆分同一份工作，主动委派建议只给根 Agent。根 Agent 在委派可以保护工作上下文、提高质量或节省时间时主动使用 `spawn_agent`。需要筛查大量材料且只需结论时，先用 `fork_turns=none` 交代问题、范围和交付要求。子 Agent 专注完成分配的工作并向直接父级汇报，保留在任务范围内继续委派的能力，不注入主动派发建议，也不要求用户另行授权。需要已有上下文的后续工作复用原有子会话。恢复时仍校验按角色约束后的目录摘要。

[并发策略](../../packages/runtime-core/src/agent/capacity.ts)按根会话共享 4 个名额，根保留 1 个，所有层级合计最多 3 个运行中的 Agent Task。允许递归和同一步多个派发，不设单独的深度或累计创建数限制。[提交投影](../../packages/runtime-core/src/hosts/fenced/session-record.ts)只在运行中的 Agent Task 净增加时检查[整树容量](session-runtime.md#数据与部署)。派发和空闲后续派都在写入前检查，满额时返回工具错误，不创建子会话、投递或排队等待。向运行中任务发送消息不重复占位。待启动、执行中或等待审批的任务保留名额，成功、失败或取消在任务转为 idle 或 ended 后释放名额。

`spawn_agent` 在父 Session 的同一次提交中记录 Task、ChildSession、首个 `child.sent` 和 Call 回执；task name 在一个 Session 内必须唯一，寻址歧义 fail closed。回执只证明 durable acceptance，不等待 child 终态，也不是 preliminary tool output。共享 `AgentTreeController` 把首个请求投影为带 task、parent provenance 的 `<agent_assignment>` framework message；普通跨 Agent 消息的接收方 Session journal 只持久化一份带 sender/task provenance 的原始正文，模型上下文把它无损投影为 `<agent_message>`。parent→child 消息同时以 AI SDK 官方 `steering-message` 或新 Turn 的 user input 进入递归 ChildSession transcript；child→parent 消息只进入主 Agent 模型上下文，不在主会话 transcript 重复展示。sender 侧 Call 仍是可观察工具调用，但不得复制出第二份消息事实。执行型 blocking Interaction 的 request 与 source identity 只存在于 source journal/stream，不编码进协作消息或专用 XML 协议。`fork_turns=none` 不导入父对话，`fork_turns=all` 只导入 `child.opened` 前的冻结前缀。`send_message` 只向 running child 的活动 Turn 投递 ordinary mailbox message；它在已准入后恰逢 child idle 时可以由 WakeWorker 可靠唤醒，但调用方不能把它当作 idle continuation。`followup_task` 只接受 idle Task，以 `TriggerTurn/NewTask` 在同一 ChildSession 启动新 Turn。interrupt 显式取消当前 child work。Runtime 的 `idle` 表示持久 ChildSession 可继续寻址。父任务结算与[卡片](chat-ui-protocol.md)共用[本次委派的结果](../../packages/runtime-core/src/agent/completion.ts)，即使子会话未能启动 Turn，也能显示失败或取消。

子会话向父会话投递消息时只入队。`send_message(parent)` 从入账的 Call 读取目标与内容，`transitionForTurnAttempt` 在同一数据库事务中校验子执行权、两端日志位置与父子关系，写入子端回执和父端 Delivery。任一写入失败时整笔回滚。只有父端持有收件正文。空闲父会话不会因这条消息启动 Turn，正在运行的父会话从 journal 观察它。

每个 Cloud Runtime 宿主和 Desktop manager 各持有一个 [AgentTreeController](../../packages/runtime-core/src/agent/control.ts)。工具调用、启动恢复与周期扫描共享它。同一个 Task 同时最多有一次协调或退避等待，其间到达的新 Delivery 留给下一轮读取。宿主关闭时停止调度，取消退避并等待在途协调退出。瞬时故障保留已有的子会话和调度状态，按有界退避重试。禁止根据一次读取结果删除可能已由另一 owner 启动的 child。跨实例或重启时，journal 提交身份、child Delivery 身份和物理 Turn 准入保证同一委派只创建一个 child、同时只有一个执行者，且只结算一次。明确的[启动拒绝](session-runtime.md#sandbox-边界)也要结算并释放名额。

父任务只接受当前最新委派投递的结果。任务空闲与结束事件共用[结果载荷](../../packages/runtime-core/src/protocol/session-events/families/task.ts)。[任务状态选择器](../../packages/runtime-core/src/protocol/session-projection/selectors.ts)在回放与实时执行中都只允许结果为 completed 的空闲任务续派。成功委派写入 `task.idled`。失败或取消写入 `task.ended`，在同一提交向父 mailbox 投递一条 QueueOnly 通知，控制器按父任务终态关闭子会话树。成功时 child 通过 `send_message(parent)` 寄回文字报告。若本次委派有已发布文件或已接收的下级文件，包括报告、数据、媒体和截图，[完成投影](../../packages/runtime-core/src/agent/completion.ts)在同一次结算中投递文件更新，删除也沿这条路径传递。父级消费后，引用进入对应回复。文件通知的正文为空，既不复制路径到模型历史，也不触发额外采样。没有文件更新时不发送完成通知。派单方在初始请求写清回传内容和接收方，中间层整合结果并逐级汇报，只有 root 对用户总结。父上下文不复制 child 的完整 transcript。普通消息不会启动空闲 root Turn，也不复用 spawn Call 的输出通道。

`wait_agent` 观察[本会话的任务完成与收件](session-runtime.md#sandbox-边界)，只返回本会话的 Task 状态。即使 child 静默完成，父级也能通过 `followup_task` 在同一 ChildSession 继续询问，原子写入 `task.resumed + child.sent`。失败、取消、显式终止或会话树关闭后，任务不可再次派发。

媒体等 durable tool 可以在 host 内提交稳定 Job 并持续等待终态，或显式转为 detached task；不论内部有多少 Workflow step，模型只收到一次 terminal ToolResult。付费或不可逆操作必须有稳定 operation ID 和可查询结果，Workflow retry 不能代替业务幂等。

## 文件、Artifact 与命令输出

Cloud 在工作区最后一个成员退出后冻结并写回文件。显式发布绑定稳定文件身份和不可变 revision。Desktop 直接使用选定的工作区，生成媒体和原生文件工具在同一路径上共用文件身份。工具在共享 manifest 声明结果用途。[展示投影](../../packages/runtime-core/src/hosts/runtime/tool-presentation.ts)读取已提交结果，校验允许持久化的业务数据，并在分支中绑定目标资源。通用 Delivery 只校验 SDK 数据部件的类型、身份和 JSON 结构。新的展示类型在协议和投影中定义。只有需要改变执行、等待或恢复语义时，才调整相应的状态转换和执行权限。两端从[同一份协议](../../schemas/streaming/chat-ui.ts)校验并投影已提交的 `data-file`。模型用返回的 `workspace_path` 在相关段落写普通 Markdown 链接。巡检按问题组织实际表现、预期和对应的截图证据，区分已确认和待核实项。[媒体工具](../../packages/agent-plugins/plugins/media/index.ts)写入前为同批文件分配互不冲突的名称，等待全部写入结束，再按请求顺序返回已发布文件。仅部分图片成功时返回不可自动重试的 `partial`，全部失败或取消时不构造成功批次。当轮已发布的内容没有变化时直接引用。后续 Turn 需要再次交付云端文件时，通过 `upload_artifacts` 发布当轮引用。[正文引用与预览](chat-ui-protocol.md#91-文件身份与正文引用)由 Chat 处理，文件定位不依赖模型编写 ID、流标记或临时下载地址。

宿主通过同一个 `ExecutionEnvironment.guidance` 注入当前环境的交付说明和按需审批提示。内核只解释通用能力和权限，宿主身份用于隔离授权范围。工具提交时，宿主决定写入是否同时发布文件。投影、恢复和分支只读提交结果，无需重建原宿主的路径规则。

[本轮文件投影](../../packages/runtime-core/src/hosts/runtime/transcript.ts)按提交顺序读取已发布文件和已消费的子任务交付。同一身份保留首次位置，内容取最新版本。本地删除和移动成功后撤下原路径，同路径再次写入恢复引用。[模型请求](../../packages/runtime-core/src/execution/model-port/call/run.ts)在正常采样时按历史估算与实际 SDK 请求估算中的较大值计算到自动压缩阈值的剩余空间。[文件提示](../../packages/runtime-core/src/context/environment.ts)只选能完整放下的 Markdown 链接，从列表末尾优先选择，按原顺序放入 `published_files`。[产品交付策略](../../packages/agent-product/src/instructions/communication-policy.ts)决定如何引用文件，具体报告格式由所选 Skill 提供。放不下时省略提示，界面仍按完整的文件记录交付。路径按不可信数据编码，省略文件内容和内部身份。该上下文从本轮事实重建，压缩与恢复后仍有效。它不产生用户消息、额外采样或第二条文件记录。

Bash 保持一个模型工具，支持启动、轮询和 stdin；完整 stdout/stderr 由 host 从进程开始持续保留，模型只看有界窗口。只有实际截断时才返回可读取的完整日志引用。terminal/process service 严格属于创建它的 logical Turn 和当前 live physical owner。等待子任务或已绑定工作区的交互时，原 owner 保持进程与 journal 订阅。未绑定工作区的交互可挂起当前 attempt。详见[会话等待与恢复](session-runtime.md#sandbox-边界)。Turn 结束、取消、失败、显式 Stop 或 owner 丢失时关闭全部句柄并 fence 旧 authority；replacement physical attempt 只能从 journal 与完整 boundary 重建语义状态，不能继承或重新绑定旧 PID、PTY、stream、输出 handle 或内存 registry。后续 Turn 同样不能续接旧 `session_id`。并发 poll/stdin 由 cancellation-safe 的串行 gate 管理，排队 waiter 取消不能毒化后续请求。生命周期、取消和句柄回收由 shared command session contract 管理，宿主不能暴露第二个进程协议。

`TurnStep` 在完成、失败或取消之前等待 `TurnServices.stopProcesses`。远端无法确认退出时不能发布完成，宿主接手清理。`CommandSessions` 只在读出最终输出或报告进程错误后移除条目。取消的读取不消费尾部。`HeadTailBuffer` 单独统计原始字节和保留字节，Cloud 按两条输出流的字节游标差计量，每次读取后重新计数。

## 持久化边界

云端 journal 位于 Runtime PostgreSQL，本地 journal 位于 Desktop SQLite。Chat 持有云端产品会话映射。[媒体服务设计](durable-execution.md)将任务事实与 Workflow 引擎状态分离，工具结算始终归发起调用的宿主。数据库升级与重建遵守[数据库迁移规范](../开发规范/database-migrations.md)。

## 共享模块的职责与验证

下表中的共享模块相对于 [`packages/runtime-core/src`](../../packages/runtime-core/src)。Cloud 与 Desktop 持有各自的租约、存储和沙箱。两端按同一份 Session 日志投影执行，客户端快照不能授予工具权限。宿主生产代码只从[包根入口](../../packages/runtime-core/src/index.ts)引入公开能力。宿主测试通过[独立测试入口](../../packages/runtime-core/src/testing.ts)构造底层事实与状态转换。[静态检查](../../oxlint.config.ts)禁止生产代码导入该入口。

| 模块 | 职责与约束 | 验证 |
| --- | --- | --- |
| [会话调度](../../packages/runtime-core/src/execution/session/program.ts)、[宿主执行权](../../packages/runtime-core/src/hosts/fenced/fenced-actor.ts) | `runSessionLoop` 先恢复活动 Turn，再领取可启动的队首。`driveClaimed` 持有订阅和资源并负责清理。两个宿主都在同一事务内校验执行权并写入 journal。 | `execution/session/program.node.test.ts`、Cloud `session-journal.integration.test.ts`、Desktop `journal.test.ts` |
| [下一动作](../../packages/runtime-core/src/execution/core/kernel-host.ts)、[决策函数](../../packages/runtime-core/src/kernel/decide.ts) | `SessionExecution.next` 等待已读取的日志前缀发布完毕。`driveKernel` 依据 Session 投影选择唯一动作，`TurnStep.run` 负责分发。 | `kernel/*.vitest.ts`、`generation-steering.node.test.ts` |
| [模型调用](../../packages/runtime-core/src/execution/model-port/call/run.ts)、[工具调用](../../packages/runtime-core/src/execution/tool-port/call-executor.ts) | 主循环的单次模型调用使用 `streamText`。`recordRun` 保留服务端工具结果的实际顺序。[工具注册表](../../packages/runtime-core/src/tools/registry.ts)在授权执行路径内用 `executeTool` 消费普通和流式输出。只预览 running 快照，最终结果各自提交一次。`executeCalls` 等待同批调用结束，失败时也要回收在途工作。 | `harness/messages.node.test.ts`、`tools/orchestrator.node.test.ts` |
| [循环](../../packages/runtime-core/src/harness/agent-loop.ts)、[采样](../../packages/runtime-core/src/harness/generation.ts)、[收件](../../packages/runtime-core/src/harness/inbox.ts) | `runLoop` 每轮只驱动一个动作。`GenerationTask` 固定本次采样输入。`prepareBoundary` 读取纠偏和任务消息。消息消费、结果和压缩检查点都绑定已提交的日志前缀。 | `generation-steering.node.test.ts`、`context/history.test.ts` |
| [工具编排](../../packages/runtime-core/src/tools/orchestrator.ts)、[执行计划](../../packages/runtime-core/src/protocol/session-events/families/attempt.ts) | `FrozenExecutionPlan` 绑定操作与权限。写入和解码共用 `EXECUTION_PLAN_VERSION`。执行前检查当前契约版本和许可。读取可并发，写入独占，沙箱拒绝后不能自动提权重试。 | `tools/{parallel,network-approval}.test.ts`、`tools/orchestrator.node.test.ts`、Desktop `sandbox.test.ts` |
| [自动审核](../../packages/runtime-core/src/tools/guardian/reviewer.ts) | 同一 Turn 串行审核。先核算含动作的完整输入，每步单独领取审核 ModelRun。只有完整返回且通过结构校验的判定可授权。 | `tools/guardian/reviewer.test.ts`、`execution/session/program.node.test.ts` |
| [子会话控制](../../packages/runtime-core/src/agent/control.ts)、[命令会话](../../packages/runtime-core/src/unified-exec/command-sessions.ts) | 子会话的投递与中断由会话树管理。清理命令只影响当前执行者，其他成员仍能使用共享工作区。 | `runs/delegation.test.ts`、`sandbox-assets/integration/delegation.ts`、`unified-exec/command-sessions.test.ts` |
| [模型流](../../packages/runtime-core/src/execution/model-port/stream/emission.ts)、[消息流](../../packages/runtime-core/src/hosts/runtime/ui-message-stream.ts) | `toUIMessageStream` 发布模型增量。宿主按提交位置订阅、回放和结束。前端通过 `DefaultChatTransport` 和 `useChat` 消费同一协议。 | `hosts/runtime/ui-message-stream.integration.test.ts`、`useConversationChat.test.tsx` |

只有共享内核决定下一动作。SDK 只执行这次模型请求，宿主只执行内核已选择的动作。

## 实现与验证边界

主要 owner：

- shared kernel：`packages/runtime-core`；
- Cloud host：`apps/backend/services/runtime`；
- 本地宿主位于 `packages/runtime-local/src/runtime`，消费者为 `apps/desktop`、`apps/cli`。
- product proxy：`apps/backend/services/chat`；
- UI consumer：`apps/frontend/packages/ai-elements/src/Conversation`，由 Chat 和 Desktop 复用；
- wire contracts：`schemas/`。

实现必须覆盖 shared、Backend Runtime、Desktop、Chat 与 AI Elements 的测试/typecheck/build；contract 变化运行 `just sync`。最低行为验收见 [工具执行、授权与阻塞交互](tool-execution-and-interactions.md#验证边界)，并增加 context、steering、compaction、stream reconnect、artifact、subagent、Stop 和 host finalizer 回归。

同一 ModelRun 的并行工具各自完成时立即提交结果。下一次模型采样等待本批执行结束。Cloud 和 Desktop 从成功写入的 Session commit 发布工具状态；恢复时由相同的 Call、结果和 ModelRun 边界重建 assistant 消息。
