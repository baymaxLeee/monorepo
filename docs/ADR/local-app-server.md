# 本地 App Server 的所有权与生命周期

**已采纳。** [客户端资源边界](client-resource-boundaries.md)定义产品入口。[多客户端交互](local-session-clients.md)定义同一会话的操作语义。本文决定谁打开数据库、谁可以执行以及进程退出时怎样收尾。

## 决策和取舍

每个 macOS 用户、每个实际运行目录按需启动一个 App Server。每个经验证的身份分区有一个独立 Node worker。它负责该分区中的所有 Session，不按项目路径或客户端数量创建 worker。不同 Session 可以并发，每个 Session 的写入接纳和物理执行权由同一个运行时裁决。

| 方案 | CLI 单独运行 | 运行中加入 | 主要代价 |
| --- | --- | --- | --- |
| 每端内嵌执行器，直接共享 SQLite | 可以 | 只能看到已提交记录 | 两个恢复器可能同时接管命令，等待审批的内存句柄无法共享 |
| Electron 主进程提供服务 | 需要启动 Electron | 可以 | 桌面应用退出会切断 CLI 的工作 |
| 两端连接独立的本地服务 | 可以 | 可以 | 需要发现、身份核验、独占锁和断线处理 |
| 登录系统时常驻 | 可以 | 可以 | 还要处理无客户端时的凭据保存、升级、安装和卸载 |

采用第三种。SQLite 可以串行化提交，无法证明外部进程是否仍在写入。每次连接都能读取同一份事实，但只有持锁宿主可以启动恢复。服务没有客户端时不保留后台执行权限。

## 源码和进程布局

```mermaid
flowchart TB
    UI[Platform / Chat] -->|受限 preload| Main[apps/desktop]
    Main --> Client[runtime-local/client]
    CLI[apps/cli] --> Client
    CLI -->|用户选择后台运行| Background[后台 CLI 客户端]
    Background --> Client
    Client -->|Unix 域套接字| Server[本机 App Server]
    Server --> Registry[分区注册表]
    Registry -->|身份分区 A| HostA[分区宿主 A]
    Registry -->|身份分区 B| HostB[分区宿主 B]
    HostA -->|私有 IPC| A[本机 worker A]
    HostB -->|私有 IPC| B[本机 worker B]
    Server -->|IAM 与已授权平台请求| P[Gateway]
    A --> DB[(A 的 local.sqlite)]
    B --> DB2[(B 的 local.sqlite)]
    A --> Model[模型和工具端口]
    Model --> Server
    A --> OS[原生 supervisor / 文件 helper]
    A --> Browser[浏览器扩展]
    Browser -->|已开启远程调试并允许连接| Existing[本人 Chrome 中的目标标签]
    Browser -->|无端点或明确要求隔离| Window[临时 Chrome 窗口]
    Cloud --> Browser
    Browser -->|云端沙箱| Chromium[无头 Chromium]
    A --> Native[桌面扩展]
    Native -->|本机授权| Mac[真实 Mac 应用]
    Native -. 缺少所需权限 .-> Server
    Server -. 当前会话订阅 .-> Client
    Client -. 原生授权提示 .-> Main
    A -. 调用 .-> Core[packages/runtime-core]
    B -. 调用 .-> Core
    Cloud[云端 Runtime] -. 调用 .-> Core
```

| 入口 | 负责的事 | 禁止跨过的边界 |
| --- | --- | --- |
| [桌面主进程](../../apps/desktop/electron/main.ts)、[preload](../../apps/desktop/electron/preload.ts) | 校验页面来源，管理窗口、原生登录、目录选择和确认、预览句柄 | 页面拿不到通用 RPC、文件句柄、执行器或平台密钥 |
| [终端](../../apps/cli/src/main.ts) | 参数、登录、目录确认、会话选择、输出、交互和退出码 | 无需 Electron、读取浏览器 Cookie、用户自行安装的 Node 或另一个产品的源码 |
| [客户端库](../../packages/runtime-local/src/client.ts) | 发现、冷启动、握手、请求关联、事件与断开 | 不直接打开 SQLite，不在连接失败时内嵌内核执行 |
| [连接](../../packages/runtime-local/src/server.ts) | 握手、更新凭据、目录授权、登记本端订阅、请求分发和断开 | 客户端不能指定数据库路径、切换到未授权分区或直接控制 worker |
| [分区注册表](../../packages/runtime-local/src/partition-registry.ts) | 按已验证身份共享宿主和打开结果，选择可用凭据，按订阅分发事件，统一处理成员退出和最后一次关闭 | 同一分区的重连必须等前一代关闭，等待期间断开的连接不能启动新 worker |
| [分区宿主](../../packages/runtime-local/src/host-runtime.ts) | 拥有进程、在途命令、意外退出和替换，按请求 ID 和命令名关联成功结果 | 旧进程响应不能完成新进程的命令，恢复仅重新打开分区 |
| [平台请求](../../packages/runtime-local/src/host/platform-bridge.ts) | 固定配置和搜索出口，统一登记请求和取消。[模型流](../../packages/runtime-local/src/host/model-transport.ts)按需读取，[媒体传输](../../packages/runtime-local/src/host/media-transport.ts)校验并上传文件，确认远端取消 | 凭据获取和异步传输都在单个请求内处理失败，不能让异常逃出进程消息回调 |
| [worker](../../packages/runtime-local/src/runtime-worker.ts)、[会话管理器](../../packages/runtime-local/src/runtime/session-manager.ts) | worker 打开和释放目录锁，会话管理器串行接纳同一会话的请求，管理物理执行、恢复、停止与会话树清理 | 仅通过[内核公共入口](../../packages/runtime-core/src/index.ts)取得 Turn 执行权 |
| [执行适配](../../packages/runtime-local/src/runtime/local-kernel-host.ts) | 为每次执行提供模型、上下文、工具和文件环境 | 不维护另一套 Turn、审批或调度规则 |

[私有 IPC](../../packages/runtime-local/src/worker-protocol.ts)只在同包的宿主与 worker 间使用。`open` 和 `close` 只控制进程内资源。[会话命令表](../../packages/runtime-local/src/session-commands.ts)从同一处推导参数和返回类型，套接字入口和 worker 分别校验参数。未知命令、参数不合法、方法与响应不一致都只拒绝对应命令。平台返回的 JSON 在 worker 按能力校验。

两端使用[同一构建入口](../../packages/runtime-local/scripts/build.mjs)产出私有 Node、服务、worker、文件 helper、原生监督程序、agent-browser、agent-desktop 及其 macOS helper 和随包扩展授权声明。可以分别发行，两份安装包共用同一套发现规则。客户端版本与[协议版本](../../schemas/desktop/app-server.ts)独立。变更方法或数据结构导致旧端无法正常调用时，必须提升协议版本。

## 冷启动和排他

1. [解析运行目录](../../packages/runtime-local/src/runtime-home.ts)，默认 `~/.comer`，允许用绝对路径 `COMER_HOME` 覆盖。使用实际目录，排除文件系统根目录、其他用户拥有或可写的目录。Electron 启动前将用户配置和浏览器会话数据放在根目录的 `desktop/` 下。无论哪一端先启动，宿主都保护整个运行目录，无需从客户端接收额外的配置路径。
2. [端点解析器](../../packages/runtime-local/src/socket.ts)以目录的设备号和 inode 生成短摘要，在当前用户专属的 `/private/tmp/comer-<uid>-<摘要>/` 下提供 Unix 域套接字，目录权限为 `0700`。路径别名定位同一实例。客户端只在端点不存在或拒绝连接时拉起候选进程，握手失败、权限错误、版本不符都不能触发接管。
3. 候选进程先取得运行目录上的 Darwin 独占锁。失败者退出成功路径，不清理端点，不打开数据库。胜者核验并清理失效套接字。[宿主](../../packages/runtime-local/src/server.ts)在端点私有目录下重建 `runtime/`，用硬链接保留运行中的 Node 可执行文件，避免每次启动都复制并首次执行一个大文件。跨卷或文件系统不允许链接时复制。监督程序、浏览器和 Mac 控制程序及其辅助程序、两个独立打包的 worker 均从宿主安装包复制，全部就绪才监听。更新通过原子替换安装文件完成，不原地改写可执行文件。移除或替换安装目录后，存活的宿主仍能恢复或新建 worker。启动失败和最后一条连接退出时清理运行副本并释放锁。受管文件助手只额外获得自身脚本的读取权限，命令仍不能读写控制目录。
4. 握手先核对协议版本，再向 IAM 核验身份。版本不符只拒绝新连接，已有连接继续工作。待所有本地连接关闭后，下一端按需启动自己携带的宿主。握手成功后按身份复用分区。worker 在打开 SQLite 和扫描恢复任务前还要取得分区目录锁。App Server 崩溃、旧 worker 正在关闭的窗口内，新进程不能同时取得该分区执行权。
5. 同分区初始化共享一项进行中的操作。关闭期间的新连接等上一个 worker 释放资源。开发重置入口也要先取得运行目录锁。进程异常退出由操作系统释放锁，端点遗留本身不授予接管权。
6. [会话管理器](../../packages/runtime-local/src/runtime/session-manager.ts)按会话恢复，读取投影、调度子任务和唤醒都在同一个错误处理范围内。某条日志校验失败时报告该会话的恢复错误，保留原日志，其他会话和项目列表继续可用。[恢复测试](../../packages/runtime-local/test/runtime.test.ts)覆盖同一分区内同时有可读和损坏的会话。

采用 [Node 本地 IPC](https://nodejs.org/api/net.html#ipc-support) 和 [Darwin open 的独占锁语义](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/open.2.html)。部署范围是支持文件锁和 [SQLite WAL](https://www.sqlite.org/wal.html) 的本地文件系统。App Server 不监听 TCP，不支持跨机器共享目录或无锁运行。Desktop 与 CLI 浏览器授权期间临时监听本机回环地址，见[单点登录](single-sign-on.md)。

## 认证、授权与转发

- 同一操作系统用户是本机受信边界。套接字目录权限隔离其他用户，不能隔离故意冒充客户端的同 UID 原生程序。渲染页面只能调用 preload 暴露的特定能力。工具进程按[执行模式](sandbox-execution-modes.md)限制访问。
- [Desktop 主进程](../../apps/desktop/electron/platform-session.ts)完成登录与续期时不等待本机服务。首次本地操作按身份建立连接，并发操作共用正在建立的连接。已有连接在续期后异步重新授权。握手或授权失败只关闭本地连接，后续本地操作可重新连接，已发请求不自动重放。退出或身份切换成功时立即隔离旧连接、事件、预览及对话框结果，迟到的握手只能关闭。
- CLI 空启动和修改草稿不连接宿主。显式请求历史或发送消息时按需连接。两端共用[原生登录](single-sign-on.md#原生客户端浏览器授权)，每条连接独立提供平台根地址和短期凭据。服务通过 [IAM 身份核验](../../packages/runtime-local/src/auth.ts)读取用户和 active workspace，用 origin、用户、租户、平台工作区的有序组合计算分区标识。该标识也是本地用户操作的稳定主体。两端用不同 token 登录同一个身份仍可响应同一个 Interaction。
- [本地协议](../../schemas/desktop/app-server.ts)区分临时核验失败与访问令牌被拒。首次握手失败即关闭连接。握手成功但分区与客户端预期不符时，客户端先按协议断开，再报告身份改变。续期核验遇到临时故障时，原连接可使用仍然有效的凭据。收到 401 立即停用对应令牌，允许在该连接上重新核验同一分区的新令牌。续期不能在原连接上更换分区。登录失效后停止该端请求和事件投递。另一端仍有有效凭据时，可以继续为同一分区的执行请求平台能力。令牌和刷新 Cookie 不写进 journal，不通过启动参数传递。
- Desktop 通过原生选择器授权项目。CLI 首次发送新会话消息时授权启动目录或 `--workspace` 指定的目录，按实际路径提交，不向上查找仓库根目录。待使用授权只属于发起连接。加入已有会话沿用分区内的项目记录，不为启动目录发放新授权。模型、文件和工具权限分别校验，目录授权不会替代工具审批。
- 宿主按最近使用顺序返回[仍可访问且实际路径未变的项目](../../packages/runtime-local/src/workspace-grants.ts)。项目失效不删除或改绑历史会话，列表和详情仍可读取。创建会话时连接核验目录与授权，worker 在取得模型配置后再次确认目录。目录失效或改指其他位置时拒绝创建，提示重新选择项目。
- [RuntimeHost](../../packages/runtime-local/src/host-runtime.ts)按[允许的操作](../../packages/runtime-local/src/auth.ts)选择平台路径与请求头。IAM 登录凭据只留在可信宿主。分区 worker 通过受限 IPC 请求配置、采样或工具操作，不获得通用网络代理。刷新凭据不进入命令环境、preload、renderer 或 journal。
- 模型配置来自 AI Gateway 的公开能力。worker 冻结去密绑定并发布设置，系统指令由[共享内核](agent-runtime.md#contextinstructions-与-compaction)生成一次。[本地恢复](../../packages/runtime-local/src/runtime/recovery-snapshot.ts)的上下文来源摘要覆盖模型绑定和插件，完整指令另行校验。旧摘要不匹配的待恢复 Turn 拒绝继续执行，历史记录保留。发送前核算最终请求 UTF-8 字节数，平台独立校验。每条流将请求 ID 绑定到 worker 实例和取消信号，按消费速度读取。取消、替换、失败和正常终态都释放 reader、定时器和映射，迟到结果不能投递到新实例。详见[模型传输设计](sandbox-execution-modes.md#本地推理与-provider-凭据)。
- [浏览器扩展](agent-plugins.md#随包扩展与浏览器)在首次获准操作时按需启动。复用本人 Chrome 时先等待 Chrome 确认连接，再启动控制进程并复用匹配标签。用户明确要求隔离或没有可用调试端点时使用临时窗口。等待人工登录时保留本轮连接。结束时断开本人 Chrome，或关闭临时窗口并清理临时配置。网络搜索与[媒体任务](durable-execution.md)由 Tools 执行。本机持有 Call、工作区发布和取消权。
- [桌面扩展](agent-plugins.md#随包桌面扩展)只供本地会话使用。它按需启动原生控制进程，操作用户已有的 Mac 应用。缺少权限时，[分区](../../packages/runtime-local/src/partition-registry.ts)仅通知有权订阅这次执行的连接。提示不写入会话历史，重连不补发。[桌面主进程](../../apps/desktop/electron/main.ts)在用户确认后才打开固定的系统设置页面。独立 CLI 保留文字指引。系统权限由 macOS 管理，见[本机授权与使用](../../apps/cli/README.md#操作本机-mac)。

## 持久化基线

每个身份分区使用一个 `sessions/<scope>/local.sqlite`，同级的 `attachments/` 保存会话附件。项目文件保留在授权的工作区。首次连接从空库安装本地结构。当前格式的文件会检查应用标识和契约版本。错误文件保留原状并拒绝继续执行。

| 事实 | 权威写入点 | 失败边界 |
| --- | --- | --- |
| 新建交互会话 | 草稿在内存保存标识、项目、设置和[首次推理所需的模型配置](sandbox-execution-modes.md#本地推理与-provider-凭据)。首条消息被接纳时，持久化会话和设置与首个 Turn 一起提交，完整模型配置不写入会话表 | 提交失败整笔回滚。主动丢弃和断开连接只清理尚未提交的草稿与私有附件 |
| Session、设置、Turn、Call、Interaction、attempt、恢复凭据 | [LocalJournal](../../packages/runtime-local/src/runtime/journal.ts) 按[共享持久化契约](../../schemas/runtime/persistence-core.json)提交 | 提交前失败回滚，重开按 journal 恢复 |
| [跨会话记忆](long-term-memory.md) | [本机适配器](../../packages/runtime-local/src/runtime/memory.ts) 在当前身份的 SQLite 内按项目路径和主题读写 `host_memory_documents` | 删除会话不影响同项目其他会话的记忆。项目之间隔离，不同步到云端记忆库。进入模型上下文的偏好和按需读取结果随正常推理请求发送 |
| 项目路径、标题和展示信息 | [LocalSessionStore](../../packages/runtime-local/src/runtime/session-store.ts) 使用同一个 SQLite 连接 | 创建与首版设置在同一事务。子会话只经父任务投影可见 |
| 附件与工作目录文件 | [附件目录](../../packages/runtime-local/src/runtime/attachments.ts)及原项目 | 删除先终结执行和提交会话树删除，清完私有附件再删元数据。下次启动清理遗留元数据以及首条消息提交前崩溃留下的私有附件目录，保留已提交会话附件及项目本身 |

单个客户端只消费状态。每次取得物理执行权才调用一次 `createSessionRuntime`。内存里的工作区、进程、订阅句柄随这次执行管理，不能从 SQLite 还原操作系统句柄。

[工作区身份](../../packages/runtime-local/src/workspace-grants.ts)由物理路径、设备号和 inode 共同确定。沙箱执行命令和巡检插件读取材料时都核对这份身份。[本机宿主](../../packages/runtime-local/src/runtime/local-kernel-host.ts)把摘要写入恢复边界。进程重启后，同一路径如果已经换成另一个目录，旧轮次无法继续，待审批的操作也不会在新目录执行。见[恢复测试](../../packages/runtime-local/test/runtime.test.ts)。

## 断开与恢复

[套接字写入](../../packages/runtime-local/src/socket.ts)按连接独立保序。写入遇到反压后等 `drain` 再继续，最多排队 256 帧，新增积压连同套接字待写字节上限为 16 MiB。已交给套接字的单条响应可以更大。溢出只断开慢连接。终结响应最多等待 10 秒排空。重连后从会话读取已提交状态。

用户明确选择后台运行时，[前台 CLI](../../apps/cli/src/cli/background.ts)启动一个脱离终端的[后台客户端](../../apps/cli/src/cli/background-client.ts)。通过进程间通道传递平台地址、身份分区、Session 和 Turn 标识。后台使用同一运行目录的原生登录与续期，先校验分区，再用 `get` 核对目标仍在运行，确认后前台才释放连接。后台只观察会话状态，不订阅正文、不提交输入、不领取执行权。交接中断时释放候选连接。宿主仍只在有已授权客户端的分区内执行。

| 场景 | 动作 |
| --- | --- |
| 重载窗口、退出 CLI、断开一个连接 | 移除本端观察与目录授权，释放委派订阅。还有同分区连接时原任务继续 |
| 后台客户端观察到目标轮次结束、等待人工处理、换轮、会话删除或运行时错误 | 关闭连接并停止续期。待处理交互留给用户重新加入处理，不自动应答或重试 |
| 分区最后一个客户端退出 | 注册表停止接纳并关闭 worker。并行对在途媒体按原归属发出一次取消，已发出的取消复用同一次确认。最后一份凭据只用于该取消端点，结束即释放。等待关闭和取消确认共计最多 8 秒，主动断开未获确认时向该客户端报错。套接字异常关闭走相同清理流程，无法回传确认。持久交互按内核恢复规则处理 |
| 所有客户端都退出 | App Server 在最后一个连接完成清理后关闭监听、删除本次运行文件并释放目录锁。首次握手失败、续期要求切换身份或主动断开时，先完成本端清理，再发终结响应，收到响应即可重新连接。冷启动后从未接入客户端的候选也会退出 |
| worker 崩溃 | 拒绝在途请求，停止 HTTP 等待并对仍在途的生成发起显式取消。服务尝试替换并重开分区，恢复事件通知客户端重读。替换失败停止，不循环启动 |
| App Server 崩溃 | 客户端报告断开。worker 观察父进程 IPC 断开并清理。下次持锁启动时清理遗留运行文件。重新连接时重新核验身份、锁与 journal，没有业务请求自动重发 |
| 工具已执行、结果未提交 | 依[执行证据](tool-execution-and-interactions.md#物理-execution-evidence)和[恢复分类](../../packages/runtime-core/src/harness/interrupted-attempt.ts)裁决。锁和 attempt 只能证明当前执行权，无法证明外部副作用是否发生 |

[客户端联调](../../apps/cli/test/clients.test.ts)、[Electron 原生联调](../../apps/desktop/test/electron-smoke.mjs)、[宿主异常退出与并发重连](../../packages/runtime-local/test/server.test.ts)、[worker 恢复](../../packages/runtime-local/test/host-runtime.test.ts)、[目录锁](../../packages/runtime-local/test/runtime-home.test.ts)及[本地运行时测试](../../packages/runtime-local/test/runtime.test.ts)分别覆盖这些边界中的关键路径。开发包、模拟平台、真实进程与正式发行的验收范围不同。正式签名、公证和生产平台接入见[桌面发行说明](../../apps/desktop/README.md)。
