# 工具执行、授权与阻塞交互

状态：**accepted and implemented**。Cloud 与 Desktop 只通过共享 `createSessionRuntime` 执行 Turn；不存在宿主自组装的 Session loop、execution plane 或 approval state machine。

决策键：一次模型 ToolCall 怎样在审批、物理执行、崩溃恢复和下一次采样之间保持同一份意图、授权与结果，同时不盲目重放外部副作用？

## 唯一 owner

| Owner | 拥有 | 不拥有 |
| --- | --- | --- |
| AI SDK/provider | 单次模型采样、provider tool、消息与流原语 | 本地工具审批、执行、恢复 |
| `@repo/agent-runtime` | `SessionProgram`、执行策略与工具调度、Interaction、Attempt、Effect、CallResult、context projection | PostgreSQL、SQLite、容器、Seatbelt、产品配置 |
| Cloud/Desktop Host | model transport、journal、物理 workspace/process/file 能力、durable operation evidence | Turn 推进、policy、permit、结果解释 |

唯一公开组装入口是 [`createSessionRuntime`](../../packages/agent-runtime/src/session/runtime.ts)。它内部构造 `SessionProgram`、execution plane、registry adapter 和 `SessionExecution`，只向宿主公开完整 `run()`，不公开逐步 `next()`。Cloud/Desktop 只能传入 `frozenSettings`、`frozenCatalog`、`modelHost`、 `executionHost` 与 `lifecycleHost`；两端还复用同一个 [`executeSessionModelRun`](../../packages/agent-runtime/src/execution/session/model-transport.ts) 适配单次采样、preview、stream 与结果结算。分级的 Program/execution-plane factory、model-result primitives 和 registry executor 都不是公共宿主 API。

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

client tool 没有可查询的 Host operation store。共享 Runtime 因此在一个 commit 内写入 frozen plan、running Attempt、claimed/dispatched Effect 与 `client-result` Interaction；不能先暴露 Interaction 再补 dispatch，也不能留下只有 Attempt 的永久 parked 状态。结构化 client response 仍按 subject revision 与当前 Turn owner 原子结算。

### Call 与冻结计划

Call 固定 `callId`、owner、tool 名称、canonical input/digest、catalog revision 和 execution owner。输入或工具改变必须产生新 Call。

运行中的设置变更在下一次模型采样生效。新 Call 按签发它的 ModelRun 的设置规划。已进入审批的 Call 在恢复时重新核对当前执行权限。只切换模型、provider 或推理强度，同一份批准仍然有效。改变执行权限后，旧批准不能启动工具。Cloud 与 Desktop 使用共享 Runtime 的同一个选择规则。

一次策略计算将本次调用的执行计划冻结到 journal，供审批与恢复读取。

- action、requested authority 及其 digest；
- policy revision、authorization mode 与 sandbox profile；
- workspace generation、environment 与 host capability digest；
- tool/catalog、operation ID、effect class；
- `executionContractRevision`。

`executionContractRevision` 表示物理工具语义版本。部署改变执行含义时必须递增；旧批准或 Attempt 在新版本下不能签发 permit。模型、reasoning 或 UI 设置变化本身不使批准失效；目标、权限、policy、环境保证或执行契约变化会使它失效。

### Approval、Attempt 与 permit

需要人工决定时，先持久化完整 ApprovalPlan 与 Interaction，Attempt 和物理执行数保持为零。接受后只能恢复该 ApprovalPlan，不能用当前更宽的配置重算。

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

Host completed evidence 必须同时保存 raw output 与冻结后的 `modelOutput`。正常执行、恢复、模型历史和 compaction 都读取同一 `modelOutput`；工具升级或 UI 转换不能重写过去模型看到的结果。

模型签发的 `call.settled` 必须携带 `modelOutput` 或 `modelOutputRef`；共享 checker 在 journal append 前拒绝缺失结果的 commit。Call 不允许通过 `outputOf` 引用另一 Call 的结果。journal-native denial、级联 interruption/abandonment 和 Host recovery 都在各自 canonical producer 处冻结结果，模型投影不为缺失结果增加 legacy fallback。

安全重放只允许有以下任一证据：明确 `not-started` 且旧请求不会迟到、同一 provider operation key 有可靠 dedupe、或操作已证明纯且无副作用。sandbox denial 可能发生在部分写入之后，因此本 Runtime 把它作为 terminal failure；新增 authority 不会自动重跑原命令。用户若要继续，由后续 ModelRun 产生新 Call。

## 工具类型

- provider tool 由 provider/AI SDK 结算，不伪造本地 Attempt/Effect；
- local shell/file/plugin/media tool 使用上述完整链路；
- delegation 等 journal-native control 直接通过 Session machine 提交语义事实，不伪造物理 Attempt/Effect；`wait_agent` 与 `interrupt_agent` 统一记录为 `control` capability；
- client tool 的 frozen plan、Attempt、Effect dispatch 与 Interaction 原子准入，结构化 response 原子结算；
- root-only client capability（当前为 `ask_user` 与 `snapshot/query/act`）只暴露给 root Agent，并在 ModelRun 结果准入再次校验。child 通过 Codex `send_message` 向 parent 提问后结束当前 Turn；parent 需要用户判断时由 root 自己调用 `ask_user`，其 Call 在 root Session 原子创建 question Interaction 且不创建 Attempt。child idle 后，答案通过 `followup_task` 在同一 ChildSession 开启新 Turn；普通语义问题不创建 child Interaction，也不挂住旧 Turn。

同一 ModelRun 内明确声明 parallelizable 的 Calls 可以并行；每个结果独立提交，下一 ModelRun 等待整个批次 terminal 或显式转为 detached task。

### Session tree 中的 Interaction

Interaction 的唯一 owner 是创建它的 source Session 和 subject Call。root 产品页面可以递归投影 ChildSession 的 open execution approval，但不能把该 Interaction 或 Response 复制到 parent journal。响应路径中的 root Session 只负责认证当前产品会话和校验 source 属于这棵 Session tree；响应 body 必须携带真正 owner 的 `source_session_id`，Desktop command 对应携带 `sourceSessionId`。Cloud 与 Desktop 随后都在 source Session 中执行 revision/idempotency admission、写入 Response，并唤醒 source Turn。

root 与 child 在 spawn 时继承有效 authorization policy、sandbox profile 和执行环境。单次批准只恢复对应 Call；`ApprovedForSession` 精确审批缓存只属于 source Session，`request_permissions` 的 Turn/Session grant 也只属于各自作用域。它们均不自动授权 sibling。越过 Session tree 的 source、缺失 source、循环 ownership 和过期 revision 一律 fail closed；UI 不允许以当前打开的 root Session ID 回退结算。

## 独立审批入口与授权作用域

执行审批独立于 Bash 或其他工具卡。根会话唯一的递归 child observer 持续读取 source journal/UIMessage stream，并把主、子 Agent 的 open execution Interaction 汇集到 composer 编辑区上方。存在审批时替换 todos，全部结算后恢复原计划；工具卡只展示等待/完成状态，不重复提供审批表单。`ask_user` 仍只属于 root Session 的语义问答，不进入执行审批队列。

审批卡展示发起 Agent、请求原因、操作内容、可选规则与准确授权范围。所有提交复用现有 `InteractionResponse`，以 `{sourceSessionId, interactionId, subjectRevision}` 定位。Cloud 与 Desktop 共用一张卡，每次呈现一个请求。新到请求进入等待队列。当前项成功提交或由其他客户端结算后，接续最近到达且仍待批的请求。提交失败保留当前项供重试，刷新依据持久投影恢复。订阅生命周期不依赖虚拟列表中的子卡片。

只有用户明确选择 `approved-execpolicy-amendment` 才产生共享命令规则。有服务端提案时，默认按钮只批准当前 Call。用户从下拉菜单预览完整 argv 前缀后，可选择“允许类似命令”，供当前及后续创建的同一会话树成员使用。Bash 的 `prefix_rule` 是建议，Runtime 核验其能允许全部已解析命令、不含动态展开且不与现有显式策略冲突后采用；没有有效建议时，按 Codex 的 heuristic prompt/allow 选择当前命令的完整 argv，冻结为 `proposedExecPolicyAmendment`。显式 prompt/deny 规则不会被自动提案绕过。响应只能批准该服务端提案，不能提交更宽的前缀。后续 Call 仍经过 exec policy、mandatory deny、当前执行环境和冻结计划校验；全部命令片段匹配规则时才能走 approved-command authority，保留不可越过的读拒绝与宿主只读根。规则生效前已经打开的审批继续按原 interaction ID 等待用户决定。Codex 的 `session/mod.rs::request_command_approval` 登记独立的应答通道，`notify_approval` 只唤醒对应 approval ID 的请求。

源 Session journal 中已应用的人工 rule response 是唯一持久事实。共享 `AgentTreeController.readExecPolicyRules` 校验双向树关系后提供规则投影，Cloud/Desktop 都在新 Call planning 时消费。规则不复制到其他 Session 的 approval cache 或 permission grants；只有匹配当前基础执行 policy revision 的规则生效。宿主重启后从 journal 恢复，不依赖内存授权或定时扫描。

上游核验：Codex `0f2f1d2c` 的 `agent/child_config.rs::apply_spawn_agent_runtime_overrides` 继承基础策略；`agent/control.rs::inherited_exec_policy_for_parent` 在策略配置来源一致时共享 `Arc<ExecPolicyManager>`，V3 走同一公共链路。`tools/sandboxing.rs::with_cached_approval` 与 `session/session.rs` 证明审批缓存各 Session 独立；`session/mod.rs::record_granted_request_permissions_for_turn` 保持 grant 的 Turn/Session 作用域。`exec_policy.rs::derive_requested_execpolicy_amendment_from_prefix_rule`、`try_derive_execpolicy_amendment_for_prompt_rules`、`try_derive_execpolicy_amendment_for_allow_rules`、`append_amendment_and_update` 拥有规则验证与更新；上游 `tests/suite/approvals.rs::spawned_subagent_execpolicy_amendment_propagates_to_parent_session` 验证跨父子复用。统一审批 UI 参考 `tui/src/bottom_pane/approval_overlay.rs` 与 `tui/src/app/thread_routing.rs` 的 source thread 路由。

宿主适配边界：Codex 的规则文件/共享内存改为本产品的 root 会话树 journal 投影，不写用户机器的全局命令规则；AI SDK binding/SSE 和 composer 布局仅承载展示与提交。Eve `e30424b2` 的 source-owned Interaction 与 `execution/hitl/approved-calls.ts` 用于精确恢复 source Call；不移植其 parent mirror。pi `b097416c` 的持久 child conversation 可复用，`apps/p2/docs/questions.md` 仍是 design target，`permission-gate.ts` 只是 extension 示例，不能作为已实现的树级授权依据。禁止把三者合成“所有权限在整棵树共享”的新模型。

## Context、steering 与恢复

`SessionProgram` 每轮只从最新 journal projection 决策。requested/running ModelRun 优先按其已冻结输入恢复，之后才消费新到达的 task mail，因而同一逻辑采样不会在重试时换 prompt。模型输出开始前收到的 steering 可替换本次生成；一旦可见输出或工具输入开始，当前 Attempt 先持久化结算，pending steering 再由下一次决策读取。journal/observer error 保持基础设施错误，不转换为 steering。已经 settlement 的 answer 不会再次询问。恢复只能使用完整的持久指令快照；完整边界缺少快照或 digest 不匹配时拒绝恢复，禁止从历史提示词模板重建旧主子协议。

Context Engine 在采样前验证 checkpoint 的 history/instruction/catalog/workspace/compactor/remote binding。普通阈值检查允许“不需要压缩”；provider 明确返回 typed context overflow 时只强制压缩一次，仍无效则失败。compactor 自身 overflow 只移除最旧的 eligible input；已有摘要不能被截断后继续覆盖原前缀，replacement 安装保留期间新增 journal 内容。checkpoint replay 先从轻量投影选择 token-bounded user suffix，再只 hydration 入选文件；本地 replacement 以 AI SDK 原生 file part 重新进入模型上下文，并保持 Unicode 与多模态 part 顺序。provider-native checkpoint 不并排保留旧明文或文件。premature EOF 仅在任何语义输出之前按 transport failure 重试。

## 验证边界

最低回归必须覆盖：

- approval 前零 Attempt/零 execute，decline 零 execute；
- accepted approval 只恢复 frozen plan，execution contract 漂移 fail closed；
- full-access 仍保留 hard denial；
- claim→dispatch 崩溃不永久 park；Host 已完成但 Call 未结算时，恢复仍只执行一次，保留业务失败和原 `modelOutput`；
- fresh-vs-existing operation admission 与 terminal owner fencing；
- sandbox denial 不自动重放；retained stdin/poll 及时观察 cancellation；
- Cloud/Desktop 共用同一 factory、catalog、Interaction 和结果语义；
- root-only client capability 的 catalog 与结果 admission 双重约束；child/grandchild execution Interaction 只存在于 source Session stream，response receipt 只结算一次 source Session，tree 外 source 被拒绝；
- 单次审批、Session 审批缓存、Turn/Session permission grants 不跨 Session；明确命令规则供同树新 Call 复用，非匹配命令、不同 policy 与 tree 外请求不能复用；
- composer 审批替换/恢复 todos、source identity 并发隔离、折叠与卸载继续观察、提交失败及刷新后结算态；
- sampling、recovery 与 compaction 从同一 frozen model output 重建历史。
