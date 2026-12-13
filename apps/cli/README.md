# 本地 CLI

在 macOS 上用终端执行一次任务，或加入 Desktop 已打开的会话。需要平台账号、活跃工作区、网络和一个有权使用的模型。独立发行目录自带 Node、App Server、worker、文件 helper 和 supervisor，运行时无需 Electron。

## 在任意目录启动

首次在仓库根目录运行 `just install-cli`。它构建 CLI 并把 `~/.local/bin/baymax` 链接到 `apps/cli/dist/baymax`，遇到其他同名文件会停止。确保 `~/.local/bin` 在 PATH 中。修改源码后运行 `just build cli`，下次启动就会使用新版本。

本地调试使用 `just dev` 启动平台。已有 `just app` 在运行时，直接复用它启动的平台。另开终端，进入希望助手处理的目录。

```sh
cd /path/to/project
baymax
```

输入平台账号、密码并选择模型。新会话默认授权助手读写启动目录，进入子目录启动就用该子目录。要选择其他项目，可传 `--workspace DIR`，相对路径从启动目录解析。`resume` 和 `exec --session` 始终沿用原会话绑定的项目。

## 命令与登录

```sh
baymax --help
baymax list
baymax chat --workspace ./server --account alice
baymax resume SESSION_ID
baymax exec --session SESSION_ID "总结刚才的修改"
baymax exec --provider my-provider --json "检查测试"
baymax stop SESSION_ID --turn TURN_ID
```

未指定 `--origin` 时使用 `http://localhost:3000`。远程平台使用 HTTPS。每次调用独立登录，密码在终端隐藏输入。脚本使用 `--account ACCOUNT --password-stdin` 从标准输入第一行读取密码。访问令牌和用于续期的 Cookie 只保存在当前进程。登录身份、平台地址和本地运行目录都相同，才能看到另一端的本机会话。

独立发行时保留整个 `apps/cli/dist` 目录及许可文件，通过绝对路径运行其中的 `baymax`，或将该目录加入 PATH。执行时无需仓库、just 或系统 Node。

## 交互式终端

直接运行 `baymax` 等同于 `baymax chat`。指定 `--provider ID` 可以跳过模型选择。初始设置是请求审批和中等推理强度。运行 `baymax resume SESSION_ID` 可加入另一端的任务，查看已保存的消息、当前输出和待处理请求。单独加入不会启动新一轮。

输入 `/` 即可看到命令和用途。继续输入会过滤列表，例如 `/mo` 匹配 `/model`。用 ↑↓ 选择，Tab 补全，Enter 执行，Esc 收起。进入模型或审批等选择列表后，也可按数字定位再按 Enter 确认。输入框下方显示当前模型、推理强度和审批模式。

青色 `› 你` 保留输入原文，绿色 `● Baymax` 下方的回复随生成进度排版。恢复会话时同样渲染标题、粗体、列表、代码和表格。紫色 `◇ 工具` 标示工具调用，黄色 `?` 提示需要回答或操作，红色 `!` 标示错误。颜色沿用终端调色板。使用 `NO_COLOR=1 baymax` 关闭配色后，仍可通过文字和符号区分角色。

| 操作 | 交互方式 |
| --- | --- |
| 选择模型 | `/model` 从平台读取当前工作区的对话模型，或 `/model ID` 指定 provider |
| 调整推理强度 | `/effort` 或 `/effort high`。支持 none、minimal、low、medium、high、xhigh、max。实际可用性由模型决定 |
| 切换审批模式 | `/permissions` 选择请求批准、帮我批准或完全访问。完全访问允许以本机用户身份在项目外操作，需要二次确认 |
| 回答提问 | 自动显示问题。逐题选择推荐项或自己填写，最后一题完成才提交。Esc 暂缓，`/respond` 重新打开 |
| 批准或拒绝 | 先核对请求和工具输入，再选择操作并确认。直接回车不会授权。已在 Desktop 处理的请求随事件关闭 |
| 混合输入 | 在文字之间拖入一个或多个文件。输入框上方显示附件数量和文件名，按一次 Enter 连同文字发送。发送前删除对应的 `@路径` 即可移除附件 |
| 追加指令 | 运行时按 Enter 追加到当前轮次，也可用 `/steer 文本`。接纳后等待内核投递，轮次已变化时会提示失败 |
| 停止与离开 | `/stop` 只停止当前观察到的轮次。`/exit` 或 Ctrl+C 离开。还有同分区客户端时任务继续，最后一个客户端离开时宿主收尾 |

终端把拖放作为粘贴事件传入。一次粘贴的内容全是文件路径时，效果与拖放相同，支持绝对路径、带引号或反斜杠转义的路径和 `file://` 地址。普通段落里提到的路径保留为文字。若终端没有标记拖放，或要手动指定附件，可输入 `@./文件名`，路径含空格时用 `@"./项目 说明.md"`。附件按原位置和文本混排，最多 8 个普通文件，每个不超过 10 MiB。项目内文件使用相对引用，项目外文件复制到会话私有目录。模型请求可能发送文件引用、图片和工具读取到的内容。只有受限页面可以处理的交互仍需在 Desktop 完成。

## 脚本与管道

`exec` 创建新会话时需指定 `--provider ID`。默认标准输出只写回复，标准错误写会话标识和诊断。`--json` 把列表、会话、状态、文本和交互事件逐行写入标准输出。退出码 0 表示完成，2 表示等待人工处理，1 表示请求、执行或连接失败。脚本停止要求明确指定目标 Turn。连接丢失时先用 `resume` 核对结果，避免重复执行。

`chat` 和 `resume` 使用管道或 `--json` 时按行收发，不绘制终端菜单。新建时需指定 `--provider`。用 `/choose 交互ID 选项ID` 提交选项，用 `/answer 交互ID 回答` 处理提问，多题依次用 `|` 分隔。普通路径视为文字，显式的 `@./文件名` 会作为附件提交。

[产品边界](../../docs/ADR/client-resource-boundaries.md) · [宿主与存储](../../docs/ADR/local-app-server.md) · [会话交互](../../docs/ADR/local-session-clients.md)

运行 `just test client/cli` 验证独立启动和伪终端键盘交互，`just test client/desktop` 验证跨端审批，`just test shared/local-agent-runtime` 验证本地执行、恢复和隔离。
