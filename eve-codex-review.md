# Agent Runtime 绿地重构现状审查

状态：**未冻结，未达到终态验收**  
目标比例：**约 70% Eve durable Session Kernel + 约 30% Codex execution safety**  
上游基线：Eve `f96304c724dc9a86b0f3eeffe7ad97bfb17901c4`，Codex `1145028ae47e8119955323d38ce34122d418f951`，Pi `edfe6b2ef32283d31efc9e26db86fe48be19d3b2`

本文是后续实现和最终架构 review 的验收基线。现有代码、测试和 ADR 只能证明当前状态，不能为当前设计背书。若实现与本文终态冲突，应修改或删除实现，不得通过补充兼容层降低终态要求。

## 1. 背景与目标

本仓库正在原地进行 Agent Runtime 绿地重构。历史 Runtime 数据、旧 Host loop、旧 AI SDK 自动多步执行、Cloud/Desktop 私有恢复与审批 continuation 都不是兼容边界。

重构保留的不是旧实现，而是产品能力：

- AI SDK 的 model/provider、ModelMessage、ToolCall/ToolResult、UIMessage 与 stream 协议；
- Chat `useChat`、AI Elements、Desktop renderer 已有交互体验；
- Cloud/Desktop 相同的多 ModelRun、工具、审批、Stop、恢复、steering、queue、plugins、skills、artifact/media 与 subagents 能力。

重构必须替换的，是这些能力背后的 lifecycle owner 和事实源。

**终态正确是唯一验收标准。** Diff 大小、是否保留旧测试、是否能兼容旧 Runtime 数据、是否能渐进发布，都不是本轮核心 Runtime 的验收条件。

## 2. 不可妥协的终态

### 2.1 唯一 owner

`@repo/agent-runtime` 内的 `SessionProgram / SessionKernel` 是以下生命周期的唯一决策 owner：

- Session owner boot、接管、暂停、恢复与最终化；
- Delivery admission、steer、queue 与 Turn 边界；
- Turn、ModelRun、Call、ExecutionAttempt、Effect；
- Interaction、Response、PermissionGrant；
- Task、ChildSession 与父子取消传播；
- ContextChange、compaction 与有界 continuation。

AI SDK 不拥有自动多步 loop。一次模型调用严格对应一个 ModelRun。

Cloud 和 Desktop 不得再次调用 reducer 后自行解释下一步，不得自行生成 semantic facts，不得拥有第二套 recovery、compaction、delegation 或 finalization program。

### 2.2 唯一事实源

PostgreSQL/SQLite canonical Session journal 是唯一可重建事实源。

以下状态都不是 authority：

- 进程内 Map、Set、Promise 或 AbortController；
- SSE writer、浏览器 snapshot 或 Electron renderer state；
- AI SDK agent/step 对象；
- provider stream、response continuation、PID 或 Sandbox 句柄；
- Host 私有的“已 dispatch”标记。

### 2.3 唯一执行路径

```text
journal
  -> schema validation + cascade + stream checker
  -> projection
  -> SessionProgram / SessionKernel.next()
  -> explicit action
  -> Attempt / Effect durable claim
  -> frozen ExecutionPermit
  -> Host capability
  -> canonical settlement
  -> projection
  -> same Kernel again
```

崩溃恢复必须重新进入这条路径，不能恢复旧 JavaScript 指令位置，也不能进入 Cloud/Desktop 私有 recovery loop。

### 2.4 Host 的最终职责

Host 只实现：

- journal transaction；
- physical attempt、lease、epoch 与 fencing；
- 单次模型传输；
- sandbox/process/filesystem/network 等 Effect executor；
- Effect reconciliation capability；
- UI/SSE/Electron observation sink；
- provider、workspace、plugin 等已解析 capability 注入。

Host 可以拒绝无法执行的 capability，但不能改变 Kernel 语义。

## 3. 当前完成度

下表的百分比是按终态能力评估的工程估算，不是按文件数或代码行统计。

| 能力 | 审查时完成度 | 结论 |
| --- | ---: | --- |
| canonical facts / projection / schema | 85% | 主干已建立 |
| checked commit / cascade / stream checker | 90% | 基本达到 Eve 级提交边界 |
| 单步 ModelRun 与 Call/Attempt/Effect | 75% | 主路径成立，终止决策仍有 P0 |
| Codex approval/sandbox/permit/process safety | 85% | 当前最完整的一层 |
| Interaction/Response | 70% | 审查时缺少 responder authorization，落实位置见 P1.6 |
| SessionKernel next-action 语义 | 55% | reducer 存在，但失败、Task、steering、length 判定不完整 |
| owner boot / start-turn / session program | 45% | Host 仍解释 `start-turn` 并编排 attempt |
| recovery / takeover / fencing contract | 60% | 两端能重入 Kernel，但共享 recovery program 缺失 |
| ContextChange / compaction | 45% | 仍主要藏在 Host `prepareModelRun` |
| Task / ChildSession scheduler | 50% | facts 已共享，调度、恢复、取消仍 Host 化 |
| session finalization / cleanup | 30% | 缺少共享 terminal program |

综合判断：**底座约完成六成，但完整 Session Kernel 尚未完成。当前不能称为 Runtime frozen。**

## 4. 已经搬对的核心

### 4.1 Eve 部分

- Session/Turn/ModelRun/ContentPart/Call/Attempt/Effect/Interaction/Response/Task/ChildSession/ContextChange 事实族；
- projection 驱动的 `SessionKernel.next()`；
- checked semantic commit boundary；
- terminal cascade、schema validation 与 stream invariant checker；
- 每次模型调用一个 ModelRun；
- Interaction response 与 replacement attempt 的原子提交；
- Cloud PostgreSQL 与 Desktop SQLite 的 attempt epoch/fencing 基础。

### 4.2 Codex 部分

- 三档 authorization mode；
- frozen action、authority、policy revision、sandbox profile 与 workspace generation；
- 不可伪造且执行前校验的 `ExecutionPermit`；
- sandbox-first execution；
- typed sandbox denial；
- filesystem exact-path 单次提权 retry；
- 网络 denial 在没有 endpoint-scoped enforcement 时 fail closed；
- Desktop Seatbelt 与 Cloud process-group/PID namespace 取消。

Codex 只应继续强化 execution safety。不得引入第二套 Codex Session loop。

## 5. 已证实的核心缺口

本节的文件路径和行号定位重构前的评审基线。当前实现入口见第 9 节。

### P0.1 失败 ModelRun 会被完成为成功 Turn

证据：`packages/agent-runtime/src/execution/session/decision.ts:239-250`。

当前终止分支没有检查最新 ModelRun 的 outcome。Provider failure 可以先正常落为 `model.settled(outcome=failed)`，随后 Kernel 仍返回 `complete-turn`，Host 再把 physical attempt 和 stream 报告为成功。

验收要求：

- 只有 completed ModelRun 可以进入正常 Turn completion；
- failed/interrupted/abandoned 必须返回明确的 fail/cancel/recover action；
- Cloud/Desktop 不得各自解释 ModelRun failure。

### P0.2 running Task 没有阻止 Turn 完成

证据：`packages/agent-runtime/src/execution/session/decision.ts:239-250`，`harness/session-machine/transitions.ts:219-236`。

当前 Kernel 在 `complete-turn` 前不检查 running agent Tasks。Turn 结束后的 cascade 会把仍运行的 Task 取消，丢失 ChildSession 的最终结果。

验收要求：

- Kernel 返回 `wait-tasks`/等价 action；
- Task activity、用户输入、取消都能唤醒同一 Turn；
- Task 只在显式终止或父生命周期终止时结束，不能因主模型先输出文字而被隐式取消。

### P1.1 阻塞期间的 steering 不可达

证据：`packages/agent-runtime/src/execution/session/decision.ts:160-216`。

Kernel 在查看 follow-up steering 前先返回 `wait-interaction`、`wait-client` 或 `wait-execution`。一旦阻塞，后续每次都会选择相同 wait action，当前 Turn 的 steering 永远不被消费。

验收要求：

- steering 是 blocked Turn 的正式唤醒源；
- 必要时 canonical 地 interrupt/supersede pending Call 或 Interaction；
- `steer=current Turn` 与 `queue=next Turn` 不得互换。

### P1.2 `finishReason=length` 被直接当成最终成功

证据：`packages/agent-runtime/src/execution/session/decision.ts:239-250`。

当前没有 durable、有界的 continuation action。截断输出会直接完成 Turn。

验收要求：Kernel 持久记录 continuation 次数和原因，并在明确上限内继续单次 ModelRun；Host 不得私自 retry。

### P0.3 `start-turn` 仍由 Host 编排

证据：

- `packages/agent-runtime/src/execution/session/turn-step.ts:71-77` 对 `start-turn` 只返回 waiting；
- Cloud `apps/backend/services/runtime/src/application/agent/runs/physical.ts:263-289` 再次调用 `SessionKernel.next()`；
- Desktop `apps/frontend/apps/desktop/electron/runtime/session-manager.ts:874-904` 再次调用 `SessionKernel.next()`。

这证明当前 Driver 不是完整 Session Program。Host 仍然解释 Kernel action 并决定如何开始下一 Turn。

验收要求：共享 Program 执行 `start-turn`，Host 只提供原子 `claimTurnOwner` transaction port。

### P1.3 共享 recovery 只有 snapshot DTO，没有 recovery program

证据：`packages/agent-runtime/src/execution/session/recovery.ts` 仅定义 `PersistedTurnRecoverySnapshot`；Cloud recovery 状态机位于 `runs/physical.ts:480-645`，Desktop recovery 状态机位于 `electron/runtime/journal.ts:687-773`。

已出现确定性漂移：Desktop `claimRecoveryAttempt` 已复制 ordinal `-1` boundary，`DesktopKernelHost.create()` 又用当前投影无条件重写同一 ordinal。崩溃窗口内若已有新 semantic commit，会在进入 Kernel/Effect reconciliation 前发生 boundary identity conflict。

验收要求：

- shared `SessionRecovery.classify()` 返回明确 recovery action；
- Cloud/Desktop 只实现 physical claim/fence/load ports；
- recovery 与正常执行进入同一 Driver；
- 同一个 recovery invariant 由两端 contract tests 证明。

### P1.4 ContextChange/compaction 仍是 Host 内的小型 loop

证据：Cloud `cloud-kernel-host.ts:305-395` 和 Desktop `desktop-kernel-host.ts:399+` 的 `prepareModelRun()` 同时承担 history projection、compaction 决策、compaction ModelRun、checkpoint 和 recovery boundary。

Cloud 的 `beforeCompleteTurn()` 还会在 Turn 完成前运行 conversation-title ModelRun。

验收要求：

- Kernel 返回 `compact-context`、`invoke-context-model`、`invoke-model` 等显式 action；
- Host 的 `prepareModelRun` 退化为单次冻结模型传输准备；
- title 是共享 ContextChange 或 Turn 完成后的 projection consumer，不能是 Host lifecycle hook。

### P1.5 Task/ChildSession 有共享 facts，但没有共享 durable scheduler

证据：Cloud 调度在 `runs/delegation.ts`/`runs/run.ts`，Desktop 调度在 `session-manager.ts:918-1201`。

已证实的问题：

- Desktop Task commit 后、ChildSession schedule 前崩溃会永久搁置；
- Desktop 旧 child completion 可错误结束已有更新 Delivery 的 Task；
- Desktop `wait_agent` 不会被新用户输入唤醒；
- 父 Turn 取消不会可靠传播到运行中的 ChildSessions；
- Desktop spawn replay 对同一 callId 的冲突参数校验不足。

验收要求：shared scheduler 从 journal 重建 pending assignment，持久化 wake/cancel intent，并让 Cloud/Desktop 复用同一状态分类。

### P1.6 Interaction 响应者授权

共享 Session machine 在 Interaction 打开时从 Turn 的原始 Delivery 冻结 requester。Cloud 使用 Chat 认证身份，Desktop 使用本地身份，委派 Turn 继承发起人。响应按 type、id、issuer 验证。越权响应记为 refused，原 Interaction 保持 open，也不会占用发起人的重试键或认领物理 Turn。

实现见 `src/session/machine/cascade.ts`、`src/session/machine/responses.ts` 和 `src/session/journal-session.ts`（位于 `packages/agent-runtime/`）。验收覆盖越权、重复提交与原发起人随后成功响应。

## 6. 暴力 copy + 原地替换方案

这里的“copy”不是把 Eve/Codex 作为永久 third_party 放进仓库，而是以权威源码为初始实现，立刻改成本项目词汇、ports 和测试，然后删除被替代路径。

### 目标目录结构

```text
packages/agent-runtime/src/
  session/                         # 约 70% Eve：唯一 durable lifecycle owner
    machine/                       # facts -> transition -> cascade -> checked commit
    program/                       # SessionProgram、TurnProgram、blocked activity
    recovery/                      # checkpoint、takeover、recovery classification
    finalization/                  # terminal outcome、Task/ChildSession cancel/cleanup
    projection/                    # next-action 所需的纯 selectors
  execution/                       # 约 30% Codex：不拥有 Session loop
    atomic/                        # frozen plan、permit、approval、sandbox retry
    process/                       # process identity、cancel、output/session safety
    effects/                       # 消费已 claim 的 Effect、校验 permit、调用宿主 I/O
  adapters/
    ai-sdk/                        # ModelMessage/UIMessage 与严格单次 ModelRun
  host/
    ports.ts                       # journal/model/effect/lease/observation capability ports
  protocol/                        # host-neutral events、schemas 与 public projections
  tools/                           # shared manifest/catalog/product tool contract
```

禁止在新树中保留 `legacy`、`compat`、`v2`、`adapter-to-old` 或第二套 loop。旧目录只允许在消费者尚未迁完的同一实施阶段短暂存在；最终 diff 必须证明旧入口、旧导出和旧 Host authoring 全部删除。

### Phase A：直接移植 Eve Session Program 主干

以 Eve 下列模块为结构模板：

- `execution/session/program.ts`；
- `execution/session/turn.ts`；
- `execution/session/owner-boot.ts`；
- `execution/session/interrupted-step.ts`；
- `execution/session/finalization.ts`；
- `execution/session/checkpoint.ts`；
- `harness/session-machine/cascade.ts` 与 `commit.ts` 继续作为已迁主干。

在 `packages/agent-runtime` 内建立本项目的：

- `SessionProgram`；
- `SessionOwnerClaimPort`；
- `SessionRecovery`；
- `SessionFinalizer`；
- blocked activity multiplexer；
- durable Task scheduler。

不是在现有 Driver 外包一层 facade，而是替换现有不完整 driver/reducer 组合。

### Phase B：补齐 reducer 与失败语义

优先实现并用 focused tests 锁死：

1. failed ModelRun 不得完成 Turn；
2. running Task 必须 hold Turn；
3. blocked Interaction/Call 可被 steering 唤醒；
4. length termination 进入有界 continuation；
5. cancellation 传播到 Attempt、Effect、Task 与 ChildSession；
6. Session finalization 关闭所有仍开放的后代并清理 physical resources。

### Phase C：收回 Host owner

将以下行为移入 shared Program 后，立即删除 Host 对应实现：

- queued Turn claim；
- recovery classification；
- compaction/title lifecycle hook；
- delegated Task reconciliation/polling；
- Interaction dispatch dedupe Map；
- Host 自行决定 Turn completed/waiting/failed 的分支。

Cloud/Desktop ports 只返回 transaction/transport/effect 的物理结果。

### Phase D：Codex execution safety 精确收口

保留当前 `AtomicToolExecutor` 与 `ExecutionPermit` 主干，继续逐项对齐 Codex：

- exact authority；
- approval audience 与 review result；
- sandbox profile；
- escalation retry 的单次性和原始 action 绑定；
- cancellation/process-tree cleanup；
- endpoint-scoped network capability。

不得移植 Codex session loop、conversation manager 或第二套 tool lifecycle。

### Phase E：迁移所有消费者并删除旧路径

迁移顺序：

1. shared Kernel tests；
2. Cloud Runtime host；
3. Desktop host；
4. Chat server/OpenAPI；
5. Chat app/web、Desktop bridge 与 renderer；
6. AI Elements/UI projections。

同一阶段迁移生产者、消费者、fixture、schema 和测试，然后删除旧路径。禁止双读、双写、fallback、legacy parser 或隐藏 feature flag。

## 7. 明确待删除路径与状态

完成迁移后以下内容不应存在：

- Cloud/Desktop 直接调用 `SessionKernel.next()`；
- Host 的 `claimQueuedTurn`/`claimQueuedSessionTurn` 生命周期编排；
- Cloud `OrphanedTurnRecovery` 与 Desktop 私有 recovery 分类作为两套语义；
- `SessionKernelHost.beforeCompleteTurn`；
- Host `prepareModelRun` 内的 compaction program；
- `dispatchedInteractionAttempts`、`dispatchedDelegatedTasks` 等进程内 correctness state；
- Cloud/Desktop 两套 delegation wait/reconcile/cancel program；
- Host 直接 author `SessionKernel.failTurn/cancelTurn/completeTaskAssignment` 作为私有 recovery/finalization 决策；
- AI SDK local tool auto-loop、approval continuation 或旧 Thread/runtime compatibility path。

## 8. Reviewer 验收门禁

最终 reviewer 不应以“测试通过”或“文件已移动”作为通过依据，必须逐项验证：

1. **Owner**：除 shared Program 外，是否仍有代码解释 lifecycle state 并选择下一步？
2. **Fact source**：进程重启后是否仅凭 journal 能重建相同 decision？
3. **Effect order**：所有 Host 副作用是否都发生在 durable claim 和 permit 之后？
4. **Recovery**：Cloud/Desktop 是否通过同一 shared classifier 重入同一 Driver？
5. **Blocked activity**：Interaction、Call、Task、steering、cancel 是否都能唤醒同一 Turn？
6. **Failure**：failed/length/interrupted/unknown 是否有明确且不同的 Kernel action？
7. **Cancellation**：父 Turn、ChildSession、process tree、Effect 与等待对象是否全部收敛？
8. **Deletion**：是否搜索并证明所有 superseded identifiers/path 已消失？
9. **Cross-host parity**：同一 journal facts 在 Cloud/Desktop 是否产生同一 logical action？
10. **UI protocol**：UI 是否只投影 journal，断线/审批后是否增量续接而非重放覆盖？

任一 Host 私有 semantic loop、双轨协议或 correctness Map 存活，都视为迁移未完成。

## 9. 关键证据链

### Eve 权威链

- `eve/packages/eve/src/harness/session-machine/cascade.ts`
- `eve/packages/eve/src/harness/session-machine/commit.ts`
- `eve/packages/eve/src/harness/kernel.ts`
- `eve/packages/eve/src/execution/session/program.ts`
- `eve/packages/eve/src/execution/session/turn.ts`
- `eve/packages/eve/src/execution/session/turn-step.ts`
- `eve/packages/eve/src/execution/session/owner-boot.ts`
- `eve/packages/eve/src/execution/session/interrupted-step.ts`
- `eve/packages/eve/src/execution/session/finalization.ts`
- `eve/packages/eve/src/execution/session/checkpoint.ts`

### 当前 shared Runtime 链

- `packages/agent-runtime/src/session/program/decision.ts`
- `packages/agent-runtime/src/session/program/program.ts`
- `packages/agent-runtime/src/session/journal-session.ts`
- `packages/agent-runtime/src/session/recovery/interrupted-step.ts`
- `packages/agent-runtime/src/session/execution.ts`
- `packages/agent-runtime/src/session/machine/`
- `packages/agent-runtime/src/protocol/session-events/checker.ts`

### 当前 Host 泄漏链

- `apps/backend/services/runtime/src/application/agent/runs/physical.ts`
- `apps/backend/services/runtime/src/application/agent/runs/run.ts`
- `apps/backend/services/runtime/src/application/agent/runs/cloud-kernel-host.ts`
- `apps/backend/services/runtime/src/application/agent/runs/delegation.ts`
- `apps/frontend/apps/desktop/electron/runtime/session-manager.ts`
- `apps/frontend/apps/desktop/electron/runtime/desktop-kernel-host.ts`
- `apps/frontend/apps/desktop/electron/runtime/journal.ts`

### Codex execution safety 链

- `packages/agent-runtime/src/execution/atomic/executor.ts` 从 durable Call 规划首次执行、审批恢复或沙箱升级。Cloud 与 Desktop 共用这一入口。
- `packages/agent-runtime/src/execution/atomic/escalation.ts` 从第一次 Attempt 的 typed denial 派生精确权限，`permit.ts` 验证已 claim 的 Effect 和冻结的执行计划。
- `packages/agent-runtime/src/execution/process/command-sessions.ts` 保存实际启动的终端实例。上游对应 `tools/orchestrator.rs::ToolOrchestrator::run`、`unified_exec/stdin_approval.rs::ProcessEntry::stdin_approval` 和 `unified_exec/process_manager.rs::write_stdin_inner`。
- `packages/agent-runtime/src/session/machine/attempts.ts` 是 Attempt 状态迁移的唯一所有者。`execution/effects/invoke.ts` 校验 permit 后执行终端和文件 I/O。
- 两端尚无 endpoint-scoped network enforcement。网络拒绝直接终止本次 Call。

## 10. 当前阶段结论

当前实现不是失败的重构：事实模型、semantic commit、Effect claim 和 Codex executor 已经建立了正确底座。

但它也远未到“冻结”状态。最危险的问题不是缺少几个文件，而是已经出现一个看起来像完整 Kernel 的中心类，容易掩盖 owner 仍散落在 Host 的事实。

后续实施必须继续自下而上替换：先使 shared Session Program 语义完整，再迁移 Cloud/Desktop，最后迁移 Chat/UI。任何为当前 Host 代码保留的兼容设计都会重新制造历史包袱，应直接拒绝。
