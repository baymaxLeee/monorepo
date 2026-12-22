# Runtime

云端 Runtime 服务持有 Session、消息 journal、沙箱租约和工具结算。Local App Server 独立实例化[相同内核](../ADR/agent-runtime.md)，使用 SQLite 与用户授权目录。见[云端 Session](../ADR/session-runtime.md)。

Chat 个人根会话在受理时接收偏好和主题目录。[Runtime 客户端](../../apps/backend/services/runtime/src/infrastructure/clients/memory.ts)按需通过 `CHAT_RPC_TARGET` 访问 Chat 的 `RPC_PORT`，端口见[服务清单](../../services.yaml)。只有服务端持有调用凭据。正文通过共享内核的[记忆工具](../ADR/long-term-memory.md)进入上下文。

同一 Runtime 镜像提供两个入口。

- `runtime-server`（8015）：Hono、`/v1/sessions`、messages、云端 Turn 的领取、租约、恢复及 UIMessage 流。通过共享内核调用模型和执行工具；
- `runtime-sandbox`（8014）独立运行 Docker 或 Kubernetes Sandbox controller。


[启动代码](../../apps/backend/services/runtime/src/bootstrap)组装 HTTP 和沙箱角色。会话附件用例校验上传意图及归属，由[存储适配器](../../apps/backend/services/runtime/src/infrastructure/clients/attachments.ts)解释上传状态和 RPC 错误。沙箱进程命令默认在 60 秒内完成请求、响应正文读取及允许的一次重试，大文件传输沿用独立的期限。

[会话组装](../../apps/backend/services/runtime/src/bootstrap/sessions.ts)注入 journal、文件与存储适配器。
[运行组装](../../apps/backend/services/runtime/src/bootstrap/runs.ts)将执行领取、租约控制和委派查询交给云端适配器。
[产品组装层](../../packages/agent-product/src/catalog.ts)与本机共用工具、指令和[插件包](../ADR/agent-plugins.md#插件作者入口)。[浏览器扩展](../ADR/agent-plugins.md#随包扩展与浏览器)由运行宿主注册，浏览器在[沙箱](sandbox.md)内执行。发布时一起更新 Runtime 和沙箱镜像。

[豆包工作国际化巡检](../ADR/agent-plugins.md#豆包工作国际化巡检与上报)默认随宿主发布。不开飞书上报也能巡检和导出。需要自动上传带截图的日报时，按下面的顺序配置 Runtime 服务端。

1. 在[本机服务配置](../../apps/backend/services/runtime/.env.example)对应的 `.env` 中填写 `RUNTIME_I18N_APP_ID` 和 `RUNTIME_I18N_APP_SECRET`。部署到 Kubernetes 时由 `runtime-server-secrets` 注入，单机 VPS 由 SOPS 注入。两项必须成对配置，不能放进插件、前端或沙箱。
2. 插件已把[豆包工作国际化巡检日报](https://bytedance.larkoffice.com/wiki/IZoQwZYnbi3rFAknvEMcW09JnCb)设为固定根节点。只给应用该页及其子页面的编辑权限。应用需能读取节点、列出子页面、创建和读取云文档，并上传素材（`docs:document.media:upload`）。
3. 将专用巡检会话的 ID 填入 `RUNTIME_I18N_SESSION_ID` 后重新启动 Runtime。留空时上报关闭，绑定会话后缺少应用凭据会拒绝启动。只有绑定的会话能上报，换会话需重新绑定。定时任务还需指定站点、环境、巡检范围并授权同步。

开启或关闭上报、切换巡检会话、更换飞书应用后，授权发生变化的旧任务无法恢复。请在指定会话新开一轮，已有的报告和截图可直接用于补传。只轮换同一应用的密钥时，原任务可以继续。

每次同步都在根节点下新建一份直接子文档，标题取同步时的北京时间，例如 `豆包工作国际化巡检日报-2026-12-26 14:00:00`。补传也用当前时间。巡检日期和环境写在正文里。根页面和历史日报保持原样。

浏览器登录和飞书授权相互独立。若飞书返回 `131006`，检查应用对目标节点的访问权限。若返回 `99991672`，按失败步骤核对应用身份的接口权限是否已发布生效。如果正文已写入但缺图，先核对原文档，避免重复发布。

HTTP 路由接收已装配的用例。宿主提供模型、工具、沙箱和能力续期，Turn 决策由共享内核负责。
删除会话树先通过内核结算，再锁定并复核成员、租约与沙箱状态，文件 Claim 释放意图与删除一同提交。
[后台恢复](../../apps/backend/services/runtime/src/bootstrap/server-runtime.ts)负责沙箱对账、Claim 投递与会话唤醒。
关闭时停止接流量和轮询，通知委派流停止订阅，等待执行树、已领取的恢复工作和独立于浏览器的流生产者结束，
注销设置订阅后释放连接。关闭订阅不会写入用户取消。

Chat 管理个人会话映射，Canvas 管理画布共享会话映射。两个产品使用独立的 workload 身份和根会话命名空间。`INTERNAL_SERVICE_TOKENS` 可单独配置 `chat` 或 `canvas`，全栈部署同时配置两者且凭据必须不同。缺少配置的产品不能发起请求或续签。[分叉](../ADR/session-runtime.md)按源 Session 和请求键重放。排查分支中文件无法打开时，核对导入的 `data-file`、工具展示结果和模型回执是否使用分支文件 ID，并检查强 Claim 对应的精确 revision。子任务文件从根会话只读打开时，还要核对任务归属和发布版本。Runtime 业务数据使用 PostgreSQL `runtime`；Workflow World 使用独立的 `workflow` database 和官方迁移，不作为业务查询接口。

一个用户任务在会话内保持同一逻辑 Turn ID。ModelRun、Call、Attempt、Interaction/Response、PermissionGrant 与 Effect 分别持久化。Interaction 始终归创建它的 source Session/Call；产品路径中的 root Session 只校验 source 属于同一 Session tree，`source_session_id` 定位实际 settlement 和恢复 owner。Child approval 可以投影到 root 页面，但 Interaction/Response 不复制到 parent journal。approval settlement 唤醒 source Session 中的原 Call，不由客户端重放 assistant message，也不要求模型产生权限重试调用。Call 在进入 host code 前原子 claim effect，结果未知时 fail closed。

Cloud PostgreSQL 与 Desktop SQLite 以 [`persistence-core.json`](../../schemas/runtime/persistence-core.json)共享同一核心模型；Cloud 只增加分布式 lease/workspace 协调，Desktop 只增加本地 host metadata。shared recovery classifier 从完整 model boundary、Call/Attempt/Interaction 和 effect facts 判定重新采样、恢复本地调用、保持等待、对账或中断。Runtime 不凭 Session 反查 tenant/workspace/user。云端按服务迁移目录顺序升级，Desktop 在打开既有 journal 时检查 schema 版本和应用标识。详见 [交互恢复](../ADR/session-runtime.md#messages-查询与交互恢复)、 [greenfield schema](../ADR/session-runtime.md#runtime-server-数据库采用绿地建模)和 [工具执行](../ADR/tool-execution-and-interactions.md)。

排查停止未确认时，核对目标 Turn 的结束时间、最新 attempt 和租约。Stop 持久化后，新提交的补充和排队输入返回 `409 agent_run_not_accepting_input`。执行者失联时，恢复方等待租约过期并清理沙箱，再按[取消与恢复规则](../ADR/session-runtime.md#messages-查询与交互恢复)结算目标 Turn。

升级共享 Runtime 的上下文投影版本前，先让已建立完整恢复边界的 Turn 在原版本结束，包括等待审批、客户端回执或用户输入的 Turn。跨版本接管会触发[恢复冲突](../ADR/session-runtime.md#messages-查询与交互恢复)。新 Turn 可从原 journal 重新投影，无需清空会话或迁移数据库。

排查模型请求被拒时，先查看 Turn 的错误码和[消息提示](../ADR/chat-ui-protocol.md)。[额度处理](../../packages/platform-client/src/quota.ts)区分本月用尽、其他请求正在预占、剩余不足和额度不可用。剩余量为拒绝当时的快照。普通 HTTP 429 表示限流，不能单独证明平台额度不足。

- `model_retry_exhausted` 表示首次请求和五次自动重试均未取得有效输出。查看提示里的最后原因及可用的 HTTP 状态。
- `model_connection_failed` 表示模型连接故障。若已开始输出，本次请求不会自动重放。HTTP 2xx 只确认响应已开始。
- `model_request_rejected` 表示模型服务拒绝请求。优先按 HTTP 状态排查认证、权限或模型配置。

排查 `model_request_too_large` 时区分上下文估计与实际请求大小。自动审核失败时检查同一 Turn 的 policy-review ContextChange 和所属 ModelRun。只读调查后可以出现多个 ModelRun，前一步的 `tool-calls` 不代表已批准。调查结果超窗时不会再发起模型请求，审核失败时操作保持拒绝。本机的[采样请求](../ADR/sandbox-execution-modes.md#本地推理与-provider-凭据)不经过云端 Runtime。

排查压缩时要区分主模型占用量、自动审核证据和远端压缩请求大小。主采样成功后仍可能因新工具参数和权限范围触发压缩。查看同一 Turn 的 compaction 和 policy-review 记录，必要证据与动作无法一起放入输入窗口时会在审核调用前拒绝。一次压缩可以对应多个 ModelRun。若本地压缩请求超窗，检查同一 ContextChange 下是否有后续的小批次请求。即使各批正常停止，仍须核对完整替换后的输入能否放入安全窗口，单次输出用量包含推理，不能据此判断摘要长度。以 ContextChange 的结算结果确认检查点是否提交。失败时原检查点不变，各次已结算用量独立保留。

切换模型或授权后再次压缩时，先核对 journal 前缀、工作区、工具目录、投影版本和远端绑定。仅采样指令变化时，本地摘要仍可复用，远端检查点需要重新匹配指令。再核对当前模型的窗口和触发压缩的各项预算。切换设置不会将旧权限带入新请求。

核对本地压缩后的原话时，按 journal 来源和消费顺序比对检查点覆盖的用户正文与恢复后的模型输入，分别检查 20,000 tokens 的正文额度和完整模型窗口。子任务报告也可使用模型的 `user` 角色。仅凭消息角色或模型回答无法判断原文是否保留。见[上下文预算与检查点](../ADR/agent-runtime.md#contextinstructions-与-compaction)。

Bash 继续只暴露一个工具和有界读取窗口；实际截断时附带 host-owned 完整日志路径，由模型用同一 Bash 按 byte offset/limit 读取。Cloud 日志位于独立 `/run/output` mount，随 Turn Sandbox 回收且不进入 workspace snapshot；Desktop 日志位于 Session attachment root，随 Session 删除。两端写入失败都不会发布不完整引用。

云端通过自身工作负载身份和短期工具授权请求 [Tools](tools.md)。宿主保留 Call，接收媒体字节后在沙箱发布普通会话文件。

Runtime 持有等待媒体结果的工具调用。产品 Memory 由 Chat 等上层宿主授权并投影为冻结 context。Chat 和 Canvas 读取工作区 Skill、向 AI Gateway 申请模型能力并签发短期资源授权。Runtime 从随包清单组装已授权插件。首次执行冻结清单和绑定，恢复时核对版本并更换内存凭据。Knowledge 和 Canvas 使用共享 MCP 客户端按需连接。完整边界见 [Agent plugin ADR](../ADR/agent-plugins.md)。

开发入口为 `pnpm --dir apps/backend/services/runtime dev:server` 和同目录的 `dev:sandbox`。验证用 `just test backend/runtime`、`just build runtime` 和 `just check-repo`。
