# 工具执行、授权与阻塞交互

状态：**accepted and implemented**。冻结 Kernel、checked journal boundary、Cloud/Desktop action drivers 与统一 approval continuation 已实现。AI SDK 直执行本地工具、模型可见 `retry_of`、Cloud/Desktop 分叉 approval continuation 和旧数据库字段均不是兼容边界，禁止恢复。

决策键：一个模型产生的工具调用如何在 Cloud 与 Desktop 上经过策略、审批、沙箱、重试、取消和进程恢复，同时只向模型提交一次最终结果？

## 决定

`@repo/agent-runtime` 是本地工具调用生命周期的唯一 owner。AI SDK 继续负责模型/provider 调用、标准 `ModelMessage`、`ToolCall`、`ToolResult`、provider-executed tools 和 UIMessage 原语；它不直接执行 Runtime 本地工具，也不拥有可持久化审批。Cloud Runtime 与 Desktop 只实现同一执行 port 的宿主能力。

一个用户需求仍是一个 Turn。一个 Turn 包含多个顺序 ModelRun；每个 ModelRun 发起一次模型采样并可以产生零到多个 Call。Runtime 执行本次 ModelRun 的本地调用并收集 provider 工具结果，所有调用达到终态后把标准 ToolResult 投影到下一 ModelRun。模型不参与同一个 Call 内部的沙箱升级、审批恢复或执行重试协议。

```text
Turn
  └─ ModelRun N
      ├─ one model call
      ├─ zero or more immutable ToolCalls
      │   └─ zero or more ExecutionAttempts
      │       └─ optional blocking Interaction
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

## 持久事实

Runtime 生命周期采用 Eve 风格的 append-only commit stream。一次合法 transition 产生一组有序 facts，并作为一个不可拆分的 commit 追加到 `session_commits`；`position` 只在同一 Session 内单调递增，`committed_at` 仅用于展示和耗时，不能参与排序。Cloud PostgreSQL 与 Desktop SQLite 都必须在同一数据库事务中追加 commit 并更新关系投影。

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

Attempt 是 ToolCall 的一次具体执行，固定执行 owner、authority digest、sandbox profile、workspace generation 和 attempt ordinal。一个 Call 可以先有受限 Attempt，再因 typed sandbox denial 创建权限更大的 Attempt；它们仍只结算一个 Call。

普通非零退出和工具业务错误直接结算，不自动提权。只有宿主返回结构化、可归因且可由新增 authority 覆盖的 denial，executor 才能准备下一 Attempt。

### ToolCallResult

ToolCall 的模型可见终态与不可变意图分表保存。每个 `tool_call_id` 最多且最终恰好一条 ToolCallResult，记录 outcome、标准化 output/error、可选 terminal Attempt 和 settled time。审批拒绝、取消、客户端工具及 provider 工具不一定存在本地 Attempt，因此不能把“最后一次 Attempt”当成 Call 终态；恢复和下一 ModelRun 只读取 ToolCallResult，不从流片段或 UI 状态猜测。

### Interaction

Interaction 是阻塞人或客户端输入的统一外壳，kind 至少包括：

- `approval`：是否允许精确 Action；
- `question`：模型缺少业务信息；
- `sign-in`：外部连接需要认证；
- `budget`：继续执行需要显式资源确认。

Interaction 必须有唯一 subject，指向 Call、Attempt、Turn、Task 或 Response；opened 与 settled 都是持久事实。settlement 采用 accepted、declined、invalid、failed、withdrawn、interrupted、abandoned 或 expired 等明确终态。批准不是工具结果，问题回答也不是权限授予。

### Clearance 与 PermissionGrant

Clearance 是从已接受 approval Interaction、当前 policy 与精确 Action 派生的单次内存执行凭据，绑定：

```text
call_id + input_digest + authority_digest + policy_revision
```

它不能跨调用复用。Clearance 不是独立可写的持久实体；ExecutionAttempt 保存其来源 Interaction 和 authority/policy digest 作为审计与恢复事实。执行器在调用 host implementation 前必须重新构造并验证 Clearance，避免 approval 与 clearance 两个 owner 漂移。

PermissionGrant 是 Turn 或 Session 范围的后续能力，例如精确文件路径或宿主可实施的 HTTP(S) target。`request_permissions` 可以产生 Grant，但 Grant 不直接结算发起它之后的任意 ToolCall；每次调用仍重新经过 policy。自然语言中的“我授权了”不产生 Grant。

### ToolEffect

外部副作用在进入 host implementation 前 claim。稳定 operation ID、input digest、执行状态和可查询远端关联用于恢复判断。approval 和 durable workflow 都不提供 exactly-once；结果未知时进入 reconciliation 或终止，禁止盲目重放。

## 执行与审批流程

本地调用的规范路径是：

1. 持久化 ToolCall，校验当前 tool schema 和 catalog revision；
2. policy 组合 authorization mode、exec policy、已有 Grant 和目标 authority；
3. 无需人审时签发 Clearance；需要人审时持久化 Interaction，并在工具启动前 park Turn；
4. settlement 到达后重新校验响应者、Call input、当前 schema 与当前 policy；
5. 签发与精确 Action 绑定的 Clearance，claim ToolEffect，创建 Attempt；
6. host adapter 执行并发布 started/progress/settled；
7. typed sandbox denial 可以准备新的 authority 和新的 approval Interaction；批准前不启动升级 Attempt；
8. Call 最终只产生一个模型可见 ToolResult；随后 Runtime 才进入下一 ModelRun。

同一 ModelRun 中互不冲突的调用可以并行。一个 Call 等待审批时，已获准且不依赖它的调用可以完成；ModelRun 产生的所有调用均 terminal 或明确转为 detached task 后才能进入下一模型采样。

## 三档授权

三档是同一个 policy engine 的 profile，不是三套执行器：

- `ask-for-approval`：本地动作需要新增 authority 时询问；provider 原生搜索不伪装成 Bash 提权。
- `risk-based-approval`：reviewer 对精确 Action 自动评估，安全动作直接签发 Clearance，风险、不确定或扩大 authority 的动作询问用户。
- `full-access`：跳过普通人工审批，但仍保留 Call/Attempt journal、效果 claim、取消、宿主隔离和部署级网络策略。

Cloud 的 full access 表示“宿主受管运行环境可以实施的最大权限”，不能通过关闭强制隔离来实现。Desktop 也不能退化为 Electron main 的不受限 `fs`/child process。

## Provider、客户端与本地工具

- `web_search`、provider `web_fetch` 等 provider-executed tools 留在 AI SDK/provider 调用内，不建立虚假的本地 Sandbox Attempt。
- Bash、文件、workspace、artifact 和宿主插件等 local tools 由 Runtime executor 执行。
- 浏览器/client tool 仍使用官方 AI SDK tool part，但其 request 和 result 必须由 Runtime journal 持有；客户端只能 settlement 当前 waiting Call，不能覆盖完整 assistant message。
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

- Eve `f96304c724dc`：`harness/model-call/call.ts`、`harness/call-executor.ts`、 `harness/clearance.ts`、`harness/session-machine/*`。验证 AI SDK 单步模型调用、Runtime 自执行 local calls、call-bound clearance 和 durable parked work。
- Codex `1145028ae47e`：`core/src/tools/orchestrator.rs`、`approvals.rs`、`parallel.rs`、 `session/mod.rs` 及 `core/tests/suite/guardian_sandbox_retry.rs`。验证同一个 ToolCall 内的策略、sandbox denial、重新审批和升级 Attempt。
- Pi `edfe6b2ef322`：`packages/agent/src/agent-loop.ts`。验证轻量 before/after tool hooks 与 ToolResult 回灌，不把 hooks 误当 durable approval state machine。
- AI SDK：复用官方模型、消息、tool part、provider tool 和 UI stream 原语；有意不采用其 local `execute` 作为本项目持久执行 owner。官方 [Manual Agent Loop](https://ai-sdk.dev/cookbook/node/manual-agent-loop) 明确把“完整控制工具执行”作为手动 loop 的适用场景。
- Anthropic [How tool use works](https://platform.claude.com/docs/en/agents-and-tools/tool-use/how-tool-use-works) 同样把 client tool 定义为“模型发出结构化请求，应用执行并回填结果”，把 web search/fetch 等 server tool 留给 provider；[Computer use security](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool) 要求隔离环境并对具有现实后果或需要明确同意的动作请求人工确认。这些资料用于交叉检查 owner 与安全边界，不引入 Anthropic wire format。

Eve 提供结构，Codex 提供 Coding execution 语义，AI SDK 提供模型与消息协议。任何一个参考实现都不是整体复制对象。

## 验证边界

最低测试必须覆盖：批准前不启动、批准后原 Call 只执行一次、恢复时 schema/policy recheck、错误 Clearance 拒绝、受限批准不授权升级 Attempt、allow-once/session 隔离、并行调用等待、取消清理、worker 重启恢复、未知 effect 不重放、Cloud/Desktop 三档 parity、provider tool 互操作和标准 UIMessage 投影。
