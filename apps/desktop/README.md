# Comer 桌面应用

Electron 通过 URL 加载现有 Platform，并与 Web 渲染同一套 Chat 路由和组件。普通 Web 开发仍使用根目录 `just dev`；不会顺带启动 Electron。只启动单个前端时，在 `apps/frontend` 目录使用 `just dev platform` / `just dev chat`。

从仓库根目录运行：

```sh
just app                 # 默认 local：启动 just dev，等待 Platform 就绪后打开 Electron
just app vps             # 使用默认单 VPS Platform，不启动本地 Web 服务
COMER_PLATFORM_URL=https://platform.example.com just app vps
# 当前单 VPS 为 HTTP；仅用于受控开发验证，连接没有传输加密。
COMER_PLATFORM_URL=http://124.222.245.5:8080/ just app vps
COMER_PLATFORM_URL=http://124.222.245.5:8080/ just desktop-package
# 可指定独立的输出目录，避免覆盖已有的本地发行包。
COMER_PLATFORM_URL=https://platform.example.com just desktop-package /absolute/path/to/output
# 可选：让 App 和同机 CLI 使用指定的稳定本地运行时目录
COMER_HOME=/absolute/path/to/comer just app
```

开发和打包都需要 macOS、Xcode Command Line Tools 与 `just install`。开发启动会在系统临时缓存中从当前 Electron 版本生成 `Comer.app`，因此窗口和 Dock 都使用产品名，不修改依赖中的 `Electron.app`。打包产物位于 `release/comer-darwin-<arch>/Comer.app`，同时生成可下载的 `release/comer-darwin-<arch>.zip`。正式打包会生产构建 Platform、Chat、Admin、Canvas，把资源写入 ASAR，并从受限 `app://platform` 协议加载；安装包不再依赖 VPS 上的前端静态文件，也不显示网关选择页。`COMER_PLATFORM_URL` 是包内固定的 API authority，必须是 Platform 根地址；当前单 VPS 构建使用 `http://124.222.245.5:8080/`。自定义协议只把 `/api/*` 流式转发给该 authority，MFE 和其余资源只能从安装包读取。

`just app` 本地模式托管根目录 `just dev` 的完整 Web 栈，在 Platform 可访问后启动 Electron；关闭 Electron 或按 Ctrl+C 会停止该次启动的开发栈。`just dev` 仍只启动 Web。`just app vps` 默认连接 `http://124.222.245.5:8080/`，也可通过 `COMER_PLATFORM_URL` 指定其他 Platform 根地址；远程 HTTP 只在显式选择 VPS 模式时允许。应用不提供浏览器通用文件或命令接口。当前包会做完整 ad-hoc 签名和签名校验，但未使用 Developer ID、hardened runtime 或 Apple 公证，因此是可安装的内部正式构建，不是可对外无提示分发的 macOS 公证版本。

首次登录点击“使用浏览器登录”，在系统浏览器核对账号和团队后允许本机访问。已在 Web 登录可直接确认。Desktop 和 CLI 在同一 macOS 用户、运行目录及平台地址下共用[本机登录](../../docs/ADR/identity-and-configuration.md#原生客户端浏览器授权)。关闭应用保留登录。在任一原生客户端退出会清除本机登录并请求撤销续期凭据，浏览器保持独立。通过桌面菜单退出时，若平台撤销请求失败，页面会提示检查登录状态。

主动续期遇到临时网络故障时，仍有效且未被拒绝的令牌可以继续使用。团队切换被拒后，原团队的有效登录仍可查看历史、发送消息和停止执行。

登录后，Desktop App 与 Web 共享云端会话、历史、Artifact/视频 inspector 和 `/conversations/*` 路由。桌面端新会话 editor 通过上下文栏选择“此计算机”或“云端”，本地模式再选择经过 native 授权的项目。云端继续使用统一 Conversation/Storage 上传；本地 `+` 选择的文件作为受限 AI SDK `file` parts 进入本地 Session，不创建云端 conversation 或 Storage 文档。

本机 App Server 依据 journal 中的父子归属向客户端发布交互会话。委派任务的进度通过父会话与任务标识读取，子会话的独立消息流和状态留在宿主内部。Chat 侧栏在“最近”上方按项目分组展示本地会话，“最近”按更新时间合并本地与云端会话。同一本地会话在两处共用路由、操作菜单和删除结果。会话通过 `/local/:id` controller 打开，但复用 `ConversationSessionView`、`ChatStream`、`ChatPrompt` 与 composer controls；不恢复工作区/文件侧栏、第二套会话 UI 或 Desktop inspector。

本地会话与[独立 CLI](../cli/README.md)共用[本地 App Server](../../docs/ADR/local-app-server.md)。默认根目录为 `~/.comer`，可用 `COMER_HOME` 指定绝对路径。Electron 配置、缓存和应用日志在 `desktop/`，原生登录在 `auth/`。相同运行目录、平台、用户、租户与工作区对应一份 `sessions/<scope>/local.sqlite`。Desktop 不打开数据库。无历史格式导入或自动迁移。新建本地会话时，首条消息与会话记录一起提交，未提交的草稿不出现在历史中。

在“此计算机 → 插件 → 导入本地插件…”选择插件包根目录。包根需要 `plugin.json`，其中 `$schema` 为 `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`。将 Skill 放在 `skills/<name>/SKILL.md`。如果插件提供 MCP 工具，在包根的 `mcp.json` 中用 `https://agent-plugins.org/schemas/1.0.0/mcp.schema.json` 声明 `$schema`，并在 `mcpServers` 中为每项服务设置 `type` 为 `streamable-http`、填写 `url` 和可选的 `headers`。导入会创建当前账号和工作区的本机副本。新会话可同时勾选该插件和 Admin 已开放的本机可用插件。个人插件默认未勾选，支持 Skill 正文、`references/` 文本资源和 HTTP MCP。平台系统插件及含平台 Skill 的 release 仍在云端运行。

原生选择后，App Server 按身份分区安装个人插件，worker 解析平台选择并合并本机选择。模型调用前持久化去密的 Turn 快照，MCP 执行所需授权仅在内存中持有。

Chat 部署需应用新增版本化迁移。本地和云端共用 IAM 身份与 Admin 模型授权，不需要本地专属额度配置。接纳请求记录预留用量，完成后按 usage 结算；取消、崩溃或未知结果保留预留用量用于 accounting，不以独立日配额拒绝本地请求。重复请求与并发请求仍受准入保护；每次模型重试使用新的 request ID 和独立预留记录。

模型流在开始响应后中断时，Runtime relay 发送脱敏的 AI SDK 原生 `error` part 并完整结束 NDJSON；Desktop 遇到本机 HTTP body 截断时使用同一终态语义，不把 `ERR_INCOMPLETE_CHUNKED_ENCODING` 等 Chromium 传输细节暴露给会话。如果中断发生在任何正文、推理或工具协议输出之前，单 ModelRun adapter 最多按明确的可重试网络错误自动重连 3 次，使用约 200/400/800 ms 的指数退避并加入小幅抖动；界面显示当前次数，恢复后清除。第 4 次调用仍失败才终止本轮并提示用户。任何语义输出开始后都不自动重放，模型慢本身不是重试证据，未知结果仍保留预留用量。

只支持 macOS 本地执行。managed 命令和文件 helper 使用 Seatbelt；`:workspace` 可修改所选项目的源码、构建产物和普通配置，[共享权限策略](../../packages/runtime-core/src/execution/policy/permissions.ts)列出的项目元数据目录默认只读，但不能读写 Desktop 控制目录，命令网络默认关闭。`:danger-full-access` 仍经过共享 `ExecPolicy` 与危险命令 admission，并编译为 disabled profile，其命令由 native supervisor 以当前 macOS 用户直接启动，不再施加 Seatbelt；因此文件、Unix socket、本机端口、Keychain、网络和其他用户资源与同一用户 shell 一致。普通复合 shell 在当前权限下执行。在受管模式下，Agent 会收到提示，使用 Chrome 或 Chromium 验证页面时，即使带有 `--headless`，也应单独为浏览器启动命令申请 `require_escalated` 并使用临时 `--user-data-dir`。验证结果以进程退出码和实际产物为准。命令继承登录 shell、真实 `HOME` 与 `TMPDIR`；安装到用户目录或 Homebrew 的 CLI 会对用户后续终端真实生效。terminal/process service 属于当前 Turn，命令完成、取消、Turn 结束或父进程退出后清理，后续 Turn 不能续接旧句柄。文件保存使用内容 hash 检查冲突，不静默覆盖外部编辑；外部编辑器不参与本应用队列，因此这不是对所有本机进程的文件系统事务。

“请求批准”把 reviewable action 交给用户；“帮我批准”使用无工具、不可改变执行 authority 的独立 reviewer 自动批准或拒绝，并把不确定动作转给用户；forced deletion 等人工专属规则始终由用户确认。reviewer 故障不会放行动作。“完全访问权限”解除 Runtime command sandbox，但仍保留进程管理生命周期和最终危险命令 admission。

重载页面解除渲染订阅。退出 Desktop 只会释放该连接。同一分区还有 CLI 时，执行和文件监听继续。最后一个客户端离开时宿主收尾。显式停止携带当前轮次标识，绝不撤销已经落盘的修改。项目文件写入仍检查内容 hash。

本地 worker 崩溃后由 App Server 尝试替换。收到恢复事件后重新打开会话。在途请求失败后应先查看已提交结果。服务进程断开时，重新登录或重开客户端以发现宿主。

云端与本地使用同一套 [Agent 内核](../../docs/ADR/agent-runtime.md)。桌面窗口、登录、目录选择、原生确认、文件预览与 IPC 在本包内。推理中继、SQLite、沙箱、工具审批、子任务和恢复由 [runtime-local](../../packages/runtime-local/src/server.ts) 统一持有。

插件 catalog/release/installation/activation 与凭据边界见 [Agent plugin ADR](../../docs/ADR/agent-plugins.md)。

## 发行验收 TODO

- [x] 安装包内置 Platform 与 MFE 前端资源，使用受限自定义协议和固定 API 网关，并保持同一 preload capability 契约。
- [ ] 完成签名、公证、更新签名与升级回滚验收，并在支持的 macOS/架构矩阵上复测 managed Seatbelt、disabled native launch 和后台进程回收。原生 supervisor 只在 managed 分支使用 macOS sandbox SPI 并逐次探测能力；不能将单机测试视为所有系统版本的保证。

当前打包命令生成资源自包含、ad-hoc 签名的内部正式包；它不代表已通过 Developer ID 签名、Apple 公证、真实 provider 联通或所有支持系统版本验收。

在 macOS 上运行 `just test client/desktop`、`just test shared/runtime-local`、`just test frontend/chat`、`just build desktop` 和 `just build chat`。其他平台跳过原生测试。

架构决策见 [本地/云端执行模式 ADR](../../docs/ADR/sandbox-execution-modes.md)。
