# 当前决策：Chat 活跃流恢复与持久 journal

状态：当前。本文拥有 Chat 原生 UIMessage SSE 的断线、后台消费与恢复语义；消息协议本身归 [Chat UI 协议](chat-ui-protocol.md)，Agent 执行归 [Agent runtime](agent-runtime.md)。

## 决策

PostgreSQL journal 是 assistant UIMessage、tool 终态、run 状态和 usage 的唯一恢复权威。Runtime 不再把 active run 的原始 SSE 复制到 Redis，也不存在按单会话 replay bytes/entries 终止 Turn 的容量规则。Redis 故障、淘汰或实例容量不能取消模型、Sandbox、tool 或 journal finalizer。

Chat 和 Canvas 分别在 `/api/chat-server` 和 `/api/canvas-server` 下使用相同的流协议，各自授权并解析绑定。`POST /conversations/{id}/stream` 发起 Turn；`GET /conversations/{id}/stream` 恢复当前 active Turn。云端宿主为当前 physical attempt 建立 active stream hub。宿主先发布 journal 一致快照，再由 `SessionCommitPublisher` 按位置补读，并将提交投影为 UIMessage chunks。模型的实时输出与这些提交共用一个流。hub 合并当前消息并向订阅者广播；断开 HTTP 只移除该订阅。精确重复的 POST 可以订阅本进程内已有的 hub。

active 投影不是累计 wire log：文本、reasoning 和 partial tool input delta 被合并，tool output、稳定 data id 与 message metadata 只保留当前语义状态，瞬时 data part 不进入 replay。投影严格复用 AI SDK 的归并语义：`message-metadata` 递归合并 object，数组和 primitive 替换；text/reasoning delta 保留最后一个非空 `providerMetadata`。索引随投影维护，逐 token 更新不扫描历史 chunk。GET 在同一个同步临界区内复制投影并登记 subscriber，因此一个 live chunk 必然位于 snapshot 或 subscription tail 之一。返回的是从 `start` 开始的完整 AI SDK replay，`DefaultChatTransport` 使用默认 replay reset 语义重建当前 assistant message，然后继续接收同一 Run 的 live chunks。

订阅者先读取初始快照，再按原序读取同一时刻登记的实时队列。队列沿用 Node 对象流默认高水位。云端消费流遇到队列已满时，先让出一次事件循环，让 HTTP 写入端有机会处理 drain，避免连续回放大块工具结果时误断开。仍然积压时记录 Run 和 attempt epoch，只中断该订阅。生产者不等待单个订阅者读完。

## 活动会话与持久历史

侧栏只取会话摘要。Chat 在授权范围内、Desktop 在当前账户的 SQLite 内，按更新时间和会话 ID 逆序查 40 条；项目展开时按项目查 5 条。查询多取一条判定下一页。云端 Chat 消费 Runtime 已接纳新逻辑 Turn 的开始时间，单调更新会话排序。重连、历史读取和重复提交不产生新活动。

历史视图从选中叶子沿父消息索引倒查，页内按时间正序渲染。PostgreSQL 和 SQLite journal 各自负责同一读取语义。首屏和向前翻页最多取 40 条消息，正文预算 1 MiB，单条完整消息可独占一页。游标是当前最早消息的父 ID，翻页不修改选中叶子、历史版本、模型上下文或进行中的 Turn。客户端使用游标按需读取更早的消息。

本仓库保持唯一共享 Runtime Turn/Step 状态机和官方 UIMessage transport；AI SDK 负责单个模型 Step 与消息原语，不拥有跨 Step 的持久执行状态。AI SDK `DefaultChatTransport` 的默认 replay 模式要求从 `start` 开始的完整 stream；裁掉头部后的 Redis tail 不是合法 replay。Runtime 因此将活动 Turn 的 journal 快照投影为官方 UIMessage chunks 的 materialized projection，而不是引入自定义 cursor、客户端 merge 协议或第二套 tool/message 状态机。projection 只负责 live 连接交接，不参与执行准入、取消、finalization 或 cold recovery。

GET 返回 `204` 时按物理 attempt 判断。最新 Turn 仍在执行且 attempt 可跟踪，但本进程没有匹配的 hub 时，返回 `x-agent-run-state: active-detached` 和 `x-agent-run-id`。客户端只重试轻量 GET。没有活动执行或物理 attempt 已置为 `waiting` 时，返回 `x-agent-run-state: idle`，客户端从 PostgreSQL journal 补读一次。打开的 Interaction 本身不能推断连接状态，已绑定工作区的 owner 可以保留活动流。详见[等待与恢复](session-runtime.md#sandbox-边界)。

[页面工具会话](../../apps/frontend/packages/ai-elements/src/Conversation/lib/page-tools.ts)只从发起请求的 POST 流记录本轮 assistant message ID。一次物理执行可能在两次 GET 探测之间开始并再次挂起。原页面通过续流或 `204 idle` 后的详情补读获得同一轮的待处理调用时，统一核对当前开放的 `client-result` 绑定和对应的 SDK 工具 part。仅执行由客户端执行且标记为 `agent-ui` 的非 provider 调用。工具状态须为 `input-available` 或已批准的 `approval-responded`。批准响应本身不能派发动作。缺少 `write` 效果声明的 `act` 返回失败，避免旧服务绕过审批。执行前即记录本轮已处理的调用 ID，等待确认、执行失败或重复回放时都不会再次操作页面。执行期间若会话详情重新读取了同一条开放的 `client-result`，以来源会话、Interaction、版本、幂等键、消息与调用标识及请求内容匹配，重新解码不会丢弃结果。版本变化或已结算时拒绝旧回执。续流和读取详情均不授予执行资格。刷新后的页面和其他标签页只展示已有调用。发现等待原页面回传的画布请求时，提示用户回到原页面，或在原页面已失效时停止本轮后续作。停止或卸载时取消待确认操作与续流探测，并清除执行资格。

Chat 和 Canvas 在 SSE 正常结束后读取一次会话详情，通过 schema 校验并核对版本与当前订阅后，只更新 revision、运行状态和 Interaction bindings，不替换已增量渲染的消息，也不以临时 transport metadata 与持久 metadata 的差异阻断后续执行。若下一轮已启动，只追加该轮已持久化的用户输入，再订阅该轮完整 replay；此前消息保留原对象。同一 Turn 已进入更高的 attempt epoch 时也重新订阅，避免漏掉交接后的输出。同一执行仍活动且流未报错却缺少原生 finishReason 时，沿用断线后的 GET 退避探测。正常的 tool-calls 结束允许页面等待交互。服务端接受补充输入或处理交互回执后，若 SDK 没有正在接收的流，当前页面重新订阅。以上路径都不重发原始 POST。已切换会话或开始新操作时丢弃迟到的读取结果。首次加载、显式历史选择以及失败后的终态恢复可读取 journal。

断线后若已无活动执行，且详情通过版本、订阅和消息校验，最后一条失败消息与断线前的 assistant 消息 ID 一致并带有 `metadata.notice`，页面恢复已提交消息并按级别展示原因。无法确认该轮提示时保留流式内容，提示用户重新同步。

精确重复 POST 按[准入结果](../../apps/backend/services/runtime/src/infrastructure/persistence/physical.ts)处理。已有执行仍可订阅且本进程有 hub 时接入同一 Run。可订阅但本进程无 hub 时返回 `409 active_run_detached` 和 run headers，客户端转入 GET 探测。已接受的请求没有可订阅执行时返回 `409 run_settled`，客户端读取 journal。

## 生命周期与故障语义

```text
claim run
  -> register the attempt's in-process active stream hub
  -> publish the initial snapshot and follow journal commits from its position
  -> fan out projected commits and live model output to subscribers
  -> yield on a full queue, disconnect only readers that remain stalled
  -> deliver the committed prefix before the next model decision
  -> deliver the final journal prefix before emitting finish

GET /stream
  -> atomically snapshot active semantic chunks and register subscriber
  -> replay from start, then forward the same Run's live tail
  -> streamable attempt without a matching hub returns 204 active-detached
  -> no active attempt or a parked attempt returns 204 idle, hydrate the journal once

duplicate POST
  -> local hub exists: subscribe to the same Run
  -> streamable attempt without a matching hub returns 409 active_run_detached, resume via GET
  -> previously accepted request has settled: 409 run_settled, hydrate journal
```

浏览器断线只释放订阅。用户显式 Stop 通过取消接口请求停止运行。进程在终态提交前消失时，恢复流程根据物理执行权、恢复边界、journal 和 Effect 事实决定能否继续。HTTP 订阅、stream chunk 和缓存均不能决定 Turn 终态。

失败或取消的 assistant message 必须由持久 metadata 明确呈现。前端不能依赖最后一个 error chunk、`finish` 或 `[DONE]` 才显示终态；因此即使连接在终端 chunk 前消失，刷新后仍显示 durable failure，而不是永久“思考中”或无结果。

## 高频工具进度

所有进入 public UIMessage stream 的 preliminary tool result 仍必须是有界快照。委派工具的受理回执带任务与子 Session 标识。父 Turn 从 journal 读取子任务状态和结果，重连时按同一投影恢复。

## 被否决方案

| 方案                             | 结论                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------- |
| 调大 8 MiB 或改成其他固定值      | 否决。改变撞线时间，不修复缓存拥有执行 authority 的错误                         |
| Redis 保存完整原始 SSE           | 否决。累计 wire log 与 materialized message 大小无关，长 Turn 必然持续增长      |
| Redis `MAXLEN` 裁头后继续 replay | 否决。缺少 `start`、part start 或 tool input 的 tail 不是合法 AI SDK replay     |
| 自建 cursor + client merge 协议  | 否决。materialized projection 输出官方完整 replay；客户端继续使用 AI SDK 状态机 |

## 实现与验证

- [run owner](../../apps/backend/services/runtime/src/application/agent/runs/run.ts)：云端 attempt 生命周期、active hub 注册与 journal 发布；[共享决策循环](../../packages/runtime-core/src/execution/session/turn.ts) 在提交发布后推进 Turn；
- [active stream](../../apps/backend/services/runtime/src/application/agent/streams/live.ts)：原子 snapshot/subscription 与 subscriber fan-out。Cloud 与 Desktop 共用 [UIMessage 回放投影](../../packages/runtime-core/src/hosts/runtime/active-stream.ts)；
- [Session journal](../../apps/backend/services/runtime/src/infrastructure/persistence/session-journal.ts) 与 [physical attempt owner](../../apps/backend/services/runtime/src/infrastructure/persistence/physical.ts)：semantic commit、attempt、lease 和 recovery boundary 权威状态；
- [frontend conversation hook](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.ts)：active-run resume、active-detached 轻量探针、idle journal hydration 与终态同步；
- [message view](../../apps/frontend/packages/ai-elements/src/Conversation/components/ChatMessageView.tsx)：durable failed/cancelled 呈现；
- [transport](../../apps/frontend/packages/ai-elements/src/Conversation/lib/transport.ts)：官方 `DefaultChatTransport` 默认完整 replay；
- [agent tool manifests](../../packages/runtime-core/src/tools/delegation/agent-tools.ts) 与 [AgentTreeController](../../packages/runtime-core/src/agent/control.ts)：Task/ChildSession 进度与终态由统一 Session facts 投影。

变更这些边界时运行 `just test backend/runtime`、`just test frontend/@repo/ai-elements`、Runtime build 与全仓 lint。Runtime 测试必须覆盖任意切点下 snapshot+tail 与原始 AI SDK stream 的最终消息等价、慢 subscriber 隔离、delta/tool/metadata projection、提交前缀的有序发布、终态提交、重复请求与 orphan recovery；前端测试必须覆盖完整 replay、active-detached probe、idle journal hydration、[截断或分离后同轮页面调用在两次探测之间挂起](../../apps/frontend/packages/ai-elements/src/Conversation/hooks/useConversationChat.test.tsx)、duplicate POST 409、失败终态和切换会话后的清理。
