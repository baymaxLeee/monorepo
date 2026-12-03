# Eve / Codex 对照下的 Agent Runtime 终态审计

> 审查范围：shared `@repo/agent-runtime`、Cloud Runtime、Desktop Runtime、Chat/UIMessage 适配层。
>
> 终态标准：Eve 式 durable Session Kernel 是唯一 lifecycle 与 next-action owner；Codex 式 execution plane 只负责把一次外部动作安全做完；AI SDK 保留模型、消息、工具和 UIMessage 协议，但不拥有跨 ModelRun 自动循环。

## 结论

这次重构已经跨过最关键的架构分水岭：当前主路径不再是“Cloud/Desktop/AI SDK 先跑，事后翻译成 Eve 风格事件”，而是：

```text
durable Session journal
        │
        ▼
SessionKernel.next(projection)
        │
        ├── invoke-model ───────> Host model transport（严格一次 ModelRun）
        ├── execute-call ───────> claimed Effect + Host executor
        ├── await-interaction ──> durable Interaction
        └── terminal action ────> complete/fail/cancel Turn
                 │
                 └──────── canonical checked commit ───────┘
```

旧 `RuntimeTurn`、AI SDK 自动多步 loop、Cloud 私有 runtime、Desktop 私有 tool/input loop 已从生产路径物理删除。Cloud 与 Desktop 仍然各有 driver 和 adapter，但它们只能执行 Kernel action，不能定义另一套语义生命周期。

锐评也必须更新：继续拿旧 review 里已经删除的路径当“当前缺口”，和继续保留旧代码一样有害。架构文档如果描述不存在的 owner，本身就是一条会复活错误实现的兼容路径。

## 上游参考的正确用法

### Eve：抄 execution topology，不抄文件名

本次移植核对的 Eve revision 为 `f96304c724dc9a86b0f3eeffe7ad97bfb17901c4`。生产实现已经融合进 `packages/agent-runtime/src/`；完成移植后不再保留上游源码快照，来源、许可证与直接改写文件的 revision header 见 `packages/agent-runtime/ATTRIBUTION.md`。

吸收的核心不是单独一个 `cascade.test.ts`，而是这一整条不变量链：

- durable inbox/Delivery 先于执行；
- projection 是下一步决策输入，不是事后报表；
- 每次 provider 调用只推进一个 ModelRun；
- semantic facts 只能通过唯一 commit boundary；
- cascade、schema validation 与 stream checker 在持久化前执行；
- Interaction 是可恢复 parked state；
- interrupted/orphan recovery 回到同一个 state machine。

仓内对应实现集中在：

- `execution/session/decision.ts`：`SessionKernel.next()`；
- `execution/session/turn-step.ts`：只执行一个 Kernel action；
- `execution/session-execution.ts`：ModelRun/Call/Attempt/Effect semantic writer；
- `harness/session-machine/lines.ts`：唯一 checked commit boundary；
- `harness/session-machine/cascade.ts`：terminal cascade；
- `protocol/session-events/checker.ts`：增量 durable invariant checker；
- `execution/runtime-session.ts`：OCC、attempt-scoped transition 与 canonical append。

### Codex：抄 execution safety，不抄 CLI 会话 owner

本次行为移植核对的 Codex revision 为 `1145028ae47e8119955323d38ce34122d418f951`。生产实现已经融合进 shared execution modules 与 Host sandbox adapters；完成移植后不再保留 Rust 源码快照，来源、许可证和行为测试映射见 `packages/agent-runtime/ATTRIBUTION.md`。

Codex 值得吸收的是原子执行器的硬约束：

- approval 在副作用前形成结构化、冻结的 execution plan；
- sandbox profile、authority、workspace generation 与 attempt 绑定；
- Effect 在进入 Host 副作用前 durable claim；
- cancellation 贯穿 model/tool/process，迟到 writer 被 fencing；
- denial 与提权重试是显式状态转换，不是静默 fallback；
- outcome unknown 不盲目重放不可逆副作用；
- process tree、timeout、stdout/stderr 和 cleanup 有界。

不照搬 Codex 的 Rust session/task loop、CLI product model 或 provider-specific conversation state。它们不能成为 shared Session Kernel 之外的第二 owner。

## 已经落地的终态不变量

### 1. Session Kernel 已取得调度主权

`SessionKernel.next()` 根据 journal projection 返回明确 action。driver 执行 action 后把 outcome 交回 shared semantic writer，再次从最新 projection 求下一步。Host 不再根据 SDK callback、HTTP 状态或本地内存自行决定“继续模型、执行工具还是结束 Turn”。

主 ModelRun 的 focused test 明确断言 provider boundary `claim(modelRunId)` 一次且仅一次。compaction、approval reviewer 与 conversation title 等辅助模型调用也通过 fenced ContextChange ModelRun 执行，不是隐藏 provider call。

### 2. AI SDK 已退回协议与单次采样边界

AI SDK 继续提供 `UIMessage`、model messages、ToolCall/ToolResult、provider tools、stream parts、AbortSignal 和模型 transport。它不再通过 `ToolLoopAgent`/`stopWhen` 拥有跨模型步骤循环。

一次 `invoke-model` action 对应一个明确、已开始且已 claim 的 ModelRun。模型产生的 local Call 不在 SDK 内自动执行；Call 先成为 durable fact，之后由 Kernel 决定 policy、Interaction 或 execution。

### 3. semantic commit 已经只有一个入口

shared line writer 在 append 前完成：

1. 基于当前 projection 执行 cascade；
2. 校验 event schema；
3. 用 stream checker 验证 introducer、引用、唯一 settlement、approval/permission binding 与 lifecycle 顺序；
4. 通过 expected position OCC append；
5. 从提交后的 journal 重建 projection。

PostgreSQL 与 SQLite 只实现 store contract，不能各自发明 cascade 或修补非法 facts。生产代码没有 Host 直接 `fact(...)` author lifecycle，也没有绕过 `RuntimeSession` 的 semantic append。

### 4. Effect claim 在 Host 副作用之前

Call policy/approval 先产生冻结 execution plan；Attempt/Effect claim durable 成功后，Host executor 才能进入 Bash、文件、MCP、media 或 client execution。重复执行复用 terminal result；stale attempt 无权 settlement；outcome unknown 进入 reconciliation/terminal handling，不靠幂等假设掩盖双执行。

shared `SessionKernel.acceptedCallApproval()` 是 Cloud/Desktop 恢复已批准 execution plan 的唯一 facade。Host 不重新运行 reviewer，也不从 UI 状态猜批准结果。

### 5. recovery 与正常执行共用同一个 Kernel

Cloud orphan recovery 与 Desktop startup recovery 只处理 physical ownership：锁定 exact attempt epoch、提交 interrupted/refused terminal facts、清理旧 Sandbox/进程，然后重新进入 `SessionKernelDriver`。

`RuntimeSessionStore.appendAfterTurnAttemptInterruption(...)` 原子要求目标 attempt 仍是 latest interrupted owner。若 replacement attempt 已存在，旧 controller 收到 `RuntimeTurnAttemptOwnershipConflictError`，不能覆盖新 owner；物理资源清理仍继续。

不存在 Host 私有的 `resume-next-step`、`regenerate-model` 或 recovery loop。journal projection 仍需要继续时，下一动作只能由 `SessionKernel.next()` 得出。

### 6. Delivery 是 steer/queue 产品语义的唯一事实源

`follow-up` 与 `next-turn` 都先写入携带 immutable text/file parts 的 Delivery。Kernel 决定它 join 当前 Turn 的下一 ModelRun，还是在当前 Turn 结束后启动后续 Turn。它们不是 AI SDK `steer()` / `queue()` 拥有的私有队列。

跨端状态只保留：

- `accepted`：durable admitted，等待 Kernel 消费；
- `delivered`：durable consumed，官方 `steering-message` 已进入 transcript；
- `not_delivered`：durable refused，必须保持用户可见。

`dispatching` 和 `unconfirmed` 没有 Kernel fact 或任何生产者，已经从 source contracts 与 UI 分支删除。保留这种无事实来源的状态不是“兼容”，而是在 UI 中偷偷重建第二状态机。

## Cloud/Desktop 允许保留的差异

| 边界 | Cloud | Desktop | 不允许发生的事 |
| --- | --- | --- | --- |
| journal | PostgreSQL + transaction/OCC | SQLite + transaction/OCC | Host author semantic facts |
| physical ownership | lease + attempt epoch | local owner + attempt epoch | 用进程存活代替 fencing |
| model transport | signed provider capability | inference relay capability | transport 自动多步 loop |
| Effect executor | cloud sandbox/Storage/MCP/Job | Seatbelt/workspace/relay | claim 前执行副作用 |
| UI sink | SSE materialized projection | Electron bridge stream | UI snapshot成为恢复真源 |
| cleanup | sandbox finalization/release | process tree/workspace cleanup | cleanup 反向决定语义成功 |

`run.ts` 和 `session-manager.ts` 可以是宿主装配与 action pump，但不能重新拥有 lifecycle。文件大小不是判据；是否 author facts、选择 next action、重跑 reviewer 或维护私有 input/recovery state 才是判据。

## 保留的产品体验

底层换血不以牺牲产品协议为代价：

- useChat、AI Elements、官方 UIMessage/tool/file/source/steering parts；
- 一个 Turn 内多个 ModelRun 与并行 Calls；
- composer 在可 steer 时保持交互，发送后立即清空；
- `follow-up` 加入当前任务的下一模型决策，`next-turn` 等当前任务完成；
- `not_delivered` 持久可见且不自动转成新 Turn；
- approval、ask-user、client tool、Stop、断线重连和历史恢复；
- plugins、skills、tool search、files、media、artifacts、workspace changes；
- context usage、compaction、provider/model/reasoning 设置；
- compaction 复用当前会话 provider/model/reasoning effort；
- retry 只由明确 network evidence 触发，不能因为模型慢而重试。

这些能力必须从 journal/Kernal projection 恢复，而不是由 React、SSE hub 或 Electron 内存兜底。

## 已删除且禁止复活的路径

- `packages/agent-runtime/src/turn/`；
- Cloud `application/agent/runtime/`；
- Desktop `runtime-tools.ts` 与 `turn-inputs.ts`；
- AI SDK 自动多步 ToolLoopAgent owner；
- Host lifecycle fact authoring；
- Host 私有 recovery classifier/loop；
- claim 之后才补写的 Effect 记录；
- 旧 text-only `/inputs` payload；
- Delivery 双读、双写、fallback 和无 producer UI 状态。

任何后续修改若需要其中之一才能工作，应判定为架构回归，而不是“临时兼容”。

## 当前证据与仍需诚实面对的验收边界

已取得的本地证据包括 shared Kernel/runtime focused tests、Cloud recovery/lease tests、Desktop 全套 tests，以及三端 typecheck。关键竞态测试覆盖 replacement attempt 拒绝旧 semantic terminal writer，同时保证旧 Sandbox cleanup 继续。

仍不能伪装成已验证的边界：真实 PostgreSQL fencing integration 需要设置 `RUNTIME_POSTGRES_INTEGRATION=1` 并连接隔离测试数据库；当前默认执行会 skip。没有这个结果，只能说事务实现和单元契约通过，不能说真实数据库竞态已经被证明。

最终门禁不是“文件搬完”或“类型检查通过”，而是：

- 搜索不到旧 owner、旧状态和绕过 canonical commit 的生产路径；
- shared、Cloud、Desktop、Chat、AI Elements 与 schema/codegen 全部通过；
- cancellation、approval、replacement attempt、outcome unknown、reconnect 与 Delivery refusal 均有反例测试；
- final diff 中没有兼容层、双写、fallback 或 Host semantic authoring；
- 跳过的真实外部边界被明确列出，不冒充通过。

## 最终判词

之前那套实现最大的问题不是“代码不优雅”，而是 owner 错了：AI SDK、Cloud、Desktop 都能各自决定生命周期，journal 只能记账。现在正确方向已经落地——journal 是事实源，Kernel 是唯一决策者，Host 是受 fencing 的执行器，AI SDK 是协议和单次模型 transport。

以后最危险的回退不会长得像一次大重构，而会长得像一个“方便的小补丁”：在 `run.ts` 多判断一次、在 `session-manager.ts` 多恢复一次、在 UI 多加一个无 producer 状态、在 executor 里先做再 claim。对这些改动应直接拒绝。终态不是靠更多抽象守住的，而是靠唯一 owner、唯一 commit、先 claim 后 effect，以及把旧路径真的删掉。
