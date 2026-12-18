# Comer CLI

在 macOS 终端独立使用 Comer，也可以接续 Desktop 打开的本地会话。登录只需要能访问 Comer Web 平台。执行任务还需要有效的工作区和有权使用的模型。发行包自带 Node、App Server、worker、文件助手、supervisor 和 macOS 剪贴板组件。

## 在任意目录启动

首次在仓库根目录运行 `just install-cli`。它构建 CLI 并把 `~/.local/bin/comer` 链接到 `apps/cli/dist/comer`，遇到其他同名文件会停止。确保 `~/.local/bin` 在 PATH 中。修改源码后运行 `just build cli`，下次启动就会使用新版本。

CLI 的 npm 包名是 `@comer-ai/cli`，安装后的命令是 `comer`。运行 `just cli-package [输出目录]` 可在本地打包，默认输出到 `apps/cli/release/`。生成的 `.tgz` 仅适用于与构建机相同架构的 macOS。把文件复制到目标机器后，运行 `npm install -g ./comer-ai-cli-<版本>.tgz`，将文件名替换为实际包名。打包命令不会发布到 npm。

进入希望助手处理的目录即可启动。无需安装 Desktop 或运行本地 Web 和后端服务。

```sh
cd /path/to/project
comer
```

首次在浏览器确认登录后，在底栏核对项目目录、模型和推理强度。空启动只恢复身份、准备界面和加载可用模型，不启动本地会话服务、不创建工作区或记录。调整设置和直接退出不留历史。首次消息被接纳时才创建会话。新会话默认授权助手读写启动目录，进入子目录启动就用该子目录。要选择其他项目，可传 `--workspace DIR`，相对路径从启动目录解析。`resume` 和 `exec --session` 始终沿用原会话绑定的项目。

## 命令与登录

```sh
comer --help
comer login
comer list
comer chat --workspace ./server
comer resume
comer resume SESSION_ID
comer exec --session SESSION_ID "总结刚才的修改"
comer exec --provider my-provider --json "检查测试"
comer stop SESSION_ID --turn TURN_ID
comer logout
```

首次在终端运行 `comer` 或 `comer login` 会打开系统浏览器。已有 Web 登录时，核对账号和团队后点击“允许登录”。否则先登录网页并选择团队。浏览器未打开时，在同一台电脑访问终端显示的链接。链接等待五分钟，Ctrl+C 可取消。

登录、续期、业务请求和退出都使用同一个 [Comer 平台](../../docs/ADR/single-sign-on.md)。当前默认地址为 `http://124.222.245.5:8080`，仅供受控测试，连接没有传输加密，请勿使用正式账号。开发联调时可在开发终端设置 `COMER_PLATFORM_URL`。例如，另行启动 `just dev` 后执行 `export COMER_PLATFORM_URL=http://localhost:3000`。其他远程站点必须使用 HTTPS。

Desktop 和 CLI 在同一 macOS 用户、运行目录及平台地址下[共用登录](../../docs/ADR/single-sign-on.md)。默认运行目录为 `~/.comer`，可用 `COMER_HOME` 指定。访问令牌、用户信息和续期 Cookie 保存在 `auth/<平台地址摘要>/session.json`，权限为 `0600`。同一系统用户可读取明文，请勿分享或提交。再次启动复用有效登录，到期前自动续期。若主动续期时网络中断或服务暂时不可用，CLI 会在原令牌仍有效且未被拒绝时继续运行并重试。

关闭终端或应用会保留登录。运行 `comer logout` 会删除本机共享凭据并请求 IAM 撤销本次登录。关联的 Web 和原生客户端均不能再续期。其他独立登录和历史保留。已签发的短期访问令牌可能继续有效至过期。文件损坏时退出仍会检查权限后删除文件，但没有续期凭据就无法远程撤销。撤销请求失败时终端会提示。要换账号，退出后运行 `comer login` 并在浏览器核对账号。Desktop 切换团队后，已运行的 CLI 需重新启动才能使用新团队。

脚本运行前先在同一用户、运行目录和平台下执行 `comer login`。非交互命令没有凭据时会提示先登录。标准输入只用于命令或会话内容。

独立发行时保留整个 `apps/cli/dist` 目录及许可文件，通过绝对路径运行其中的 `comer`，或将该目录加入 PATH。执行时无需仓库、just 或系统 Node。

## 交互式终端

直接运行 `comer` 等同于 `comer chat`。新建交互会话时自动使用当前工作区已启用的默认对话模型。未指定默认模型时，使用列表中第一个可用的对话模型。初始推理强度为 `medium`，权限为请求审批。可以用 `--provider ID` 指定模型，或进入后用 `/model` 和 `/thinking` 调整。

登录成功后，新对话直接显示静态像素狸花猫、comer 字标、版本和工作目录，可立即输入或粘贴。欢迎图跟随主题和对话滚动。`NO_COLOR`、Apple 终端和空间不足的窗口使用文字页头。

运行 `comer resume SESSION_ID` 可加入另一端的任务，查看已保存的消息、当前输出和待处理请求。单独加入不会启动新一轮。

### 阅读和设置

CLI 的菜单、快捷键提示、帮助和内置诊断使用英文。用户输入、模型回复、项目名称和宿主返回的消息保留原文。

默认全屏，输入区固定。用滚轮和 PageUp、PageDown 浏览，Ctrl+Shift+↑↓ 跳转消息，Ctrl+End 回到底部继续跟随输出。Ctrl+Shift+F 搜索屏幕文稿，Enter 和 Shift+Enter 切换匹配，Esc 返回。组合键需要终端支持。用 `--tui-mode regular` 启动可使用终端原生滚动。

支持应用标题的终端会在标签页显示 `会话标题 | 项目目录名`，例如 `⠋ 检查目录 | monorepo`。新草稿用 `comer` 作标题。恢复会话时，标签立即显示已保存的标题和当前状态。运行时左侧的符号会旋转，等待交互时显示 `[!] Needs input`，结束后只保留标题和目录名。会话标题可能含有首条消息的内容。共享屏幕时请留意标签栏。`/settings` 中的 `Terminal progress` 只控制终端提供的额外进度条。

如果 VS Code 的终端标签显示 `node`，可以在工作区的 `settings.json` 中设置 `"terminal.integrated.tabs.title": "${sequence}"`。这会让该工作区的终端标签采用程序发出的标题，已打开的标签也会更新。详见 [VS Code 终端标签设置](https://code.visualstudio.com/docs/terminal/appearance#_tab-text)。

在 `>` 后输入消息。输入 `/` 查看命令，继续输入会过滤列表，如 `/mo` 匹配 `/model`。用 ↑↓ 选择，Tab 补全，Esc 收起。候选列表打开时，Enter 和 Alt+Enter 都会执行选中的命令名。选中的是参数或路径时，两种按键都只补全，确认内容后再发送。`/hotkeys` 显示快捷键。

自定义快捷键和主题分别放在运行目录的 `keybindings.json` 和 `themes/` 下。启动时读取，`/reload` 可以在保留草稿的情况下重新加载。

- 将[快捷键](src/core/keybindings.ts)写入 `keybindings.json`。例如 `{"app.session.resume":"ctrl+r","app.tools.expand":["ctrl+o","alt+o"]}`。值为按键或按键数组，空数组取消绑定。`app.session.new`、`app.session.resume`、`app.session.tree` 和 `app.session.fork` 默认不绑定。未知操作和无效键值会跳过，文件无法解析时提示错误并使用默认值。
- 将主题放在 `themes/*.json`，可以复制[深色主题](src/modes/interactive/theme/dark.json)并修改 `name` 和 `colors`。`appearance` 和 `vars` 可选。内置名称保留，无效主题会跳过。编辑当前主题时自动刷新，文件暂时无效时保留上次配色。删除所选主题后执行 `/reload` 会恢复系统主题。

输入 `/settings` 打开设置，输入关键词筛选，Enter 切换选项或进入子菜单，Esc 返回。设置在本次进程中生效，切换会话时保留。

- `TUI mode` 在全屏和普通模式之间切换。全屏可调滚动条、滚轮速度和选中即复制。`Fullscreen exit output` 默认在退出时留下文稿，也可以只显示恢复命令。
- `Theme` 支持系统、深色、浅色和自定义主题。上下移动可预览，Enter 选用，Esc 还原。`automatic` 可为浅色和深色终端分别选主题。终端未报告颜色时，系统主题使用默认背景和索引色。`NO_COLOR=1 comer` 可关闭主题配色。
- 可以控制思考显示、Mermaid 渲染时机、硬件光标、编辑和输出留白、补全条数、收缩时清空余行及终端进度。支持图片的终端还可以设置行内图片显示和宽度。

用户消息和回复随生成进度排版，相邻公开思考片段合并显示，支持 Markdown 标题、粗体、列表、语法高亮、链接和表格。Mermaid 默认随生成渲染成字符图，宽度不足或无法排版时保留源码。

底栏只占一行，从左到右依次显示模型和推理强度、审批模式、上下文窗口和已用比例、工作目录和 Git 分支，例如 `my-model high • Request approval • Context 512k used 2.6% • ~/projects/demo (main)`。新会话按当前模型显示窗口大小，例如 `Context 512k 0% used`。模型列表仍在加载或没有该模型的窗口信息时显示 `Context 0% used`。收到宿主统计后，窗口大小和已用比例都以统计为准。恢复会话使用已保存的统计，缺少统计时省略用量。窗口变窄时先缩短或隐藏工作目录和分支，再精简用量。优先保留 `Full access` 等非默认审批模式和 `Needs input` 等状态。主题的 `colors.footerModel`、`colors.footerUsage` 和 `colors.footerWorkspace` 分别控制模型、用量和工作区的颜色。

编辑器上边框显示本轮已用时间，例如 `Working (1m 47s • esc to interrupt)`。窄窗口优先保留时间。等待处理时隐藏工作指示，恢复后计时包含等待时间。压缩时显示 `Compacting context`，模型重试时显示 `Retrying` 和重试次数。宿主未提供开始时间时省略计时。

运行或等待审批时，从 CLI 或桌面端修改模型、推理强度或审批模式，输入框上方会提示 `Settings will apply on the next model call`。模型采用这次配置后提示消失。压缩进度显示在输入框上边框。重试占用边框时，压缩提示移到输入框上方。没有提示时，输入框上方不预留空行。待投递的 Steering 和 Follow-up 另起一行。

额度不足等警告和执行错误显示在当轮输出末尾，恢复会话时仍可查看。错误消息跟随输出边距，警告保留一列缩进。终端关闭颜色时也能通过 `Warning` 和 `Error` 区分。

| 操作 | 交互方式 |
| --- | --- |
| 展开或收起一轮 | 成功后默认收起执行过程，保留最终回复、来源和附件。失败或停止时保留部分输出。整轮用时以宿主返回的时长为准，纯文本回复也会显示。全屏单击 `Steps` 行切换当前轮次，靠近底部展开会滚动到能看到步骤的位置。支持鼠标移动上报的终端会高亮悬停行。两种模式都可用 Ctrl+O 统一切换所有轮次和工具详情。全屏跟随最新消息时先展开最近的轮次，再分批展开旧记录，再按一次即可中止并收起 |
| 查看工具 | 参数和结果在同一个位置更新。全屏单击工具可以切换该项详情。命令旁的 `Elapsed` 或 `Took` 表示单条命令的耗时。命令输出紧随其后，默认预览末尾五个屏幕行。代码执行预览开头十行代码和五行输出。读取成功时展开可看正文，写入预览前十行。补丁展示请求的差异。其他工具显示公开参数和结构化结果 |
| 查看思考 | 在执行中或已展开的轮次中，Ctrl+T 切换公开思考的可见性。全屏也可单击单个思考块 |
| 查看会话 | `/session` 显示会话标识、项目、模型、审批模式和宿主统计的上下文用量、压缩阈值（`Compaction threshold`）、压缩状态与分类占比。新会话先显示 `0% used`。收到统计后，用量百分比与底栏一样保留一位小数，估计值带 `~` |
| 复制 | `/copy` 或 Ctrl+X 复制最近回复的 Markdown 原文。全屏默认在选中后复制，关闭自动复制后 Ctrl+X 优先复制选区 |

### 输入和控制

| 操作 | 交互方式 |
| --- | --- |
| 编辑消息 | Enter 发送，Ctrl+J 换行，↑ 调回上一条输入。文件读取失败时修正草稿再发送。Ctrl+G 用 `$VISUAL`、`$EDITOR` 或 nano 编辑草稿，仍需 Enter 发送 |
| 选择模型 | Ctrl+L 或 `/model` 立即显示已有列表，后台刷新时可继续搜索或按 Esc 返回。输入名称或 ID 筛选，PageUp 和 PageDown 翻页。`/model 关键词` 预填搜索，精确匹配 provider ID 时直接切换 |
| 设置循环范围 | Ctrl+P 和 Ctrl+Shift+P 切换模型。`/scoped-models` 在当前会话内限定并排序候选，Enter 切换，Ctrl+A 全选，Ctrl+X 清空，Option+↑↓ 排序。选中部分模型时，`/model` 中 Tab 可在范围内和全部模型之间切换 |
| 调整推理强度 | Shift+Tab 循环切换，或用 `/thinking` 或 `/thinking high`。支持 none、minimal、low、medium、high、xhigh、max。实际可用性由模型决定 |
| 切换审批模式 | `/permissions`、底栏和 `/session` 用相同的主题色标记权限范围。内置主题中，`Request approval` 为绿色，`Auto-review` 为黄色，`Full access` 为红色。完全访问允许以本机用户身份在项目外操作，需要二次确认 |
| 回答提问 | 自动显示问题。逐题选择推荐项或自己填写，最后一题完成才提交。Esc 暂缓，`/respond` 重新打开 |
| 批准或拒绝 | 长请求用 PageUp、PageDown 或全屏滚轮查看命令、工作目录和权限。用 ↑↓ 或 j、k 选择后按 Enter。文件权限可选择 `Allow for this turn`、`Allow for session` 或 `Deny`。未选择时直接回车不会授权。提交失败后可重新选择仍待处理的请求。问答和审批在任一端处理后自动关闭，聊天记录中不追加处理回执 |
| 追加指令 | 运行时按 Enter 或用 `/steer 文本` 补充当前轮次，待投递时显示 `Steering`。按 Alt+Enter 把新任务排到下一轮，等待时显示 `Follow-up`。即使当前轮次失败或被停止，排队任务也会继续。空闲时两种按键均直接发送。未送达时会单独提示 |
| 清空草稿和退出 | 在编辑器按 Ctrl+C 清空草稿。空闲时底栏提示 `Press Ctrl+C again to exit`，一秒内再按一次退出。输入其他内容或打开菜单会取消确认 |
| 处理运行中的任务 | 输入框为空时按 Ctrl+C。按 ↑↓ 选择再按 Enter，或直接按 1 取消任务并留下、2 退出并让当前任务在后台运行、3 取消任务并退出。Esc 或 Ctrl+C 返回。取消或转入后台失败时留在会话 |
| 直接停止或离开 | `/stop` 或在编辑器按 Esc 只停止当前轮次，有补全时 Esc 先关补全。`/quit` 或在空草稿按 Ctrl+D 直接离开。还有同分区客户端时任务继续，最后一个客户端离开时宿主收尾 |

选择 `Run in background` 后可以关掉终端。Comer 会在本机保持当前轮次的连接，直到本轮结束、需要人工处理或连接失效。遇到提问或审批时，用退出时显示的 `comer resume <会话 ID>` 回来处理。后台不会自动批准，也不会替你重新发送消息。

Ctrl+V 依次尝试粘贴文件、位图和文本。全屏右键粘贴文本。macOS 的 ⌘V 由终端处理。截图在输入框内按草稿顺序显示为 `[Image #1]` 等标签，默认用青色高亮，不占额外的预览行。可用主题的 `colors.editorAttachment` 调整标签颜色，省略时沿用 `syntaxVariable`。左右键跨过整张截图，退格或 Delete 整张移除，可撤销或从输入历史调回。手输相同标签只发送文字。Ctrl+G 打开外部编辑器时，截图会跳过正文已占用的编号。重复粘贴同一个标签会让它失去附件关联。截图暂存为私有 PNG，切换会话或正常退出时清理。拖入文件和图片后，草稿里显示可编辑的 `@路径`。删除引用即可移除附件。已发送的图片在会话里以编号标明位置。

终端把拖放作为粘贴事件传入。一次粘贴的内容全是文件路径时，效果与拖放相同，支持绝对路径、带引号或反斜杠转义的路径和 `file://` 地址。普通段落里提到的路径保留为文字。手动指定附件用 `@./文件名`，路径含空格时用 `@"./项目 说明.md"`。交互会话的相对附件路径以会话工作区为准。PATH 中有 `fd` 时可用 `@` 模糊补全文件名。附件按原位置和文本混排，最多 8 个普通文件，每个不超过 10 MiB。项目内文件使用相对引用，项目外文件复制到会话私有目录。模型请求可能发送文件引用、图片和工具读取到的内容。页面专属交互仍需在 Desktop 完成。

### 会话导航

运行 `comer resume` 或在对话中输入 `/resume [关键词]` 打开会话列表。Tab 切换当前项目和全部项目。输入查询后按标题、项目、ID 和消息正文查找，支持模糊匹配、双引号短语和 `re:表达式`。Ctrl+S 切换相关度和时间排序，Ctrl+P 显隐会话 ID，Ctrl+N 只看已命名会话。Enter 加入，Esc 返回。切换失败时保留原会话。

在会话列表里按 Ctrl+D 请求删除选中会话。查询为空时也可按 Ctrl+Backspace。按 Esc 取消，按 Enter 确认。确认后宿主会停止该会话，永久删除会话历史和托管的附件。列表中不能删除当前正在查看的会话。

- `/new` 在当前项目打开新草稿，首次发送时创建会话。沿用模型与推理强度，审批模式重置为请求批准。
- `/clone` 从当前回答复制会话。`/fork` 选择历史用户消息，把它之前的路径复制到新会话并将选中消息的文字放回草稿。选第一条时只打开新草稿。需要重新添加该条消息的附件。
- `/tree` 或空草稿下双击 Esc 打开会话树。输入文字检索，Ctrl+U 只看用户消息，Ctrl+X 复制所选内容。其他分支显示宿主提供的时间和标识。Enter 切换到所选回答或候选分支。选择当前路径上的用户消息会回到前一个回答并恢复文字草稿。第一条消息用 `/fork`。可在设置中修改双击 Esc 的操作。

分叉、复制和切换分支需要先结束当前轮次。恢复、选择和创建会话都不会自动发送模型请求。

## 脚本与管道

`exec` 创建新会话时需指定 `--provider ID`。默认标准输出只写回复，标准错误写会话标识和诊断。`--json` 把列表、会话、状态、文本、交互、配置、压缩和重试事件逐行写入标准输出。轮次诊断以 `notice` 输出，包含 `level`、`code` 和 `message`。额度不足时会话仍可继续，当前 `exec` 以退出码 1 结束。退出码 0 表示完成，2 表示等待人工处理，1 表示请求、执行或连接失败。脚本停止要求明确指定目标 Turn。连接丢失时先用 `resume` 核对结果，避免重复执行。

`chat` 和 `resume` 使用管道或 `--json` 时按行收发，不绘制终端菜单。新建时需指定 `--provider`，恢复时需指定会话 ID。用 `/choose 交互ID 选项ID` 提交选项，用 `/answer 交互ID 回答` 处理提问，多题依次用 `|` 分隔。普通路径视为文字，显式的 `@./文件名` 会作为附件提交。

[产品边界](../../docs/ADR/client-resource-boundaries.md) · [宿主与存储](../../docs/ADR/local-app-server.md) · [会话交互](../../docs/ADR/local-session-clients.md)

运行 `just test client/cli` 验证独立启动和伪终端键盘交互，`just test client/desktop` 验证跨端审批，`just test shared/runtime-local` 验证本地执行、恢复和隔离。

## 内置 Playwright MCP

CLI 和 Desktop 的本机会话随包提供 [Playwright MCP](../../plugins/playwright/plugin.json) 和[巡检 Skill](../../plugins/playwright/skills/i18n-inspect/SKILL.md)。在 macOS 安装 Chrome。升级后退出旧版 CLI 和桌面应用，再用 `comer chat` 或 Desktop 的「此计算机」新建会话。选择支持图片的模型，例如在 CLI 用 `/model deepseek`。保留请求批准模式，核对目标、参数和操作后再批准。直接发送网址和走查要求即可。

> 帮我走查 https://qa.example.test 的英文设置页。只读检查漏翻、按钮截断、重叠和异常换行。用截图和页面快照核实，中文报告问题位置、复现步骤、预期效果和修复建议。不要保存或提交业务表单。

- **当前 Chrome 已登录**　首次使用请在该 Chrome 配置中安装 [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm)。在扩展的连接页只勾选目标标签页，点击 Allow。给出站点域名时，巡检 Skill 优先使用已授权的同源页面，保留当前路由。没有选中标签页时，扩展可提供新标签页。不要授权包含其他敏感网页的整组标签页。拒绝连接或超时后，需要重新发起走查。
- **使用专用窗口**　没有扩展、系统限制配置目录访问或找不到唯一目标配置时，Comer 打开专用 Chrome。遇到登录、SSO、验证码或 MFA 时，Agent 通过 `ask_user` 暂停。直接在这个窗口登录，再回到原会话选「已登录，继续」。选「停止走查」会终止受保护页面的检查。
- **下次走查**　用同一平台、账号、租户和工作区，在同一个 `COMER_HOME` 下新建会话，直接发网址即可。CLI 和 Desktop 共用专用窗口。最后一个客户端退出后，Chrome 仍会在 `sessions/<scope>/browser-profile` 保存站点数据，下次启动会尝试恢复标签页。首次使用新版专用窗口或站点凭据过期时需重新登录。要结束网站登录，请在对应浏览器退出该网站账号。删除对话不会清除浏览器数据。
- **审批和数据**　只在浏览器输入账号密码和验证码。批准本轮浏览器访问后，读取页面快照、查找文字、等待和内联截图无需逐次批准。导航、切换标签、点击和执行脚本等仍按授权模式审批。请在批准访问前确认页面没有敏感信息。页面文字、网址、工具结果和截图会进入会话并可能发送给模型。请用低权限测试账号，不要粘贴凭据、Cookie 或带令牌的网址。结果在会话内报告，不自动创建工单。

[本机宿主](../../packages/runtime-local/src/runtime/playwright.ts)通过标准输入输出按需连接内置 MCP。无需单独启动服务、选择插件、配置端口或安装 Node。同一身份分区一次只允许一个任务操作浏览器。扩展每轮重新授权，断开后保留个人标签页。专用窗口可跨轮复用。详见[官方扩展说明](https://github.com/microsoft/playwright/tree/main/packages/extension)和[插件生命周期](../../docs/ADR/agent-plugins.md)。

## 用 Playwright MCP 试跑英文界面巡检

这是一条开发验证命令。完成 `comer login` 后，在仓库根目录执行。使用当前团队已启用、支持图片的模型，按模型名前缀选择。每次都会发起真实模型请求。

```sh
just i18n-demo deepseek preview
```

[示例程序](examples/i18n/run.mts)在临时会话中使用同一套内置浏览器。若 Chrome 提示授权，请仅允许新的空白标签页。示例要求在新标签页打开指定网址，并记录截图、报告、审批与耗时。终端打印的 `Evidence` 目录保留结果。退出成功只表示完成了取证和报告流程，需人工核对截图、语言和结论。

- `just i18n-demo deepseek preview` 检查[本地设置页](examples/i18n/settings.html)的两处漏翻和一处截断。把场景换成 `release` 检查修复版，模型名称换成 `kimi` 可比较模型。示例请求 1120 × 750 的视口。
- `just i18n-demo deepseek site` 只用于登录前的公开测试页，要求每次浏览器操作都由操作者确认。将 `QA_URL` 设为无凭据和查询参数的完整地址。页面须支持从中文切换到 English。示例请求 390 × 750 的视口。涉及敏感内容时拒绝截图，不要提供账号、验证码或访问令牌。
