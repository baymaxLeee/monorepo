# Sandbox

本文描述 Runtime 的云端隔离执行能力。本地模式的完整目标见 [Sandbox 双模式 ADR](../ADR/sandbox-execution-modes.md)。

`runtime-sandbox` 是 Runtime 镜像的独立权限角色。server 拥有 Turn、附件授权与发布。sandbox 只管理临时容器、Pod、命令监督、配额和回收，没有业务数据库、模型凭据或公网路由。[Tools](tools.md) 不持有 sandbox 控制权限。内部契约见 `schemas/openapi/runtime-sandbox.json`。

## 文件与工具

首次需要隔离环境时按根 Session 创建或重绑 guest。子会话加入同一工作区，独立校验各自的执行权。Runtime 从精确 Storage revision 恢复可编辑的会话产物与 Plan，并将用户附件写入只读 `/workspace/sources/attachments/<upload-id>/<filename>`。显式刷新来源时，Knowledge 原件导入 `sources/documents/`。`sources/workspace-manifest.json` 记录 file id、路径、revision、可编辑状态和 ETag。除 `.home` 和 `sources` 外的业务树可写。进程的 cwd 和环境变量不跨命令继承，文件在同一 run 内保留。

- `bash`：唯一模型可见的 shell 工具。`{command,workdir?}` 通过[云端执行端口](../../apps/backend/services/runtime/src/infrastructure/host/adapters/cloud-tools.ts)的 `RunSandbox.runAttempt` 启动；未终止时返回 `session_id`，后续仍用 `bash({session_id,stdin?})` 写入或轮询。Stop 传播 AbortSignal，输出按模型提供的 token budget 保留首尾和遗漏元数据；截断且宿主已保留完整输出时，结果携带日志路径，可用 Bash 按字节分段读取。见[命令会话测试](../../packages/runtime-core/src/unified-exec/command-sessions.test.ts)。
- `read_file`、`apply_patch`、`write_file`：模型可见的原生 UTF-8 文件工具。shared execution host 在执行前解析并冻结精确路径集合，拒绝 workspace escape、受保护路径和 profile 未授权访问；Cloud adapter 通过条件 upload/delete contract 执行，SHA-256 不匹配时拒绝过期覆盖。它们与 Bash 共用 Turn 级 `execution plane + ProcessManager`、不可伪造的 `ExecutionPermit`、process identity 和 AbortSignal，不从 Runtime Node `fs` 旁路。
- [云端适配器](../../apps/backend/services/runtime/src/infrastructure/host/adapters/cloud-sandbox.ts)提供二进制与文本读写及 `spawn`。`stdin: true` 返回可写的 `WritableStream<Uint8Array>`，只在所属进程存活时接受输入。
- [浏览器扩展](../ADR/agent-plugins.md#随包扩展与浏览器)在首次操作时启动固定的 [浏览器命令](../../apps/backend/services/runtime/sandbox-assets/runtime/browser)。沙箱镜像内置 Chromium、中文字体与固定版本的 agent-browser。命令只能使用宿主提供的参数和代理。它使用独立的 `/tmp` 与 `/run`，通过 Unix socket 连接沙箱内的浏览器，不能读取宿主控制或出口 socket。普通命令保持原有 seccomp 限制。浏览器二进制输出按游标分页，沙箱默认预留 384 个进程和线程名额。
- 根会话默认在同一 guest 中复用浏览器。守护进程关闭独立空闲计时，由沙箱监督器统一管理执行期限、暂停和回收。单次工具参数错误保留控制连接，不影响后续复用。[控制连接](../../apps/backend/services/runtime/src/infrastructure/host/adapters/cloud-sandbox.ts)由扩展和沙箱管理，独立于 Turn 结束时先回收的通用命令。固定 `--session` 命令仅接受根会话、只读工作区、受控公网出口和二进制管道。正常关闭输入流后，[监督器](../../apps/backend/services/runtime/sandbox-assets/runtime/runner.py)暂停专用 UID 1001 下的浏览器与控制器并断开代理连接。上一轮控制句柄失效。只有同一根会话在成功保留并重新绑定后才能用相同启动策略恢复，新控制连接使用新的句柄、游标、写入记录和执行期限。
- 登录态、页面和临时目录仅在沙箱存活期间保留，不进入工作区快照。显式关闭、取消未完成的操作、执行权过期和沙箱销毁会终止对应浏览器。子任务和隔离请求使用单独的临时进程和目录，不接管根会话的浏览器。
- 浏览器只读挂载工作区。同一个执行者可以在浏览器运行期间读取文件，上传仅允许 `/workspace/work/` 下通过文件服务校验的普通文件。编辑工作区前须关闭浏览器。正常轮询读完最后一页后返回退出状态，取消请求等待进程回收后直接确认退出。[集成测试](../../apps/backend/services/runtime/sandbox-assets/integration/docker.ts)覆盖跨轮登录态与页面、临时隔离、文件上传、分页截图、关闭后写文件和中途取消。
- 云端浏览器走公网代理。HTTP 和 HTTPS 均可使用 URL 指定的有效公网端口。网关返回 403 时应核对部署模式、目标主机和端口，不能据此判定目标属于私网。私网、回环和云元数据目标仍被拒绝。在内网部署时还需为目标站点配置经审核的网络路由、DNS 和出口授权。云端没有操作本机 Chrome 的回退路径。
- 首次需要工作区的 Bash 或文件工具自动导入当前会话 source；`refresh_session_sources` 只导入并返回本轮其他工具随后新增或更新的路径，并通过 `tool_search` 按需加载。
- 根执行在其他成员退出后才冻结工作区。先停止写进程并取得按 path/size/SHA-256 排序的完整业务文件清单，再自动提交新增、修改和删除。修改追加同一 Asset 的不可变 revision；删除写 tombstone 并推进路径 generation；同路径重建产生新文件身份。watcher 不是完整性依据。
- `upload_artifacts` 批量发布当轮交付物。生成媒体已在当轮发布，可直接用返回的路径写[正文文件链接](../ADR/chat-ui-protocol.md#91-文件身份与正文引用)。用户在后续轮次再次索取文件时重新发布引用，内容未变时复用版本。草稿随工作区持久化。
- 预览 Markdown 和 HTML 报告时，同一会话报告目录内的相对配图可从已提交的工作区文件读取，无需单独发布或重启沙箱。Runtime 按报告版本和目录校验[图片读取权](../ADR/editable-conversation-files.md)，不将子任务的目录权限传给父会话。
- Plan mode 用 `write_file`/`apply_patch` 创建或修改 `*-plan.md`，CLI 生成场景仍可用 Bash，并在 `upload_artifacts` 批次中发布；Runtime 以 file id 标记 Plan。

`bash`、`read_file`、`apply_patch`、`write_file` 和云端文件发布直接可见。[共享工具路由](../../packages/runtime-core/src/tools/router.ts)始终注册 `tool_search`。延迟能力通过所选历史中成功的发现记录进入后续模型请求，仍受当前目录和执行策略限制。

Runtime 在创建前将执行责任登记为 `restoring`，完成恢复后转为 `active`。每个执行者仅拥有自己的进程。`DELETE /sessions/{id}/processes` 撤销退出者的命令权限并等待其进程回收。还有子任务或成员时，根环境经过 `detaching` 进入 `detached`，继续接受已准入的子任务。最后一个成员释放后，根环境进入 `finalizing`，冻结文件树、提交 Storage、保留可复用的 guest 并记录 `released`。未完成初始化的 guest 和退出的子成员经 `releasing` 释放。单个成员退出不会销毁根环境。控制器重启后按原代际恢复清理，过期实例只保留已经提交的文件。浏览器断流只释放订阅。下一代要等待上一代清理结束。

[工作流工具](../ADR/agent-plugins.md#共享-code-mode) `workflow({js})` 在隔离的 QuickJS 中执行。程序可以组合获准的网页工具和已激活的插件操作。每个子调用都由 Runtime 单独校验权限，按需审批。程序本身无法直接读取附件、私有知识库或宿主文件，也无法启动 Bash。网络访问只能通过获准的工具。QuickJS 支持普通 ECMAScript、Promise、JSON 和正则表达式。`URL`、`fetch`、`process`、`require`、`Buffer` 和动态代码生成均不可用。每个工具调用必须等待返回，独立读取可通过 `await Promise.all(...)` 并发执行。程序暂停期间保存恢复点。每次推进的[执行预算](../../packages/runtime-core/src/tools/workflow/program.ts)与 Linux 沙箱命令的截止时间独立。

## 执行与隔离

普通命令在 Linux guest 的 UID 1000 下执行。根会话的常驻浏览器使用独立的 UID 1001。固定镜像、资源上限、路径与网络策略由运营配置决定，模型不能指定 host mount、runtime、service account 或服务凭据。root supervisor 和控制 socket 不对 guest 开放；根文件系统只读、禁止提权、删除无关 capabilities，生产使用 gVisor `runsc`，配置错误不降级到 host/runc。可信 supervisor/文件传输 helper 只保留 `SETUID`、`SETGID`、`CHOWN`、`KILL`、 `DAC_OVERRIDE`，不授予 `SYS_ADMIN` 或 `SETFCAP`。bubblewrap 在启动前先降权到 outer UID/GID 1000，使 nested user namespace 的 guest 1000 精确映射到工作区 owner 1000。为让这个受信 bootstrap 在不授予 `SYS_ADMIN` 的前提下创建 user/mount/PID namespace，Docker outer container 使用 `seccomp=unconfined + systempaths=unconfined`，Kubernetes outer Pod 使用 `seccompProfile: Unconfined + procMount: Unmasked`；后者只允许 bubblewrap 在新 PID namespace 内挂载独立 procfs，命令不继承 outer procfs。该 outer 例外不是模型命令权限：bubblewrap 清空 capabilities，guest helper 在 `exec bash` 前再次设置 `PR_SET_NO_NEW_PRIVS` 并加载 libseccomp。restricted 模式拒绝网络操作，proxy 模式只允许 IPv4/IPv6 socket 与 Unix socketpair；两者都拒绝 ptrace、跨进程内存访问、keyring request 和 io_uring。任何 namespace、`no_new_privs` 或 seccomp 安装失败都在命令启动前返回 `sandbox-unavailable`，不降级执行。目录权限在移交所有权前设置，不授予 `FOWNER`。用户命令降权到 UID 1000，effective/permitted/ambient capabilities 均为空；真实 Docker 集成测试验证这一边界。

创建 admission 在排队执行前和资源查询后检查取消；已有 guest 只有 health 明确 ready 才能复用，关闭中的实例不会重新作为可执行工作区返回。控制器只扫描自己标记的资源，缺失或非法 deadline 与已过期资源一样回收，避免无期限泄漏。

命令 ID 在 guest 内去重；同 ID 同参数的重试先返回原进程结果，不受后来取得的编辑锁或 guest closing 状态影响；新命令仍被锁/关闭状态拒绝，同 ID 异参始终拒绝。这只在原 guest 尚存时成立，销毁后不能通过重建 guest 重放未知命令。stdin 请求 ID 防止重复写入。有界 stdout/stderr 环形缓存返回逐流 truncated 与单调绝对 offset，避免无限日志占用内存；Runtime 将这些事实继续传到 Bash 结果，不能按保留 tail 低报原始规模。工具不自动重试命令。超时封闭该 workspace，由 supervisor 清理所有 guest UID 的进程，包含脱离原进程组的子孙；随后收取已保留输出并删除资源。supervisor 的独立 TTL、Docker auto-remove、Pod activeDeadlineSeconds 与控制服务回收扫描共同处理 Runtime/控制器进程丢失。

实例级隔离与 guest 进程监督之外，命令级执行内核也已接入。共享 runtime 以签发 Call 的 ModelRun 捕获的三态 `AuthorizationMode`、由其派生的 `PermissionProfile` 和 canonical `ExecPolicy` 计算 requirement；`execution plane` 是唯一原子执行 owner。它先冻结 action、authority、policy revision、sandbox disposition 与 workspace binding，需要审批时把完整 `FrozenExecutionPlan` 写入 journal；只有 reviewer 直接批准，或对应 durable Interaction 被接受后，Session Kernel 才能为 exact plan 重建一次 `ExecutionPermit` 并调用 Host。pending、decline、stale response 和 binding 漂移都不能进入执行。`request_permissions` 在 risk-based 模式先经过同一个自动 reviewer：允许时结算原 Call 并签发本轮 grant；拒绝或审查失败时不授予权限。

Cloud Bash、模型文件工具与 SDK file/process helper 共用一个 Turn 级 `ProcessManager`。`process_id + entry_id` 防止 ID 复用后的 stale handle，Turn close 会停止 admission、终止已登记执行并拒绝迟到成功。产品只持久化 `ask-for-approval | risk-based-approval | full-access`；旧双字段、进程内 admission/retry Map、模型可见 retry lineage、原始命令 regex 和旧执行入口已删除。

Runtime Sandbox wire contract 强制传递 command argv、execution attempt、process identity 和 `linux-seccomp | none` 的启动方案，Linux 方案携带根挂载、路径例外和可空网络路由；终态区分 `exit | timeout | start-error | sandbox-unavailable | sandbox-violation`。普通非零退出不会升级。文件系统拒绝结算原调用。模型需要扩大权限时，须发起新的调用并显式申请权限。普通批准不解除隔离，扩大 filesystem authority 时仍保留更具体的 read/deny 和网络限制。typed network denial 携带 environment、protocol、host、port，只允许一次 exact-endpoint approval retry；不得把一个 endpoint 的拒绝扩大成 unrestricted HTTP(S)。

标准工作区使用只读根。未授予根读取的文件策略从空文件系统启动。离线文件 helper 获得独立网络 namespace 和 restricted seccomp。guest runner 按路径具体度应用 read/write/deny mount，清理代理与动态链接器环境，并拒绝位于可写父目录下但尚不存在的 deny path，避免命令创建后绕过。profile 的 root authority 只作为基础 mount 安装一次；即使批准后的 attempt 把 root 扩为 write，随后安装的独立 `/proc`、`/dev`、由 profile 绑定的临时目录与更具体的 deny mount 也不会被再次覆盖。network policy 为 `managed(endpoints) | public`。可信 runner 为启用托管网络的命令建立带随机 Basic token 的 HTTP(S) broker；managed 模式对每个真实 HTTP/CONNECT 请求核对 exact endpoint，public 模式跳过会话 endpoint 限制但仍受部署 hard boundary。broker 通过 `SANDBOX_EGRESS_GATEWAY` 连接 gateway，并使用 `SANDBOX_EGRESS_AUTH_SECRET` 签发短期 endpoint HMAC capability；gateway external ACL 再校验 protocol、host、port 与 expiry。broker 拒绝会记录带 environment 的 typed network violation、终止原命令，进程结束或取消时关闭 listener 与活动连接。Docker guest 本身使用 `--network none`，gateway endpoint 是只读 Unix socket；Kubernetes Pod 由 default-deny NetworkPolicy/Cilium policy 限制为只可访问 DNS 与 gateway Service。网络批准不改变 bubblewrap 文件视图，也不支持任意 TCP/SOCKS。

文件桥拒绝穿越、symlink、hardlink 和特殊文件。导入以临时文件接收，只有完整提交帧到达才原子替换；中断不覆盖旧源文件。导出流完成前等待 helper 成功退出，变更中的文件拒绝发布。字节上限来自配置，不把二进制正文放进 LLM 上下文。

用户编辑前，Runtime 按 Session 检查所有未释放的执行记录。确无环境时直接通过文件版本校验保存。存在环境时，`lockWorkspaceForEdit` 用 `requireOwnedAttempt` 核对 Turn、最新 attempt、租约和数据库时钟，写入准备与提交时重新核对。过期、撤销、缺失租约或环境正在切换时，返回 `workspace_busy`。取得 guest 写屏障后，读取旧字节和上传新内容都携带 `X-Sandbox-Workspace-Edit`。guest 只允许相同 scope 和令牌的编辑者读取，流结束才释放读权限。提交失败时恢复旧字节，恢复失败时保留写屏障。

Docker guest 使用 `--network none`，只挂只读 Unix socket 目录连接独立 egress gateway。 **这不是业务卷，也不能换成 Docker socket。** gateway 是唯一拥有公网拨号能力的云端 workload；controller 只管理实例与控制协议，不代理不可信字节。支持 HTTP(S) 代理的命令自动使用逐命令 loopback broker。gateway 部署只保留 `public | disabled` hard boundary；逐命令 endpoint authority 由 broker 决定。Runtime parent 与 gateway 必须配置相同且至少 32 字符的 `SANDBOX_EGRESS_AUTH_SECRET`，guest 只取得随机 command token，不能取得共享 secret。gateway 拒绝无效、过期或篡改 capability，并继续拒绝私网、回环和 metadata 目标。访问日志记录目标主机、端口和代理结果，不记录 URL 路径、查询参数或 capability。自定义 CLI 需要支持 HTTP(S) proxy；任意 TCP/SOCKS 不受支持。

[网关](../../apps/backend/services/runtime/sandbox-assets/proxy/squid.conf)对每个明文 HTTP 请求使用独立的客户端连接，让逐命令代理为下一份页面资源重新签发授权。网关到目标站点仍可复用连接。HTTPS 在 CONNECT 建立时校验目标，隧道内无需逐个请求重新建连。[Kubernetes 出口规则](../../infra/k8s/sandbox-runtime/base/network.yaml)只给网关开放公网 TCP。部署时同步更新沙箱运行时镜像、代理镜像和集群网络策略。[Docker 集成测试](../../apps/backend/services/runtime/sandbox-assets/integration/docker.ts)覆盖同一客户端连续取资源、随机端口、跨端口授权拒绝和禁网模式。

K8s guest 在独立执行 namespace，同一根 Session 的工作区成员共享一个 Pod，不挂 service account token。NetworkPolicy 默认拒绝流量，仅允许 DNS/出口代理；CiliumNetworkPolicy 额外阻断 host、remote-node 和直接 world 访问。标准 NetworkPolicy 不能独自覆盖 Pod 所在节点。提供的生产配置因此要求 **gVisor RuntimeClass + 支持该策略的 Cilium**，缺失时 readiness 失败。使用 NodeLocal DNS 或自定义集群域名时，须调整 DNS 规则并验证阻断路径。

## 本地与 VPS

从仓库根目录构建：

```sh
just up-sandbox
just build runtime
just test-sandbox-integration
```

`just install` 安装 Node workspace 并复制新服务配置样例；`just dev`/`just dev-shell` 包含 Sandbox。`just up` / `just up-core` 自动准备 runtime 镜像和出口 gateway。开发样例明确设置 `ENVIRONMENT=development`、`SANDBOX_RUNTIME=runc`、`SANDBOX_EGRESS_GATEWAY_URL=unix:///run/egress/proxy.sock`，适用于 Docker Desktop。已有本地 `.env` 需要直接迁移到新变量，不做旧 `SANDBOX_PROXY_*` 双读；若仍指定 runsc，也需修改并重启 runtime-sandbox role。安装脚本不会覆盖既有配置。这是显式开发模式，不证明 gVisor 隔离有效；生产禁止该降级。

VPS compose 只给 Sandbox 控制服务 Docker socket，生产默认 runsc。先在 Linux 主机安装 gVisor；**Docker 的 runsc runtime 参数必须配置 `--host-uds=open`**，否则不能连接挂载的出口 Unix socket（gVisor 默认拒绝）。保留已有 daemon.json 配置后增量注册；运行下列集成检查验证该主机，不要仅检查 runtime 名称：

```sh
SANDBOX_RUNTIME=runsc just test-sandbox-integration
```

部署脚本预拉 runtime 镜像，Compose 部署 manager/proxy；镜像清理保留被标记的闲置 runtime。代理网络策略由部署配置管理。单台 VPS 不能提供宿主机级高可用；Docker 模式只部署一个 controller 管理同一 daemon，不跨多台 Docker 主机做随机负载均衡。

## Kubernetes 与运维

业务 namespace 部署两个 stateless controller；执行 namespace 独立 render/apply，RBAC 仅授权该 namespace 的 Pod/exec 及只读网络策略检查。Pod 与命令状态在运行资源内，替换 controller 不依赖原实例内存或 sticky session。proxy 两副本、PDB 和拓扑分散降低控制面滚动升级影响。RuntimeClass/节点 gVisor、Cilium、registry 凭据由集群运营配置。

```sh
just k8s-render prod
kubectl kustomize infra/k8s/sandbox-runtime/prod
```

CI 分别应用执行 namespace 和业务 overlay，并 pin manager/runtime/proxy 镜像；自定义 Kustomize image fieldSpec 同时更新 ConfigMap 的 `SANDBOX_IMAGE`。私有 registry 须在执行 namespace 的 default ServiceAccount 配置 imagePullSecrets；guest 不接收这些凭据。节点须设置 kubelet `podPidsLimit`；guest launcher 额外设置不可提升的 `RLIMIT_NPROC`。ResourceQuota 提供跨 controller 的总量约束，CPU/内存/磁盘及 TTL 限制单个 workload；满载拒绝新建，不静默挤占既有 run。

`/livez` 只检查进程，`/readyz` 检查执行依赖，`/metrics` 暴露请求数、失败数、活跃请求及累计耗时；日志使用仓库 trace correlation，不记录命令正文/文件字节/凭据。监控须关注创建失败率、容量耗尽、超时、回收失败、镜像拉取与节点压力。崩溃后，[Session 恢复](../ADR/session-runtime.md)根据 journal、恢复边界与副作用记录判断是否可以继续原 Turn。不能跨节点迁移进程或恢复旧句柄与未提交的临时文件。

每个新建沙箱的内存上限默认是 2048 MiB，由 Chromium、命令和监督进程共享。可用 `SANDBOX_MEMORY_MIB` 覆盖[默认配置](../../apps/backend/services/runtime/src/config/sandbox.ts)。已保留的沙箱在复用时沿用创建时的限制。调整 [Kubernetes 单个沙箱上限或并发数](../../infra/k8s/base/runtime/sandbox-configmap.yaml)时，同步核算[执行命名空间配额](../../infra/k8s/sandbox-runtime/base/quota.yaml)。当前 34 GiB 可容纳 16 个 2 GiB 沙箱，另留 2 GiB 给代理和余量。

根据真实并发量与任务耗时调整预算，按镜像版本测量冷/热创建耗时、命令延迟、文件吞吐、RSS 与取消回收时间。暂不引入跨用户复用可写 workspace 的热池，避免残留数据与状态污染。预拉镜像减少冷启动开销。

## 依据与验证边界

物理隔离继续采用现有 OS/guest、文件/网络双边界和凭据外置方案。本轮绿地改造已替换其上层 Call/Attempt/Interaction owner：三态用户授权、reviewer、Turn/Session permission grant 和 exact filesystem retry authority 统一由 shared Runtime 状态机驱动，Sandbox adapter 只实施持有 `ExecutionPermit` 的 attempt。Cloud/Desktop 的原生进程树终止、OS sandbox driver 和 endpoint-level network enforcement 仍属于 Host 验证边界；shared Kernel 的测试不能替代这些平台验收。未完成的生产隔离验收和公开实践证据继续见 [Sandbox 双模式 ADR](../ADR/sandbox-execution-modes.md#公开实践与证据边界)。

`just test backend/runtime` 验证监督与授权；`just test-sandbox-integration` 实际执行镜像、文件往返、PTY、出口允许/拒绝、命令去重、超时脱离进程清理及 controller 替换。单元测试、runc 实测、runsc 实测与集群故障测试分别提供证据，不互相替代。上线前须在目标集群验证节点访问阻断、配额、Pod/控制器故障与滚动升级，并使用生产镜像跑负载测试。
