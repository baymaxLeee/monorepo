# Web、Desktop 与 CLI 的资源边界

**已采纳。** Web、Desktop 与 CLI 是三个产品入口。本地与云端分别持有会话数据和执行权。两个宿主复用同一套 Agent 内核。两端同时加入本地 Session 时共享正在运行的执行及其输出。

**决策键**　用户换一个入口，哪些会话、运行中的任务和资源权限应该跟随？

## 从一个任务看边界

用户只安装 CLI，在项目目录运行 `comer`，登录后发起一次修改。执行到一半打开 Desktop，选中这条会话，立即看到已生成的内容、最新进度和待批命令。用户在 Desktop 批准，CLI 看到审批已处理和后续输出。退出最初发起任务的 CLI，Desktop 仍能观察或停止当前任务。下次从任一端打开，都能看到同一份结果。

整个过程只有一个本地 Session。打开第二个客户端不创建分叉，不改变运行中的 Turn，不重复推理、计费、启动命令或申请权限。反过来由 Desktop 发起，CLI 中途加入，行为相同。两个客户端还可以在同一个项目中分别创建不同 Session。

## 产品矩阵

| 目标入口 | 本地 Session | 云端 Session | 入口独有的职责 |
| --- | --- | --- | --- |
| Web | 无本地发现、连接或操作能力 | 通过现有产品会话访问 | 浏览器交互 |
| Desktop（Electron） | 创建、加入、操作、重连 | 复用 Web 的云端路径 | 原生目录选择、受限桥接、图形界面 |
| CLI | 无需安装或启动 Electron 即可登录、授权项目、创建和加入 | 当前命令面只操作本地会话 | 终端交互、脚本输入输出、退出状态 |

CLI 独立于桌面应用安装和运行。两端通过系统浏览器复用 Web 身份，按平台和运行目录[共享本机登录](single-sign-on.md#原生客户端浏览器授权)。两端当前都需要平台身份、网络、模型授权和额度。[桌面登录](../../apps/desktop/electron/platform-session.ts)和续期只依赖平台身份，本地连接按需建立，失败只影响本地能力。本机执行只支持 macOS。运行环境不可用时明确报错，不能自动切换云端执行。

## 两条业务路径的依赖边界

Desktop 的[会话侧栏](../../apps/frontend/apps/chat/src/components/ChatConversationSidebar.tsx)同时读取云端和本机的会话摘要，按更新时间合并展示。侧栏和新建页共用[路由匹配](../../apps/frontend/apps/chat/src/hooks/useConversationLocation.ts)，从本地详情或带 `location=local` 的新建页继续新建时保留本地选择，尾斜杠和大小写遵循路由规则。打开会话后，正文和操作只由该会话的宿主提供。共享源码分别打包，平台接口分别鉴权。禁止借用对方的服务、队列、数据库或凭据，失败不切换路径。

```mermaid
flowchart LR
    W[Web] --> C[Gateway → Chat]
    D[Desktop] -->|云端| C
    D -->|本地| L[Local App Server]
    T[CLI] --> L
    C --> R[Cloud Runtime]
    R --> P[(PostgreSQL)]
    L --> S[(本机 SQLite 与附件)]
    R -. 包依赖 .-> K[共享内核与模型适配库]
    L -. 包依赖 .-> K
    L --> G[Gateway 用户入口]
    G --> A[AI Gateway]
    R -->|内部授权| A
    G --> I[IAM / Admin 公共能力]
    G --> M[Tools 搜索与媒体]
    R --> M
    M --> A
    M --> F[Storage]
```

图示模型与媒体主链。云端授权和文件访问仍按各自的服务契约进行。公共服务必须能够在两套业务宿主均未启动时独立提供能力。相同模型、目录记录、身份和计费规则不授予跨路径读写权。

| 场景 | 可验证的不变量 |
| --- | --- |
| 本地独立启动 | 清空客户端缓存，阻断 Chat、云端 Runtime、Sandbox 及其持久化，CLI 与打包 Desktop 都能登录、选模型、创建、续聊、执行工具、审批、停止和恢复。桌面侧栏的云端摘要请求可以独立失败。本地会话的历史、评分、插件与媒体仍能独立工作 |
| 云端独立启动 | 无本机 App Server、SQLite 或原生桥时 Web 正常运行。Desktop 云端请求不等待本地握手或访问本机目录 |
| 同时使用两种模式 | 两端摘要分开分页，使用来源和会话 ID 区分同名记录。评分与执行按位置分开处理。任何一端失败都不得在另一端重建请求、继续原 Turn 或代为审批 |
| 平台依赖故障 | 按能力拒绝操作。网络、IAM 或模型服务不可用会影响需要它们的路径，不能宣称支持离线推理 |

[本地 HTTP 出口](../../packages/runtime-local/src/host-runtime.ts)只接受[固定平台路径](../../packages/runtime-local/src/auth.ts)。详见[采样](sandbox-execution-modes.md#本地推理与-provider-凭据)、[本机宿主](local-app-server.md)和[工具操作](durable-execution.md)。

## 会话归属与数据流

| 事实 | 谁负责 | 换端时的结果 |
| --- | --- | --- |
| 云端会话与执行 | Chat 管理产品元数据和映射，Cloud Runtime 管理 Session、journal、云端工作区和沙箱 | 按身份重开同一云端会话。从项目目录启动 CLI 也不授予云端本机目录权限 |
| 本地历史与执行 | Local App Server 独占该分区的会话写入、工具执行和恢复 | 两端看到同一历史、分支、设置、项目、工具结果和审批。换机器、运行目录或身份分区不携带这些数据 |
| 本地项目与附件 | 项目原目录是文件内容权威，宿主管理目录授权和会话私有附件 | 继续会话沿用已绑定项目。当前终端目录不同要明确显示实际目标，不静默改绑或扩大权限 |
| 模型与平台能力 | IAM 管身份，Chat 和 Canvas 签发云端资源授权，本机 worker 提供内置浏览器工具，AI Gateway 管模型、密钥与计量 | 允许发出必要上下文，可能含代码、图片、工具结果和显式选用的媒体素材。按[本地与云端执行规则](sandbox-execution-modes.md)处理传输与留存 |
| 界面状态 | 各客户端 | 草稿、光标、滚动位置、终端宽度和面板展开状态各自保留。不能用界面缓存恢复执行 |

会话创建时确定本地或云端归属。资源定位必须包含归属和身份上下文，不能凭裸 ID、同名项目或相同路径合并。重连、分叉、切换入口、登录同一账号都不隐式迁移会话、同步项目或授予另一种执行环境的权限。没有本机到 Web 的反向控制通道。

## CLI 的用户行为

[CLI 入口](../../apps/cli/src/cli.ts)启动[命令行应用](../../apps/cli/src/main.ts)，解析命令、登录，首次提交或显式访问历史时才连接本地宿主。[会话流](../../apps/cli/src/core/session-stream.ts)把同一份会话快照和原生消息增量交给[交互界面](../../apps/cli/src/modes/interactive/interactive-mode.ts)或[脚本输出](../../apps/cli/src/modes/print-mode.ts)。用法、认证和退出状态见 [CLI 说明](../../apps/cli/README.md)。

- **交互模式**。运行 `comer` 通过浏览器授权或复用本机登录后进入草稿，首次发送时才创建会话，自动选用工作区默认对话模型。底栏显示当前项目、模型和推理强度。首次发送时默认授权启动目录，也可用 `--workspace` 改选项目。支持多题问答、审批、模型与权限选择、粘贴图片、拖入文件混排以及运行中追加指令。具体规则见[交互式终端](local-session-clients.md#交互式终端)。页面专属工具仍由 Desktop 完成。
- **继续会话（resume）**。交互终端在启动时和会话内都可通过标题、项目或标识搜索既有会话，按需读取快照检索正文，确认后才加入。脚本必须提供会话标识。空闲时查看历史，运行时加入实时流，等待时展示未解决事项。继续会话本身不提交输入。`/tree` 切换本会话的已保存回答。`/fork` 和 `/clone` 创建独立会话，新会话仍由同一本地宿主管理。
- **脚本模式（exec）**。一次提交对应一个可定位的操作，终端输出与诊断分离。应能区分成功、失败、取消、等待人工处理和连接中断。遇到必须人工回答的交互时不代答、不自动放权，返回可重新连接的会话标识及待处理状态。客户端停止等待不能被报告为任务成功。
- **退出与停止**。退出释放本端连接。显式停止针对用户看到的那一轮，结果同步给全部订阅者。最后一个客户端退出时宿主收尾。

## 安装与独立性

三个入口使用产品标识 `comer`，界面显示 Comer。桌面应用名为 `Comer.app`，标识为 `com.comer.desktop`。桌面应用与 CLI 共用[本机运行目录](local-app-server.md)。

[Desktop 启动](../../apps/desktop/electron/embedded-platform.ts)按 [Electron 的启动方式](https://www.electronjs.org/docs/latest/api/process#processdefaultapp-readonly)确定站点来源。`just app` 默认[启动或复用本机开发栈](operations.md#数据与启动)，就绪后打开 Desktop。页面、登录与 API 使用[同一站点](single-sign-on.md#用户切换入口时会发生什么)。[安装包](../../apps/desktop/scripts/package.mjs)从 `app://platform` 读取内置页面，浏览器授权、凭据分区与 API 使用包内同一个固定站点。缺失或无效的包内配置会阻止启动，避免意外接入开发站点。

[主进程](../../apps/desktop/electron/main.ts)在 Electron 就绪前注册支持 Fetch 和 CORS 的 `app` 协议。开发时页面跨源读取本机图片，仅 `app://platform/__desktop_preview__/` 下的临时预览地址对本次启动的页面来源返回跨域许可，不携带凭据。主进程核对请求来源和[文件身份](../../apps/desktop/electron/local-preview.ts)。安装包内置页面同源读取。见[来源测试](../../apps/desktop/test/embedded-platform.test.ts)和 [Electron 图片解码测试](../../apps/desktop/test/electron-smoke.mjs)。

CLI 的 [npm 包名](../../apps/cli/package.json)为 `@comer-ai/cli`，命令为 `comer`。本地开发用 `just install-cli` 将 `~/.local/bin/comer` 链接到构建产物。`just cli-package` 在[独立临时目录](../../apps/cli/scripts/package.mjs)复用相同构建，生成限定 macOS 和当前 CPU 架构的 npm 压缩包。安装包自带运行时，安装时无需下载内部 workspace 依赖。

CLI 与 Desktop 各自产出完整的本地执行资源。[CLI 构建](../../apps/cli/scripts/build.mjs)将当前 macOS 架构的原生剪贴板组件随独立 Node 发行，终端按需加载，脚本命令不读取系统剪贴板。安装路径、启动顺序、窗口和进程 ID 不参与会话寻址。两端可以分别发布、更新和卸载。客户端版本可不同，共用运行中的宿主要求[本地协议](../../schemas/desktop/app-server.ts)版本一致。[本机宿主](local-app-server.md#冷启动和排他)在持锁期间独立保留工作进程需要的文件。

排除按入口各建一套本地历史再同步的做法。这会产生两个审批与执行来源，也无法让后加入的一端看到正在运行的工具。同机共享的代价是必须协调宿主启动、身份、版本和故障恢复。跨设备接续本地会话、远程访问本机和本地云端双写不在本设计范围内。

## 代码所有权

| 产品或共享包 | 代码责任 |
| --- | --- |
| [CLI](../../apps/cli/src/main.ts) | 独立 Node 产品，按终端命令选择交互、单次执行或管理操作 |
| [Desktop](../../apps/desktop/electron/main.ts) | 独立 Electron 产品，加载或内置 Web 资源，通过受限桥接访问本机服务 |
| [云端 Web](../../apps/frontend/AGENTS.md) | Platform 加载业务微前端。跨应用身份和事件经 `@repo/shared/platform` 共享 |
| [云端服务](../../apps/backend/services/runtime/src/application/agent/runs/run.ts) | Chat 持有产品会话，云端 Runtime 执行并持久化 |
| [本地运行时](../../packages/runtime-local/package.json) | 公开客户端子入口、构建资源和本地服务。Node 进程独立于渲染和终端生命周期 |
| [内核](../../packages/runtime-core/src/index.ts) | 两个宿主调用同一 Session Program，产品入口不能自行创建另一份执行器 |

CLI 与 Desktop 位于 `apps/` 下，分别有自己的 manifest、构建入口、测试环境和发行资源。客户端和本机服务无需依赖微前端 workspace。生成资源由 `schemas/` 管理。协议类型不能把内核依赖引入浏览器。

| 要评审的问题 | 设计与验收依据 |
| --- | --- |
| 谁可以打开本地库、持有进程、接管任务？ | [本地共享宿主、身份与生命周期](local-app-server.md) |
| 两端同时发送、审批或停止会怎样，如何避免漏掉下一轮？ | [本地 Session 的多客户端交互](local-session-clients.md) |

[独立命令测试](../../apps/cli/test/clients.test.ts)和[跨端审批测试](../../apps/desktop/test/electron-smoke.mjs)使用临时本机目录和模拟平台核对会话、输出及实际文件。发布前还需在真实平台复验安装、权限、签名和多版本部署边界。
