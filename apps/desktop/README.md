# Comer 桌面应用

Desktop 与 Web 渲染同一套 Platform 和 Chat 组件。开发入口加载平台站点，安装包加载内置资源。两者都能独立启动，登录统一通过系统浏览器访问 Comer Web。

在仓库根目录选择所需命令。

```sh
# 本地联调，任选一条命令即可启动开发栈和桌面应用
just app
just app dev
# 连接 VPS 测试站点，无需本地开发栈
just app vps
# 自定义站点
COMER_PLATFORM_URL=https://platform.example.com just app
just desktop-package
# 构建时可指定部署站点和输出目录
COMER_PLATFORM_URL=https://platform.example.com just desktop-package /absolute/path/to/output
# 指定与同机 CLI 共享的运行目录
COMER_HOME=/absolute/path/to/comer just app
```

本地联调先用 `just up` 准备基础设施。之后在一个终端运行 `just app` 或 `just app dev`。[启动器](../../scripts/app.mjs)会启动 `just dev` 或复用已有开发栈，等 Platform、Gateway、IAM 和 AI Gateway 就绪后打开桌面应用。两分钟内未就绪会列出未通过检查的地址。退出应用或按 Ctrl+C 只停止这次命令启动的开发栈，已有开发栈和 Docker 基础设施继续运行。

默认站点为 `http://localhost:3000`，页面、登录和模型请求使用同一站点。本地开发站点默认把 `/api` 转发到 `http://localhost:8000`。切换站点前先完全退出 Comer。不同站点的登录凭据和本地会话历史分开保存。

不带参数时可用 `COMER_PLATFORM_URL` 指定 Platform 根地址。显式指定 `dev` 或 `vps` 时以参数为准。VPS 和自定义远程站点跳过本地开发栈。`just app vps` 连接 CLI 和安装包构建的默认测试站点 `http://124.222.245.5:8080`。该连接没有传输加密，请勿使用正式账号。其他远程站点必须使用 HTTPS。

开发和打包需要 macOS、Xcode Command Line Tools 与 `just install`。`just app` 在系统临时缓存中从当前 Electron 版本生成本地签名的 `Comer.app`，通过 [LaunchServices](scripts/launch.swift) 启动，让 macOS 把权限记在 Comer 名下。启动器只传入 `COMER_HOME` 和 `COMER_PLATFORM_URL` 两项开发配置，Ctrl+C 只退出本次启动的实例。依赖中的 `Electron.app` 保持原样。

默认 HTTP 测试包生成 `release/comer-test-darwin-<arch>/Comer.app` 和同名目录对应的 ZIP。打包输出与窗口标题标明明文 HTTP 和站点地址。使用 HTTPS 时产物名为 `comer-darwin-<arch>`。安装包内置 Platform、Chat、Admin、Canvas，从受限的 `app://platform` 协议加载 ASAR 资源，仅将 `/api/*` 流式转发给构建时固定的网关。登录和 API 使用同一站点，运行时环境变量与参数不能修改它。站点配置缺失或无效时停止启动。当前包通过 ad-hoc 签名校验，尚未使用 Developer ID、hardened runtime 或 Apple 公证，仅供内部安装验证。

首次登录点击“使用浏览器登录”，在系统浏览器核对账号和团队后允许本机访问。已在 Web 登录可直接确认。Desktop 和 CLI 在同一 macOS 用户、运行目录及平台地址下[共用原生凭据](../../docs/ADR/single-sign-on.md#原生客户端浏览器授权)。关闭应用保留登录。原生客户端退出会清除本机凭据。Web 或原生客户端退出都会请求撤销这次登录，关联客户端在核验或续期时发现失效。其他独立登录和会话历史保留。通过桌面菜单退出时，若平台撤销请求失败，页面会提示检查登录状态。

主动续期遇到临时网络故障时，仍有效且未被拒绝的令牌可以继续使用。团队切换被拒后，原团队的有效登录仍可查看历史、发送消息和停止执行。

登录后，Desktop App 与 Web 共享云端会话、历史、Artifact/视频 inspector 和 `/conversations/*` 路由。桌面端新会话 editor 通过上下文栏选择“此计算机”或“云端”，本地模式再选择经过 native 授权的项目。云端继续使用统一 Conversation/Storage 上传；本地 `+` 选择的文件作为受限 AI SDK `file` parts 进入本地 Session，不创建云端 conversation 或 Storage 文档。

新建本地会话默认选中最近使用的可用项目。项目目录被移走或删除后，重新加载项目列表会跳过它，原有会话仍可从“最近”打开。若发送前目录已失效，请重新选择项目。

本机 App Server 依据 journal 中的父子归属向客户端发布交互会话。委派任务的进度通过父会话与任务标识读取，子会话的独立消息流和状态留在宿主内部。Chat 侧栏在“最近”上方按项目分组展示本地会话，“最近”按更新时间合并本地与云端会话。同一本地会话在两处共用路由、操作菜单和删除结果。会话通过 `/local/:id` controller 打开，但复用 `ConversationSessionView`、`ChatStream`、`ChatPrompt` 与 composer controls；不恢复工作区/文件侧栏、第二套会话 UI 或 Desktop inspector。

本地会话与[独立 CLI](../cli/README.md)共用[本地 App Server](../../docs/ADR/local-app-server.md)。默认根目录为 `~/.comer`，可用 `COMER_HOME` 指定绝对路径。Electron 配置、缓存和应用日志在 `desktop/`，原生登录在 `auth/`。相同运行目录、平台、用户、租户与工作区对应一份 `sessions/<scope>/local.sqlite`。Desktop 不打开数据库。无历史格式导入或自动迁移。新建本地会话时，首条消息与会话记录一起提交，未提交的草稿不出现在历史中。

选择「此计算机」时，默认复用日常 Chrome 的登录状态。需要临时窗口时，请明确说明要隔离或以未登录状态测试。先在 Chrome 144 或更高版本打开 `chrome://inspect/#remote-debugging`，开启远程调试。保持 Chrome 运行，把目标页完整网址发到普通会话，在 Chrome 提示时允许本次连接。已有匹配标签会原地接管，找不到时在同一浏览器新建。操作打开单个新标签时，助手可跟随新页并切回原页。多个候选先核对任务标签。查看列表不会切换页面。任务结束后保留标签。Comer 通过本机监听进程查找 Chrome，无需授予完全磁盘访问权限。没有找到日常 Chrome 的调试端口时使用临时窗口。云端会话在沙箱内运行无头 Chromium。详见[走查示例和数据边界](../cli/README.md#浏览器走查)。

[浏览器扩展](../../packages/agent-plugins/plugins/browser/index.ts)和桌面操作各自按任务加载。需要巡检时再读取指南，实际操作按会话授权模式审批。打开页面后，助手优先把已知步骤合并执行。展开对话中的 `code_mode`，可在结果的 `data.steps` 查看已完成的操作。点击问题描述中带图片图标的链接可打开原图。其余截图可在文末展开「其他图片」查看。本机目标窗口最小化后仍会继续渲染，网页可能报告窗口可见且已聚焦。助手会等待弹窗出现、按钮启用或遮挡消失。默认等待 2 秒，已知加载较慢时可指定更长时间。执行时能看到当前步骤和等待原因。需要看清操作过程时可说“用演示模式操作”，启用曲线移动、临时轮廓提示、平滑滚动和逐字输入。若开发时本机服务仍在运行旧版，请先等任务结束，退出共用该服务的 CLI 和桌面应用，再运行 `just app`。云端额外提供工作区已启用的能力，画布上下文由画布宿主授权。

打开 Markdown 或 HTML 报告时，配图按报告所在目录查找。例如 `report.md` 和 `report.html` 旁有 `shots/view.png`，Markdown 图片地址可写 `./shots/view.png`，HTML 可写 `<img src="shots/view.png" alt="截图">`。本地报告目录里的图片可以沿用前几轮的截图副本。引用目录外的截图或编写云端报告时，在同一条回复里发布报告与配图。预览不会改写原文件，移动报告时请保留图片目录。

本地会话默认操作当前 Mac。在对话中说“打开计算器，算 7 × 6”。首次缺少辅助功能权限时，点「打开系统设置」，在「隐私与安全性 → 辅助功能」（macOS 27 起为「设备控制和数据访问」）开启 Comer。若列表中没有它，勾选「同时在访达中显示 Comer.app」，将选中的应用拖入列表。按系统提示重启后，回到对话说“继续”。查看权限状态、读取控件和点击都不需要录屏。实际截取窗口时，缺少权限才会提示开启「录屏与系统录音」。也可以选择「稍后再说」。

计算器等窗口的已知按钮可以用 `desktop__sequence` 连续点按。请核对窗口和顺序，需要审批时仅批准本次。同名按钮或窗口变化会中止操作，先核对当前结果再继续。

若已经授权仍收到提示，先保存工作，退出共享本机服务的 Comer CLI 和桌面应用，再先运行 `just app`，让桌面应用启动本机服务。详见[本机授权与使用](../cli/README.md#操作本机-mac)。操作会影响自己的鼠标、焦点、剪贴板和应用。云端会话无法控制这台 Mac。

本机 App Server 经 Gateway 使用 IAM 登录、AI Gateway 模型及额度、Tools 搜索及媒体、Storage 授权上传。会话、审批与评分在本机分区保存。打开云端会话走独立的 Chat 路径。验证[双向隔离](../../docs/ADR/client-resource-boundaries.md#两条业务路径的依赖边界)时阻断另一侧业务出口，从打包客户端冷启动。

模型流断开时显示脱敏错误。只有在正文、推理与工具协议输出之前，[共享策略](../../packages/runtime-core/src/execution/model-port/call/retry.ts)才会对明确的暂时失败重试，最多五次。每次独立预占，已发送但结果未知的尝试按平台规则保守结算。已产生语义输出后不会自动重放。

只支持 macOS 本地执行。managed 命令和文件 helper 使用 Seatbelt；`:workspace` 可修改所选项目的源码、构建产物和普通配置，[共享权限策略](../../packages/runtime-core/src/execution/policy/permissions.ts)列出的项目元数据目录默认只读，但不能读写 Desktop 控制目录，命令网络默认关闭。`:danger-full-access` 仍经过共享 `ExecPolicy` 与危险命令 admission，并编译为 disabled profile，其命令由 native supervisor 以当前 macOS 用户直接启动，不再施加 Seatbelt；因此文件、Unix socket、本机端口、Keychain、网络和其他用户资源与同一用户 shell 一致。普通复合 shell 在当前权限下执行。在受管模式下，Agent 会收到提示，使用 Chrome 或 Chromium 验证页面时，即使带有 `--headless`，也应单独为浏览器启动命令申请 `require_escalated` 并使用临时 `--user-data-dir`。验证结果以进程退出码和实际产物为准。命令继承登录 shell、真实 `HOME` 与 `TMPDIR`；安装到用户目录或 Homebrew 的 CLI 会对用户后续终端真实生效。terminal/process service 属于当前 Turn，命令完成、取消、Turn 结束或父进程退出后清理，后续 Turn 不能续接旧句柄。文件保存使用内容 hash 检查冲突，不静默覆盖外部编辑；外部编辑器不参与本应用队列，因此这不是对所有本机进程的文件系统事务。

“请求批准”把 reviewable action 交给用户；“帮我批准”使用无工具、不可改变执行 authority 的独立 reviewer 自动批准或拒绝，并把不确定动作转给用户；forced deletion 等人工专属规则始终由用户确认。reviewer 故障不会放行动作。“完全访问权限”解除 Runtime command sandbox，但仍保留进程管理生命周期和最终危险命令 admission。

重载页面解除渲染订阅。退出 Desktop 只会释放该连接。同一分区还有 CLI 时，执行和文件监听继续。最后一个客户端离开时宿主收尾。显式停止携带当前轮次标识，绝不撤销已经落盘的修改。项目文件写入仍检查内容 hash。

本地 worker 崩溃后由 App Server 尝试替换。收到恢复事件后重新打开会话。在途请求失败后应先查看已提交结果。本地服务不可用时，平台登录、续期和云端会话仍可使用。重开本地会话会重新连接，失败的本地操作不会自动重放或转交云端。

云端与本地使用同一套 [Agent 内核](../../docs/ADR/agent-runtime.md)。桌面窗口、登录、目录选择、原生确认、文件预览与 IPC 在本包内。模型传输、SQLite、沙箱、工具审批、子任务和恢复由 [runtime-local](../../packages/runtime-local/src/server.ts) 统一持有。

插件 catalog/release/installation/activation 与凭据边界见 [Agent plugin ADR](../../docs/ADR/agent-plugins.md)。

## 发行验收 TODO

- [x] 安装包内置 Platform 与 MFE 前端资源，使用受限自定义协议和固定 API 网关，并保持同一 preload capability 契约。
- [ ] 完成签名、公证、更新签名与升级回滚验收，并在支持的 macOS/架构矩阵上复测 managed Seatbelt、disabled native launch 和后台进程回收。原生 supervisor 只在 managed 分支使用 macOS sandbox SPI 并逐次探测能力；不能将单机测试视为所有系统版本的保证。

当前打包命令生成资源自包含、ad-hoc 签名的内部安装包；它不代表已通过 Developer ID 签名、Apple 公证、真实 provider 联通或所有支持系统版本验收。

在 macOS 上运行 `just test client/desktop`、`just test shared/runtime-local`、`just test frontend/chat`、`just build desktop` 和 `just build chat`。其他平台跳过原生测试。

架构决策见 [本地/云端执行模式 ADR](../../docs/ADR/sandbox-execution-modes.md)。
