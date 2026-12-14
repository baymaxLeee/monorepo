# 本地 CLI

在 macOS 上用终端执行一次任务，或加入 Desktop 已打开的会话。需要平台账号、活跃工作区、网络和一个有权使用的模型。独立发行目录自带 Node、App Server、worker、文件 helper、supervisor 和 macOS 剪贴板组件，运行时无需 Electron。

## 在任意目录启动

首次在仓库根目录运行 `just install-cli`。它构建 CLI 并把 `~/.local/bin/baymax` 链接到 `apps/cli/dist/baymax`，遇到其他同名文件会停止。确保 `~/.local/bin` 在 PATH 中。修改源码后运行 `just build cli`，下次启动就会使用新版本。

本地调试使用 `just dev` 启动平台。已有 `just app` 在运行时，直接复用它启动的平台。另开终端，进入希望助手处理的目录。

```sh
cd /path/to/project
baymax
```

输入平台账号和密码，选择模型后在底栏核对项目目录。输入密码时屏幕不会显示字符。新会话默认授权助手读写启动目录，进入子目录启动就用该子目录。要选择其他项目，可传 `--workspace DIR`，相对路径从启动目录解析。`resume` 和 `exec --session` 始终沿用原会话绑定的项目。

## 命令与登录

```sh
baymax --help
baymax list
baymax chat --workspace ./server --account alice
baymax resume
baymax resume SESSION_ID
baymax exec --session SESSION_ID "总结刚才的修改"
baymax exec --provider my-provider --json "检查测试"
baymax stop SESSION_ID --turn TURN_ID
```

未指定 `--origin` 时使用 `http://localhost:3000`。远程平台使用 HTTPS。每次调用独立登录，密码在终端隐藏输入。脚本使用 `--account ACCOUNT --password-stdin` 从标准输入第一行读取密码。访问令牌和用于续期的 Cookie 只保存在当前进程。登录身份、平台地址和本地运行目录都相同，才能看到另一端的本机会话。

独立发行时保留整个 `apps/cli/dist` 目录及许可文件，通过绝对路径运行其中的 `baymax`，或将该目录加入 PATH。执行时无需仓库、just 或系统 Node。

## 交互式终端

直接运行 `baymax` 等同于 `baymax chat`。指定 `--provider ID` 可以跳过模型选择。初始设置是请求审批和中等推理强度。运行 `baymax resume SESSION_ID` 可加入另一端的任务，查看已保存的消息、当前输出和待处理请求。单独加入不会启动新一轮。

### 阅读和设置

默认全屏，输入区固定。用滚轮和 PageUp、PageDown 浏览，Ctrl+Shift+↑↓ 跳转消息，Ctrl+End 回到底部继续跟随输出。Ctrl+Shift+F 搜索屏幕文稿，Enter 和 Shift+Enter 切换匹配，Esc 返回。组合键需要终端支持。用 `--tui-mode regular` 启动可使用终端原生滚动。

在 `>` 后输入消息。输入 `/` 查看命令，继续输入会过滤列表，如 `/mo` 匹配 `/model`。用 ↑↓ 选择，Tab 补全，Esc 收起。候选列表打开时，Enter 和 Alt+Enter 都会执行选中的命令名。选中的是参数或路径时，两种按键都只补全，确认内容后再发送。`/hotkeys` 显示快捷键。

自定义快捷键和主题放在 `~/.monorepo-agent`，也可用 `MONOREPO_AGENT_HOME` 指定运行目录。启动时读取，`/reload` 可以在保留草稿的情况下重新加载。

- 将[快捷键](src/core/keybindings.ts)写入 `keybindings.json`。例如 `{"app.session.resume":"ctrl+r","app.tools.expand":["ctrl+o","alt+o"]}`。值为按键或按键数组，空数组取消绑定。`app.session.new`、`app.session.resume`、`app.session.tree` 和 `app.session.fork` 默认不绑定。未知操作和无效键值会跳过，文件无法解析时提示错误并使用默认值。
- 将主题放在 `themes/*.json`，可以复制[深色主题](src/modes/interactive/theme/dark.json)并修改 `name` 和 `colors`。`appearance` 和 `vars` 可选。内置名称保留，无效主题会跳过。编辑当前主题时自动刷新，文件暂时无效时保留上次配色。删除所选主题后执行 `/reload` 会恢复系统主题。

输入 `/settings` 打开设置，输入关键词筛选，Enter 切换选项或进入子菜单，Esc 返回。设置在本次进程中生效，切换会话时保留。

- `TUI mode` 在全屏和普通模式之间切换。全屏可调滚动条、滚轮速度和选中即复制。`Fullscreen exit output` 默认在退出时留下文稿，也可以只显示恢复命令。
- `Theme` 支持系统、深色、浅色和自定义主题。上下移动可预览，Enter 选用，Esc 还原。`automatic` 可为浅色和深色终端分别选主题。终端未报告颜色时，系统主题使用默认背景和索引色。`NO_COLOR=1 baymax` 可关闭主题配色。
- 可以控制思考显示、Mermaid 渲染时机、硬件光标、编辑和输出留白、补全条数、收缩时清空余行及终端进度。支持图片的终端还可以设置行内图片显示和宽度。

用户消息和回复随生成进度排版，相邻公开思考片段合并显示，支持 Markdown 标题、粗体、列表、语法高亮、链接和表格。Mermaid 默认随生成渲染成字符图，宽度不足或无法排版时保留源码。底栏显示项目、可用的 Git 分支、会话标题、模型、推理强度、审批模式和上下文用量。

编辑器上边框显示本轮已用时间，例如 `Working (1m 47s • esc to interrupt)`。窄窗口优先保留时间。等待处理时隐藏工作指示，恢复后计时包含等待时间。自动压缩和模型重试时分别显示 `Auto-compacting` 和 `Retrying` 及重试次数。宿主未提供开始时间时省略计时。

| 操作 | 交互方式 |
| --- | --- |
| 展开或收起一轮 | 成功后默认收起执行过程，保留最终回复、来源和附件。失败或停止时保留部分输出。整轮用时以宿主返回的时长为准，纯文本回复也会显示。全屏单击“执行过程”行切换当前轮次，靠近底部展开会滚动到能看到步骤的位置。支持鼠标移动上报的终端会高亮悬停行。两种模式都可用 Ctrl+O 统一切换所有轮次和工具详情 |
| 查看工具 | 参数和结果在同一个位置更新。全屏单击工具可以切换该项详情。命令旁的 `Elapsed` 或 `Took` 表示单条命令的耗时。命令输出紧随其后，默认预览末尾五个屏幕行。代码执行预览开头十行代码和五行输出。读取成功时展开可看正文，写入预览前十行。补丁展示请求的差异。其他工具显示公开参数和结构化结果 |
| 查看思考 | 在执行中或已展开的轮次中，Ctrl+T 切换公开思考的可见性。全屏也可单击单个思考块 |
| 查看会话 | `/session` 显示会话标识、项目、模型和宿主统计的上下文用量、自动压缩阈值、压缩状态与分类占比。估计值带“约” |
| 复制 | `/copy` 或 Ctrl+X 复制最近回复的 Markdown 原文。全屏默认在选中后复制，关闭自动复制后 Ctrl+X 优先复制选区 |

### 输入和控制

| 操作 | 交互方式 |
| --- | --- |
| 编辑消息 | Enter 发送，Ctrl+J 换行，↑ 调回上一条输入。文件读取失败时修正草稿再发送。Ctrl+G 用 `$VISUAL`、`$EDITOR` 或 nano 编辑草稿，仍需 Enter 发送 |
| 选择模型 | Ctrl+L 或 `/model` 打开模型列表，输入名称或 ID 筛选，PageUp 和 PageDown 翻页。`/model 关键词` 预填搜索，精确匹配 provider ID 时直接切换 |
| 设置循环范围 | Ctrl+P 和 Ctrl+Shift+P 切换模型。`/scoped-models` 在当前会话内限定并排序候选，Enter 切换，Ctrl+A 全选，Ctrl+X 清空，Option+↑↓ 排序。选中部分模型时，`/model` 中 Tab 可在范围内和全部模型之间切换 |
| 调整推理强度 | Shift+Tab 循环切换，或用 `/thinking` 或 `/thinking high`。支持 none、minimal、low、medium、high、xhigh、max。实际可用性由模型决定 |
| 切换审批模式 | `/permissions` 选择请求批准、帮我批准或完全访问。完全访问允许以本机用户身份在项目外操作，需要二次确认 |
| 回答提问 | 自动显示问题。逐题选择推荐项或自己填写，最后一题完成才提交。Esc 暂缓，`/respond` 重新打开 |
| 批准或拒绝 | 核对请求和工具输入，用 ↑↓ 或 j、k 选择后按 Enter。文件权限可选择允许本轮、允许本会话或拒绝。未选择时直接回车不会授权。提交失败后可重新选择仍待处理的请求。已在 Desktop 处理的请求随事件关闭 |
| 追加指令 | 运行时按 Enter 或用 `/steer 文本` 补充当前轮次，待投递时显示 `Steering`。按 Alt+Enter 把新任务排到下一轮，等待时显示 `Follow-up`。即使当前轮次失败或被停止，排队任务也会继续。空闲时两种按键均直接发送。未送达时会单独提示 |
| 停止与离开 | `/stop` 只停止当前观察到的轮次。运行中按 Esc 也可停止，补全菜单打开时 Esc 先关闭菜单。输入 `/quit` 离开。编辑器中 Ctrl+C 清空草稿，500 毫秒内再按一次退出。Ctrl+D 在空草稿时退出。退出时显示 `baymax resume` 命令。还有同分区客户端时任务继续，最后一个客户端离开时宿主收尾 |

Ctrl+V 依次尝试粘贴文件、位图和文本。全屏右键粘贴文本。macOS 的 ⌘V 由终端处理。截图暂存为私有 PNG，切换会话或正常退出时清理。拖入文件和图片后，草稿里显示可编辑的 `@路径`。删除引用即可移除附件。已发送的图片在会话里以编号标明位置。

终端把拖放作为粘贴事件传入。一次粘贴的内容全是文件路径时，效果与拖放相同，支持绝对路径、带引号或反斜杠转义的路径和 `file://` 地址。普通段落里提到的路径保留为文字。手动指定附件用 `@./文件名`，路径含空格时用 `@"./项目 说明.md"`。交互会话的相对附件路径以会话工作区为准。PATH 中有 `fd` 时可用 `@` 模糊补全文件名。附件按原位置和文本混排，最多 8 个普通文件，每个不超过 10 MiB。项目内文件使用相对引用，项目外文件复制到会话私有目录。模型请求可能发送文件引用、图片和工具读取到的内容。页面专属交互仍需在 Desktop 完成。

### 会话导航

运行 `baymax resume` 或在对话中输入 `/resume [关键词]` 打开会话列表。Tab 切换当前项目和全部项目。输入查询后按标题、项目、ID 和消息正文查找，支持模糊匹配、双引号短语和 `re:表达式`。Ctrl+S 切换相关度和时间排序，Ctrl+P 显隐会话 ID，Ctrl+N 只看已命名会话。Enter 加入，Esc 返回。切换失败时保留原会话。

在会话列表里按 Ctrl+D 请求删除选中会话。查询为空时也可按 Ctrl+Backspace。按 Esc 取消，按 Enter 确认。确认后宿主会停止该会话，永久删除会话历史和托管的附件。列表中不能删除当前正在查看的会话。

- `/new` 在当前项目新建会话，沿用模型与推理强度，审批模式重置为请求批准。
- `/clone` 从当前回答复制会话。`/fork` 选择历史用户消息，把它之前的路径复制到新会话并将选中消息的文字放回草稿。选第一条时创建空会话。需要重新添加该条消息的附件。
- `/tree` 或空草稿下双击 Esc 打开会话树。输入文字检索，Ctrl+U 只看用户消息，Ctrl+X 复制所选内容。其他分支显示宿主提供的时间和标识。Enter 切换到所选回答或候选分支。选择当前路径上的用户消息会回到前一个回答并恢复文字草稿。第一条消息用 `/fork`。可在设置中修改双击 Esc 的操作。

分叉、复制和切换分支需要先结束当前轮次。恢复、选择和创建会话都不会自动发送模型请求。

## 脚本与管道

`exec` 创建新会话时需指定 `--provider ID`。默认标准输出只写回复，标准错误写会话标识和诊断。`--json` 把列表、会话、状态、文本和交互事件逐行写入标准输出。退出码 0 表示完成，2 表示等待人工处理，1 表示请求、执行或连接失败。脚本停止要求明确指定目标 Turn。连接丢失时先用 `resume` 核对结果，避免重复执行。

`chat` 和 `resume` 使用管道或 `--json` 时按行收发，不绘制终端菜单。新建时需指定 `--provider`，恢复时需指定会话 ID。用 `/choose 交互ID 选项ID` 提交选项，用 `/answer 交互ID 回答` 处理提问，多题依次用 `|` 分隔。普通路径视为文字，显式的 `@./文件名` 会作为附件提交。

[产品边界](../../docs/ADR/client-resource-boundaries.md) · [宿主与存储](../../docs/ADR/local-app-server.md) · [会话交互](../../docs/ADR/local-session-clients.md)

运行 `just test client/cli` 验证独立启动和伪终端键盘交互，`just test client/desktop` 验证跨端审批，`just test shared/runtime-local` 验证本地执行、恢复和隔离。
