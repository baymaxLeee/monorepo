# 本地与云端 Sandbox

状态：核心执行链已实现，环境验收中。共享 runtime 已按 `PermissionProfile → ExecPolicy → ApprovalRequirement → ApprovalReviewer → SandboxAttempt → ProcessManager` 重构；Desktop 与 Cloud 使用同一审批分类、输入冻结、自动风险审查、typed denial、endpoint-scoped session grant、进程身份与完整输出保留语义，旧三档 `ApprovalMode`、原始命令正则、布尔网络权限和旧执行入口已经删除。Cloud 数据库已将 logical Turn 与 physical attempt 分开，Sandbox execution、workspace writer、lease、step 和 tool effect 均受 attempt fencing，并已对 replay-safe orphan 实施 immutable boundary + generation-fenced auto-resume；Desktop 以同一 recovery classifier、step boundary 和 effect ledger 执行 restart claim。物理 guest 以 Session 为复用键，成功 finalization 后可在有界窗口内 retained，执行权仍严格属于当前 attempt/generation。Desktop 与 Cloud 都实施 `(environment, protocol, host, port)` managed network authority：Desktop Seatbelt 只允许随机 loopback proxy，Cloud 逐命令 broker 校验 endpoint 后签发短期 HMAC capability，egress gateway 再校验该 capability。`:danger-full-access` 编译为 `Disabled`：Desktop 以当前用户 native launch，不施加 Seatbelt；Cloud 不施加 guest 内逐命令 bubblewrap/network broker，但 Docker/gVisor/Pod 外层租户边界仍保留。两端都继续保留 journal、Effect claim、进程归因、取消和恢复。跨进程 operation evidence 与未知 effect reconciliation 已由 Cloud PostgreSQL、Desktop SQLite 和 shared operation registry 实现；本地 Docker/runc 集成已通过，生产 gVisor/Kubernetes、正式签名 macOS 包和产品端到端环境仍待验收。当前事实见 [Runtime sandbox role](../微服务/sandbox.md) 和 [会话文件编辑](editable-conversation-files.md)。

决策键：如何零兼容重构本地与云端会话、执行、工作区和权限，并在用户与 Agent 编辑同一文件的前提下管理持久化、恢复和云端资源成本。

## 共享执行策略与宿主边界

Cloud 与 Desktop 使用同一套权限、审批和执行协议。权限决策随 Call 写入 Session 日志，宿主只能在当前执行权和获准的范围内启动进程。平台无法实施所需隔离时，启动失败。

共享 Runtime 按 `AuthorizationMode → PermissionProfile → ExecPolicy → ApprovalRequirement → ToolCall/ExecutionAttempt → ProcessManager` 执行。AI SDK 提供模型、ToolCall/ToolResult 和 UIMessage 协议。共享 Call/Interaction 状态机负责审批与执行，两个宿主各自实施进程隔离、网络代理、凭据隔离与违规归因。

| 执行概念 | 本项目的目标语义 | 必须区分的边界 |
| --- | --- | --- |
| Client / App Server | Web 连接云端，Electron 和 CLI 通过本地 App Server 接入同一个本机运行时 | 最后一个本地客户端离开前，单个界面或连接退出不停止任务 |
| Thread | 可恢复的会话，创建时绑定本地或云端及其工作区 | 会话不等于一个容器、一个进程或一条网络连接 |
| Turn | 一次用户请求及其模型推理、工具执行与结果；本文称逻辑 run | 一轮可以包含多个 model step；HTTP 重连和工具结果回传不天然创建新一轮 |
| Item | 消息、命令、文件变更、工具结果等可观察的输入输出单元 | 对接 SDK 原生消息/工具原语，不另造平行的模型历史或通用事件包 |
| Workspace / cwd | Agent 实际读写的文件目录；用户与 Agent 面对同一文件 | 工作目录不等于授权边界，也不等于 IAM workspace |
| Local / Worktree / Cloud | 本地原目录、可选的本地隔离工作副本、独立云端工作区 | Worktree 仍是本地；本项目的会话模式不可变，且不提供跨模式同步 |
| Cloud environment | 预置工具、依赖、初始化和访问配置 | 可复用环境不等于某个任务的可写文件，也不要求实例常驻 |
| Command / process | 受管理的命令、输出、退出结果、取消和子进程 | 命令完成、Turn 完成和 Thread 结束分别处理 |
| Permissions / approvals / sandbox | 权限策略确定可访问能力，审批决定是否允许动作，sandbox 执行限制 | `cwd`、提示词或用户点过同意不能替代 OS/执行环境隔离 |
| Resume / fork | 继续既有会话与创建独立会话是不同操作 | 对话恢复不等于进程恢复；不要求跨模式恢复或迁移 |

工具保持本项目的 AI SDK schema 与原生 ToolCall/ToolResult。工程上的 ExecutionAttempt、租约、Interaction、恢复清单及存储引用是 Runtime 实现对象，不冒充上游公开原语。Cloud/Desktop 的审批与工具恢复保持原 Turn/Call 身份；新的独立用户请求才创建新 Turn。`failed | cancelled | interrupted` 必须在同一 journal 事务内收口未完成 Call、Interaction 和 UIMessage tool part；不新增宿主私有审批 daemon、第二套 wire 或安全策略编排层。

## 背景与决策

本地模式使用用户本机资源，直接操作指定目录，不要求上传文件、交付物或会话记录到云端。云端模式消耗平台计算和存储资源，需要在保持文件连续性的同时及时释放实例。两种模式不需要状态兼容、会话迁移或工作区同步。

采用以下终态：

1. 创建会话时确定 `local` 或 `cloud`，会话存续期间不可切换；使用另一模式必须创建新会话。
2. 本地使用独立本地运行时，在授权目录中执行命令和操作文件；本地 sandbox 是权限边界，不等于终端，也不要求每个 run 创建容器。
3. 云端首次需要执行时按 Session 懒创建隔离 guest；每个 attempt 绑定新的 workspace generation。成功冻结并持久化后 guest 可在有界窗口内 retained，后续 attempt 优先重绑并对账，过期、容量驱逐、初始化失败或显式清理才销毁；Storage 始终是冷恢复真源。
4. 用户与 Agent 操作同一逻辑文件和稳定路径，例如 `/workspace/demo.js`。不引入面向用户的文件版本、分支、提交或合并工作流。
5. 云端内部使用不可变 Storage 内容、并发令牌和恢复清单保证完整性；这些是实现细节，不产生第二套用户文件。
6. 文件持久化是运行时责任；把文件显示为成果是产品行为，两者分开。模型不负责手工搬运 revision、复制只读 source 或记得保存每个草稿。
7. 会话历史、执行实例、文件内容和进程具有不同生命周期。恢复文件不等于恢复内存、终端或重新执行历史命令。

不改变 IAM 对租户和组织工作区的所有权。下文“执行工作区”指会话文件目录，不是 IAM workspace。

## 范围与非目标

本文覆盖 Electron 本地执行与凭据边界、云端实例生命周期、文件与权限恢复及资源回收。两端由共享 `SessionExecution.next` 调用 `driveKernel` 决策，再交给 `TurnStep.run` 分发。AI SDK 提供模型、消息、工具与流原语。[内核与宿主](agent-runtime.md)定义执行职责。

不包含本地与云端同步、跨模式继续原会话、CRDT/OT、通用 Git 替代品、透明迁移运行进程、任意 shell 的 exactly-once 执行，以及无界常驻开发服务器。Git worktree 可以成为本地独立能力，不是直接编辑普通目录的前提。

本地使用云端模型时仍会传输必要的模型输入并产生推理成本；“不上传云端”在本决策中指本地会话和文件不依赖云端持久化，不意味着云端模型可以在没有输入传输的情况下推理。

## 模式、身份与所有权

| 对象 | 本地模式 | 云端模式 |
| --- | --- | --- |
| 会话与执行记录 | 本地运行时管理本地持久记录 | Runtime 管理 Session、run、执行结果 |
| Agent 循环与工具调度 | 本地 App Server 的分区 worker 运行共享 `createSessionRuntime` | Cloud 运行同一个 `createSessionRuntime` |
| 模型调用与 provider credential | 用户鉴权的 AI Gateway 受限入口，设备无内部 grant | Runtime 使用内部授权，外部凭据和配额结算归 AI Gateway |
| 执行工作区 | 桌面选择的目录、CLI 启动目录或显式指定的项目，见[目录授权](local-app-server.md#认证授权与转发) | Runtime 管理文件身份、路径和持久引用 |
| 文件字节 | 本地磁盘是权威内容 | Storage 管理不可变字节；Runtime 决定当前业务引用 |
| 活跃文件操作 | 本地运行时与用户外部编辑器 | 经 Runtime 协调，由 sandbox role 操作活跃目录 |
| 执行进程 | 本地执行宿主管理 | Runtime sandbox role 及 guest supervisor 管理 |
| 成果 | 本地文件引用、预览与打开 | 会话文件引用、Storage 预览和下载 |
| 恢复 | 打开原目录并检查实际内容 | 优先重绑 retained guest 并与当前持久引用对账；不存在时冷建实例恢复 |
| 跨模式行为 | 不自动上传、转换或切换 | 不自动拉取或覆盖本地目录 |

会话身份、run 身份、执行实例身份和文件身份分离。路径只在绑定的工作区内有意义，不能仅凭绝对路径访问另一会话。Runtime sandbox role 保持 tenant-neutral：物理资源名只绑定 `session_id`，每个 attempt 的全部 scoped control 则原子校验 `{ session_id, run_id, attempt_epoch, workspace_generation }`。产品 tenant、IAM workspace、user 和 conversation 在上层 capability/mapping 边界校验，不下沉为 guest 身份；旧 generation 不得读写、snapshot、retain 或销毁新 generation 的资源。

共享的可以是客户端组件、Agent 核心及工具行为契约，不要求两端使用相同数据库、目录布局、checkpoint 格式或恢复实现。具体跨进程和跨服务 wire contract 由 [schemas](../../schemas/AGENTS.md) 定义，不在本 ADR 固化一套伪代码 API。

## 唯一 runtime kernel 与工具协议

`packages/runtime-core` 是两个执行位置唯一的 Turn/Step/Call/Interaction kernel。该包负责 Bash、工具发现、技能加载、交互、规划、Code Mode、[长期记忆](long-term-memory.md)和委派执行。[共享产品目录](../../packages/agent-product/src/catalog.ts)选择默认工具并组合网页读取、检索和[插件贡献](agent-plugins.md)。宿主提供执行端口和本轮授权，内核对整个目录统一调度与审批。两端的 `web_fetch` 按工具目录复用同一个受保护的 HTTP 连接池，在建立连接时校验 DNS 解析地址，每次重定向都重新校验目标。目录初始化失败或关闭时释放连接池。本地和云端 Bash 由各自 execution host 实施，但共享同一 manifest、policy、Call lifecycle 和结果协议。两端都调用 `createSessionRuntime`，不能直接创建私有 AI SDK loop、recovery loop 或 approval state machine。

两端通过同一个 `ExecutionHost` 公开 `bash`、`read_file`、`apply_patch` 与 `write_file`；Cloud adapter 在存在只读外部 source 时追加 `refresh_session_sources`，并单独追加 `upload_artifacts`。Bash 以 `toolMetadata.agent.uiKind=terminal` 交给同一个 ChatStream 渲染；原生文件工具在 preflight 时冻结精确路径集合，并与 Bash 一样进入下述 `execution plane → ExecutionPermit → ProcessManager`。manifest metadata 不能自行决定审批或绕过 sandbox，文件 helper 也不能从 Node `fs` 旁路这一边界。`read_file` 返回 SHA-256 和有界完整行；`write_file` 的 overwrite 强制携带该内容身份；`apply_patch` 在执行前解析全部 source/destination，用 `@@ change_context` 和单调原文件游标定位有序 hunk，只替换 add/remove 区间以保留未触碰缩进与逐行 terminator；重复上下文使用从游标起的首次匹配，EOF 标记要求尾部匹配。多文件失败或写入后取消都返回已提交变更而不虚构回滚。运行中的命令以 `session_id` 标识；同一个 `bash` 用 `session_id` 和可选 `stdin` 续接或轮询，不再公开第二个终端工具。模型用 `max_output_tokens` 指定当前读取窗口；实际截断时同一 Bash 结果附带 host-owned 完整日志路径，可按 byte offset/limit 读取。日志不进入业务 workspace，也不自动成为 artifact。Cloud 用 `upload_artifacts({ paths })` 把工作区文件提交为 Session file 并投影 `data-file`。两端都实现 `HostFileSystem.writeText`。Desktop 在所选工作区写入成功后返回已发布的 `files[]`，云端普通写入只返回写入事实。共享工具保留实际提交的文件，包括部分成功的补丁。宿主通过 `ExecutionEnvironment.guidance` 提供交付和审批说明。Desktop 的 shell 产物使用 `./` 工作区相对 Markdown 链接，本地 Chat 通过既有 workspace opener 打开预览。其他服务能力由已授权 catalog 提供；能力缺失不意味着另一套工具协议。

上述 execution host 的基础工具还包含 `request_permissions`。它按请求的 turn 或 session scope 申请精确文件或宿主可实施的网络 authority。自动批准和人工批准均通过同一 Call 结算提交持久 grant。它不是产品授权、会话永久批准或 sandbox bypass。

初始 model step 只携带高频且可直接完成工作的热工具。[工作流工具](agent-plugins.md#共享-code-mode) `workflow` 与 subagents 首步可见，支持批量资料处理及独立只读调研。媒体、记忆和来源刷新通过[工具目录投影](../../packages/runtime-core/src/tools/core/loadout.ts)与 `tool_search` 渐进披露。插件先由 `load_plugin` 按任务选取，再按需读取技能或搜索工具。`web_search`/`web_fetch` 和 Todo 保持直接可见，Cloud artifact publication 由 Cloud adapter 直接提供。`ask_user` 只进入 root Agent 目录。child 需要用户判断时通过 mailbox 询问 parent。`tool_search` 是每个 Turn 默认可见的公共工具，即使当前没有 deferred manifest 也保留稳定入口。延迟加载不移出 Turn-frozen catalog，不建立可配置的 per-Agent profile，也不改变 tool approval 或 executor admission。

固定提示词组装器共用核心策略和执行协议；工作区路径、网络与文件持久化/发布能力是环境事实。变更提示仅作为一次性临时上下文，不写成新用户请求。普通能力问答直接回答，不因工具存在或目录监听而启动检查循环。

### 执行环境是宿主契约

共享 Agent 核心消费结构化 `ExecutionEnvironment` 和由 `ExecutionHost` 生成的工具 manifests；sandbox manager 另行消费 签发 Call 的 ModelRun 捕获的 `AuthorizationMode`、由该 mode 派生的内部 `PermissionProfile` 与 `ExecPolicy`。模型可见的环境描述只包含据此行动的事实：执行位置、工作区根与持久化、外部 source、网络可用性、进程寿命、交付方式和授权摘要；它不是权限 authority。Docker 网络、Squid、Unix socket、Kubernetes Service、Electron IPC、Seatbelt profile、Storage claim 和文件代际均属于宿主实现，不进入模型契约。

本地与云端都通过 `createToolManifests` 绑定同名 `bash`、`read_file`、`apply_patch` 与 `write_file`，云端按已声明的只读外部 source 能力追加 `refresh_session_sources`，再由 Cloud adapter 注册 `upload_artifacts`。工厂拒绝宿主回调与环境声明不一致。共享内核在 Turn 开始时渲染一份 `<execution_environment>`。设置生效时，下一次采样用当前权限替换该段，保留稳定前缀。审批提示与执行策略使用同一个授权模式编译结果。工作区文件变化仍以 transcript runtime fact 进入。

[随包 CLI](agent-plugins.md#cli-一律通过-bash-调用)由产品按调用签发时已激活的插件选定。Bash 通过原审批流程后，宿主才为该进程准备命令查找路径。云端由宿主在启动请求的 `env` 中传递 `COMER_PLUGIN_CLIS`，执行器先移除该字段，再逐项校验并在受管模式下只读挂载对应版本。文件操作、审批审查和浏览器进程不接收这份命令列表。插件发现、技能加载和审批等待都不触发沙箱安装。

环境拥有仓库与依赖准备、工具和服务、文件与网络访问策略；Thread/Task 选择执行位置并在该边界内运行；Agent 决定任务步骤并观察工具结果。当前云端仍只有部署级默认环境，尚未提供可发布、共享和按会话选择的环境资源；后续增加环境产品能力时必须扩展环境 owner 与绑定关系，不能把 setup script、域名、凭据或镜像选择塞回 Agent 提示词或 Bash 工具 schema。

[产品矩阵](client-resource-boundaries.md#两条业务路径的依赖边界)规定宿主之间的依赖方向。共享工具和模型适配分别装入两端，跨进程请求只面向本端业务及公共平台能力。

## Sandbox 执行不变量

本地与云端共用一个 sandbox admission 内核。它拥有权限编译、命令策略、审批要求、ExecutionAttempt identity、进程所有权和 violation 语义；真正的强制隔离、网络、文件持久化与进程启动由窄 host adapter 实施。AI SDK 只产生 ToolCall；approval Interaction 与 tool part 由 shared Runtime 投影，宿主不能绕过 admission 直接执行命令。每个模型 Step 冻结权限及策略来源，配置变化只影响尚未开始的下一 Step。

```mermaid
flowchart LR
    I[Tool input] --> G{Escalation permitted?}
    G -->|never + require_escalated| R[Rejected without Attempt]
    G -->|default or on-request| C[Canonical command]
    C --> E[ExecPolicy evaluation]
    P[PermissionProfile snapshot] --> E
    E --> A[ApprovalRequirement]
    A -->|denied| R
    A -->|authorized| S[Sandbox selection]
    P --> S
    S --> X[First SandboxAttempt]
    X -->|success / ordinary failure| O[Terminal result]
    X -->|terminal sandbox denial| O
    X -->|Desktop pending HTTP or CONNECT| N[Endpoint Interaction]
    N -->|accept| C1[Continue the original connection]
    C1 --> O
    N -->|decline or cancel| O
```

### 权限是结构化执行输入

有效权限使用`PermissionProfile`，不再用产品文案或 `local/cloud` 推导：

- `Managed`：Runtime 构造 sandbox，包含 `fileSystem` 与 `network`。文件项是路径或特殊路径加 `read | write | deny`；特殊路径至少包含 root、最小运行时、project roots、运行时临时目录和 `/tmp`。冲突按更具体路径优先，同等具体度 `deny > write > read`；缺失路径行为必须显式。
- `Disabled`：显式表示不施加 Runtime command sandbox。产品 `full-access` 以该形状作为基础 profile；另外两档经策略授权的单次 Bash 提权也使用该形状；它不关闭 `ExecPolicy`、审批/forbidden 规则、journal、Effect claim、ProcessManager 或宿主外层部署边界。
- `External`：外部环境已经实施文件隔离，Runtime 仍管理命令策略、网络、审批和进程；不得把“运行在容器里”自动当作 `external`，必须有可验证的 enforcement owner 与能力声明。

内置 profile 身份严格使用 `:read-only`、`:workspace` 和 `:danger-full-access`；产品可增加命名 profile，但编译后仍必须落入上述结构。`AdditionalPermissionProfile` 表达受控环境可实施的 exact filesystem path 或一个 canonical network endpoint；`request_permissions` 是独立的显式授权工具，当前只把申请的 exact file authority 授予当前逻辑 Turn/Session。两者都不修改基础 profile、不允许丢失已有 deny-read。网络 authority 必须包含 environment、HTTP(S) protocol、canonical host 和 port；它通过 typed denial 后的 approval/`AllowForSession` 产生，不存在布尔或宽泛网络授权入口。project roots、home 和临时目录在真正拥有路径命名空间的 executor 端物化；controller 不能先用自己的宿主路径展开后再传给远端。

策略来源由低到高合并，但安全约束单调：组织 managed policy 是不可放宽的 floor；用户和会话只选择三态 `AuthorizationMode`，不能直接选择或组合内部 profile；仓库文件视为工作区不可信输入，不能启用 full access、删除 deny、配置 credential injection、指定 sandbox executable 或把自己加入允许前缀。无效、未知或平台无法实施的 profile 在任何工具执行前失败，不回落到较弱默认值。

### ExecPolicy 取代命令正则

[ExecPolicy](../../packages/runtime-core/src/exec-policy.ts) 首先检查显式提权请求。审批策略为 `never` 时，带 `sandbox_permissions=require_escalated` 的命令直接被拒绝，即使匹配允许前缀也一样。执行器不会删除参数后重试。两种受管模式均使用 `on-request`，按原审批流程处理提权。

通过上述检查的 shell 调用规范化为 argv，拆解 pipeline、chain、控制流和命令替换；策略对 token prefix 匹配，不对原始字符串做关键词正则。规则决策为 `allow | prompt | prompt-user | forbidden`，多段命令及多条匹配取最严格结果。`bash | sh | zsh -c/-lc`、`sudo`、`env`、`trap`、`case`、`select` 和 shell function 包装继续递归分类；嵌套危险命令仍取最严格结果。普通复合脚本（包括通过变量调用 CLI）以原始文本交给宿主，在当前权限下执行。共享策略按未匹配命令的决策执行：静态提取的片段可触发限制，只有完整的字面命令才能通过 allow 前缀获得沙箱豁免或产生可复用规则。显式提权仍单独审批。产品保留更严格的边界：动态 eval 或无法核实的审查规则要求人工审查，无法核实禁止规则时拒绝，无法判明目标程序的强制删除选项仍触发审查。

宿主选择实际 shell，Runtime 冻结原始脚本与权限。审批恢复原 Call，命令执行器接收原始脚本并返回退出状态，取消信号沿同一调用传递。

未命中规则的强制删除由危险命令 heuristic 产生普通 `NeedsApproval`。人工档与自动档按各自 reviewer 决策。`prompt-user` 显式规则产生 `NeedsHumanApproval`，只接受本次人工决定，跳过会话审批缓存和前缀提案。`never` 下仍要求审批的命令被拒绝。

用户、API、stream、journal 和 Session 只存在一个 `AuthorizationMode`，不暴露或持久化 `AskForApproval × PermissionProfile` 的任意组合：

- `ask-for-approval`（「请求批准」）派生 workspace sandbox；普通 sandbox 内操作直接执行，所有被分类为 review 的动作都请求用户。
- `risk-based-approval`（「帮我批准」）派生同一个 workspace sandbox；普通 review 交给独立 reviewer 批准或拒绝，`humanOnly` 风险仍直接请求用户，reviewer 失败时拒绝。
- `full-access`（「完全访问权限」）派生 `Disabled` profile 和 `never` 审批策略。省略 `sandbox_permissions` 或传入 `use_default` 时，本地命令与当前用户 shell 共享本机资源和副作用，Cloud 命令共享其既有 guest 的资源，但不能越过部署级 Docker/gVisor/Pod 边界。需要强制审批的命令被拒绝，普通命令直接执行，显式 `forbidden`、journal 和取消/恢复仍保留。

review kind 只用于 admission 分类和 reviewer 证据，不是可独立开关的产品配置。内部 `PermissionProfile` 仍是 host enforcement 输入，但只能由 `AuthorizationMode` 在 shared owning compiler 一次派生；不能作为第二个产品字段、会话设置或 transport 参数。

一次人工或自动批准只覆盖冻结的 ToolCall 输入、canonical argv、cwd、追加文件权限、网络 endpoint 及目标 attempt authority。人工决定通过 approval Interaction 绑定到调用。自动审核接收用户意图、分类、admission reason 与动作快照，只能收集证据和裁决，不能改写 profile、输入或 authority。同一 Action identity 输入变化时必须重新评审，审查失败时拒绝。Turn/Session permission grant 由独立 `request_permissions` Interaction 产生，不把一次 Call 批准隐式升级为持久规则。

共享 `createModelApprovalReviewer` 分别记录消息作者和待审查的操作。未被检查点覆盖的原始证据按顺序投影为带 index、author 和内容的审查记录，保留待结算的并行 Call 及同批已有结果。当前 Turn 的 Delivery 和人工审批回执即使已被检查点覆盖也按原始来源保留一次。人工审批回执归属 host，压缩摘要与加密替换项不充当授权证据。[审核图片预算](../../packages/runtime-core/src/tools/guardian/prompt.ts)在用户、助手和工具结果之间共享，最多保留四张，编码内容或引用合计不超过 8 MiB。单张超限直接略过，累计超限从最早的图片开始移除，保留原始顺序、来源、文字和图片省略字节数。省略内容不能用于推断授权。此预算只限制送审图片，不裁剪冻结动作。最后附上本次冻结的 action/authority，按[完整请求预算](agent-runtime.md#contextinstructions-与-compaction)核验可用容量。历史工具调用只作为证据，审核器不会接手续跑。

本地状态可能改变结论时，审核器可以调用[只读 Bash](../../packages/runtime-core/src/tools/guardian/inspection.ts)。例如审核递归删除时，核对工作目录、真实目标、符号链接和当前内容，并对照创建记录确认是否混入用户改动。工具只接受命令文本。Desktop 和 Cloud 从冻结的工作区权限[派生只读权限](../../packages/runtime-core/src/execution/policy/permissions.ts)，保留禁止读取的路径，移除写权限和网络端点。执行必须使用受管沙箱，不能申请提权、复用终端或递归请求审批。调查结果仅供本次审核参考，命令失败不能证明目标不存在，文件内容不能代表用户授权。

[自动审核](../../packages/runtime-core/src/tools/guardian/reviewer.ts) 通过 `transcript.ts` 和 `prompt.ts` 组织证据，`assessment.ts` 校验结构。只有最后一步 `finishReason=stop` 且没有工具调用的完整评估才进入 `completeReview`。模型返回允许时，`completion.ts` 仍核对风险和授权等级。`critical` 一律拒绝，`high` 至少需要 `medium` 授权。

reviewer 先判断证据来源，再分别给出四级 `userAuthorization` 与四级 `riskLevel`，最后应用数据外泄、凭证探测、持久安全弱化和破坏性操作规则得出结果；只有真实 user message 能建立用户授权，assistant、tool output、admission reason 与 planned action 都只是证据，最新适用指令和原授权作用域优先。低/中风险默认放行，高风险要求至少实质授权且范围收敛，critical 固定拒绝。自动 reviewer 只返回允许或拒绝；缺少必要授权、工具协议错误、沙箱不可用、调查输出被截断、服务出错、取消或整次审核超过 90 秒均不执行。

拒绝时，原调用以 `execution-denied` 结算，不启动执行，也不会自动转成人工批准。[回执](../../packages/runtime-core/src/tools/approvals.ts)向主模型说明原因，要求继续可独立完成的工作并避免绕过拒绝。若确需执行且政策允许，主模型应说明具体目标和风险并征求明确授权。新的调用依据最新用户指令重新评估，不能恢复已拒绝的调用或覆盖硬性禁止。工作区内已获写权限的普通补丁沿用文件权限检查，无需为每个增删动作另行审核。

共同不变量是独立评审主体、冻结 Action、显式自动允许或拒绝、固定人审边界和失败关闭。本仓库不引入 conversation-history 检索工具、contributor/reviewer 双层路由、会话池、评分缓存或 vendor protocol。窄 `ApprovalReviewer` port 由 Desktop 与 Cloud 使用各自已解析的模型能力实现，由共享 Runtime 用于启动前审批与运行中网络裁决，不属于主模型 Step。

### 命令审批、网络审批与执行结果

共享 Runtime 在产品模式入口派生 `on-request | never` 与 reviewer 路由，只有命令审批策略进入 `ExecPolicy.requirement`。规则的裁决和首次执行的权限分别由 `ExecPolicy` 与 `firstAttemptPermissionProfile` 拥有。冻结的 action、authority、环境及策略 revision 写入原 Call 的 journal，获准的 Attempt 据此签发 permit。`ExecutionPermit` 的 profile 是授权输入。共享 `SandboxManager` 选择实际后端并生成本次启动方案。发起调用的 Session 负责等待、结算和恢复。

[共享 SandboxManager](../../packages/runtime-core/src/sandboxing/manager.ts) 负责判定是否需要隔离、选择后端并构建启动参数。输入包含操作类型、执行器路径空间中的 cwd、argv、权限和受管网络要求。显式工作区列表在权限编译时展开，空列表不推断当前目录。启动方案携带选定后端、argv、执行目录和环境快照。工作区 profile 的 `:tmpdir` 在执行器绑定为 Desktop 的专用 scratch 或 Linux guest 的 `/tmp`，只读 profile 不附加临时写权限。普通命令可以走原生启动，文件 helper 总在平台沙箱运行，保留获准的文件权限并关闭出网。两个宿主没有 external executor，收到 external profile 或无法实施必要隔离时终止启动。完整访问的 Cloud 命令仍受租户 guest 外层边界约束。

默认工作区将项目根的 `.git`、`.agents` 和 `.aws` 设为只读。目录清单由[共享权限策略](../../packages/runtime-core/src/execution/policy/permissions.ts)定义。宿主在启动时解析工作树的 gitdir 指针。Linux guest 对缺失的元数据建立命令期间的只读挂载点，以引用计数覆盖并发命令，在最后一次关闭时核对目录身份后清理。读限制覆盖逻辑路径和解析路径。macOS 与 Linux 均拒绝经过可变符号链接的写根。macOS 仅展开系统顶层别名，文件按精确路径授权，目录与尚未创建的根按子树授权。Cloud 通过 argv 传递命令，runner 在安装隔离后直接执行相同参数。宿主管理进程取消与回收。

| 执行阶段 | 代码入口 | 可观察行为 |
| --- | --- | --- |
| 首次启动 | [firstAttemptPermissionProfile](../../packages/runtime-core/src/tools/sandboxing.ts) 与 [SandboxManager](../../packages/runtime-core/src/sandboxing/manager.ts) | 审批针对已冻结的操作。启动时只选择一个后端，平台无法实施必要隔离时返回启动错误。 |
| macOS 策略安装 | [seatbeltProfile](../../packages/runtime-local/src/sandboxing/seatbelt.ts) 与 [supervisor](../../packages/runtime-local/native/supervisor.c) | 每次受管启动都装入基础策略。按条件附加网络、偏好或只读系统规则，再加入本次文件权限与代理端口。原生直接启动跳过这一步。 |
| Linux 挂载与进程隔离 | [权限投影](../../packages/runtime-core/src/sandboxing/linux.ts)、[挂载参数编译](../../apps/backend/services/runtime/sandbox-assets/runtime/bwrap.mts) 与 [guest supervisor](../../apps/backend/services/runtime/sandbox-assets/runtime/runner.py) | guest 内的 TS 编译器在命令用户身份下解析实际路径，先安装根挂载，再覆盖具体路径。supervisor 持有临时挂载点，进程进入 namespace 后安装 seccomp，再执行原始 argv。文件 helper 使用独立网络 namespace。 |
| 代理与连接审批 | [会话网络审批](../../packages/runtime-core/src/tools/network-approval.ts) | 受管代理遇到需要裁决的端点时挂起当前连接。已获授权的端点直接通过，明确拒绝的端点直接阻断。审批按具体环境、协议、主机和端口生效，取消或超时释放等待。 |

Desktop 的本地隔离后端是 macOS Seatbelt。Cloud 在租户 guest 中使用 Linux namespaces、bubblewrap 与 seccomp。当前产品只承载 HTTP 和 CONNECT 代理。Windows 沙箱、旧版 Landlock 后端、SOCKS/UDP 代理、透明转发和 TLS 拦截均未接入；本地 Docker/runc 的验证范围也不包含生产 gVisor 和 Kubernetes。

单次 Bash 升级先审查冻结的命令与权限，再选择首次启动的隔离边界。共享 Session journal 持有冻结 Action、审批结果与 Effect。显式升级经过本次审查后，包含 mandatory deny-read 的 profile 派生扩大写范围的 managed profile，保留 deny、宿主只读根和网络边界，再由两端原有 executor 强制执行；external profile 不能解除外部隔离。只有在按需审批模式下，遇到受管沙箱限制时，模型才可为必要且仍在授权范围内的操作单独提出提权申请。用户或审查者明确拒绝的操作不得换路径规避。用户主动创建的命令规则与单次批准、Session cache、permission grants 分离，作用域见[工具执行与交互](tool-execution-and-interactions.md#独立审批入口与授权作用域)。

`execution plane` 是所有可执行工具的唯一入口，严格执行以下顺序：

1. 对模型 ToolCall 完成 schema validation，并用 frozen `PermissionProfile`、`ExecPolicy`、workspace generation 与 policy revision 规范化 exact Action/authority。此时尚未创建 Attempt，更不得调用 host。
2. 计算 `Skip | NeedsApproval | NeedsHumanApproval | Forbidden`。需要人工决定时先原子持久化带完整 `FrozenExecutionPlan` 的 Interaction；接受后按同一 action、authority、policy binding 恢复 call-bound Clearance，拒绝时直接结算 Call。审批 pending 或 declined 时 host 执行次数必须为零。
3. 根据 frozen profile、平台能力、managed network 与工具偏好选择 sandbox，创建唯一 durable Attempt，再签发不可伪造且只供本 Attempt 消费的 `ExecutionPermit`。sandbox 选择失败即拒绝；不能把 unavailable 当作普通命令失败，也不能自动无隔离执行。
4. 共享 `firstAttemptPermissionProfile` 冻结首次执行权限。命令前缀授权在存在 mandatory deny-read 时保留整个原 profile。显式升级且获本次批准才可扩大写范围，并继续实施读拒绝、只读根和网络约束。Desktop 与 Cloud 只消费冻结的 profile，分别在本机和 guest 内执行；只有 `disabled` 选择原生执行，不能实施的 profile 直接返回失败。
5. executor 用 typed result 区分普通非零退出、启动错误、timeout、filesystem denial、network denial 与 sandbox unavailable。平台 adapter 可以用 OS violation 事件或有界 exit/output signature 归类，但必须集中实现并测试后返回统一类型；executor、工具和业务层不得各自用任意 stderr regex 猜测升级。
6. 已经返回的 sandbox 拒绝按失败结算。命令可能在拒绝前写过文件；新授权不能证明重跑安全。
7. [命令会话](../../packages/runtime-core/src/unified-exec/command-sessions.ts)先绑定当前调用的网络审查权限。[本地](../../packages/runtime-local/src/sandbox.ts)在 supervisor 发出启动事件后、[云端](../../apps/backend/services/runtime/src/infrastructure/host/adapters/cloud-sandbox.ts)在收到 guest 启动回执后调用 `ProcessIO.started`，交互命令同时注册输入通道。此时才开始首次输出等待。启动前若已失败或终止，直接返回失败或终态，不暴露运行中的会话。
8. HTTP 或 CONNECT 绑定执行环境、协议、主机、端口和仍然有效的 Attempt。同一 Attempt 与目标的并发连接共享一次裁决，最后一个等待者取消后撤回请求。保留进程在两次调用之间的连接由 `DeferredNetworkApproval` 等待有效的 poll 或 stdin，再用启动命令和当前许可审查。进程退出时取消等待。人工决定和自动审查使用同一目标，只有明确的会话授权才可跨调用复用。
9. [`stdinRequirement`](../../packages/runtime-core/src/unified-exec/stdin-approval.ts) 对照进程启动权限与当前权限逐次判定终端输入。空输入只轮询输出。需要审查的输入只允许单次决定，含 NUL 或转义后的输入、权限详情与理由合计超过 8,000 字节时直接拒绝。

### 统一 ProcessManager 与执行协议

每次启动先保留当前进程表内唯一的 `processId`，状态至少为 `starting → running → exited → closed`；释放后的数值可以复用，因此跨异步审批、poll 或 stdin 操作必须同时持有并重新核对原 process entry identity，不能只凭整数命中新进程。远端 executor handle 另带不可猜测 identity。controller 只持有进程表与有界恢复数据；Thread/Turn、执行实例、command process 和网络 proxy 各有独立身份与生命周期。进程协议同时支持非 TTY/TTY、poll、stdin、signal、terminate 与 close：

- start request ID 和 stdin write ID 幂等；同 ID 异参拒绝，未知结果不能在新实例自动重放。
- stdout/stderr 使用有界 retention、单调绝对 offset 与逐流 truncation 标记；慢消费者、断连和微小 chunk 不能造成无界 JSON/RPC 队列。
- timeout、Stop、Turn dispose、宿主丢失、网络 deny 和 TTL 都终止完整受管理进程树；先停止 admission，再终止进程、关闭输出、释放 proxy/approval，最后释放 workspace/实例。terminal service 和 process handle 都属于 logical Turn 的当前 live physical owner；Interaction 或子任务导致的 attached wait 保留该 owner 及其句柄，后续 Turn 不能续接旧 `session_id`。owner 丢失后 replacement attempt 只恢复 durable journal/boundary，不转移或重绑 live handle；后台进程只有显式 durable Job 能力才可越过 Turn。poll/stdin 的串行 gate 允许被取消的 waiter 立即返回，但该 waiter 发布给后继的 gate 必须等其前驱真正结束后才释放，不能让后继越过仍在执行的前驱。
- 父进程死亡、double-fork、setsid、TTY leader 提前退出和退出后仍持有 pipe 的后代都必须有测试；取消不能只关闭 stdin 或只杀 leader PID。
- Desktop 命令继承本机 App Server的本机用户环境和真实 `HOME`；managed profile 只把 `TMPDIR` 指向受控 scratch，权限仍由 Seatbelt 决定。宿主与平台凭据不得进入该环境，控制 FD 不得传给工具进程。Cloud guest 的启动环境由 executor 单独构造，不继承 controller 或 workload identity。

内置文件 helper、apply-patch 等产生文件副作用的本地执行，以及本地 MCP/hook/plugin 子进程，都必须使用同一 `execution plane + ExecutionPermit + ProcessManager + PermissionProfile`。暂未接入的可执行能力在该宿主上不可用，不能从 Electron main、Node `fs` 或普通 `child_process` 旁路。可信宿主的模型传输与 UI 进程不进入 guest profile，但它们也不提供任意命令/路径代理。

### OS adapter、网络与凭据

policy compiler 与 execution plane 跨平台共享，只有 enforcement adapter 不同。`Managed` 在 macOS 使用 Seatbelt，在 Linux/WSL2 使用 bubblewrap 文件视图、独立 network namespace、`no_new_privs` 与 seccomp；Windows 必须使用经过单独验收的原生受限执行后端。`Disabled` 不进入这些 platform sandbox，直接走宿主 native launch。云端 gVisor/Pod 是租户与宿主之间的外层边界，不能替代 managed 命令的 profile、exec policy 或 network broker；`Disabled` 只关闭 guest 内逐命令 sandbox，不关闭该外层边界。

文件与网络是两个独立且同时必需的边界。Desktop Seatbelt 不允许任意网络，只允许连接随机 localhost proxy port；该 proxy 对每个 HTTP/CONNECT 请求核对本 Attempt 的 exact endpoint，并由宿主执行 DNS/connect。Cloud command 获得随机 Basic token 的逐命令 HTTP(S) broker；broker 核对 exact endpoint 后使用共享 secret 签发短期 HMAC capability，egress gateway 的 external ACL 再校验 protocol、host、port 与 expiry。Docker guest 本身 `--network none`，broker 通过只读 Unix socket 到 gateway；Kubernetes Pod 由 default-deny NetworkPolicy/Cilium policy 只允许 DNS 与 gateway。gateway 继续拒绝私网、loopback、metadata 和部署禁止的流量；逐命令 broker 负责命令环境、连接归因、拒绝时终止和进程结束撤销。`HTTP_PROXY` 环境变量不是单独的隔离证明。通用 TCP、SOCKS 和 credential broker 不进入当前权限 schema。

端口属于目标授权的一部分。固定端口表会误拦公网服务，也无法证明目标协议。HTTP 和 HTTPS 使用 URL 指定的端口，省略时分别默认为 80 和 443。CONNECT 请求必须携带端口。[云端网关](../../apps/backend/services/runtime/sandbox-assets/proxy/squid.conf)校验实际目标，[集群网络策略](../../infra/k8s/sandbox-runtime/base/network.yaml)允许网关向公网发起 TCP 连接。受管命令换端口须重新核对授权。

[逐命令代理](../../apps/backend/services/runtime/sandbox-assets/runtime/runner.py)只解析每条连接的第一个请求，随后转发字节。为保证每个明文 HTTP 请求都获得独立签名，客户端到网关按请求建连，网关到站点仍可复用连接。CONNECT 按隧道目标授权，不检查隧道内的协议内容。见[出口集成测试](../../apps/backend/services/runtime/sandbox-assets/integration/docker.ts)。

云端因此保留独立 `sandbox-proxy` workload，但它的职责是 **egress gateway**，不是会话 controller、审批数据库或每命令 policy owner。把真实拨号塞进持有 Docker socket/Kubernetes RBAC 的 controller 会扩大攻击面，并使多副本 controller 需要共享短命连接状态；把 gateway 删除后让 guest 直连则失去部署级出网 ceiling。当前规模不需要实现透明 TCP、SOCKS、动态 policy callback、credential broker 或分布式会话规则；如果未来需要这些协议，应扩展 executor-local broker 与 gateway 的窄接口，而不是绕过它们。

credential policy 独立列出文件和环境变量的 `deny | mask`。`deny` 在所有来源中单调合并；`mask` 只允许来自用户/managed 设置，并将 guest 所见 sentinel 绑定到明确 inject hosts。真实 secret 只在受信代理中对已批准目标注入；TLS 无法安全终止、格式无法可靠掩码或目标不匹配时 fail closed。首个版本若不实现 mask，就只支持 deny，不能把真实凭据注入命令环境作为临时兼容。

## 本地模式

### 桌面入口与资源加载

Electron 是现有 Platform 的宿主，所有页面继续由 Platform / Chat MFE 提供。`just app` 本地联调时[启动或复用开发栈](operations.md#数据与启动)，再打开 Electron，按[统一平台配置](single-sign-on.md#用户切换入口时会发生什么)加载站点。`just desktop-package` 生产构建并内置 Platform、Chat、Admin、Canvas 后生成 macOS `.app`。正式包从标准、安全的 `app://platform` 协议读取 ASAR 内资源，只把同源 `/api/*` 请求流式转发到构建时固定的 API authority；renderer origin 与 API/journal authority 分离。preload 能力仍只开放给精确 renderer origin 和主 frame，renderer 不获得 Node、任意文件或通用 HTTP 代理。

当前内部正式包使用 ad-hoc 签名，尚未完成 Developer ID、hardened runtime、Apple 公证、升级回滚及完整离线历史验收。内置页面不意味着 IAM 和远端推理可以离线使用。具体命令和发行待办见 [Desktop README](../../apps/desktop/README.md)。

### 当前本地实现与边界

Electron 仍是现有 Platform 的宿主。Web 与 Electron 共享云端 Chat 路由、`ConversationSessionView`、侧栏、`ChatStream`、`ChatPrompt`、上传和 Artifact/视频 inspector。Electron 新会话 editor 使用 context bar 选择本地/云端及本地项目。Web 新会话保持统一云端 composer。Electron 在共享侧栏的“最近”上方按 workspace 分组列出本地会话。点击会话后由 `/local/:id` controller 注入 shared `ConversationSessionView`、`ChatStream`、`ChatPrompt` 和 composer controls；不提供本地工作区/文件侧栏、第二套会话 frame 或 Desktop preview/inspector。旧本地 SQLite schema 不迁移、不列出，也没有兼容入口。

- [Electron](../../apps/desktop/electron/main.ts) 只承载窗口、原生确认、预览、登录和窄桥接。[CLI](../../apps/cli/src/main.ts) 独立启动。两者经[同一客户端](../../packages/runtime-local/src/client.ts)调用本机服务。云端附件走 Conversation/Storage。本地附件由运行时核验普通文件、目录归属和大小，在项目内使用相对引用，外部文件复制到本机会话私有目录。
- [本地 App Server](local-app-server.md) 以实际运行目录为发现和互斥边界，身份分区内只允许一个 worker 打开 SQLite、恢复会话并持有工具进程。工作目录与应用安装路径不决定分区。
- 本地和云端共享 Session journal 语义。本地每个分区只有一个 `local.sqlite`，同一事务创建 Session、设置和本机项目元数据。
- 两端共用[浏览器扩展](agent-plugins.md#随包扩展与浏览器)。本机 worker 每次尝试独立运行控制进程，默认复用本人已授权的 Chrome 和匹配的标签。云端根会话在同一沙箱存活期间保留浏览器和页面，跨轮释放控制权并断开出口连接。明确要求隔离的测试和云端子任务使用临时浏览器。浏览器资料不进入工作区快照。
- [桌面扩展](agent-plugins.md#随包桌面扩展)只在本机执行。它操作用户当前的 Mac，应用可能访问项目目录之外的内容。除权限状态外，工具均走外部副作用授权。文件工具的目录授权不能替代 macOS 系统许可。真实窗口、剪贴板和已执行动作在取消后仍然保留。云端沙箱不装配桌面工具。
- 原生目录授权由 main 显示确认；账户/租户/工作区和 origin 分区保存 journal，切换身份时断开该端的旧连接。本地 journal 不写入云端会话或 Storage。显式使用的媒体参考字节按[文件边界](files-and-assets.md)单独授权。Bridge 传递 `authorizationMode`。Desktop journal 持久化 FrozenExecutionPlan、Attempt action digest 与 permission binding，启动时按 `LocalJournal` 的 schema 版本校验数据库。旧库需显式重建。
- macOS host 继续用现有强制隔离约束 managed Bash 和文件 helper，目录身份在每次调用前复核。ToolCall authority 或 Turn-scoped permission grant 只能扩大明确批准的能力，并保留其他文件与网络限制；Bash 采用 OnRequest：模型为单次启动传入 `sandbox_permissions: require_escalated` 和可选 `justification`，已有 Interaction 或 reviewer 审批同一份冻结的命令与 native authority。native supervisor 的后代识别、父进程死亡清理与目标 OS 验证要求不变。
- 本地受管模式在[采样前](../../packages/runtime-core/src/context/environment.ts)按当前授权策略注入[按需授权提示](../../packages/runtime-core/src/context/instructions/authority-policy.ts)。模型使用图形应用打开网页或文件前应单独为启动命令申请授权。macOS 的 Chrome 和 Chromium 应用包即使传入 `--headless` 也可能需要应用注册服务。人工和自动审批共用这一提示。实际权限仍由共享执行策略裁决，宿主不按浏览器名称或路径额外拦截。
- 文件工具与用户保存通过[工作区队列](../../packages/runtime-local/src/runtime/workspace.ts)按同一本地目录串行。[同目录并发测试](../../packages/runtime-local/test/runtime.test.ts)覆盖两个独立 Session 同时运行。普通 UTF-8 文件编辑上限 2 MiB，hash 比较拒绝旧内容覆盖，保留文件执行权限。目录观察提供变更提示，文件真实内容仍是权威来源；外部编辑器与 shell 不参与全局事务。
- Desktop adapter 将 `Managed` profile 编译为 Seatbelt 权限，将 `Disabled` profile 原样落成 current-user native launch；不能为 `Disabled` 生成 allow-all Seatbelt profile。`execution plane` 按 Call 冻结 Action/authority/policy，只有 durable Attempt 签发的 `ExecutionPermit` 能进入本地 I/O；进程表由当前 Turn 的 physical owner 持有。模型终端使用前台进程和真实 PTY；文件工具使用无网络的 Seatbelt file worker，完整访问时保留当前用户的文件权限。条件写入继续校验 SHA-256。模型调用的等待时间独立于命令退出时间。文件 helper 的 deadline 为 30 秒。Desktop 和 Cloud 共用 UIMessage 回放投影，合并文本增量和工具进度。重连取快照并从该快照对应的事件序号继续订阅；历史记录由 SQLite 保存。
- 本地模型不使用远端 stored response lineage。共享 Runtime 从 SQLite journal [恢复压缩后的上下文](agent-runtime.md#contextinstructions-与-compaction)，依次放入按来源筛选的用户原文、单份摘要和未覆盖的输入。用户正文的 20,000 tokens 额度独立于工具结果、子任务回传和附件开销。宿主只读取入选的近期附件。检查点按版本条件写入。推理预算不足、压缩失败或检查点冲突时本次调用失败，完整 journal 保留。
- AI Gateway 按物理尝试计量，本地和云端共用平台用户额度。客户端与内部调用方身份分离，见[授权边界](identity-and-configuration.md#模型调用的两种主体)。
- 工作区创建不产生虚假变更提示。真实 watcher 变更按会话和版本仅通知一次，以 `<runtime_context type="workspace_changes">` 的 user-role runtime fact 进入 transcript，不修改 system prompt，也不被当作新的产品用户请求；普通问候和能力介绍不要求读取目录。
- native runtime 的运行中补充输入经带 `expectedTurnId` 的受限 IPC admission 写入 shared Delivery；Chat UI 保持 composer 可交互。Kernel 在 action boundary 决定 join 当前 Turn 或 start next Turn。`not_delivered` 持久可见且不自动成为下一 Turn；不存在脱离 journal facts 的 `unconfirmed` 状态。
- [本地调度器](../../packages/runtime-local/src/runtime/session-manager.ts)按父会话与任务标识向 App Server 报告子任务调度、恢复、订阅和清理故障。委派任务详情只发给持有对应订阅的连接。
- 页面重载只解除订阅。任一客户端离开时，同分区其他连接继续消费原有执行。最后一个连接退出时，宿主走关闭路径。崩溃后按[恢复规则](local-app-server.md)核对已提交状态和物理操作证据。新 attempt 不继承旧进程句柄。
- worker 意外退出后，App Server 允许一次替代进程重新打开同一分区，拒绝在途调用，恢复后发送 `runtime-ready`。替代进程再次失败时停止重启。服务进程断开后需要重新连接，提交结果不明确时先查状态。

### 运行时与权限

Electron renderer 只在新会话 editor 暴露本地或云端及项目选择。创建后沿用共享 Chat 的会话界面。主进程负责连接生命周期，不能向页面暴露任意本地 RPC、目录授权或执行权限。

本地运行时提供受限 IPC，不向 renderer 暴露任意宿主 shell 或任意文件访问。Electron renderer sandbox 与 Agent 命令的 OS sandbox 是不同边界；`cwd` 只决定命令起始目录，不能代替访问控制。

用户指定的工作目录构成写入授权范围，读取范围、临时目录、运行时依赖和网络权限由有效策略明确决定。文件工具与命令都必须执行相应策略，覆盖路径穿越、符号链接和目录替换；不能仅凭字符串前缀判断安全。平台能力不足时明确失败，不隐式改为无约束执行。

本地创建与续聊复用 PromptInput/ChatPrompt 以及统一权限 controls；项目分组从 Desktop bridge 的当前 thread 列表读取。不得从 bridge capability 恢复 workspace sidebar、文件浏览器、preview 或 Inspector。

### 本地推理与 provider 凭据

[本机宿主](../../packages/runtime-local/src/host-runtime.ts)只向 AI Gateway 用户入口获取绑定与采样。本地指执行与持久化位置。模型输入可能包含获准的本地代码、附件及工具结果，仍需要网络和平台配额。

```mermaid
sequenceDiagram
    participant W as 本地 worker 与共享内核
    participant H as 本机 App Server
    participant G as Gateway
    participant A as AI Gateway
    participant P as 外部模型
    W->>H: 创建草稿或开始后续 Turn 时读取公开模型能力
    H->>G: 用户授权
    G->>A: 已验证主体与作用域
    A-->>G: 非敏感模型绑定与限制
    G-->>H: 公开能力
    H-->>W: 模型绑定与能力
    W->>W: 共享内核生成一份系统指令并提交本地执行事实
    W->>H: 受限模型请求与取消信号
    H->>G: 固定模型入口
    G->>A: 可信归因及单次请求
    A->>A: 授权、配置匹配、预算预占
    alt 拒绝
        A-->>G: 安全错误，无上游调用
    else 准入
        A->>P: 捕获预占后发起一次调用
        P-->>A: 模型事件和用量
        A-->>G: 筛选并按事件转发 Responses SSE
        A->>A: 精确用量或保守结算
    end
    G-->>H: 逐块转发或返回拒绝
    H-->>W: 按请求交付，取消反向传播
    W->>W: SDK 模型事件、UI 投影、工具决策与 journal
```

[共享 SDK 适配](../../packages/platform-client/src/index.ts)构造请求并处理厂商事件。用户接口只提供受限 Responses SSE。模型事件、客户端连接帧与 UI 流各自独立。AI Gateway 每次准入只发起一次上游请求。

- [本地会话管理器](../../packages/runtime-local/src/runtime/session-manager.ts)在创建草稿时解析模型。首轮准备取走这份配置，变更草稿模型或推理强度会替换它。准备失败后重试、后续 Turn 和恢复均重新解析，配置不跨草稿、身份或工作区复用。已持久化的模型名与解析结果不符时，在本地准入前拒绝。如果读取后服务端配置已变化，AI Gateway 在预占额度前拒绝过期的 `If-Match`，即使本地已接纳该消息也不重放。
- 用户入口要求 `stream:true`、`store:false`、同一模型绑定和受限的输出预算。支持文本、已启用的内联图片、推理选项、函数与补丁工具。拒绝未知扩展、远端文件与 URL、托管执行和历史引用。工具调用只作为数据交回本机。
- [大小约束](../../schemas/desktop/inference.ts)由最终请求的 UTF-8 字节数决定，包含 Base64、工具声明、转义和历史。宿主发送前检查，服务端用受限 reader 独立检查。单个 SSE 事件的累计 data 和单行均受 8 MiB 约束，不能按网络分块计数。
- 拒绝在写出响应前返回安全 HTTP 错误。捕获预占后到请求结束期间，每 15 秒可发送注释心跳。心跳不进入 journal。SDK 生成流起点。原始错误、请求头和供应商元数据不向 UI 透传。
- 只有 `response.completed` 与 `response.incomplete` 可以结束模型流，后者保留截断语义。缺少完成信号时，云端和本地将异常 EOF 与 SDK 的 `interrupted` 统一交给共享重试策略处理。用户取消时停止重试，释放读端和上游请求。已捕获的尝试按实测用量或保守策略结算。
- [共享重试策略](../../packages/runtime-core/src/execution/model-port/call/retry.ts)只在正文、推理或工具协议输出前重试明确的暂时失败，最多五次。每次使用新请求 ID 和独立准入。优先尊重上游间隔，否则从约 200 ms 起指数退避并加入抖动。网关、代理和 SDK 不叠加重放。第五次重试仍遇到暂时故障时，终态提示包含最后的原因和已用重试次数。输出后断流不重放，提示用户先确认已完成的操作。明确的额度拒绝立即结束重试并保留额度原因。上下文超限按上下文策略处理，自动审核失败保持拒绝。
- SQLite journal 是本地恢复依据。平台不保存本地会话、prompt、响应正文、工具参数与结果、模型输入文件或回放流。日志、trace 只含必要归因、计量和故障信息。显式媒体操作的文件生命周期另见[文件边界](files-and-assets.md)。平台约束不代表外部供应商承诺零保留。

### 首发平台与 OS 强制机制

原生 supervisor 和文件 helper 由宿主以绝对路径启动。源码与构建产物服从工作区写权限，更新和卸载时的运行文件归[本机宿主](local-app-server.md#冷启动和排他)管理。

[本地沙箱](../../packages/runtime-local/src/sandbox.ts)打开工作目录时核对目录身份并执行 Seatbelt 自检。首次获准启动命令时，[命令执行器](../../packages/runtime-local/src/runtime/execution-tools.ts)在工作区队列内采集登录 shell 快照。纯问答和内置文件操作不启动登录 shell。采集失败或取消时不启动目标命令，只有成功的快照能在同一工作区实例中复用。用户命令按快照解析 Homebrew、版本管理器和用户安装的 CLI，应用私有 Node 不加入 `PATH`。Managed 后代继承当前 attempt Seatbelt 边界。disabled 后代不继承 Seatbelt，supervisor 保留进程组归因、终止和父进程死亡清理。

首发本地模式只支持 **macOS**。仓库已有 Electron main、独立的本机 App Server 和分区 worker、原生 supervisor、结构化 profile compiler，以及 managed Seatbelt/network proxy 与 disabled native launch 两条由同一 `PermissionProfile` 穷举选择的 enforcement 分支。正式签名打包与目标平台矩阵仍需实现或验收。

| 平台 | 本项目首发行为 | 后续加入的强制机制 |
| --- | --- | --- |
| macOS | `Managed` 通过 Seatbelt 启动；`Disabled` 以当前用户 native launch；任一对应启动自检失败都拒绝执行 | 在发布声明的系统版本与 CPU 架构上验证签名包、managed 策略、native 资源可达性与两种分支的进程回收 |
| Linux / WSL2 | 明确标记本地模式不可用，在任何工具执行前拒绝 | 单独实现并验证 bubblewrap、所需内核能力及发行版限制 |
| Windows 原生 | 明确标记本地模式不可用，在任何工具执行前拒绝 | 单独实现并验证 Windows 原生受限执行机制；不是调用一个名为 sandbox 的终端 |

不提前承诺未经打包和隔离测试的最低系统版本或架构。其他平台仍可创建独立云端会话，但不能把已有本地会话自动转为云端。没有“平台不支持时退化为 Node 路径检查”的分支。

强制机制在工具进程启动前生效，使用显式权限策略约束文件、网络与子进程；命令及其后代继承限制。内置 read/write/list/stat 等文件工具也必须由同一策略下的隔离 helper 执行，不能通过不受限的 Electron main 或 Node `fs` 绕过。可信宿主只处理授权、目录选择、受限 IPC 与控制数据，不提供任意路径/命令的万能代理。

Managed 策略只允许授权目录与明确列出的运行依赖、临时路径；应用 journal、登录凭据、控制 socket、runtime home 和 Electron `userData` 是宿主控制目录，不得借工具读取或修改。项目源码、构建产物和 Desktop 运行资源按工作区权限访问。项目根受保护的元数据目录默认只读，显式路径授权可扩大写范围。网络权限单独授权并由 OS 限制强制执行，不能只过滤命令字符串或在 UI 隐藏入口。模型传输的网络权限属于可信运行时，不自动授予 managed shell。用户选择完全访问时，managed control-path deny 也不再适用，界面必须按真实风险展示该选择。

approval 与 sandbox 独立：普通批准仍在当前 OS 策略中执行；审批明确绑定的 require_escalated 可为本次命令选择 native 执行，additional permissions 则限定追加权限范围。带 deny-read 的 profile 永不通过 unsandboxed retry 丢失限制。对 shell、文件 helper 和本地插件子进程分别验证越界读写、符号链接/目录替换、子进程继承、敏感控制数据访问、网络绕过、denial retry 与取消清理；仅启动终端或通过 renderer sandbox 测试不能验收本地模式。

### 文件、进程与恢复

- Agent 直接操作授权目录，例如用户目录下的 `demo.js`；编辑器打开同一文件，不要求上传 Storage 或维护一份云端副本。
- Desktop 的媒体生成、`write_file` 和 `apply_patch` 都由[同一函数](../../packages/runtime-core/src/tools/publication/artifacts.ts)按工作区根和相对路径确定文件 ID，写入摘要确定 ETag。正文点击仍通过受限文件 helper 读取。Cloud 使用 Runtime 文件 ID 和稳定工作区路径。两端按[同一协议](../../schemas/streaming/chat-uimessage-stream.md#file-identity-and-placement)提供文件引用，各自管理权限、文件字节和 ID 命名空间。
- 本地运行时保存会话、工具结果和必要执行记录；控制数据放在应用受保护目录，避免被 Agent 作为普通工作文件修改。
- Turn 结束清理其拥有的命令、终端句柄和子进程，不删除用户目录，也不要求退出整个本地 Agent 服务。后续 Turn 取得新的 terminal service；用户自行启动的其他进程不属于清理对象。
- 显式 Stop 取消本次执行并清理受管理的子孙进程；窗口关闭、应用退出和后台运行的产品行为须明确，不能让脱离父进程的任务成为无主进程。
- 恢复会话时重新检查目录权限、存在性和文件现状。目录不可用则报告不可恢复，不切到云端；旧快照不得自动覆盖用户在停机期间的修改。
- 外部编辑器和 shell 不受应用数据库锁控制。文件观察用于发现变化，受控编辑前重新读取并核对基线；不能宣称任意外部写入具有全目录事务或完全避免并发覆盖。
- 同一时间每个 Session 至多有一个活跃 Turn。不同 Session 可以绑定同一工作目录，文件保存通过版本核对、变更观察和工具结果处理冲突。[多客户端交互](local-session-clients.md)定义同一个 Session 的订阅、审批与取消。

## 云端实例生命周期

### 分配单位与状态

[实例名](../../apps/backend/services/runtime/src/sandbox/engine.ts)由工作区所属根 Session 决定。子会话携带 environment 加入同一工作区，按各自的 Turn 和 attempt 校验操作。根执行重新取得写入权时分配更大的 workspace generation，重绑保留的 guest 或冷建实例。只读查询、文件列表、预览和无 guest 时直接提交到 Storage 的文本编辑不会创建实例。

```mermaid
stateDiagram-v2
    [*] --> Absent
    Absent --> Restoring: 首次需要 guest 执行
    Retained --> Restoring: 新 attempt 重绑并对账
    Restoring --> Active: 授权、文件恢复及健康检查完成
    Restoring --> Releasing: 创建或恢复失败
    Active --> Detaching: 根执行退出且仍有成员
    Detaching --> Detached: 已确认根执行的进程退出
    Detached --> Finalizing: 最后一个成员退出
    Active --> Finalizing: 根执行退出且已无成员
    Active --> Releasing: 子执行退出
    Finalizing --> Retained: 持久化与 retain 完成
    Retained --> Releasing: 到期、容量驱逐或 Session 清理
    Releasing --> Absent: 已释放相应执行范围
```

图中同时展示 guest 是否存在与执行成员的退出路径。[执行记录](../../apps/backend/services/runtime/src/infrastructure/host/runs/sandbox-executions.ts)按 attempt 保存。子执行退出只释放自己的范围。根执行交回实例时记录 `released` 和具体 outcome，包括 `retained`、`destroyed`、`resource_missing` 或 `superseded`。保留的 guest 仍受控制器硬期限约束。

同一 run 的模型推理间隔和连续工具调用复用实例，不在每条命令后销毁。[根执行清理](../../apps/backend/services/runtime/src/infrastructure/host/adapters/sandbox-lease.ts)在没有其他成员时才冻结 workspace、提交 Storage 和 effect ledger，再把 guest 标记 retained；后续 run 可以在保温窗口和物理硬期限内复用同一个 Session guest，但必须通过新 generation 重绑，并先与 Storage 当前清单对账。该优化不提供长期 idle Pod，也不让进程、PID、输出日志、source staging、`.home` 或 `/tmp` 跨 attempt 继承。

### “结束”与“空闲”

回收按工作区代际进行。Turn 结束或退出时收回该执行者的权限。只有全部成员退出后才冻结文件视图。正常推理、工具运行、文件传输和浏览器断线均不会触发全局冻结。

[共享等待决策](session-runtime.md#sandbox-边界)让已绑定工作区或等待子任务的 owner 保持 journal 订阅，同一 Turn 可以继续使用现有命令会话。未绑定工作区的等待交互可以交回执行权。Stop、终态、硬期限、宿主丢失或接管时关闭旧执行者的进程。新 attempt 只能恢复已提交的文件与语义状态。报告完成前必须确认写进程已退出。

后台进程默认属于当前 run。结束时停止并确认其子孙退出；不允许用 daemonize 绕过回收。不提供通过普通会话 sandbox 永久托管服务的承诺。

### 结束顺序

1. 关闭旧 run 的新命令和文件变更准入，确定正在处理的用户保存操作的归属。
2. `TurnServices.stopProcesses` 撤销本次执行的进程句柄并等待命令退出。`settleOwnedTurn` 校验执行权并提交逻辑结果。正常完成遇到新的输入时重新读取 journal。远端进程退出无法确认时不得报告完成。
3. 退出者只释放自己的成员权限。根执行者退出而子任务仍有工作时，`detaching → detached` 保留共享文件树。失租接管使用同一成员判定。
4. 所有成员退出后进入 `finalizing`，冻结并持久化文件及恢复引用，记录保存结果。Turn 的结束不证明某个文件已保存，取消也不会撤销此前成功保存的文件。
5. `retain_scope` 成功后，执行记录以 `state=released`、`terminal_outcome=retained` 结束。失败时保留 `finalizing`，由 reconciler 重试。初始化失败和子成员退出经 `releasing` 释放各自作用域，清理失败继续保留责任。

下一 run 与前一 run 的文件收尾按会话协调。不能前一 run 尚在导出，后一 run 就用旧清单恢复，再接受前一 run 的迟到覆盖。需要用户干预的冲突不能无限占用实例：候选内容先持久化为受限草稿，当前文件保持不变，释放计算后再解决。

持久化失败可以在明确的恢复预算内保留实例并重试；到硬性资源期限后，必须标记未保存范围并执行回收。禁止无限保留实例，也禁止把这种被迫回收记录为“保存成功”。节点已丢失时只能恢复此前提交的状态。

### 新 run 恢复

1. 获取会话执行权并原子分配新的 workspace generation，确认前次写入已收口；重新验证当前权限。
2. 固定本次读取的持久文件映射和环境版本；优先重绑可复用的 retained guest，不存在或剩余寿命不足时创建新 guest，不从历史模型输出猜测文件内容。
3. 在尚未开放执行的目录中按 Storage-authoritative 清单对账：摘要相同的路径复用现有字节，变化路径覆盖，Storage 已删除的路径从 guest 删除；同时验证摘要和配额，拒绝路径穿越、逃逸链接及特殊设备文件。
4. 恢复期间拒绝与工作区变更冲突的保存请求。确认当前 generation 可写后才开放操作。
5. 加载会话记录并提供恢复结果；无论 warm/cold，新的 generation 都不继承旧进程 ID、工作终端、完整输出、source staging 或未确定命令的执行权。

已保存内容缺失不能降级为空文件或让模型自行重建。恢复失败保持持久引用不变，删除部分实例并报告具体失败。

## 同一文件、稳定目录与持久化

### 文件模型

云端使用稳定根目录 `/workspace`，例如 `/workspace/demo.js`。文件树、编辑器和 Agent 指向同一逻辑文件；下一次恢复仍使用相同路径。已保存文件以会话内文件身份和精确 Storage 引用定位，路径到文件身份的映射由 Runtime 管理。

Runtime 拥有权威 `workspace_path`、文件存活/删除状态和并发代际；`filename` 只能作为展示信息，不能再用来推导恢复路径。同一 Session 内的存活文件强制路径唯一，不使用 tenant、IAM workspace 或 product conversation 作为执行键；路径使用规范的 `/workspace` 根下绝对路径、按大小写区分，禁止 `..`、根外路径和非法路径分量。恢复、编辑、重命名、交付入口只使用这份映射。删除写入 tombstone 与新代际；迟到保存不得复活旧文件。同路径重新创建使用新文件身份，不能复用旧操作的写入权。

取消“只读 saved source → 手工 checkout → 临时副本 → 另一次发布”作为可编辑文件的必经流程。来自 Knowledge 等其他 owner 的原始附件仍保持原有权威与权限；只有明确导入为可编辑工作文件后才在工作区修改，不隐式回写源资源。

内部 revision、hash、generation 和恢复清单用于内容验证、并发控制和恢复，不暴露成文件版本产品。无需建立通用 `WorkspaceCommit`、Git 分支或自动合并系统。重命名和删除必须作为文件树变更记录；不能用同名或 inode 猜测覆盖其他文件。shell 中无法可靠识别的重命名可表达为删除与新增，不承诺隐式保持原文件身份。

### 哪些内容跨 run 保留

| 内容 | 持久化责任 |
| --- | --- |
| `/workspace` 中的业务文件、脚本、草稿、输出及必要目录元数据 | 自动持久化，包括尚未展示为成果的文件；删除也进入恢复记录 |
| 已交付成果 | 引用同一逻辑文件及已提交字节，不复制成独立且失联的内容 |
| 基础工具链、系统依赖 | 运营管理的固定镜像或预置环境版本 |
| 工作区内安装的项目依赖 | 作为工作区文件持久化并计入配额，或使用明确可重建的环境配置；不能默默丢弃 |
| 显式临时目录、可重建缓存 | 不承诺恢复；路径和用途必须可见，不能按扩展名猜测业务文件是缓存 |
| 凭据、控制 socket、PID、活动连接和进程内存 | 不进入业务文件快照；授权和连接在新实例重新建立 |

持久化覆盖真实文件系统变化，包含 Bash、Python、Node 和其他 CLI 写入。watcher 只是定位变化的优化，不是完整性依据。通过受管理写进程的静止边界、稳定快照或等价机制捕获文件；不能逐个读取仍在变化的文件后宣称获得一致状态。

在文件操作或有文件影响的执行批次收口时保存变更，并在 run 结束时核对剩余差异。上传原始字节采用流式传输，不放进模型上下文。未变化内容复用 Storage 引用，不在每次 run 打包和上传完整系统盘。

### 保存与交付

“写入沙箱”“上传完成”“业务保存成功”是不同状态。只有持久引用提交后才向用户或模型确认文件已保存。成果展示可以稍后发生，不影响草稿的持久性。

保存协议复用 [文件生命周期](files-and-assets.md) 的 owner/claim 原则：

1. 为操作建立幂等身份，验证 scope、文件基线与执行代际。
2. 将确定内容上传为候选对象，验证摘要、大小和类型，并保护候选内容免于提前回收。
3. Runtime 在本地事务中校验并发基线，更新当前文件引用、路径或删除状态、恢复元数据、操作结果和事件/Claim intent。
4. 将正式引用投递到 Storage；确定正式保护生效后再释放候选保留。未决操作不得因租约到期被静默当作可删除垃圾。

Storage 不决定业务文件的“当前内容”。跨服务不假设数据库与对象写入原子提交；上传后失败由同一操作恢复，冲突不覆盖现有引用。恢复清单引用不可变内容，旧执行者只能留下候选，不能推进当前文件指针。

### Greenfield schema

Runtime server 数据库按 [Session Runtime 的绿地模型](session-runtime.md#runtime-server-数据库采用绿地建模) 维护稳定 workspace path、Session 单调 `workspace_generation`、tombstone、Asset/revision 引用与 execution fencing。初始基线建立 `session_turn_sandbox_executions` 的 attempt/generation、finalization summary 和 terminal outcome，`session_workspace_effects` 的 immutable create/update/delete，以及 `session_artifact_occurrences` 对文件和不可变 Storage revision/hash/path 的精确关联。路径从创建时即经过安全分量、长度和唯一性校验；同名文件不能静默覆盖。

[访客进程](../../apps/backend/services/runtime/sandbox-assets/runtime/runner.py)只对同一执行作用域中已受只读工作区约束的浏览器，允许并行读取和独占新建文件，供截图发布使用。覆盖、删除、其他进程与跨作用域访问仍须按原有规则等待。根工作区[冻结写回](../../apps/backend/services/runtime/src/infrastructure/host/workspace/cloud-workspace.ts)遇到子任务已发布的文件时，核对唯一归属、路径、大小与内容摘要。相符时复用该 Storage 版本，为根文件建立独立引用。

## 用户编辑与 Agent 感知

### 云端编辑

没有活动实例时，用户可以通过 Runtime 直接保存到 Storage 并更新会话文件引用。[工作区编辑](../../apps/backend/services/runtime/src/infrastructure/host/workspace/cloud-workspace-edit.ts)在恢复中或归属不确定时返回 `workspace_busy`，客户端确认当前版本后重试。

实例存在时，用户和 Agent 的文件操作通过同一个会话协调入口到达同一工作目录。用户编辑保存携带读取时的基线；冲突保留草稿，不替换令牌重试旧内容，也不自动另存为。

针对共享可写文件系统建立操作边界：用户保存不能在未知 shell 正写文件时强行覆盖。对无法证明只读的命令按可写操作管理；所有仍可写工作区的后台进程也纳入边界。在安全边界处理保存；等待期间界面表示“保存中”，不能提前表示“已保存”。互不涉及该工作区的工具仍可按 SDK 原语并发，不引入全局 Agent 调度锁。

对已准入的用户保存，在稳定边界验证磁盘与已读基线、持久化候选、更新工作文件及业务引用；只有活跃文件与已提交引用一致才释放边界并通知成功。中间失败冻结后续相关操作，按操作记录确定已提交结果或恢复原内容；不能让磁盘和业务引用分叉后继续执行。

用户在保存过程中继续输入时，成功响应只确认已提交的那份内容，后续输入仍是未保存草稿。预览和下载固定到一次已提交内容，不读会变化的 latest 流。

### 两端的感知保证

本地通过文件观察和重新读取发现实际磁盘变更；云端通过已提交的有序变更记录、通知和重新查询发现变更。通知可以重复或丢失，版本/内容对账才是兜底。

在下一次可控模型步骤向 Agent 提供变更路径、来源以及需要重读的事实，并保证文件工具读取新内容。历史工具结果不改写；压缩和 provider continuation 不得丢掉待投递的变更。AI SDK 的 step-boundary steering/`prepareStep` 可承担上下文接入，具体行为须用安装版本验证。

模型推理中的上下文不能瞬间更新。写入前重新校验基线；用户改变输入文件时，Agent 的派生结果也可能失效，不能仅检查输出文件是否同名冲突。对无法获得可靠读取依赖的 shell 操作采用工作区变化校验，要求重新检查后才能宣告结果适用于当前输入。

系统保证变更被提供给模型并阻止已识别的过期覆盖，不承诺模型一定理解正确，也不承诺撤回已经发生的外部副作用。

## 故障、取消与恢复

| 情况                                | 必须行为                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------ |
| 创建成功但响应丢失，或创建期间 Stop | 通过操作身份和资源标签确定结果；观察迟到创建并回收，不能留下无主实例     |
| 内容恢复失败、缺文件或摘要错误      | 不开放执行，不静默启动空目录；回收部分实例并报告失败                     |
| 用户编辑与恢复/收尾竞争             | 按会话操作顺序处理；warm/cold workspace 都必须包含已经确认保存的编辑     |
| 上传失败或超配额                    | 不推进对应文件引用；报告未保存内容，不默默排除大文件或截断               |
| 引用已提交但响应丢失                | 同幂等键返回真实结果，不重复创建文件或重复追加内容                       |
| 用户显式 Stop                       | 停止进程写入，保存可稳定捕获的修改；取消不等于文件回滚                   |
| Runtime server 或控制器崩溃         | 恢复流程依据 attempt、租约和工作区执行记录对账，确认持久化与资源清理结果 |
| 节点或实例直接丢失                  | 标记执行中断，保留最后已提交文件；未确认写入可能丢失                     |
| 命令结果未知                        | 不自动重放 shell 或外部副作用；记录未知结果并由新执行明确处理            |
| 删除会话后旧执行者返回              | tombstone/代际校验拒绝重新发布；仅清理旧实例及其候选                     |
| 本地应用重启或用户移动目录          | 核对真实目录和授权；不使用旧快照自动覆盖，不转为云端执行                 |

恢复语义是“恢复对话记录和已保存文件后开始新的执行”，不是恢复旧程序指令位置。SSE 重新订阅、会话加载、文件恢复与命令续跑必须分别报告。

## 云端成本与回收

正常 run 完成后允许短时保温，减少连续 turn 的恢复字节和启动开销；保温只是 Session 私有 guest 的有界优化，不跨 Session 复用脏工作目录。默认 compute TTL、warm retention 和 finalization grace 分别为 1800、1800、300 秒，物理 guest 硬期限覆盖三段且不会在重绑时延长；容量紧张时只驱逐已经 retained 的 guest，仍在 finalizing 的 guest 不可被抢占。Storage 冷恢复始终可用，具体数值仍可由容量测试调整。

计算管理必须具备单实例 CPU/内存/磁盘/PID/输出上限、命令 deadline、run 执行租约、独立硬性期限、租户并发与总容量控制，以及可重试删除的回收器。数值由容量测试和产品预算确定，本 ADR 不引用未经验证的供应商默认值。容量不足应明确排队或拒绝，不能静默挤掉仍在执行的任务。

工作区使用有配额的临时磁盘；不把较大的业务目录默认放在内存型 tmpfs。tmpfs 可用于明确有界的临时或控制数据。具体落盘形式由基础设施实现，guest 不获得宿主业务目录、Docker socket 或 Storage 全局凭据。

分别计量模板缓存、会话文件、恢复元数据和成果引用。旧快照只在无保留引用且超过策略窗口时回收；活动读取、候选上传和当前成果不能被误删。内部不可变 revision 不意味着无限保留所有历史。

至少观察：活跃实例数、实例驻留时间与实际执行时间、创建/恢复 P95、恢复字节量、每会话新增持久字节、存储失败、回收积压和过期实例数。Pod 释放只代表容量释放；在弹性部署中还需验证节点整合与缩容，固定主机下不能把空闲容量直接等同于云账单下降。

本地模式不进入云端 sandbox 配额和 Storage 生命周期，不为统一计费而强制上传本地文件。

## 公开实践与证据边界

- [Desktop 启动规则](../../packages/runtime-local/src/sandboxing/seatbelt.ts)和 [Linux 挂载规则](../../apps/backend/services/runtime/sandbox-assets/runtime/bwrap.mts)同时限制文件与网络。隔离失败时禁止自动放宽权限。项目配置不得降低受管策略和用户设定的安全要求。
- 会话和文件系统分别恢复。命令也可修改工作区，只记录编辑工具的调用无法恢复完整文件状态。
- [Electron sandbox](https://www.electronjs.org/docs/latest/tutorial/sandbox)说明 renderer 的权限边界。本地工具执行另受 worker 的操作系统策略约束。
- [AI SDK loop control](https://ai-sdk.dev/docs/agents/loop-control)提供步骤边界与 steering 机制；文件提交、外部变更校验和资源租约仍是应用责任。

工作区恢复必须校验写入者和代际，提交候选快照并在隔离目录校验恢复结果。实际部署中的存储和故障验收见 [Runtime sandbox role](../微服务/sandbox.md)。

## 备选方案与取舍

| 方案 | 取舍 |
| --- | --- |
| 每会话长期保留实例 | 连续执行快，但空闲资源随会话累积；不采用 |
| 无界或用户不活跃驱动的跨轮保温 | 资源随历史会话增长且难以形成确定清理；采用有硬期限、容量驱逐和 Storage fallback 的短时 retained guest |
| 每条命令后销毁 | 反复恢复、破坏同一 run 的文件与进程连续性；不采用 |
| 仅保存模型明确发布的成果 | 无法接续草稿与中间工作；不作为工作区恢复机制 |
| 保存完整系统盘和进程内存 | 成本和恢复耦合过大；采用业务文件及明确环境配置 |
| 所有文件必须有用户可见版本/分支 | 超出“同一文件持续编辑”的产品语义；仅保留内部一致性元数据 |
| 本地文件统一上传再编辑 | 违背本地资源闭环与无同步边界；不采用 |
| 将 AI Gateway provider credential 下发桌面 | 外部凭据只留在 AI Gateway。设备使用用户身份，内部 grant 只供受信工作负载 |
| 由 Runtime 运行本地会话的 Agent 循环 | 云端成为会话与工具调度 owner；采用本地循环及本地历史 |
| 把本地 journal 放在 Electron `userData` | 开发版、正式版和独立 CLI 因应用名产生孤岛；采用稳定 runtime home，并保留身份分区 |
| 要求本地用户自行配置 API key | 引入另一套配置与付费模型；本决策沿用集中 provider 管理，不引入 BYOK |
| 用 Node 路径检查覆盖所有本地 OS | 无法约束任意命令和子进程；按平台实现并验收 OS 强制机制 |

代价是 retained guest 占用短时容量，节点丢失仍可能损失未提交写入；收益是连续 turn 可复用已校验字节，同时计算资源仍受硬期限与容量驱逐约束，已保存文件独立于实例，用户编辑的文件身份和路径稳定。warm hit rate、恢复吞吐与大目录成本必须在上线前测量。

## 当前差距、实施边界与验收

云端 [Cloud Kernel host](../../apps/backend/services/runtime/src/infrastructure/host/runs/cloud-kernel-host.ts) 通过 [RunSandbox adapter](../../apps/backend/services/runtime/src/infrastructure/host/adapters/cloud-sandbox.ts) 使用 [Runtime Sandbox Engine](../../apps/backend/services/runtime/src/sandbox/engine.ts)。shared [`driveKernel`](../../packages/runtime-core/src/execution/core/kernel-host.ts) 独占 ModelRun、Call、Interaction 与 next-action 语义；Cloud 只执行已 claim 的 effect。controller 按 Session 命名物理 guest，按 attempt/generation 管理执行权、期限、finalization 和回收。

云端代码使用稳定路径恢复、warm inventory/Storage 对账、静止文件清单、新增/修改/删除自动提交、内容与路径 generation fencing，以及成员退出、工作区分离、最终写回和崩溃后的对账回收。`upload_artifacts` 在恢复工作区基准后批量发布当轮交付物，包含再次请求的既有文件。生成工具已在当轮发布的媒体可直接引用。工作区持久化独立于显式发布。每次发布的 occurrence 绑定文件和精确版本，供子任务预览校验。相同内容沿用原 revision 和 ETag。

活跃 run 的在线编辑中，Sandbox guest 先阻止新命令并短暂等待已准入命令结束，再授予带操作 token 的工作区写屏障；Runtime 在屏障内核对磁盘摘要与编辑器 etag，将新字节原子替换到同一路径，再提交 Storage revision 和 Runtime 当前引用。业务提交失败时恢复原字节；无法恢复时保留屏障，使用同一幂等操作重试，不能开放分叉工作区。等待预算耗尽、恢复/收尾状态或其他编辑仍返回 `workspace_busy`，前端保留草稿后重试。每个受控模型 step 对账文件 etag；通知不是事实源。

本地 runc 真实 Docker 集成已覆盖 bubblewrap 启动、命令级 seccomp 加载、零 capabilities、文件视图、PTY、deadline、controller replacement 和逐命令出口；它不能替代 runsc/gVisor/K8s 的生产验证。云端仍待验证大目录恢复、Storage 故障、进程崩溃、TTL 丢失和节点缩容指标。当前 Docker 的 `/workspace` 使用 tmpfs，K8s 使用磁盘型 emptyDir；两者资源行为不能当作一致。

本机 App Server、分区 worker、Seatbelt、SQLite 和 UI 通过[平台出口](../../packages/runtime-local/src/auth.ts)获取模型、搜索和媒体能力。正式签名、真实供应商、外部 MCP 与支持的 macOS 矩阵需要分别验收。

当前源码可确认的执行策略边界如下；这些实现事实用于校准本文，不以本文存在本身证明完成：

- [permission compiler](../../packages/runtime-core/src/execution/policy/permissions.ts) 实现 `Managed | Disabled | External`、三个内部 profile、绝对路径与精确 `host + port + HTTP(S) protocol` 规范化、同路径 `deny > write > read` 和不削弱 deny-read 的 additional permissions；`:danger-full-access` 唯一编译为 `Disabled`。[authorization compiler](../../packages/runtime-core/src/execution/policy/authorization-mode.ts) 唯一编译三种产品 mode 的 review disposition 与基础 profile，`full-access` 同样只产生 `Disabled`；[exec policy](../../packages/runtime-core/src/exec-policy.ts) 将 shell 输入降为 canonical argv/segments，使用 token prefix rule 和保守危险命令 classifier，覆盖 compound/function 中的危险命令并对不完整分类 fail closed。普通 allow rule 不隐式 bypass，只有显式 `bypassSandbox` 且 profile 不含 deny-read 才能解除隔离。
- shared executor 按完整 Action identity 冻结 Call；`risk-based-approval` reviewer 返回结构化裁决，人工专属规则不进入 reviewer。typed sandbox violation 结算原 Call，后续显式升级由新 Call 审批，不向模型发放 `retryId`； `request_permissions` 只扩展当前 Turn/Session 的有效 grant。现有 [Session execution](../../packages/runtime-core/src/harness/session-machine/host-transitions.ts) 在 host 副作用前提交 Attempt 与 Effect claim；Host 不生成 Call/Interaction lifecycle facts。
- [Bash tool](../../packages/runtime-core/src/tools/execution/shell-tools.ts) 以一个 `bash` manifest 统一启动命令与 `session_id` 续接。[命令会话](../../packages/runtime-core/src/unified-exec/command-sessions.ts) 只保留有界模型窗口并接收窄 `retainOutput` host port；实际截断时才返回完整日志引用。Cloud supervisor 的启动线程持有该执行范围内所有命令的 Linux 父线程身份，首次请求返回后仍可轮询、写入 stdin 和读取真实退出码。绑定工作区的 Interaction 或任务等待期间同一 live owner 保持 supervisor、sandbox lease 与 process service；关闭执行范围时先终止并回收命令，再释放启动线程。Cloud trusted supervisor 从进程启动起把原始 stdout/stderr 串行写入独立 root-owned `/run/output` mount，受限 guest 只读，写失败终止命令且不发布引用；日志只属于当前 attempt，owner loss/rebind 时清理且不进入 workspace snapshot。Desktop process/output handle 只属于当前 Turn 的 live owner；截断后的日志字节写入 Session attachment root 下的 `.runtime-output`，Seatbelt 只读并在删除 Session 时递归清理，但 replacement attempt 和后续 Turn 都不恢复旧 handle。两个宿主从 [执行工具注册表](../../packages/runtime-core/src/tools/handlers/shell.ts) 注册同一套执行与文件工具。云端 finalizer 按数据库 checkout 中记录的文件身份、ETag 和路径代际写回；`session_workspace_effects` 固定每次 create/update/delete 的 base/result revision 与 generation。显式 publication 使用 `toolCallId + artifactIndex` 在同一文件事务中记录精确 Storage revision，不复制业务文件。新 generation 取得写权限后，旧 scope 的 process、file、snapshot、retain 和 destroy control 都会被 guest 原子拒绝；下载在 guest 内取得 scope-bound read lease，并持有到完整流结束或取消清理，因此 writer、retain 和 rebind 都不能跨越仍在读取的旧 generation。Storage 回执与冻结清单的大小或摘要不符时，Runtime 保留 finalizing ledger 和待完成的写回责任；控制器明确返回 `sandbox_not_found` 后才能按实例已消失结案。
- Cloud [Session journal](../../apps/backend/services/runtime/src/infrastructure/persistence/session-journal.ts) 与 Desktop [journal](../../packages/runtime-local/src/runtime/journal.ts) 都在进入 host code 前原子 claim Effect，并从同一 semantic commit journal 重放 completed 结果；完整 canonical input digest/tool identity 改变会拒绝，redacted input 只供观察，结果未知的 claimed Effect 必须 reconciliation，不能再次执行。shared [recovery classifier](../../packages/runtime-core/src/harness/interrupted-attempt.ts) 只从 Session projection 输出恢复 action；两端按 action 原子 claim 新 physical attempt 并重新进入同一 Kernel，Cloud 额外先清理旧 Sandbox 并校验 generation。
- [Desktop sandbox](../../packages/runtime-local/src/sandbox.ts) 对 managed attempt 编译 Seatbelt 并只允许随机 localhost proxy port，对 disabled attempt 选择 native supervisor 且不加载 `libsandbox`；[Desktop network proxy](../../packages/runtime-local/src/runtime/network-proxy.ts) 只对 managed HTTP/CONNECT 请求实施 endpoint policy。[Cloud sandbox contract](../../apps/backend/services/runtime/src/sandbox/contracts.ts) 强制携带 argv、attempt、process identity 和已选 launch。Linux 隔离 launch 指明根挂载、路径例外与网络路由，原生 launch 只携带 `none` 判别值。Linux [runner](../../apps/backend/services/runtime/sandbox-assets/runtime/runner.py) 对 managed attempt 从只读根构造 bubblewrap 文件视图并启动逐命令 broker；对 disabled attempt 直接 native launch 于既有 guest namespace，不启动 bubblewrap/broker。Docker/gVisor/Pod 仍是 guest 外层边界。Managed broker 校验 endpoint 后签发短期 HMAC capability，[gateway ACL helper](../../apps/backend/services/runtime/sandbox-assets/proxy/endpoint_auth.py) 再核对 protocol、host、port 与 expiry；拒绝立即记录带 environment 的 typed violation并终止原进程。不存在的 deny path 若位于可写父目录下会在启动前 fail closed。Docker 的 `seccomp=unconfined + systempaths=unconfined` 与 Kubernetes 的 `seccompProfile: Unconfined + procMount: Unmasked` 只服务于不含 `SYS_ADMIN` 的 trusted runner 启动 user/mount/PID namespace 和 fresh procfs；managed bubblewrap 随后清空 capabilities，guest helper 在执行目标 argv 前设置 `PR_SET_NO_NEW_PRIVS` 并加载命令级 libseccomp。任一 required enforcement 步骤失败都返回 `sandbox-unavailable`，不执行命令。

云端授权设置随 Runtime 版本迁移建立；Desktop 按[共享持久化契约](../../schemas/runtime/persistence-core.json)安装本地 journal。打开已有库时检查应用标识和版本，不兼容的库会报错并保留文件。

当前残余边界不是兼容工作：

- `risk-based-approval` 以固定 review kind 驱动自动 reviewer，不提供逐类产品开关。一次批准不自动持久化为规则；Turn/Session grant 由可审计的权限 Call 产生，人工批准可追溯到对应 Interaction。
- Managed 网络权限只支持 endpoint-scoped/public HTTP(S)：Desktop 由 Seatbelt + command proxy 实施，Docker/Kubernetes 由逐命令 broker、HMAC capability 与独立 egress gateway 共同实施。尚未支持 managed transparent TCP、SOCKS 和 credential broker；这是明确的协议边界，不通过 controller 内状态或仅注入 `HTTP_PROXY` 补齐。Disabled Desktop 直接使用当前用户可达的本机网络与 Unix socket；Disabled Cloud 直接使用其 guest 可达网络，但仍受部署外层边界限制。
- ExecPolicy 已有 canonical token rule 与 executable 约束类型，但生产尚无受治理的 layered rule source、原子 amendment owner 或可供 UI 审计的规则存储；当前生产默认依赖 conservative classifier 和 profile enforcement。这是下一阶段配置治理边界，不通过模型输入补齐。
- 两端 replay-safe orphan 都使用 immutable boundary 和新 attempt 自动恢复；Cloud 额外执行 generation validation，可以重绑同一 Session guest，但绝不重用旧 generation 的 PID、stream、输出、source staging 或未确认命令。unknown effect 仍需 owner-specific reconciliation。
- “完整输出 + 有界模型窗口”已通过 shared host port 落地；Cloud 引用只在当前 attempt rebind/finalize 前有效，Desktop 的 process/output service 同样在 Turn 结束时关闭，不允许 terminal handle 跨 Turn 续接。Desktop 截断日志仍物理保存在 Session attachment root；其 Session 级配额、GC/可观测性是残余边界，不能把这些字节误述为持久 artifact 或会话 journal。
- Python runner 测试不能替代真实容器边界；本地 runc Docker 集成也不能替代 runsc/gVisor、Kubernetes 故障场景或正式签名 macOS 包验收。在对应环境通过前，这些能力只能按代码边界说明，不能宣称完成生产验证。

[产品矩阵](client-resource-boundaries.md)界定两条路径。云端 Runtime 持有云端会话与沙箱，本地 App Server 持有本机工作区与 journal。两端分别调用 [Tools](durable-execution.md)、Admin、AI Gateway 和 Storage 的授权能力。Chat 只处理云端产品投影。新增流字段遵守 [UIMessage 契约](../../schemas/streaming/chat-uimessage-stream.md)。

Cloud 的工作区、沙箱终态与产物发布记录由 Runtime 持久化，Desktop 的本地存储边界见 [Session Runtime](session-runtime.md#runtime-server-数据库采用绿地建模)。

| 验收场景 | 应观察到的结果 |
| --- | --- |
| 核心模型与重连/续接 | Thread、Turn、Item、工作区和实例身份独立；连接重建不重复创建 Turn 或重放副作用 |
| 活动会话切换授权模式 | 持久化新模式时一并[撤回失效的待执行审批](tool-execution-and-interactions.md#call-与冻结计划)。下一次模型采样捕获新模式，已签发的调用不得扩大权限，正在执行的调用保持原权限 |
| 本地创建、编辑、预览文件 | 原目录字节改变；无 Storage 上传及云端实例创建 |
| 本地模型调用与会话恢复 | Agent 循环和历史只由本地拥有；平台不创建云端会话，不保存输入/输出正文，桌面与工具均拿不到 provider secret |
| 推理越权、任意 URL/模型、参数或额度绕过 | 服务端拒绝；不发起越权上游调用、不执行 tool call；取消与未知结果可收口、对账，无透明重放 |
| 推理故障、日志与可观测性 | 凭据、上下文、工具结果不进入日志/trace/回放；usage 可结算，断流不伪装成完整模型结果 |
| 本地外部编辑后继续 Agent | 重新观察实际内容；恢复不覆盖外部修改 |
| 本地 managed 越界访问及进程取消 | managed 权限有效；取消清理受管理子孙且保留用户文件 |
| macOS shell 与内置文件工具 enforcement | managed 两者均受 Seatbelt 约束且批准不解除隔离；disabled 两者均不继承 Seatbelt，可访问当前用户文件、Unix socket、本机端口、Keychain 与网络；两种分支都保留进程回收 |
| 不支持 OS、无效 profile 或隔离启动失败 | 任何工具执行前拒绝，无自动降级或模式转换 |
| policy 编译与来源冲突 | 路径按具体度和 `deny > write > read` 收敛；managed/user floor 不被仓库配置放宽，未知或无法实施的 profile 在启动前拒绝 |
| shell wrapper、pipeline、chain 与 PATH shadowing | 先得到 canonical argv/segments 和 executable identity，再按 token rules 取最严格决策；不能通过改写空白、引号或同名二进制绕过 |
| `ask-for-approval`、`risk-based-approval` 与 `full-access` | 三种 mode 的 review、reviewer、human-only 与显式 forbidden 行为分别可测试；批准只覆盖冻结的工具输入和 authority，不改变基础 profile |
| `request_permissions` 批准、恢复与新 Turn | 按请求的 Turn 或 Session scope 恢复精确 grant；protected deny 不被削弱 |
| 命令普通失败、typed denial 与第二次失败 | 普通非零退出不升级；已返回的 filesystem/network denial 终止该 Call；Desktop 网络现场审批允许原连接继续；deny-read 在重试中仍有效，无业务层 stderr 猜测或循环重放 |
| Docker/Kubernetes guest 直连、gateway 绕过、私网/metadata/Unix socket 与凭据访问 | managed command 只能到达获批 endpoint，public command 仍受部署 hard boundary；gateway 拒绝无效/过期/篡改 HMAC capability；Docker 通过只读 Unix socket，Kubernetes 通过 default-deny NetworkPolicy/Cilium；guest 不取得共享 secret 或宿主凭据，真实 runsc/Kubernetes 边界按上述残余范围验收 |
| process start/stdin 重试、慢消费者、late network deny 与 Turn dispose | request ID 幂等、offset/truncation 有界；late deny 归因原 tool call 并终止完整进程树；未知结果不在新实例重放 |
| 本地与云端执行相同命令 | authorization/review/attempt 状态语义相同，差异只在 OS adapter、外层租户隔离、workspace 持久化和产品 UI |
| 云端文件名和持久化路径 | [文件名](../../apps/backend/services/runtime/src/application/workspace-paths.ts)使用 NFC。持久化路径必须已经规范化且位于 `/workspace/` 下，每个分量最长 255 个 UTF-8 字节。拒绝空分量、控制字符、反斜线、`.` 和 `..` |
| 删除、同路径新建与旧保存迟到 | tombstone 和代际生效；旧文件不能复活或覆盖同路径的新文件 |
| 云端纯对话、下载或无实例编辑 | 不创建执行实例 |
| 云端连续命令与 run 终态 | 同 run 复用；完成持久化和 retain 后 attempt 确定终态，guest 仅在有界窗口可复用 |
| 草稿、目录、二进制、删除后开始新 run | warm/cold 都以相同路径得到已提交内容及删除结果；warm 不恢复 attempt-local 状态 |
| 用户编辑与 Agent 命令、实例恢复竞争 | 已保存内容不丢失；等待/冲突明确，Agent 重新读取 |
| 保存通知漏发、重复或 continuation 裁剪 | 对账可恢复；待感知变更不被静默丢弃 |
| 上传成功后数据库失败、响应丢失 | 操作可幂等恢复，未提交内容不冒充成功 |
| Stop、Chat 崩溃、节点丢失、Storage 不可用 | 保存结果如实记录，资源在有界期限内回收，无自动副作用重放 |
| 旧 worker 迟到、删除会话、并发新 run | 旧写入和错误实例删除被拒绝 |
| 配额、缓存和垃圾回收 | 不截断文件，不删有效引用，不保留无界实例或历史对象 |

云端 [SandboxLease](../../apps/backend/services/runtime/src/infrastructure/host/adapters/sandbox-lease.ts) 在首次使用时先登记 attempt 所有权并分配 workspace generation，再重绑或创建 guest、对账 workspace。关闭期间等待创建结果，撤销进程句柄，冻结并发布 workspace，成功后 `retain_scope`；只有初始化失败才走 fenced destroy。登记失败不会删除可能已属于新 generation 的 Session guest；可恢复的保存或 retain 失败由 finalizing journal 留给 reconciler。共享 [ProcessManager](../../packages/runtime-core/src/unified-exec/process-manager.ts) 先移除全部进程 ID，再逐个调用终止回调，确保回调重入与个别终止失败都不能留下可寻址的旧句柄。

工作区有其他成员时，[执行记录](../../apps/backend/services/runtime/src/infrastructure/host/runs/sandbox-executions.ts) 先分离退出的执行者。宿主正常退出和失租接管使用相同的成员判定。子任务仍在运行时保留根 guest，延迟首次访问也使用原文件树。`sandbox-assets/integration/delegation.ts` 验证父 Turn 挂起、取消、失败和失租下的共享写入与唯一最终快照。

现有测试入口包括 [cloud sandbox tests](../../apps/backend/services/runtime/src/infrastructure/host/adapters/cloud-sandbox.test.ts)、[Engine tests](../../apps/backend/services/runtime/src/sandbox/engine.test.ts)、[runtime tests](../../apps/backend/services/runtime/src/sandbox/runtime.test.ts) 和 [Docker integration](../../apps/backend/services/runtime/sandbox-assets/integration/docker.ts)。新增行为需增加能复现失败的测试，不能把已有 suite 当作目标能力已验证。

实施时运行受影响的 Chat、Sandbox、Storage、Admin/Gateway 边界测试与构建，契约变化运行 `just sync` 并验证消费者；执行层需通过 `just test-sandbox-integration` 和目标生产隔离环境故障验证。本地路径在阻断云端业务服务时验证鉴权、参数约束、配额、取消、重试与无正文落盘；绿地 migration 验证 fresh apply、幂等 schema check 和约束，不为旧 execution/scope 数据建立升级用例。本地须在发布支持矩阵内的真实 macOS 签名包验证隔离、外部编辑和进程树清理，其他系统验证明确拒绝。单元测试不能替代这些检查。仅编写本 ADR 时运行链接、命令、内容一致性检查与 `just check-repo`，不据此声称运行时行为通过。
