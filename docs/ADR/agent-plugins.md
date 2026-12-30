# 当前决策：Turn-frozen Agent 插件

状态：当前。插件是一次选择和冻结的一组能力，可包含任意非空组合的 MCP 服务、Skill 和 CLI。云端和本机共用[插件装配](../../packages/agent-product/src/plugin-manager.ts)与[产品组装](../../packages/agent-product/src/catalog.ts)。

决策键：插件作者如何描述能力，谁有权绑定代码和凭据，如何保证每轮使用已批准的同一版本？

## 所有权与数据模型

同一套[插件包](../../packages/agent-plugins/plugins)描述 MCP、Skill、CLI 的任意非空组合。产品选择交付哪些包，执行宿主决定当前会话能用什么。每轮先冻结获准范围，再按任务选包、按需加载技能和工具。

| 位置 | 职责 | 边界 |
| --- | --- | --- |
| [runtime-core](../../packages/runtime-core/src) | Turn、模型、调用与审批、挂起与恢复、[长期记忆](long-term-memory.md)、[插件发现](../../packages/runtime-core/src/tools/discovery/load-plugin.ts)和[技能加载](../../packages/runtime-core/src/tools/discovery/load-skill.ts) | 仅消费公开索引和读取端口，不读取产品清单 |
| [agent-plugins](../../packages/agent-plugins/src) | 持有插件包，校验声明，提供技能资源、MCP、CLI 分发清单和原生工具适配 | 不决定产品授权或构建目标 |
| [agent-product](../../packages/agent-product/src/catalog.ts) | 默认工具与指令、[注册](../../packages/agent-product/resources.cjs)、[选择与挂载](../../packages/agent-product/src/plugins.ts)、激活和回收 | 不签发凭据，不访问服务配置或本机权限 |
| [Chat 和 Canvas 宿主](../../apps/backend/libs/inner-api-go/sessionhost/capabilities.go) | 校验成员和资源权限，签发按服务隔离的短期授权 | 不能下发清单、工具策略、地址、命令或请求头 |
| [云端执行宿主](../../apps/backend/services/runtime/src/infrastructure/clients/plugin-capabilities.ts) | 绑定固定服务地址和本次执行凭据，为获授权的包创建快照 | 连接授权只留在内存，不写入持久层或模型上下文 |
| [本机执行宿主](../../packages/runtime-local/src/runtime/local-plugins.ts) | 绑定本机浏览器、桌面进程，为 Bash 准备随包命令 | 无云端服务凭据 |

[云端目录](../../packages/agent-product/src/cloud.ts)和[本机目录](../../packages/agent-product/src/local.ts)由产品层选择挂载，宿主提供资源和授权。网页检索与抓取是产品默认工具。[媒体生成](../../packages/agent-plugins/plugins/media/index.ts)由产品默认装配，模型经 `tool_search` 展开。它保留持久任务与文件发布语义。

随包插件使用 `挂载名@builtin` 标识。挂载名默认取包名。同一包可按不同名称挂载多次，技能、工具、连接、授权和句柄按挂载隔离。完整包摘要覆盖逻辑服务、执行契约、指令、技能和参考文件。宿主将实际端点与资源绑定加入本轮快照。[快照工厂](../../packages/agent-plugins/src/snapshot.ts)校验原始声明，按字段复制、计算摘要并递归冻结。首次使用、审批恢复和历史卡片均校验投影。凭据与有效期只在内存中续签，不能改变本轮可用范围。

共享 MCP 客户端协商官方 Apps 扩展，按 SDK 的可见性规则校验模型工具清单。工具执行成功后，同一授权连接读取工具 `_meta.ui.resourceUri` 声明的 `ui://` 资源并校验 URI 和 MIME。仅宿主生成的资源随这次工具结果存入 journal 的 `_meta.mcpAppResource`，以便重开历史时展示相同版本。读取资源失败时保留工具执行结果。渲染器支持本次资源读取、用户确认的草稿追问和下一条消息的上下文。对于显式声明 `app` 可见且 release 标为同步只读的原工具，宿主在已捕获的资源内保存 release digest、工具名、激活绑定和 SDK 资源指纹。云端 Chat 和 Desktop 本地会话在用户确认卡片内的调用参数后，从当前会话的已提交助手消息查找该调用，按当前身份重新取得资源授权，通过短连接重新核对工具可见性、schema、绑定及 HTML/CSP/permissions 指纹，然后将原生 `CallToolResult` 直接返回 iframe。历史数据缺少宿主绑定时继续支持展示。Code Mode 可调用的工具返回模型可见数据，普通工具的模型投影与历史压缩均移除宿主 `_meta`。参见 [AI SDK MCP Apps](https://ai-sdk.dev/docs/ai-sdk-core/mcp-apps)。

[MCP](../../packages/agent-plugins/src/mcp.ts)、[原生工具](../../packages/agent-plugins/src/extension.ts)按工具注册范围生成审批键。随包工具绑定插件身份与版本、可执行契约、工具名、实际目标和资源范围。只改指南不会改变工具权限，完整包发生变化仍会阻止旧轮次接管。外部 MCP 使用其冻结的发布摘要。系统插件的会话授权随身份作用域隔离。外部及本地 grant 没有可核验的稳定账号标识，需要人工批准的调用只能单次授权。建立连接与执行前核对凭据有效期。[MCP 测试](../../packages/agent-plugins/src/mcp.test.ts)和[调用编排测试](../../packages/runtime-core/src/tools/orchestrator.node.test.ts) 覆盖凭据续期、过期及绑定变化。

## 发布与产品选择

内置插件共用 [agent-plugins 的工程清单](../../packages/agent-plugins/package.json)、依赖和测试入口。每个插件在自己的目录内维护声明、技能和参考文件。原生扩展在同一目录维护工具、操作说明、宿主端口契约和测试。通用入口只导出装配机制，产品与宿主通过 `@repo/agent-plugins/browser`、`@repo/agent-plugins/desktop` 分别导入所需扩展。

插件跟随宿主发布。云端和本机通过[同一注册表](../../packages/agent-product/resources.cjs)装配浏览器与豆包工作国际化巡检插件。桌面插件仅供本机使用，[云端构建上下文](../../apps/backend/services/runtime/Dockerfile.dockerignore)排除整个桌面目录。[本机构建](../../packages/runtime-local/scripts/build.mjs)核对浏览器、桌面和飞书 CLI 的安装版本与各自的插件声明，随客户端分发可执行文件和许可文件。浏览器和桌面连接时仍校验服务端握手版本。

云端按资源授权向模型提供以下候选包。

| 插件 | 可用范围 | 工具 | 使用指南 |
| --- | --- | --- | --- |
| [knowledge@builtin](../../packages/agent-plugins/plugins/knowledge/plugin.json) | 已授权的 Chat 和 Canvas 工作区 | `mcp__knowledge__knowledge_search` | [检索、引用与证据缺口](../../packages/agent-plugins/plugins/knowledge/skills/knowledge-search/SKILL.md) |
| [canvas@builtin](../../packages/agent-plugins/plugins/canvas/plugin.json) | 已校验项目权限的画布会话及其委派任务 | `mcp__canvas__get_canvas_context` | [只读画布上下文](../../packages/agent-plugins/plugins/canvas/skills/canvas-context/SKILL.md) |

工作区自建 Skill 的编辑和发布归 Admin。产品宿主读取已发布的正文和文件引用，交给同一个技能目录。随包插件无需数据库注册、安装或启停。变更插件需要发布宿主。当前没有面向工作区管理员的第三方 MCP 安装入口。

## 插件作者入口

包结构采用 [Agent Plugins 1.1.0](https://agent-plugins.org/specification)。[通用读取器](../../packages/agent-plugins/portable.cjs)直接使用[上游原版 JSON Schema](../../packages/agent-plugins/third-party/agent-plugins/README.md)，离线读取清单、[Agent Skills](https://agentskills.io/specification) 和 MCP 配置。未知清单顶层字段报告后忽略，清单校验失败则停止读取。单个技能或服务无效时保留其他可用组件和错误信息。当前只读取文本技能资源，不执行 hooks，也不根据目录内容导入代码。

[随包入口](../../packages/agent-plugins/package.cjs)只接收产品显式选定的包。发布时要求组件完整，拒绝链接、名称错配和未获审核的执行配置。其他客户端的扩展不参与授权。`extensions["com.comer"]` 中的分发信息和服务策略属于本产品，标准客户端可以独立读取技能和 MCP 声明。

| 包内位置 | 标准声明 | 本产品的交付要求 |
| --- | --- | --- |
| [plugin.json](../../packages/agent-plugins/plugins/browser/plugin.json) | `$schema` 和 `name` 必填，`displayName` 等元数据放在顶层 | 随包发布还要有 `version` 和 `description`。包名与目录一致，挂载时分配 `挂载名@builtin` |
| [skills/名称/SKILL.md](../../packages/agent-plugins/plugins/doubaowork-i18n/skills/i18n-inspect/SKILL.md) | 目录名与 YAML 头部的 `name` 一致，`description` 说明适用场景 | 正文和文本参考文件分别计算摘要，按需加载。`allowed-tools` 不授予权限 |
| [mcp.json](../../packages/agent-plugins/plugins/browser/mcp.json) | `mcpServers` 内声明 `type: stdio`、`command` 和 `args` | 核对已审核适配器的命令、参数和版本，按需启动。浏览器和桌面都由宿主管理服务进程 |
| [HTTP MCP](../../packages/agent-plugins/plugins/knowledge/mcp.json) | `type: streamable-http` 和 URL | 以 `https://<服务名>/mcp` 标识逻辑服务。工具契约、策略与绑定写在该服务的 `extensions["com.comer"]` 中。实际地址和凭据由宿主根据授权提供 |

### CLI 一律通过 Bash 调用

CLI 分发是产品扩展。按[巡检插件清单](../../packages/agent-plugins/plugins/doubaowork-i18n/plugin.json)在 `extensions["com.comer"].clis[]` 中声明 `registryType: npm`、`identifier`、精确 `version` 和 `bin`。可单独提供命令，也可附带 Skill 和 MCP。用作 stdio 服务启动器的程序由 MCP 适配器管理。其余命令统一通过通用 `bash` 工具调用，沿用命令的工作目录、网络、审批、取消与输出限制。`load_plugin` 返回命令名和 `--help` 用法，不创建专用工具或参数白名单。见[组合测试](../../packages/agent-product/src/package.test.ts)。

分发文件随版本准备，执行环境按调用开放。选定技能或提交成功的 `load_plugin` 回执后，[插件管理器](../../packages/agent-product/src/plugin-manager.ts)按调用签发时的日志确定可用命令。只有获准执行的 Bash 才会在自己的 `PATH` 前面加入这些版本目录。并行命令不修改共享环境，审批恢复沿用原范围，撤下插件或开启新一轮后重新选择。找不到选定版本就停止该次启动。见[选择与恢复测试](../../packages/agent-product/src/plugins.test.ts)。

- [本机构建](../../packages/runtime-local/scripts/build.mjs)核对锁定的开发依赖，当前支持 npm 包内的独立二进制 `bin/<命令名>` 和 `LICENSE`。[本机服务](../../packages/runtime-local/src/server.ts)固定私有文件，客户端升级后旧进程仍能使用同一版本。[沙箱](../../packages/runtime-local/src/sandbox.ts)保留登录环境，受管命令仅获准读取选中的版本目录。控制目录的其他文件保持私有。
- [云端镜像](../../apps/backend/services/runtime/sandbox-assets/runtime/Dockerfile)按清单在独立目录缓存发行文件。[执行器](../../apps/backend/services/runtime/sandbox-assets/runtime/runner.py)校验宿主传入的版本，受管命令通过 [bubblewrap](../../apps/backend/services/runtime/sandbox-assets/runtime/bwrap.mts) 隐藏缓存并按需只读挂载。新增随包 CLI 时将审核过的清单加入镜像构建输入。[镜像测试](../../scripts/image-plan.test.mjs)检查构建触发条件，[离线集成测试](../../apps/backend/services/runtime/sandbox-assets/integration/docker.ts)验证同一会话内的命令可见性。
- 缓存占用安装包和镜像空间，换取首次使用无需联网、无需运行第三方安装脚本。插件选择只控制宿主提供的命令。用户自行安装的程序仍遵守原有权限，全访问模式不会额外隐藏磁盘文件。业务授权由调用身份与服务端决定。

## 按任务加载

[产品注册表](../../packages/agent-product/resources.cjs)声明共享、本机与云端的交付范围。`default` 标记默认可用，`mcp` 要求所有服务获授权，`requires` 可为指南和命令说明指定资源条件。包中每个 HTTP 服务都要有独立授权。本机[构建](../../packages/runtime-local/scripts/build.mjs)只将共享和本机资源编入 worker。当前没有外部安装入口，已核准的不同来源共用同一套选择回执和工具投影。

```mermaid
flowchart TD
  A[构建目标与宿主授权] --> B[选择一次并冻结本轮候选包]
  B --> C[系统指令列出获准插件的 ID 和加载方式]
  C --> D[load_plugin 成功回执提供说明、工具名和技能索引]
  C --> K[显式选择技能时所属包已激活]
  K --> G
  D --> E[load_skill 加载选定指南]
  E --> F[read_skill_file 读取该指南的参考文件]
  D --> G[tool_search 发现 MCP 或原生工具]
  D --> M[bash 使用本次选中的 CLI 版本]
  K --> M
  M --> H
  G --> H[内核按签发时的目录校验和审批]
  H --> I[连接 MCP、取得设备端口或按需挂载命令并执行]
  I --> J[执行尝试结束后逆序释放句柄]
  I -->|扩展确认本轮不可用并提交失败回执| L[后续调用撤下该包工具和随包命令]
```

[PluginManager](../../packages/agent-product/src/plugin-manager.ts)为每次执行尝试建立一个作用域。[插件发现](../../packages/runtime-core/src/tools/discovery/load-plugin.ts)从同一份授权目录生成 `load_plugin` 和系统指令中的 `<available_plugins>`。模型首次选择工具前就能看到每个插件的准确调用方式。插件简介只放在工具声明里，避免把外部描述当作系统指令。显式选择技能时，系统指令标明所属包在本轮开始时已激活，省略该包的加载示例。没有候选包时省略整个段落和加载工具。见[云端目录测试](../../apps/backend/services/runtime/src/infrastructure/host/tools/catalog.test.ts)和[本机请求测试](../../apps/cli/test/clients.test.ts)。

任务匹配未激活的插件时，模型先按准确 ID 调用 `load_plugin`，等成功回执提交后再按需读取技能或搜索工具。同一步其他调用的权限不变。`tool_search` 只检索当前可见的延迟工具，空结果不能证明缺少插件。搜索工具说明也提示先激活匹配的插件，避免反复更换关键词。加载插件不会读取指南正文到模型上下文，也不会启动程序。工作区技能与已选包共用 `load_skill`。宿主在第一次模型请求前核对所有声明和端口绑定，缺少必需的适配器或工具重名时拒绝继续。

浏览器和桌面插件在激活时提供授权边界、通用安全规则、常用入口和完整工具名目录。具体操作说明随工具声明按需提供，例如浏览器的标签页切换、截图发布和桌面的窗口定位、失效引用处理。按完整工具名搜索只加载该工具。见[浏览器指引](../../packages/agent-plugins/plugins/browser/instructions.ts)和[桌面指引](../../packages/agent-plugins/plugins/desktop/instructions.ts)。

恢复时按调用签发前的日志和当前 Turn 重建目录。只有随包扩展提交 `PLUGIN_UNAVAILABLE_FOR_TURN` 失败回执时，才按签发策略里的插件 ID 撤下该包的加载入口和执行工具，包括程序子调用。后续请求提示模型停止重试并报告缺口。重复加载、显式选择技能或恢复执行都不能重新启用。已选技能的资料和其他插件仍可用。插件工具不继承上轮的搜索结果。新一轮重新选择插件，连接和程序句柄不跨执行尝试复用。见[两端共用的浏览器契约测试](../../packages/agent-product/src/test/plugins.ts)与[冻结边界测试](../../packages/agent-product/src/plugins.test.ts)。

## 共享 Code Mode

[内核](../../packages/runtime-core/src/tools/workflow/manifest.ts)提供 Code Mode，默认入口为 `workflow({js})`。[产品目录](../../packages/agent-product/src/catalog.ts)显式挂载[前台工作流工具](../../packages/agent-product/src/tools/workflow.ts)，模型可以在当前轮次直接收到结果。调度与恢复点清理通过签发时的工具策略识别程序，不依赖入口名称。在 `load_plugin` 成功后，程序可以组合本轮已激活的多个插件与默认网页工具。例如 `workflow({js:"return await tools.browser__snapshot()"})`。

[产品指令](../../packages/agent-product/src/instructions/work-policy.ts)引导模型把可预期的连续操作、循环、并行读取和结果筛选放进程序，单步任务直接调用。每步都要检查用户的停止条件。[插件管理器](../../packages/agent-product/src/plugin-manager.ts)只从当前可用的已激活随包扩展取得 `programInstructions`。[工具目录](../../packages/runtime-core/src/tools/router.ts)把这段指导附在程序工具的说明里，入口参数保持稳定。压缩后仍从已提交的激活记录重建说明，插件失效或切到新轮次时同步撤下。指导参与插件版本摘要，不改变操作授权。见[目录测试](../../packages/agent-product/src/catalog.test.ts)和[撤回测试](../../packages/agent-product/src/plugins.test.ts)。

[工具目录](../../packages/runtime-core/src/tools/discovery/tool-search.ts)按调用方筛选后再排序和截取结果。两处都用 `tool_search`，返回 `tools` 数组，每项含 `name` 和 `description`。带命名空间的完整名称只精确匹配，当前范围找不到就返回空列表。按 `browser__` 等前缀或关键词可查询多项。

- 顶层 `tool_search` 检索供模型直接调用的延迟工具。存在程序入口时，搜索结果与模型声明按同一份工具策略标明程序调用方式或仅限单步。结果提交后，下一步才加载相应声明。
- 程序内 `await tools.tool_search({query, limit})` 只查当前程序可调用的方法，`limit` 可省略。说明中含调用签名。查询不产生子调用，也不改变模型下一步的工具列表。已知完整名称可直接调用，并发只用于独立读取。见[搜索与签发测试](../../packages/runtime-core/src/tools/workflow/manifest.test.ts)。

[随包扩展](../../packages/agent-plugins/src/extension.ts)每项工具只声明一次。默认供模型单步使用，`codeMode: "shared"` 允许在程序中复用，`codeMode: "only"` 只供程序使用。模型直接调用和程序子调用共用从冻结 JSON Schema 编译的校验器。校验在审批和执行前完成，保留原始参数，默认值由获准操作填充。程序复用同一份执行函数和权限，不能直接调用产物工具、私有数据工具或任意命令。每个子调用都在原模型请求签发的目录内单独核验和审批，拒绝或结果不明时停止。

## 随包扩展与浏览器

[浏览器扩展](../../packages/agent-plugins/plugins/browser/index.ts)的单步操作参数与描述以同版本的 `@agent-browser/sandbox` 目录为基础。选择 `browser@builtin` 后，43 个[浏览器工具](../../packages/agent-plugins/plugins/browser/lib/catalog.ts)通过 `tool_search` 按需发现。浏览器提示词、工具策略、截图和页面内容边界只在扩展内定义。

[浏览器操作](../../packages/agent-plugins/plugins/browser/lib/action.ts)共用一套执行适配。先用顶层 `tool_search({"query":"browser__open"})` 发现入口，直接打开页面并确认能访问目标。[浏览器指引](../../packages/agent-plugins/plugins/browser/instructions.ts)对所有任务生效。每段可预期的连续操作默认用一次 `workflow` 完成动作、重新观察和核验。每步检查用户的停止条件，满足即返回。需要判断时先返回证据。截图或纠正参数后，后续获准的连续操作从当前状态接着组合，已完成的动作不重放。

程序可用 `(await tools.tool_search({query:"browser__locate"})).tools` 查询定位方法。打开页面、发布截图和固定等待都只能单步调用。误用固定等待时，程序可捕获签发前的错误，改为等待已知文字或选择器，保留先前点击的结果。见[程序测试](../../packages/agent-plugins/plugins/browser/test/program.test.ts)。

[交互等待](../../packages/agent-plugins/plugins/browser/lib/interaction.ts)由单步工具和程序共用。点击、双击、悬停、拖动、输入、选择和勾选先查目标，拒绝多义选择器。等控件可见、可用，可编辑字段还要解除只读。勾选和取消勾选允许操作隐藏的复选框。悬停、拖动和双击比对连续的边界框。单击由原生工具在发出输入前检查位置和遮挡。只有固定版本明确返回尚未投递的遮挡或禁用错误才会继续等。投递不明、观察失败或取消都停止，禁止重发。`tools.browser__locate` 按已知角色和完整名称定位唯一控件，可限定容器。如果紧接的操作在投递前发现引用失效，可在同一网址、同一范围内重新定位一次。匹配不唯一、网址改变、已尝试投递或只提供裸引用时停止。

等待文字、选择器、网址或加载状态时，对外只提供 `timeoutMs`，默认 2 秒，已知慢页面可显式延长。[目录适配器](../../packages/agent-plugins/plugins/browser/lib/catalog.ts)将其传给浏览器条件参数 `waitTimeoutMs`。MCP 的同名 `timeoutMs` 只控制子进程，提前结束子进程会让后台等待继续占用命令队列。先用快照确认页面状态，只等待有依据的新条件。失败后先检查页面，不重放已生效的动作。

交互前的检查和 `tools.browser__wait_for_change` 共用相同的默认等待时长，轮询只读条件，支持取消。对唯一的状态区，`tools.browser__wait_for_change` 跳过原文 `previous` 和可选的 `pending` 列表中明确已知的过渡文字，所有读取共用一次超时。比如点击保存后从“编辑中”进入“保存中”，把“保存中”列入 `pending` 后，成功、失败或意外提示都会按原文返回。程序应核对结果再继续，超时后先检查页面，禁止重新提交。已知弹窗或提示条用选择器的出现和消失验证，导航用 `tools.browser__wait_for_url` 验证。等待的网址模式只参与匹配。需要目视演示时，在具体动作上指定 `demonstrate: true`， 启用曲线移动、分段滚动和按键节奏。单击或双击时，仅对无内联样式的目标调用浏览器的临时轮廓标记，避免清除原有轮廓。

没有可靠的状态选择器时，在同一程序里用 [`tools.browser__wait_for_view`](../../packages/agent-plugins/plugins/browser/lib/snapshot.ts) 读取含静态文字的紧凑快照，可用 `selector` 限定区域。仅当快照包含 `pending` 中任一过渡短语时继续等。首次读取完整视图，之后请求增量，无变化就继续等待，局部变化后重读完整视图再判断。只返回最终观察到的快照和当前引用。短语缺失时立即返回，调用方仍需核对结果。等待共用一次超时，超时或取消后不再执行后续输入。固定时长等待只保留可独立发现的单步工具。

[批量读取](../../packages/agent-plugins/plugins/browser/lib/reads.ts)在一个浏览器请求里按序执行固定只读命令。模型只能指定选择器和要读取的字段。批量核对表单用 `value` 读取当前输入值，`checked` 读取勾选状态。逐条核对位置和结构，仅返回选定字段，缺失或多义目标对应 `null`。不开放原始批命令。程序内的读取结果统一沿用程序返回的内容边界。区域快照可指定 `selector`。同一范围先取 `full: true` 再取 `delta: true`，[结果](../../packages/agent-plugins/plugins/browser/lib/snapshot.ts)区分全量、差异和无变化。只有完整视图提供全量引用。差异的 `snapshot` 只含新行，删除位置和数量见 `treeChange`。基线变化时按浏览器返回的全量结果重建。

`browser__open` 和 `browser__open_isolated` 默认返回页面观察，模型从 `observation.snapshot` 取得控件和引用。[模型输出](../../packages/agent-plugins/plugins/browser/lib/catalog.ts)保留不可信内容边界。仅需导航时可传 `observe: false`。[扩展](../../packages/agent-plugins/plugins/browser/lib/browser.ts)按实际连接和窗口状态返回 `browserContext`。个人 Chrome 为 `chrome`，可见的临时窗口为 `temporary`，无头浏览器为 `headless`。见[页面边界测试](../../packages/agent-plugins/plugins/browser/test/extension.test.ts)。

模型根据本轮授权和初始观察生成程序，循环内逐个查找唯一匹配，按现场变化分支并验证最终结果。`tools.browser__locate` 只接受确切的角色和名称字符串。标签随状态变化时，在程序内筛选 `inspect_view` 返回的控件。直接向定位参数传正则会在点击前失败。

模型在一次 `workflow` 调用里完成可预期且已授权的操作、等待和验证。下一控件尚未出现时，程序可在界面变化后按已知角色和名称重新定位，或从新视图的 `elements` 筛选唯一目标。目标缺失或有歧义、遇到意外状态、需要新授权或单独截图时停下。大页面只返回相关证据和下一步需要的控件，避免把各次完整快照反复带入模型上下文。快照只含页面数据，只有成功发布的截图才有图片路径。连续操作之间不插入固定等待。验证刷新持久化时调用 `tools.browser__reload()`，丢弃旧引用后再读页面。

程序完成后向模型返回 `data.result` 和 `data.steps`，后者按调用顺序记录完整工具名。程序中每次 `await tools.browser__snapshot()` 直接取得操作数据。原生命令的内容边界经过校验，组合结果使用程序结束时生成的新边界。

[视图检查](../../packages/agent-plugins/plugins/browser/lib/inspection.ts)通过 `tools.browser__inspect_view()` 返回含静态文字的快照和本次引用。需要等待界面就绪时，先按页面实际条件使用 `browser__wait_for_selector` 或 `browser__wait_for_text`。检查视图本身不会额外读取语言属性。

`measure: true` 按批读取范围内所有引用的边界框和布局样式，保留同名控件及测量失败的记录。只投影布局相关属性。无障碍名称完整或声明省略号都不能单独证明文字已截断。

临时浏览器支持在程序内切换视口和[处理原生确认框](../../packages/agent-plugins/plugins/browser/lib/dialog.ts)。`tools.browser__dialog_status()` 返回类型和提示文字，省略预填值。`tools.browser__respond_dialog` 在提交前重新核对当前确为 confirm 且消息完全匹配。未匹配不投递，结果不明不重试。[个人 Chrome](../../packages/agent-plugins/plugins/browser/lib/tabs.ts)在派发前拒绝这些原生操作。浏览器隔离不代表后台数据隔离。走查只有在用户授权的可重置测试数据上才实际提交业务变更，每个操作沿用自己的审批与取消机制。

### 豆包工作国际化巡检与上报

[内置巡检插件](../../packages/agent-plugins/plugins/doubaowork-i18n/plugin.json)拥有 `doubaowork-i18n@builtin:i18n-inspect` 和随包 `lark-cli`。通用浏览器不加载巡检规则。只导出已有报告时无需启动浏览器。现场走查时，技能引导模型单独加载 `browser@builtin`。现有任务调度每次触发一轮，沿用内核的审批、取消和恢复。

两端按需加载[国际化巡检 Skill](../../packages/agent-plugins/plugins/doubaowork-i18n/skills/i18n-inspect/SKILL.md)，遵守[用户指定的范围与停止条件](agent-runtime.md#contextinstructions-与-compaction)。要求发现首个问题就返回时，首个符合用户条件且已确认的问题即结束探索。可能触发停止条件的操作分批执行。要求现场取证时复用已有截图，缺图且操作仍获准时只截当前画面一次。停止浏览器操作后不再补图、关闭弹窗或恢复语言，交代未恢复项。简报和仍获授权的飞书同步使用已有材料。取消全部任务也取消交付。

快速查验覆盖指定页面和主要路径，优先核实疑点并交代缺口。完整走查按角色、数据、语言、视口和界面状态追踪每个相关操作，继续探索交互后才出现的分支，逐项点击、悬停并验证操作结果，记录受阻与未查状态。在指定巡检账号内走查会话时允许创建会话、发测试问题、追问和消耗正常推理 Token。此授权仅适用于巡检范围，沿用宿主权限和审批。未指定筛选条件时默认只报 P0 和 P1。普通截断、轻微换行、单独的无障碍标签漏翻不达到此门槛。走查中每次离开需要取证的视图前单独截图。模型根据实测内容记录复现步骤、截图顺序和相关计算样式，区分已确认和待核实项。

简报只写现象、影响和已有证据。完整报告用 `read_skill_file` 读取同包[问题格式](../../packages/agent-plugins/plugins/doubaowork-i18n/skills/i18n-inspect/references/findings.md)。默认先列 P0，再列 P1，每项用加粗标题独占一行，依次写问题描述、结合元素和计算样式的根因、截图证据和修复建议。无法证实原因时标为待验证。聊天正文保留截图文件链接。需要文件时按格式补读 [Markdown 指南](../../packages/agent-plugins/plugins/doubaowork-i18n/skills/i18n-inspect/references/markdown.md)或 [HTML 指南](../../packages/agent-plugins/plugins/doubaowork-i18n/skills/i18n-inspect/references/html.md)。后续导出复用已核实的结论和已发布图片。Markdown 报告用相对报告目录的图片语法内嵌截图。普通链接无法显示配图。例如在 `reports/check.md` 中可这样引用。

```markdown
![英文导航截断](../screenshots/view.png)
```

同一语言、同一页面的文案前后不一致时，保留两次结果和中间操作，包括短暂通知。先取证，再在不丢失草稿、不重复写入的前提下对照直接进入和操作后返回的结果。报告说明问题出现的条件，无法隔离触发步骤时标明未验证。浏览器语言、时区和已保存的页面状态可能不同，只有对照验证后才能归因。见[弹窗取证示例测试](../../packages/agent-plugins/plugins/doubaowork-i18n/test/i18n-inspect.test.ts)。

若网站通过 `html.lang` 表示当前语言，巡检示例会等待语言选择器匹配，再读取实际属性和可见文案。比如 `html[lang|="en" i]` 可匹配 `en-CA`。见[异步语言切换测试](../../packages/runtime-local/test/browser.test.ts)。

按[飞书上报指南](../../packages/agent-plugins/plugins/doubaowork-i18n/skills/i18n-inspect/references/feishu.md)，在授权的工作区通过 `bash` 直接执行飞书[官方命令](https://github.com/larksuite/cli/blob/v1.0.101/skills/lark-doc/references/lark-doc-create.md)。先核对身份、父节点、正文和 PNG，再用 `lark-cli docs +create --dry-run` 预演。获得同步授权且材料无误后，在[日报根节点](https://bytedance.larkoffice.com/wiki/IZoQwZYnbi3rFAknvEMcW09JnCb)下创建一份子文档。标题取同步时的北京时间，正文保留巡检日期和环境名。按返回的文档 ID 回读并核对父节点、标题、正文和图片。遇到超时或缺图先检查原文档，避免重复发布。

上述发布约定由 Skill 指导。运行时执行通用命令策略，CLI 可调用的接口取决于登录身份。两端都需要当前命令环境内有已授权的飞书身份。云端沙箱不继承本机登录，Runtime 不提供机器人凭据。缺少身份时保留工作区报告和截图并说明原因。见[官方 CLI 离线预演测试](../../packages/agent-plugins/plugins/doubaowork-i18n/test/lark.test.ts)和[本机隔离测试](../../packages/runtime-local/test/sandbox.test.ts)。

### 插件与工作区的协作

```mermaid
flowchart LR
    Product[Chat / Canvas 核验资源权限] -->|非秘密绑定| Frozen[Turn 插件快照]
    Product -->|短期资源授权| Grant[执行宿主内存]
    Grant -->|执行证明| Remote
    Release[插件清单与技能目录] --> Frozen
    Frozen -->|首次执行和恢复共用的插件声明| Manager[PluginManager]
    Manager --> Catalog[共享产品组装]
    Catalog -->|限定名与描述| Model[模型]
    Policy -->|按需加载| Skill[巡检 Skill 与示例]
    Skill --> Model
    Policy -->|命令审批与沙箱策略| Bash[bash]
    Bash --> CLI[随包命令]
    HostFiles -->|授权范围内的报告与截图| CLI
    CLI -->|lark-cli 使用当前身份| Feishu[日报子文档]
    Feishu -->|回读核对| CLI
    CLI -->|命令结果| Model
    Catalog --> Policy[共享执行与审批]
    Policy --> Remote[远端 MCP]
    Policy -->|打开、观察、截图、关闭和按需单步操作| Browser[浏览器扩展]
    Catalog --> Program[通用 Code Mode]
    Program -->|逐项请求已获准的工具| Policy
    Desktop -->|子调用结果| Program
    Browser -->|窗口类型与不可信页面观察| Model
    Browser -->|页面快照、控件和布局样式| Program
    Program -->|本次程序的结果| Model
    Browser -->|截图原始字节| HostFiles[宿主工作区]
    HostFiles -->|发布成功| Evidence[文件引用]
    Evidence -->|data-file| Reply[本轮回复]
    Reply -->|问题描述中的截图链接| Preview[图片预览]
    Reply -->|Markdown 图片或 HTML img 引用已发布截图| Report[报告预览]
    HostFiles -->|Desktop 核对当前分支发布记录和工作区授权| Report
    HostFiles -->|云端校验报告版本和相对配图归属| Report
    Browser -->|请求视觉复核| Review[按模型能力投影图片]
    Browser -->|当前步骤和等待原因| Progress[临时工具进度]
    Browser -->|参数错误或请求被拒| Current[保留健康连接，核对输入和页面]
    Browser -->|已发出命令后断线| Lost[释放旧控制器，禁止重发动作]
    Lost -->|尚可恢复| Reopen[同一浏览器模式显式重新打开并核对现场]
    Lost -->|恢复机会已用完| Unavailable[本轮撤下浏览器工具]
    Browser --> Local[本机 supervisor]
    Local -->|本人 Chrome 允许连接| Tabs[严格绑定本次任务标签]
    Tabs -->|同一连接报告新页与来源 ID| Browser
    Local -->|无端点或明确要求隔离| Private[临时 Chrome]
    Browser --> Cloud[云端沙箱]
    Cloud -->|根会话默认| Live[沙箱持有的 Chromium]
    Cloud -->|明确隔离或子任务| Ephemeral[临时 Chromium]
    Live -->|正常断开后暂停| Parked[断开出口并收回控制权]
    Parked -->|同一沙箱与根会话的新一轮获准连接| Live
    Policy -->|仅本地会话| Desktop[桌面扩展]
    Desktop -->|单步操作或同一窗口连续点按| Mac[本机 macOS 应用]
    Desktop -->|连续点按进度| Progress
```

[云端装配](../../apps/backend/services/runtime/src/bootstrap/turn-host.ts)和[本机装配](../../packages/runtime-local/src/runtime/local-plugins.ts)在冻结前追加同一个发布版本。工具名为 `browser__<操作>`。普通对话、搜索工具和读取 Skill 均无需启动浏览器。首次授权操作通过[官方客户端](../../packages/agent-plugins/plugins/browser/lib/browser.ts)启动或连接固定版本的 `agent-browser mcp` 前台进程。该内部通信由扩展管理，随包声明由宿主核验，远端授权不能传入 stdio 命令。镜像与应用构建时准备可执行文件，启动时核对版本。升级时同步更新工作区目录、锁文件和[沙箱镜像](../../apps/backend/services/runtime/sandbox-assets/runtime/Dockerfile)。

启动参数、会话、浏览器配置、输出目录和关闭范围归宿主。只允许显式打开无凭据的 HTTP(S) 网址。导航、点击、脚本和上传使用共享的外部副作用审批。读取页面、等待和截图需要先打开目标。上传限制在当前工作区。浏览器反馈保留 CLI 的内容边界，页面文本作为不可信输入。[截图工具](../../packages/agent-plugins/plugins/browser/tools/screenshot.ts)按新增文件审批。扩展校验 PNG、JPEG 或 WebP，单张上限 4 MiB。宿主按调用身份在工作区的 `screenshots/` 下独占新建文件，云端目录为 `/workspace/work/screenshots/`。发布成功才返回 `files[]`，模型获得工作区路径，客户端从 [持久文件引用](chat-ui-protocol.md)打开图片。浏览器关闭后文件保留。失败和取消不得产生虚假交付。视觉复核时 `review: true` 由扩展消费，使用 SDK 原生图片文件部分传递像素，保留页面内容边界，禁止把图片编码、临时路径或签名地址写入文本。[模型投影](../../packages/runtime-core/src/harness/messages.ts)对纯文本模型明确提示图片已省略，像素相关项标为未验证。截图可能进入会话和模型输入，避免敏感内容。按指定视图取证，不查找或复制临时文件。见[本机浏览器集成测试](../../packages/runtime-local/test/browser.test.ts)。

[内核执行器](../../packages/runtime-core/src/tools/workflow/program.ts)按需加载 `run`。方法不可用或参数校验未通过时，程序收到可捕获的 `ToolError`，可以原地纠正。此时尚未提交子调用，也不计入已执行步骤。未捕获时，父调用只返回可信的纠正提示和已完成动作。审批拒绝、实际调用失败、结果不明和取消仍会终止程序。

程序暂停时先检查整批请求。并发批次包含写操作时整批停止，即使同批其他方法无效也不放行写操作。独立读取中出现参数错误时，仅将错误交还程序，合法的读取仍待签发。通过检查后，[父调用](../../packages/runtime-core/src/tools/workflow/harness.ts)在同一事务里替换私有恢复点并提交子调用。子调用经普通执行器结算后，程序读取回执继续。同一程序复用签名密钥，仅保留最新恢复点。签名、会话、调用身份或目录校验失败时停止，不会从头重发操作。

浏览器操作和桌面连续点按通过[随包扩展入口](../../packages/agent-plugins/src/extension.ts)上报动作或等待原因，只传固定提示。[工具进度](chat-ui-protocol.md)沿用对应子调用的临时输出，取消或结束后停止发布。审批展示实际工具和参数，程序内部的原始结果及恢复点不进入对话历史。

[浏览器扩展](../../packages/agent-plugins/plugins/browser/index.ts)按单项操作占用队列，等待审批期间释放队列。浏览器程序不能启动浏览器、执行页面脚本、上传或截图。程序报错时只描述可信进度和纠正方法，避免将页面内容当成系统指令。中断后先核对页面状态，避免重复提交。参见[取消和失败测试](../../packages/agent-plugins/plugins/browser/test/program.test.ts)和[实际浏览器测试](../../packages/runtime-local/test/browser.test.ts)。

每次执行尝试串行使用一条控制连接。等待输入或审批时保留连接，守护进程不另设空闲退出时间。宿主负责回收，云端仍受执行期限和沙箱寿命约束。正常结束释放控制连接并销毁临时浏览器。连接个人 Chrome 时保留标签和页面上已发生的操作。Cookie 和存储由 Chrome 按站点管理，宿主不导出、复制或回放登录凭据。

已连接的 MCP 服务返回 JSON-RPC 请求错误时，只结束该次调用。页面操作失败也保留健康连接。工具参数有误时先纠正参数。无法判断投递结果时先核对现场，禁止重放动作。

[控制连接](../../packages/agent-plugins/plugins/browser/lib/browser.ts)每次执行尝试最多恢复一次。初始化断流且尚未发送命令、未连接个人 Chrome 时，可重新握手一次。发出命令后断流或已授权的本机通道断开，先回收旧控制器和标签引用，再由模型用原入口、获准网址重新打开并检查页面。禁止切换个人与临时环境。授权被拒、版本不符或恢复再次失败时，本轮停止使用浏览器。等待、重复加载插件或另派任务都不应作为恢复手段。见[断线回归](../../packages/agent-plugins/plugins/browser/test/extension.test.ts)和[真实执行循环测试](../../packages/runtime-local/test/runtime.test.ts)。

[本机宿主](../../packages/runtime-local/src/runtime/browser.ts)在获准启动时[从系统监听信息定位 Chrome](../../packages/runtime-local/src/runtime/chrome.ts)。macOS 可能限制其他应用读取 Chrome 资料目录。宿主只查询当前用户在本机回环地址监听的标准安装版 Google Chrome，核实进程路径并排除无头、独立资料目录和命令行调试实例。只有唯一候选时才向 `/devtools/browser` 发起[由 Chrome 确认的连接](https://developer.chrome.com/docs/devtools/agents/use-cases/auto-connect)。不读取浏览器资料文件，不探测常用端口。授权覆盖浏览器实例，权限较大，仅用于可信任务。宿主在自己的临时目录持有 Darwin 独占锁，同一个用户的 Chrome 同时只允许一个任务控制。

普通 `browser__open` 默认复用个人 Chrome，登录排障和走查沿用这个默认值。只有用户明确要求无痕、隔离或未登录测试时，才直接使用 [`browser__open_isolated`](../../packages/agent-plugins/plugins/browser/tools/open_isolated.ts)。两个入口共用导航参数和审批策略。切换前先关闭当前连接。未发现个人 Chrome 调试端点时使用临时窗口。多个候选、进程查询失败或已有任务占用时报告失败。查询失败不会缓存为连接，后续明确请求的隔离测试仍可启动。本机宿主先等待 Chrome 完成授权握手，再启动控制器，避免人工确认占用控制器的协议探测时间。握手被拒绝或等待期间取消时，立即断开连接并释放锁，同一轮不再发起连接。调试端点、配置和启动参数由宿主持有。

[标签选择](../../packages/agent-plugins/plugins/browser/lib/tabs.ts)在扩展内完成。先列出页面，再在当前连接启用[严格的标签绑定](https://agent-browser.dev/cdp-mode#tab-pinning)，避免初次绑定额外创建空白页。`open` 和带网址的 `read` 按完整网址匹配，包括查询和片段。同址多页时优先选择任务已认领的候选，仍有多页时只接受唯一活动页，否则停止并要求选定标签。命中时按目标 ID 切换，核实网址后直接读取现场。未命中时先新建空白页，再在新页导航一次。`tab_new` 总是新建。标签列表和切换限本次已认领的页。只有扩展显式新建的页允许关闭，用户原有和网页打开的标签都保留。目标丢失时停止当前操作。个人 Chrome 禁用页面脚本、诊断日志和隐式新建标签参数。

个人 Chrome 的控制器固定在选中页，标签列表不含来源。[本机宿主](../../packages/runtime-local/src/runtime/chrome-tabs.ts)通过仅限本机、随机路径、单次接入的 WebSocket 转发同一条授权连接。按 `Target.targetCreated`、`Target.targetInfoChanged`、`Target.targetDestroyed` 通知创建、导航和关闭，传给扩展的只有来源和目标 ID。网址、标题及活动状态由控制器的标签清单和切换结果核实。

[操作分类](../../packages/agent-plugins/plugins/browser/lib/operations.ts)区分观察、操作前检查和页面操作。页面操作发出前记录当前标签，默认在操作返回后继续接收 2 秒内由它打开的新页。普通操作不会额外轮询。先创建空白页时保留目标 ID，导航后才让无凭据的 HTTP(S) 页面出现在任务清单。等待时可由浏览器事件唤醒。关闭即移除，丢失选中页时禁止将输入自动转给其他标签。

操作后只有一个明确的新页时可自动跟随。要求观察时读取新页，多个候选保留原选择。若延迟切换发生在下次输入或命中检查前，停止操作并要求重新观察。`tools.browser__tab_list()` 只列出任务标签，不改变选择。`tools.browser__tab_switch({tab})` 按目标 ID 切换，即使网址相同也使用不同的标签身份。切换后用新快照定位。

已知操作会延迟开页时，在同一浏览器程序中先记下标签 ID，操作后用 `tools.browser__wait_for_new_tab({previous, timeoutMs})` 等待唯一新页，超时停止，禁止重放操作。个人 Chrome 按明确等待时间延长来源匹配窗口。临时浏览器沿用控制器原生的开页行为。需要将新标签信息交给模型时，程序显式返回本次观察到的标签。见[标签隔离测试](../../packages/agent-plugins/plugins/browser/lib/tabs.test.ts)和[真实 Chrome 回归测试](../../packages/runtime-local/test/chrome.test.ts)。

本机对打开和切换的目标标签设置 `tab keep live`，让窗口最小化后动画帧仍可推进。页面会报告可见和聚焦，后台渲染会消耗额外资源。[云端](../../apps/backend/services/runtime/src/infrastructure/host/adapters/cloud-sandbox.ts)使用沙箱内无头 Chromium，网络受[出口策略](../微服务/sandbox.md)约束。云端不连接个人 Chrome。[插件指令](../../packages/agent-plugins/plugins/browser/instructions.ts)要求复用已有登录态。遇到登录阻塞时，仅在可见窗口用 `ask_user` 等待用户手动登录，再核验访问状态。无头窗口下应停止受阻路径，说明原因并建议改用已登录的本机 Chrome。模型不得索取或代填凭据。

临时浏览器和云端会话浏览器都按完整网址复用已打开的页面，打开其他网址时保留原有网页。带网址的 `read` 沿用同一选择规则。显式刷新用 `tools.browser__reload()`。临时浏览器的标签只在连接存续期间保留。云端根会话默认沿用同一沙箱内的浏览器。正常结束时[沙箱监督器](../../apps/backend/services/runtime/sandbox-assets/runtime/runner.py)暂停浏览器并关闭出口连接。下一轮获准后重新连接，仍按完整网址复用标签，保留登录和未提交的修改。显式关闭、连接取消、控制权过期或沙箱回收会销毁对应的浏览器。子任务和明确要求隔离的操作始终使用临时浏览器。浏览器资料不写入工作区和文件快照。

## 随包桌面扩展

激活 `desktop@builtin` 后，程序可调用 `tools.desktop__status()`、窗口快照、控件查询及 `tools.desktop__sequence`。连续点按逐步复核窗口和按钮身份。剪贴板、直接物理输入、应用启动和截图保持单步调用。

[桌面扩展](../../packages/agent-plugins/plugins/desktop/index.ts)由[本机产品目录](../../packages/agent-product/src/local.ts)将 45 项操作注册为 `desktop__<操作>`。选中 `desktop@builtin` 后通过 `tool_search` 按需发现具体操作。桌面扩展只在本机启用。

[连续点按](../../packages/agent-plugins/plugins/desktop/tools/sequence.ts)只接受目标应用、窗口 ID 和有序的按钮名称。整段占用同一队列位置，需要审批时只对本次生效。每步在目标窗口重新读取辅助功能树并按完整名称匹配唯一按钮。目标变化、树不完整、出现对话框、按钮歧义或投递失败立即停止，不自动重发。完成后返回点按数和最终窗口树。键盘、剪贴板、截图、脚本和任意命令不进入连续点按。

[原生控制进程](../../packages/runtime-local/src/runtime/desktop.ts)按需启动随包的 `agent-desktop --headed mcp` 和同版本的 macOS helper。每次执行尝试使用独立的临时状态目录和连接，操作串行执行。应用、窗口、指针、键盘和剪贴板属于当前 Mac 用户。取消或退出时监督程序回收工具进程，清理临时引用，用户应用和已生效的操作保留。界面变化后重新获取引用，投递结果不明时不自动补发动作。见[生命周期测试](../../packages/agent-plugins/plugins/desktop/test/integration/extension.test.ts)。

[权限检查](../../packages/agent-plugins/plugins/desktop/lib/desktop.ts)只返回平台、授权状态和必要的操作提示。访问应用内容、枚举窗口、读写剪贴板及截图等均按外部副作用执行会话授权。macOS 辅助功能未授权时阻止应用访问。录屏权限只用于指定应用或窗口的截图。不得通过桌面操作绕开其他工具的拒绝决定。启动仅接受应用名或 bundle ID，不接收命令、附加参数、进程环境或调试地址。关闭应用只允许请求正常退出。见[本机实测](../../packages/runtime-local/test/desktop.test.ts)和[使用说明](../../apps/cli/README.md#操作本机-mac)。

授权状态以实际控制进程为准。首次检查或直接操作遇到缺少辅助功能时，由扩展通知本机宿主。状态查询不接受参数，返回录屏状态供查看。只有实际调用指定窗口的截图工具且缺少录屏权限时才提示录屏，其他操作不受影响。对新的操作，先复查所需权限中上次未授权的项。一次执行尝试中同一权限只提示一次。原生操作中途被拒时，只复查权限，不重放动作。[桌面主进程](../../apps/desktop/electron/desktop-permissions.ts)在弹窗前和跳转设置前静默检查 Comer 的对应权限。若已授权则不打扰用户，主进程的检查不替代控制进程的执行判断。批量授权还会请求无关的自动化权限，因此这里按用途分开。用户返回后重新检查，打开设置本身不能作为授权凭据。见[扩展测试](../../packages/agent-plugins/plugins/desktop/test/integration/extension.test.ts)和[引导测试](../../apps/desktop/test/desktop-permissions.test.ts)。

[桌面截图](../../packages/agent-plugins/plugins/desktop/lib/screenshot.ts)经本机宿主在工作区 `screenshots/` 下保存 PNG，返回与浏览器截图相同的文件引用，供主会话、分支和报告预览使用。有效图片在 3 MiB 内时额外向视觉模型提供原生 PNG 文件部分。较大图片保留文件链接，模型只收到路径和说明。纯文本模型可继续读取辅助功能树。截图可能包含敏感信息，关闭会话后工作区中的文件仍会保留。

## Turn resolve 与执行生命周期

每个 Turn 在首次采样前冻结权限，后续按已提交结果展开能力。

1. 产品宿主核验会话和成员身份。Canvas 从已授权会话读取 `project_id` 和 `canvas_id`。`resourceGrants` 按目标服务携带密封授权、到期时间和必要的非秘密资源绑定，客户端不能提供这些字段。新一轮、委派、续跑和卡片调用都从产品宿主取得授权。
2. [签发端](../../apps/backend/libs/inner-api-go/resourcegrant/grant.go)将身份和绑定密封为有效期 30 分钟的目标服务凭据。`KNOWLEDGE_MCP_GRANT_KEY` 仅供 Chat、Canvas 服务端和 Knowledge 使用。`CANVAS_MCP_GRANT_KEY` 仅供 Canvas 服务端使用。Runtime 按根会话确定产品，用自己的工作负载凭据绑定当前运行编号和尝试次数。卡片使用独立请求编号。服务端验证执行证明、授权及资源权限，知识库和画布工具只接受 Turn 调用。
3. 宿主将同一份选择结果用于生成快照和挂载执行端口。[插件层](../../packages/agent-plugins/src/snapshot.ts)先校验原始声明，再按持久化字段清单冻结插件定义。首次执行和恢复都用这份定义构建[工具目录及其摘要](../../packages/agent-product/src/manager.test.ts)。宿主只持久化去除 grants 的快照。`PluginManager` 校验发布版本、工具策略、宿主绑定和每个远端服务的唯一授权。只有随包声明与冻结清单完全匹配时才绑定本轮实现。
4. `load_plugin` 成功提交后，扩展工具以 `<namespace>__<tool>`、远端 MCP 以 `mcp__<server>__<tool>` 进入 Turn-frozen capability catalog。[工具搜索](../../packages/runtime-core/src/tools/discovery/tool-search.ts)按命名空间列出扩展和远端服务。完整名称精确命中带命名空间的延迟工具时只返回该项。关键词查询复用当前目录的搜索索引，有覆盖所有有效词的候选时只返回这些候选，否则按相关性返回部分匹配。见[目录测试](../../packages/runtime-core/src/tools/discovery/tool-search.test.ts)和[本机请求测试](../../packages/runtime-local/test/runtime.test.ts)。每次采样前，[ModelCatalog.project](../../packages/runtime-core/src/tools/core/loadout.ts) 读取所选路径已提交的 `tool_search` 成功结果。普通工具可沿用导入历史中的发现记录。声明 `discoveryScope: "turn"` 的工具只使用本轮记录。只有当前目录允许且已发现的延迟工具才进入本次请求。共享 Runtime 将模型调用记为 Call 并控制执行。用户选择 `full-access`（「完全访问权限」）时，共享 Runtime executor 直接执行本轮已激活且不触发显式 forbidden 的插件工具；`ask-for-approval` 对开放目标写入、破坏性动作和未分类调用创建人工 `Interaction`，`risk-based-approval` 对同类调用发起独立 reviewer ModelRun，人工专属风险仍请求用户。已分类且信任范围已知的只读或无副作用工具，以及明确标记 closed 的非破坏性写入可直接执行。审批依据包括 Turn 冻结的 manifest policy 与签发 Call 时的授权模式，远端 annotations 不能提升权限。
5. 首次实际调用远端服务时用官方 `@ai-sdk/mcp` 客户端建立 Streamable HTTP 连接，客户端名为 `agent-plugins`。远端 inventory、名称和 schema 必须与 immutable release 一致，否则 fail closed。连接与 inventory 握手上限为 10 秒，`maxRetries: 0`。`external-mcp` 的 HTTP transport 注入 `guarded-fetch` 并拒绝 redirect，阻断私网/loopback/link-local、DNS rebinding 与 redirect SSRF；随包云端服务走固定内网地址。云端关闭时先关闭 MCP client，再关闭 guarded transport。直接执行的 MCP Call 使用 SDK 的 `onProgress`。SDK 按请求关联进度并在请求结束后清理回调。共享执行器只将进度值、可选总量与消息作为同一 Call 的 `preliminary` 快照发布，忽略进度令牌和扩展元数据。进度不改变权限、执行期限、模型历史或结算状态。工具请求的取消信号合并单次调用与 Turn 生命周期。单次调用取消时，SDK 取消对应的 HTTP 响应读取，仍有效的连接可供后续调用复用。Turn 结束或失去执行权时释放当前连接的使用权。具体工具的业务 deadline 必须由其 contract 显式声明。见[真实 SDK 与模拟 HTTP 响应测试](../../packages/agent-plugins/src/mcp.test.ts)。
6. Turn 完成、失败或取消后按逆序 dispose；部分加载失败也释放此前已取得的 client。普通 MCP `isError` 作为统一 `ToolOutcome` 结束对应 Call attempt，并由共享 Runtime 决定是否开始下一 model Step；取消和协议损坏不伪装成业务结果。

外部 MCP 返回的 annotations 或 `_meta` 不是授权来源，不能提升 trust、effect、execution 或 Code Mode 可见性。只有显式发布为 `read + inline + open-world` 的工具可声明 `callableByCodeMode`。tool name、schema 或 inventory 漂移必须发布新 release，不能运行时静默接受。

随包 Skill 只向模型公布限定名和描述，命中后由 `load_skill` 读取正文。工作区内容和包内内容共用同一加载入口，包内名称采用 `name@builtin:skill`。同轮可加载不同技能，每个名称与修订只加载一次。`read_skill_file` 按已加载技能和清单相对路径读取，拒绝跨目录、链接和未声明路径。修改指南不会直接授予执行权限。

HTTP MCP 服务可在 `extensions["com.comer"]` 声明 `skills: true`。只有当前授权允许且服务声明资源和 `io.modelcontextprotocol/skills` 扩展时，`load_plugin` 才分页调用 `skills/list`。成功回执冻结服务限定名、描述和清单摘要。接管时按已提交回执重建目录，不重新发现。读取正文和参考文件前，[技能读取器](../../packages/agent-plugins/src/mcp-skills.ts)重新核验授权、`skills/get` 的清单修订及声明路径，通过 `resources/read` 读取对应资源，校验 URI、长度、摘要、UTF-8 和技能头部。单个文本资源上限为 512 KiB。技能内容不授予工具权限。

## 本地持久化与安全边界

[本机宿主](../../packages/runtime-local/src/runtime-worker.ts) 只装载随包发布的能力。客户端不能指定插件、执行路径或连接凭据。worker 不扫描用户目录。云端专用插件不进入客户端构建。

[本地存储](../../packages/runtime-local/src/runtime/session-store.ts) 只保留会话、消息和反馈等本地事实。调用模型前，宿主在 journal 中冻结本轮去密快照。应用重启或从另一端回答审批时沿用原批次。空快照保持为空，清单或绑定漂移时拒绝恢复。新一轮才使用当前默认值。

云端审批或问答后续跑沿用同一个逻辑 Turn。新执行者持有效租约读取首次持久化的快照，重新取得凭据，校验原摘要和完整投影。仅凭据续签可继续。清单、部署端点或资源绑定改变时结束本轮，不能用当前配置覆盖原权限。

云端 PostgreSQL 使用同名语义的 `session_turn_plugin_snapshots` 作为 audit/recovery 事实。两种持久层都不凭 snapshot 自动重放工具；崩溃恢复只恢复已提交 journal。connection grant 仅在执行进程内存中存在，Turn cleanup、utility 退出或 Abort 都结束其可用生命周期。

## 取舍与一手依据

云 Runtime 按 Turn 管理 MCP client。宿主把执行环境交给随包扩展，扩展自行持有并释放本轮资源。

首次准备 Turn 时冻结可用插件。每个 ModelRun 通过 [AI SDK `streamText`](https://ai-sdk.dev/docs/reference/ai-sdk-core/stream-text) 发送当时可见的工具 schema 并收集原生 tool parts。共享 Runtime 接管本地 Call 的审批、执行、暂停和恢复。延迟工具发现由[共享路由](../../packages/runtime-core/src/tools/router.ts)负责。`@ai-sdk/mcp` Streamable HTTP client 使用官方实现。外部 URL 通过 `transport.fetch` 进行连接校验，参见 [AI SDK MCP 安全指南](https://ai-sdk.dev/docs/ai-sdk-core/mcp-tools#securing-remote-server-urls)。

[Desktop](../../apps/desktop/README.md) 和 [CLI](../../apps/cli/README.md#浏览器走查) 共用本机运行时。[本机测试](../../packages/runtime-local/test/local-plugins.test.ts)覆盖离线注册、拒绝客户端传入插件以及冻结清单校验。[云端测试](../../apps/backend/services/runtime/src/infrastructure/clients/plugin-capabilities.test.ts)覆盖工具和技能同步激活、根会话归属、授权隔离与恢复。

同一份清单可独立组合 Skill、MCP 和通过 Bash 使用的 CLI。连接与工具发现使用 [MCP SDK](https://modelcontextprotocol.io/docs/sdk) 和 AI SDK，工具授权以当前会话的插件快照和连接身份为准。

被否决：Runtime 内硬编码 Knowledge/Canvas clients、Chat/renderer 保存 URL/token、Admin 执行 MCP、服务启动时隐式 seed、每插件一个 Agent、运行中热替换 release、自动重试非幂等 MCP 调用、把远端 annotations 当权限，以及为旧数据库或旧 tool name 保留双写/alias。

## 实现与验证边界

- shared contract/lifecycle：[plugin types](../../packages/agent-plugins/src/types.ts)、 [manager](../../packages/agent-product/src/plugin-manager.ts)、 [MCP loader](../../packages/agent-plugins/src/mcp.ts)、 [persistence projection](../../packages/agent-plugins/src/snapshot.ts)
- [产品包选择](../../packages/agent-product/resources.cjs)、[资源授权](../../apps/backend/libs/inner-api-go/sessionhost/capabilities.go)、[执行绑定](../../apps/backend/services/runtime/src/infrastructure/clients/plugin-capabilities.ts)
- host binding/resolve：[Chat projection](../../apps/backend/services/chat/internal/application/projection.go)、 [Runtime run](../../apps/backend/services/runtime/src/application/agent/runs/run.ts)、 [Desktop session manager](../../packages/runtime-local/src/runtime/session-manager.ts)
- system MCP surfaces：[Knowledge server](../../apps/backend/services/knowledge/src/api/mcp/server.py)、 [Canvas server](../../apps/backend/services/canvas/internal/api/mcp/server.go)

最低验证包括组合与绑定拒绝、跨产品授权拒绝、凭据不落库、远端工具契约一致、按需发现、取消与清理、续签与快照漂移、客户端无法注入插件。生产部署和真实第三方服务连通性需独立验证。
