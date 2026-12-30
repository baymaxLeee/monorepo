# 工具执行、授权与阻塞交互

状态：**accepted and implemented**。Cloud 与 Desktop 只通过共享 `createSessionRuntime` 执行 Turn；不存在宿主自组装的 Session loop、execution plane 或 approval state machine。

决策键：一次模型 ToolCall 怎样在审批、物理执行、崩溃恢复和下一次采样之间保持同一份意图、授权与结果，同时不盲目重放外部副作用？

## 唯一 owner

| Owner | 拥有 | 不拥有 |
| --- | --- | --- |
| AI SDK/provider | 单次模型采样、provider tool、消息与流原语 | 本地工具审批、执行、恢复 |
| `@repo/runtime-core` | `driveKernel`、执行策略与工具调度、Interaction、Attempt、Effect、CallResult、context projection | PostgreSQL、SQLite、容器、Seatbelt、产品配置 |
| Cloud/Desktop Host | model transport、journal、物理 workspace/process/file 能力、durable operation evidence | Turn 推进、policy、permit、结果解释 |

唯一公开组装入口是 [`createSessionRuntime`](../../packages/runtime-core/src/hosts/fenced/fenced-actor.ts)。宿主提供 session、owner、stream 和 `open` 等生命周期端口。`driveClaimed` 准备资源，构造 `ActiveTurn`、execution plane 和 `SessionExecution`，在退出时统一释放。宿主仅运行完整 `run()`。共享的 [`executeSessionModelRun`](../../packages/runtime-core/src/execution/model-port/call/run.ts) 负责单次采样和流式结果。工具 schema 交给模型，执行、审批与恢复留在共享运行时。

## 规范生命周期

```text
Call
  -> frozen plan / approval
  -> Attempt
  -> Effect claimed
  -> Host durable admission
  -> Effect dispatched
  -> Host terminal evidence
  -> canonical CallResult + frozen modelOutput
  -> next ModelRun
```

`session_commits` 是语义事实源。关系表只是同事务投影。Host operation store 是物理证据，不是第二套 Call 状态机。

### Call 与冻结计划

[Code Mode](agent-plugins.md#共享-code-mode) 的父 Call 推进程序。每个实际操作以父 Call 为 owner，通过同一条执行链取得权限、记录结果。目录和模型设置沿 owner 链追溯到签发的 ModelRun。程序中的独立只读操作可以成批提出，变更动作按顺序执行。正常调度时程序排在同轮后续调用之前，审批和取消作用于实际操作。

同轮补充到达时，[命令会话](../../packages/runtime-core/src/unified-exec/command-sessions.ts)唤醒本次输出等待，保留进程、输入句柄和网络授权。已提交 VM 游标且没有阻塞交互的程序在批次边界转为工具 Task。消费补充、挂接 Task 和记录 Call 启动同次提交。模型先收到稳定的后台回执并处理补充，随后从已保存的位置继续。程序终结、Call 结算和结果入箱同次提交，后续重放仍只读取一次结果。工具 Task 不占委派名额，不出现在子 Agent 目录中。排队到下一轮的输入不会唤醒输出等待。

[模型回执预算](../../packages/runtime-core/src/execution/tool-port/output-budget.ts)在 `toModelOutput` 之后生效。普通工具和程序的文本、JSON 和错误默认最多 100,000 个 UTF-8 字节，超限保留首尾和省略提示。混合内容保留非文本项。技能正文遵守技能加载器的读取边界。原始工具结果继续用于界面、文件和审计。

Call 固定 `callId`、owner、tool 名称、canonical input/digest、catalog revision 和 execution owner。输入或工具改变必须产生新 Call。

运行中的设置变更在下一次模型采样生效。新 Call 按签发它的 ModelRun 的设置规划。只切换模型、provider 或推理强度时，已有审批仍然有效。已答复的审批在恢复时重新核对当前执行权限，旧批准不能启动权限已变的工具。

切换授权模式时，[本地日志](../../packages/runtime-local/src/runtime/journal.ts)和[云端日志](../../apps/backend/services/runtime/src/infrastructure/persistence/session-journal.ts)在写入设置的同一事务中提交[共享内核的撤回决定](../../packages/runtime-core/src/harness/hitl/approvals.ts)。只有尚未答复、冻结模式已失效的执行审批变为 `withdrawn`，对应 Call 以 `rejected` 结束并向模型返回 `execution-denied`。不代填用户答复，不创建 Attempt 或 Effect。仍需执行时，模型按当前权限发起新 Call。问答、运行中网络审批和已启动的执行保持原状。

提交后，附着的执行者通过日志继续，已挂起的 Turn 通过原恢复入口重新认领。若旧 ModelRun 在切换后才发出审批，[等待前检查](../../packages/runtime-core/src/execution/session/turn-step.ts)按同一规则撤回。迟到的按钮响应按过期处理。[云端并发测试](../../apps/backend/services/runtime/src/infrastructure/persistence/session-journal.integration.test.ts)验证只有一个执行者能认领。[云端审批恢复测试](../../apps/backend/services/runtime/src/api/http/routes/authorization-mode.integration.test.ts)和[本地会话测试](../../packages/runtime-local/test/runtime.test.ts)验证原调用未执行，同一 Turn 按新权限继续采样。

[命令策略](sandbox-execution-modes.md#execpolicy-取代命令正则)拒绝 `never` 下的显式提权时，原 Call 直接以 `call.settled` 结算，向模型返回 `execution-denied`。不创建审批、Attempt 或 Effect，也不启动进程。[执行契约版本](../../packages/runtime-core/src/execution/contract.ts)参与策略摘要，旧版本的冻结批准不能在新策略下启动命令。

一次策略计算将本次调用的执行计划冻结到 journal，供审批与恢复读取。

- action、requested authority 及其 digest；
- policy revision、authorization mode 与 sandbox profile；
- workspace generation、environment 与 host capability digest；
- tool/catalog、operation ID、effect class；
- `executionContractRevision`。

`executionContractRevision` 表示物理工具语义版本。部署改变执行含义时必须递增；旧批准或 Attempt 在新版本下不能签发 permit。模型、reasoning 或 UI 设置变化本身不使批准失效；目标、权限、policy、环境保证或执行契约变化会使它失效。

### Approval、Attempt 与 permit

执行前审批先持久化 FrozenExecutionPlan 与 Interaction。获准前不创建工具执行 Attempt，也不调用宿主。接受后只恢复原计划，禁止按更宽的配置重算。[运行中网络审批](../../packages/runtime-core/src/tools/network-approval.ts)发生在已有 Attempt 内。响应只决定当前连接能否继续，不重新启动工具或领取新 Attempt。

Clearance 从 accepted Interaction 和 frozen plan 派生；running Attempt 且 Effect 已 claim 后，Runtime 才从 journal 中的 plan 签发不可序列化复用的 `ExecutionPermit`。Host 无权制造或改写 permit。

Session/Turn `PermissionGrant` 只表达宿主能精确实施的后续 authority；每个新 Call 仍重新经过 policy。grant identity 包含本次响应与 policy issuance，撤销、过期或 policy 更新后可以签发新 grant，不与历史行冲突。

## 物理 execution evidence

`effect.claimed` 表示 Runtime 已保留稳定 operation identity，但 Host 尚未接单。 `effect.dispatched` 只表示物理 Host 已把 operation 持久接纳并返回：

```text
hostExecutionId + hostIncarnation + hostCapabilityDigest
```

它不声称某个外部副作用已经完成。operation admission 必须返回 `admitted: true|false`；已存在的 operation 不能再次进入物理 callback。terminal write 同时核对 `hostExecutionId` 和 `hostIncarnation`，旧进程不能覆盖新 owner。

恢复规则只有四种：

| 物理证据                                   | Runtime 行为                                                  |
| ------------------------------------------ | ------------------------------------------------------------- |
| 无 Host record，Effect 仍 claimed          | `not-started`，结算为 interrupted；不在恢复函数里偷偷执行     |
| 当前可查询 owner 仍 running                | 等待同一 owner                                                |
| completed / failed / cancelled             | 使用已存证据提交唯一 CallResult                               |
| 旧 incarnation running、身份冲突或证据缺失 | `unknown`，禁止盲目重放；冻结结果要求模型先检查操作是否已发生 |

Host completed evidence 必须同时保存 raw output 与冻结后的 `modelOutput`。正常执行、恢复、模型历史和 compaction 都读取同一 `modelOutput`。工具升级或 UI 转换不能重写过去模型看到的结果。分支和子任务导入时，字面文本、JSON 或错误文本与冻结回执完全一致时只保存一份。不同的回执按原 SDK 类型单独保存，包括拒绝执行和操作结果未知时的重试警告。无法解析的模型回执引用会中止导入。

模型签发的 `call.settled` 必须携带 `modelOutput` 或 `modelOutputRef`；共享 checker 在 journal append 前拒绝缺失结果的 commit。Call 不允许通过 `outputOf` 引用另一 Call 的结果。journal-native denial、级联 interruption/abandonment 和 Host recovery 都在各自 canonical producer 处冻结结果，模型投影不为缺失结果增加 legacy fallback。

安全重放只允许有以下任一证据：明确 `not-started` 且旧请求不会迟到、同一 provider operation key 有可靠 dedupe、或操作已证明纯且无副作用。sandbox denial 可能发生在部分写入之后，因此本 Runtime 把它作为 terminal failure；新增 authority 不会自动重跑原命令。用户若要继续，由后续 ModelRun 产生新 Call。

## 工具类型

- provider tool 由 provider/AI SDK 结算，不伪造本地 Attempt/Effect；
- local shell/file/plugin/media tool 使用上述完整链路；
- delegation 等 journal-native control 直接通过 Session machine 提交语义事实，不伪造物理 Attempt/Effect；`wait_agent` 与 `interrupt_agent` 统一记录为 `control` capability；
- `ask_user` 只暴露给 root Agent，并在 ModelRun 结果准入再次校验。child 通过 `send_message` 向 parent 提问后结束当前 Turn；parent 需要用户判断时由 root 自己调用 `ask_user`，其 Call 在 root Session 原子创建 question Interaction 且不创建 Attempt。child idle 后，答案通过 `followup_task` 在同一 ChildSession 开启新 Turn；普通语义问题不创建 child Interaction，也不挂住旧 Turn。

同一 ModelRun 内明确声明 parallelizable 的 Calls 可以并行；每个结果独立提交，下一 ModelRun 等待整个批次 terminal 或显式转为 detached task。

### Session tree 中的 Interaction

Interaction 的唯一 owner 是创建它的 source Session 和 subject Call。root 产品页面可以递归投影 ChildSession 的 open execution approval，但不能把该 Interaction 或 Response 复制到 parent journal。响应路径中的 root Session 只负责认证当前产品会话和校验 source 属于这棵 Session tree；响应 body 必须携带真正 owner 的 `source_session_id`，Desktop command 对应携带 `sourceSessionId`。Cloud 与 Desktop 随后都在 source Session 中执行 revision/idempotency admission、写入 Response，并唤醒 source Turn。

root 与 child 在 spawn 时继承有效 authorization policy、sandbox profile 和执行环境。单次批准只恢复对应 Call；`ApprovedForSession` 精确审批缓存只属于 source Session，`request_permissions` 的 Turn/Session grant 也只属于各自作用域。它们均不自动授权 sibling。越过 Session tree 的 source、缺失 source、循环 ownership 和过期 revision 一律 fail closed；UI 不允许以当前打开的 root Session ID 回退结算。

## 独立审批入口与授权作用域

执行审批独立于 Bash 或其他工具卡。根会话唯一的递归 child observer 持续读取 source journal/UIMessage stream，并把主、子 Agent 的 open execution Interaction 汇集到 composer 编辑区上方。存在审批时替换 todos，全部结算后恢复原计划；工具卡只展示等待/完成状态，不重复提供审批表单。`ask_user` 仍只属于 root Session 的语义问答，不进入执行审批队列。

审批卡展示发起 Agent、请求原因、操作内容、可选规则与准确授权范围。所有提交复用现有 `InteractionResponse`，以 `{sourceSessionId, interactionId, subjectRevision}` 定位。Cloud 与 Desktop 共用一张卡，每次呈现一个请求。新到请求进入等待队列。当前项成功提交或由其他客户端结算后，接续最近到达且仍待批的请求。提交失败保留当前项供重试。已过期的响应只能移除对应绑定，云端页面按[活动流恢复](chat-stream-resumption.md)同步最新状态。订阅生命周期不依赖虚拟列表中的子卡片。

只有用户明确选择 `approve-execpolicy-amendment` 才产生共享命令规则。有服务端提案时，默认按钮只批准当前 Call。用户从下拉菜单预览完整 argv 前缀后，可选择“允许类似命令”，供当前及后续创建的同一会话树成员使用。Bash 的 `prefix_rule` 是建议，Runtime 核验其能允许全部已解析命令、不含动态展开且不与现有显式策略冲突后采用；没有有效建议时，根据 prompt/allow 裁决选择当前命令的完整 argv，冻结为 `proposedExecPolicyAmendment`。显式 prompt/deny 规则不会被自动提案绕过。响应只能批准该服务端提案，不能提交更宽的前缀。后续 Call 仍经过 exec policy、mandatory deny、当前执行环境和冻结计划校验；所有命令片段匹配规则时才可按前缀授权执行；存在强制读拒绝时，前缀授权完整保留原权限，只有经本次审查的显式升级才可扩大写范围。规则生效前已经打开的审批继续按原 interaction ID 等待用户决定。

[`canonicalizeShellCommand`](../../packages/runtime-core/src/shell-command/bash.ts) 区分可核实的字面参数和仅用于收紧限制的片段。[`exec-policy.ts`](../../packages/runtime-core/src/exec-policy.ts) 检查可执行文件名，并用 `BANNED_PREFIX_SUGGESTIONS` 排除权限过宽的解释器和包装命令前缀。写入根路径由 [本地宿主](../../packages/runtime-local/src/sandboxing/seatbelt.ts) 和 [Linux guest](../../apps/backend/services/runtime/sandbox-assets/runtime/bwrap.mts) 在启动时校验，均拒绝可变符号链接。见 `exec-policy.test.ts`、Desktop `sandbox.test.ts` 和 Linux `test_runner.py`。

源 Session journal 中已应用的人工 rule response 是唯一持久事实。共享 `AgentTreeController.readExecPolicyRules` 校验双向树关系后提供规则投影，只有规划新 Bash 命令时才读取这份投影。终端轮询、其他工具和已经冻结的审批计划无需遍历会话树。两端始终校验本地权限和冻结计划的执行权限。规则不复制到其他 Session 的 approval cache 或 permission grants；只有匹配当前基础执行 policy revision 的规则生效。宿主重启后从 journal 恢复，不依赖内存授权或定时扫描。

审批缓存归各自的 Session。Turn 授权随 Turn 结束失效。审批应答只唤醒对应 interaction ID 的 Call。

命令规则由根会话树的 journal 持有。用户决定回到发起请求的 Session，恢复原 Call。客户端负责展示和提交。

## Context、steering 与恢复

`driveKernel` 每轮只从最新 journal projection 决策。requested/running ModelRun 优先按其已冻结输入恢复，之后才消费新到达的 task mail，因而同一逻辑采样不会在重试时换 prompt。模型输出开始前收到的 steering 可替换本次生成；一旦可见输出或工具输入开始，当前 Attempt 先持久化结算，pending steering 再由下一次决策读取。journal/observer error 保持基础设施错误，不转换为 steering。已经 settlement 的 answer 不会再次询问。恢复只能使用完整的持久指令快照；完整边界缺少快照或 digest 不匹配时拒绝恢复，禁止从历史提示词模板重建旧主子协议。

Context Engine 在采样前校验历史前缀、工具目录、工作区、投影版本与远端绑定。只有远端检查点复用要求采样指令一致。审批始终以当前授权和原始证据为准。主采样在输出前收到结构化上下文溢出时只强制压缩一次，仍无效则失败。[上下文投影](agent-runtime.md#contextinstructions-与-compaction)分别预算主采样、自动审批证据与远端压缩输入。实际审批还会根据冻结动作复算完整请求。[只读调查](sandbox-execution-modes.md)在本次审核内完成，每次继续采样都要校验新增证据的预算。调查不能执行待审调用或扩大其权限。需要压缩时保护尚未结算的调用及其签发步骤。压缩与审核共享本次审批的取消信号及截止时间，准备失败不会启动审核或授予权限。

本地压缩请求超窗时，只能在输出前从同一起点缩小批次，禁止越过未处理的工具结果。远端压缩按完整区间分批传递加密替换项。全部批次完成并验证最终输入后才提交检查点，保留期间新增的 journal 内容。回放按 journal 来源选择用户原文，保留输入顺序和重复内容，再读取入选的近期文件。子任务回传仅作为任务证据，不能挤占用户原文额度或充当用户授权。远端检查点不并排保留旧明文或文件。流提前结束仅在任何语义输出之前按传输故障重试。

## 验证边界

最低回归必须覆盖：

- 执行前审批待定或拒绝时，工具执行 Attempt 和物理执行次数都为零。运行中网络审批不得新增工具执行 Attempt。
- accepted approval 只恢复 frozen plan，execution contract 漂移 fail closed；
- full-access 拒绝显式提权和禁止规则命中的调用，默认权限的普通命令仍可执行；
- claim→dispatch 崩溃不永久 park；Host 已完成但 Call 未结算时，恢复仍只执行一次，保留业务失败和原 `modelOutput`；
- fresh-vs-existing operation admission 与 terminal owner fencing；
- sandbox denial 不自动重放；retained stdin/poll 及时观察 cancellation；
- Cloud/Desktop 共用同一 factory、catalog、Interaction 和结果语义；
- `ask_user` 的 catalog 与结果 admission 双重约束；child/grandchild execution Interaction 只存在于 source Session stream，response receipt 只结算一次 source Session，tree 外 source 被拒绝；
- 单次审批、Session 审批缓存、Turn/Session permission grants 不跨 Session；明确命令规则供同树新 Call 复用，非匹配命令、不同 policy 与 tree 外请求不能复用；
- composer 审批替换/恢复 todos、source identity 并发隔离、折叠与卸载继续观察、提交失败及刷新后结算态；
- sampling、recovery 与 compaction 从同一 frozen model output 重建历史。
