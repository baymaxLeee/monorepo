# 工具执行、授权与阻塞交互

状态：**accepted and implemented**。冻结 Kernel、checked journal boundary、AtomicToolExecutor、durable ApprovalPlan/ExecutionPermit 与 Cloud/Desktop host ports 已实现。AI SDK 直执行本地工具、模型可见 `retry_of`、Cloud/Desktop 分叉审批状态机和旧数据库字段均不是兼容边界，禁止恢复。

决策键：一个模型产生的工具调用如何在 Cloud 与 Desktop 上经过策略、审批、沙箱、重试、取消和进程恢复，同时只向模型提交一次最终结果？

## 决定

`@repo/agent-runtime` 是本地工具调用生命周期的唯一 owner。AI SDK 继续负责模型/provider 调用、标准 `ModelMessage`、`ToolCall`、`ToolResult`、provider-executed tools 和 UIMessage 原语；它不直接执行 Runtime 本地工具，也不拥有可持久化审批。Cloud Runtime 与 Desktop 只实现同一执行 port 的宿主能力。

一个用户需求仍是一个 Turn。一个 Turn 包含多个顺序 ModelRun；每个 ModelRun 发起一次模型采样并可以产生零到多个 Call。Runtime 执行本次 ModelRun 的本地调用并收集 provider 工具结果，所有调用达到终态后把标准 ToolResult 投影到下一 ModelRun。模型不参与同一个 Call 内部的沙箱升级、审批恢复或执行重试协议。

```text
Turn
  └─ ModelRun N
      ├─ one model call
      ├─ zero or more immutable ToolCalls
      │   ├─ optional pre-execution Interaction
      │   └─ zero or more ExecutionAttempts
      └─ exactly one terminal ToolResult per ToolCall
          ↓
        ModelRun N+1
```

模型采样继续使用 AI SDK `generateText`/`streamText` 或等价的单步接口；无论具体 API，shared Runtime state machine 是唯一跨 ModelRun loop owner。AI SDK 的 `step` 只允许存在于 adapter 边界。禁止同时运行 SDK 自动本地工具循环和 Runtime 自有执行循环。

## 所有权

| Owner | 拥有 | 不拥有 |
| --- | --- | --- |
| AI SDK/provider | 模型采样、provider tool、消息与流原语、schema 转换、telemetry | 本地工具执行、持久审批、沙箱提权、跨进程恢复 |
| `@repo/agent-runtime` | Turn/ModelRun/Call/Attempt/Interaction 状态机、policy、clearance、调度、最终结果注入 | PostgreSQL、SQLite、Electron、容器或 Seatbelt 实现 |
| Runtime server | PostgreSQL journal、lease/fencing、Cloud execution/workspace adapter | 产品 tenant、Admin 配置、第二套工具状态机 |
| Desktop utility process | SQLite journal、local execution/workspace adapter | 独立 approval policy、独立 ToolCall 协议 |
| Chat backend | 产品授权、capability 冻结、conversation→Session 映射、认证代理 | 工具 schema、调用或审批 journal |
| Chat UI | 官方 tool part 与 Interaction 的统一显示和响应 | 从文本推断授权、直接提交 server tool result |

实现沿以下边界组织，Cloud 与 Desktop 共用同一入口。

| 模块 | 职责 |
| --- | --- |
| [atomic/executor](../../packages/agent-runtime/src/execution/atomic/executor.ts) | 从 durable Call 选择首次执行、恢复同一批准或按首次拒绝提权 |
| [atomic/plan](../../packages/agent-runtime/src/execution/atomic/plan.ts) 与 [policy](../../packages/agent-runtime/src/execution/atomic/policy/tool-policy.ts) | 一次算出 action、实际权限及审批要求，冻结后交给人工或 reviewer |
| [Session machine](../../packages/agent-runtime/src/session/machine/attempts.ts) 与 [permit](../../packages/agent-runtime/src/execution/atomic/permit.ts) | machine 写 Attempt 状态。permit 模块核对 journal 中的 running Attempt 和 claimed Effect 并签发执行凭证 |
| [effects/invoke](../../packages/agent-runtime/src/execution/effects/invoke.ts) | 校验 permit 并调用宿主提供的 Bash 或文件 I/O |
| [process](../../packages/agent-runtime/src/execution/process/command-sessions.ts) | 管理进程实例、输出窗口、取消和串行 stdin，依据启动快照审核后续输入 |
| [tools/execution](../../packages/agent-runtime/src/tools/execution/shell-tools.ts) | 定义模型看到的工具参数、说明与结果格式 |

## 持久事实

Runtime 生命周期采用 append-only commit stream。一次合法 transition 产生一组有序 facts，并作为一个不可拆分的 commit 追加到 `session_commits`；`position` 只在同一 Session 内单调递增，`committed_at` 仅用于展示和耗时，不能参与排序。Cloud PostgreSQL 与 Desktop SQLite 都必须在同一数据库事务中追加 commit 并更新关系投影。

`turns`、`model_runs`、`content_parts`、`calls`、`execution_attempts`、`interactions`、 `responses`、`call_results`、`permission_grants` 和 `effects` 是可从 commits 重建的查询投影，不是另一组可独立写入的事实。业务代码只能通过 session machine 提交 transition；禁止绕过 commit writer 直接修补投影状态。progress 可以实时发布但不是恢复真源。

### ToolCall

ToolCall 是模型产生的不可变意图，至少固定：

- `call_id`、不可变 owner（ModelRun、父 Call 或 Turn）和稳定顺序；
- 工具名和 canonical input；
- 完整 input digest；
- tool definition/catalog revision；
- 语义执行 owner：`runtime`、`client` 或 `provider`。Cloud 与 Desktop 是同一个 `runtime` owner 的宿主 adapter，不进入协议枚举。

进程恢复、用户批准和沙箱升级都不能改写 ToolCall。需要修改输入时必须由后续 ModelRun 产生新的 ToolCall。

### ExecutionAttempt

Attempt 是 ToolCall 的一次具体执行，固定 execution action digest、authority digest、policy revision、sandbox profile、workspace generation、physical owner epoch 和 attempt ordinal。Interaction 尚未接受时不得创建 Attempt；每个 Attempt 都必须由 shared Runtime 签发的 ExecutionPermit 启动。一个 Call 可以先有受限 Attempt，再因 host 可精确实施的 typed filesystem denial 创建 exact-path authority 的 Attempt；它们仍只结算一个 Call。

原 Attempt 的 Call、action digest、authority digest、policy revision 与 workspace 身份共同约束唯一的升级。人工确认显示请求新增的文件读写权限；自动 reviewer 审核冻结的 action、执行权限与 policy revision。原审批在创建 Attempt 时消费。Cloud 的 workspace 身份来自当前 live 文件清单及其内容摘要，数据库另以物理 generation 对写入做 fencing。

普通非零退出和工具业务错误直接结算，不自动提权。只有宿主返回结构化、可归因且可由 exact-path authority 覆盖的 filesystem denial，executor 才能准备下一 Attempt。Cloud/Desktop 尚不能实施 endpoint-scoped network authority，因此 network denial 直接 terminal。

### ToolCallResult

ToolCall 的模型可见终态与不可变意图分表保存。每个 `tool_call_id` 最多且最终恰好一条 ToolCallResult，记录 outcome、标准化 output/error、可选 terminal Attempt 和 settled time。审批拒绝、取消、客户端工具及 provider 工具不一定存在本地 Attempt，因此不能把“最后一次 Attempt”当成 Call 终态；恢复和下一 ModelRun 只读取 ToolCallResult，不从流片段或 UI 状态猜测。

### Interaction

Interaction 是阻塞人或客户端输入的统一外壳，kind 至少包括：

- `approval`：是否允许精确 Action；
- `question`：模型缺少业务信息；
- `sign-in`：外部连接需要认证；
- `budget`：继续执行需要显式资源确认。

模型生成的本地工具参数未通过校验时，Runtime 在同一条 ModelRun 提交中记录 Call 请求与失败结果，将具体校验错误交给下一次采样。该 Call 不创建 Interaction、Attempt 或 Effect，同批其他 Call 继续按各自策略执行。Cloud 与 Desktop 仅将 SDK 标记为 `providerExecuted` 的结果归入供应商结算。

Interaction 必须有唯一 subject，指向 Call、Attempt、Turn、Task 或 Response；opened 与 settled 都是持久事实。settlement 采用 accepted、declined、invalid、failed、withdrawn、interrupted、abandoned 或 expired 等明确终态。Interaction 打开时从启动 Turn 的 Delivery 冻结 requester，委派 Turn 使用父请求的身份。响应的 principal type、id、issuer 必须全部匹配。未授权提交在同一 commit 记录 refused Response 和 Delivery，保留原等待状态。响应去重键绑定 Session、Interaction 和 principal。只有实际结算 Interaction 的 Response 可以认领恢复轮次，Cloud 重放通过该 Response 的 journal 位置定位原物理 owner。PostgreSQL 和 SQLite 在同一个事务中继承紧邻的 waiting attempt 的恢复快照并认领下一 epoch。恢复入口核对原快照。后续 ModelRun 用自己记录的 settings revision 写入新的恢复边界。

### Clearance 与 PermissionGrant

ApprovalPlan 在打开 Interaction 时冻结 action、authority、policy revision、sandbox denial disposition、sandbox profile 和 workspace generation。审批等待期间修改下一步设置不会扩张或改写该计划；接受后只能恢复这份 exact plan，binding 漂移必须重新审批。

Clearance 是从已接受 approval Interaction 与其精确 ApprovalPlan 派生的单次内存执行依据，绑定：

```text
call_id + input_digest + authority_digest + policy_revision
```

它不能跨调用复用。Clearance 不是独立可写的持久实体；ExecutionAttempt 保存 action/authority/policy digest 与来源 Interaction 作为审计和恢复事实。Attempt running 且对应 Effect 已 claim 后，Runtime 才签发进程内、不可伪造且不可序列化复用的 ExecutionPermit；AtomicToolExecutor 和 host implementation 都必须消费并复核该 permit。审批、clearance、permit 因而只有同一个 durable owner。

PermissionGrant 是 Turn 或 Session 范围的后续能力，例如精确文件路径或宿主明确声明可实施的 HTTP(S) network authority。`request_permissions` 按 Codex 的 `protocol/src/request_permissions.rs` 接收 `permissions` 和可选 `reason`，授权时长由审批响应选择，默认为当前 Turn。Grant 不直接结算发起它之后的任意 ToolCall；每次调用仍重新经过 policy。Grant 的唯一来源是已完成的权限 Call。人工决定通过 Call 的 response cause 追溯到 Interaction，自动决定保留 policy revision。Cloud 和 Desktop 均从签发 Call 的 ModelRun 读取设置版本，采样期间更新的设置从下一次采样生效。

### ToolEffect

外部副作用在进入 host implementation 前 claim。稳定 operation ID、input digest、执行状态和可查询远端关联用于恢复判断。approval 和 durable workflow 都不提供 exactly-once；结果未知时进入 reconciliation 或终止，禁止盲目重放。

## 执行与审批流程

本地调用的规范路径是：

1. 持久化 ToolCall，校验当前 tool schema 和 catalog revision；
2. AtomicToolExecutor 在 host I/O 之前组合 authorization mode、exec policy、已有 Grant 和目标 authority，产出 exact action/authority 与 policy decision；
3. 无需人审时创建 Attempt；需要人审时先持久化完整 ApprovalPlan 和 Interaction，并在工具启动前 park Turn，此时 execute 次数与 Attempt 数都为零；
4. settlement 到达后重新校验响应者、Call input、Interaction revision、frozen binding、tool availability 与 recovery owner；不得用当前更宽设置重算 authority；
5. 接受时从 exact ApprovalPlan 重建 Clearance，创建 Attempt、claim ToolEffect 并签发 ExecutionPermit；拒绝时直接结算 Call，execute 次数保持为零；
6. host adapter 只在持有有效 permit 时执行并发布 started/progress/settled；
7. typed filesystem denial 可以准备 exact-path authority 和新的 approval Interaction；批准前不启动升级 Attempt。network denial 在 endpoint enforcement 实现前直接 terminal；
8. Call 最终只产生一个模型可见 ToolResult；随后 Runtime 才进入下一 ModelRun。

同一 ModelRun 中互不冲突的调用可以并行。共享 Runtime 先执行同批已获准的独立调用，再为待审批动作冻结 workspace 并打开 Interaction。云端交还独占 guest 前先发布它的文件修改，后续执行由新 attempt 接手。若子任务仍在使用 guest，则在同一 guest 上等待该审批，即使最后一个子任务先结束也保留它。ModelRun 产生的所有调用均 terminal 或明确转为 detached task 后才能进入下一模型采样。

保留的终端由共享 executor 保存进程实例身份、原 Call/Attempt、启动命令和工作目录、工作区、实际沙箱和权限。后续 Bash Call 为本次 stdin 或 poll 取得自己的 permit。stdin 的审核以启动时的实际权限为准，权限变化或保留了额外授权时重新评估，无法施加当前禁止读取的路径时直接拒绝。输入在进程队列内再次检查实例和取消信号。

## 三档授权

三档是同一个 policy engine 的 profile，不是三套执行器：

- `ask-for-approval`：本地动作需要新增 authority 时询问；provider 原生搜索不伪装成 Bash 提权。
- `risk-based-approval`：reviewer 对精确 Action 自动评估，包括 `request_permissions`；可 approve、deny 或 escalate。approve 允许普通工具进入 Attempt。对 permission request，approve 在同一 commit 结算 Call 并授予当前 Turn 权限。后续 Call 从 journal 读取有效 grant。deny 拒绝请求，escalate 打开人工 Grant Interaction。跨 Turn 授权须由用户明确批准 Session scope。reviewer 故障时拒绝请求。
- `full-access`：跳过普通人工审批，但仍保留 Call/Attempt journal、效果 claim、取消、宿主隔离和部署级网络策略。

Cloud 的 full access 表示“宿主受管运行环境可以实施的最大权限”，不能通过关闭强制隔离来实现。Desktop 也不能退化为 Electron main 的不受限 `fs`/child process。

## Provider、客户端与本地工具

- `web_search`、provider `web_fetch` 等 provider-executed tools 留在 AI SDK/provider 调用内，不建立虚假的本地 Sandbox Attempt。
- Bash、文件、workspace、artifact 和宿主插件等 local tools 由 Runtime executor 执行。
- 浏览器/client tool 仍使用官方 AI SDK tool part，但其 request 和 result 必须由 Runtime journal 持有；客户端只能 settlement 当前 waiting Call，不能覆盖完整 assistant message。
- 普通 client Call 在同一次 Effect claim 提交中创建 `client-result` 绑定，绑定身份包含 ExecutionAttempt，revision 为该 Attempt ordinal。共享结果 admission 校验当前 running Attempt、claimed Effect、绑定的提交位置和工具输入/输出 schema，并在同一 semantic commit 中结算 Response、Interaction、Effect、Attempt 与 Call；成功和失败结果均由共享 Runtime 投影。Cloud/Desktop 不再在响应提交后另行结算 Call。`ask_user` 保持 question/Response，无 ExecutionAttempt 或 Effect。
- detached Workflow tool 由本地 Call 提交稳定 Job 后等待或返回 receipt；Workflow 不是第二个 Agent loop。

## 暂停、恢复、取消与失败

- park 前必须提交完整 ModelRun、Call、Interaction 和恢复边界；等待不持有进程、provider stream 或内存 Promise。
- resume 只从 journal 重建，重新取得执行 owner 和宿主 capability；不恢复旧 JavaScript 栈。
- 用户刷新、切换会话或 worker 重启不改变 waiting Interaction。
- Stop 先禁止新 Attempt，再取消 provider、已启动工具和子进程；未启动调用结算 interrupted。
- 已开始但结果未知的副作用不能因恢复重新运行。
- 旧 owner 的迟到 settlement、progress 或 ToolResult 由 attempt epoch/fencing 拒绝。

## Cloud/Desktop 一致性

两端共享工具名、schema、policy、Interaction、Call outcome 和 UI 投影。差异只允许在 host port：

| 能力      | Cloud                        | Desktop                     |
| --------- | ---------------------------- | --------------------------- |
| journal   | PostgreSQL                   | SQLite                      |
| isolation | Cloud host adapter           | Desktop host adapter        |
| process   | managed remote process       | managed local process       |
| workspace | Session workspace generation | user-selected workspace     |
| network   | managed egress               | OS-enforced network profile |

同一行为必须有 cross-host contract test。某个宿主无法实施一项 authority 时应明确拒绝，不能静默改变工具 schema 或 approval 语义。

## 绿地替换边界

实现时原地删除：

- 模型可见 `retry_of`、`sandbox_permissions` 和 `additional_permissions` 重试协议；
- AI SDK local `tool.execute` 与 Runtime executor 双路径；
- AI SDK approval continuation 作为持久审批真源的路径；
- Cloud/Desktop 各自的 approval state machine；
- continuation 覆盖或重建 `toolCallId` 的逻辑；
- full access 通过关闭受管执行环境实现的映射；
- 对旧 Runtime/SQLite 表和字段的双读、双写及 fallback。

Reset 范围与重建路径由 [Session Runtime](session-runtime.md) 定义。Chat、IAM、Admin、Storage 等范围外数据不因 Runtime reset 自动删除。

## 证据与有意组合

- AI SDK：复用官方模型、消息、tool part、provider tool 和 UI stream 原语；有意不采用其 local `execute` 作为本项目持久执行 owner。官方 [Manual Agent Loop](https://ai-sdk.dev/cookbook/node/manual-agent-loop) 明确把“完整控制工具执行”作为手动 loop 的适用场景。
- Anthropic [How tool use works](https://platform.claude.com/docs/en/agents-and-tools/tool-use/how-tool-use-works) 同样把 client tool 定义为“模型发出结构化请求，应用执行并回填结果”，把 web search/fetch 等 server tool 留给 provider；[Computer use security](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool) 要求隔离环境并对具有现实后果或需要明确同意的动作请求人工确认。这些资料用于交叉检查 owner 与安全边界，不引入 Anthropic wire format。
- Eve `packages/eve/src/harness/call-executor.ts::executeToolCall` 与 `packages/eve/src/harness/tools.ts::invokeTool` 证明 clearance 必须在 invoke 前重建并消费；本项目保留该 invariant，但把其进程内 projection 提升为 durable Call/Attempt/Interaction journal。
- Codex `codex-rs/core/src/tools/orchestrator.rs::ToolOrchestrator::run`、`tools/approvals.rs::ApprovalAction/request_approval` 与 `tools/sandboxing.rs::SandboxAttempt` 的顺序是 exact approval → restricted attempt → typed denial → exact escalation approval → one retry；`tools/network_approval.rs` 以 environment、host、protocol、port 作为动态网络 authority key。本项目将可实施的执行语义移植到 TypeScript AtomicToolExecutor；有意偏离处是审批与 Attempt 必须跨 Cloud worker/Desktop restart 持久恢复，模型看不到 retry lineage，且在两端具备 endpoint enforcement 前 network denial 不升级而直接 terminal。
- Codex `codex-rs/core/src/unified_exec/stdin_approval.rs::TerminalPermissions::review_requirement` 与 `ProcessEntry::stdin_approval` 区分可重新评估的权限变化与旧进程无法执行的读取禁令。`unified_exec/process_manager.rs::write_stdin_inner` 在审批后重新核对进程。这里用共享 Bash 工具的 `session_id` 表达同一交互，宿主只负责实际启动和 I/O。
- Eve `packages/eve/src/approval/requester-only.ts` 按 principal 的 type、id、issuer 校验原请求人。本项目在 Session journal 中冻结身份与拒绝结果，两端共享 admission。
- pi `packages/agent/src/agent-loop.ts::prepareToolCall/executePreparedToolCall` 证明 schema validation 与 `beforeToolCall` preflight 必须先于任何 `tool.execute`，并先完成并行批次的全部 preflight；其 hook 和 loop 是进程内机制，本项目不采用它作为审批或恢复真源。

## 验证边界

最低测试必须覆盖：批准前零 Attempt/零 execute、decline 零 execute、fresh session/executor 接受后原 Call 只执行一次、frozen binding 漂移拒绝、伪造 permit 拒绝、typed filesystem denial 只有一次 exact-path retry、network denial terminal、risk-based `request_permissions` reviewer 的 approve/deny/escalate、Turn/Session Grant 隔离、幂等响应与 effect replay、并行调用等待、取消清理、worker/desktop 重启恢复、未知 effect 不重放、Cloud/Desktop 三档 parity、provider tool 互操作和标准 UIMessage 投影。
