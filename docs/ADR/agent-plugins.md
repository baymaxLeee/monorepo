# 当前决策：Turn-frozen Agent 插件

状态：当前。云端 Runtime 和本地 App Server 共用 [PluginManager](../../packages/runtime-core/src/plugins/manager.ts)。Admin 管理平台发布的 MCP 和 Skill。宿主还可以随发行物装载直接提供工具、指令和 Skill 的扩展。

决策键：如何让系统内置能力和外部 MCP 使用同一套可安装、可审计、可取消且不泄露凭据的插件生命周期，同时保持一个共享 Runtime Turn/Step 状态机，而不引入 Agent/Bot/profile 工厂。

## 所有权与数据模型

[扩展声明](../../packages/runtime-core/src/plugins/extension.ts)负责能力注册。产品宿主提供授权和执行环境。两类插件都进入同一个 Turn、ModelRun、Call 和 Interaction 生命周期。

| 阶段 | Authority | 持久内容 | 禁止内容 |
| --- | --- | --- | --- |
| Catalog | Admin | 稳定 `name@marketplace` ID、展示信息、来源、trust、安装策略、availability | endpoint secret、运行中连接 |
| Release | Admin | 规范化 manifest、语义版本、内容 digest、固定 MCP endpoint、允许的 tools/schema/policy、Skill revision | 可变同 digest 内容、用户输入的临时 endpoint |
| Installation | Admin workspace | 选定 release digest、enabled、普通 config、加密 secrets、单调 revision | 明文 secret 回显、Runtime 私有副本表 |
| Bundled release | 云端 Runtime 和本地 App Server | `name@builtin`、版本、指令与工具声明的摘要、Skill 修订 | 远端选择、客户端指定可执行文件、用户目录扫描 |
| Host binding | Chat/产品宿主 | 只有产品资源插件需要的非秘密 resource bindings | 普通插件开关、URL、header、credential、tool policy |
| Turn snapshot | Runtime/Desktop | 不可变 release、activation 与 snapshot digest | tenant/workspace scope、workspace revision、connection grant、Authorization/token |
| Connection | 执行宿主内存 | Admin 解析出的短生命周期 headers/grant、MCP client | Chat、renderer、日志、PostgreSQL/SQLite snapshot |

Catalog 是全局可治理资源；installation 是 tenant/workspace 授权状态，也是云端 Chat 的默认运行配置；activation 由宿主把当前 installation 与必要的产品资源绑定合成；snapshot 是某个 Turn 的冻结执行事实。安装、启停或换 release 只影响后续 Turn，不能在执行中替换当前 tool schema。Admin 的 workspace revision 与全局 catalog generation 共同组成 CAS：前者覆盖工作区安装状态，后者覆盖 `listed`、`availability`、`install_policy` 和最新 release 等全局目录变化。缓存投影与授权 resolve 必须同时匹配两者；Runtime 与 Desktop 都不复制 owner 表。

tenant/workspace 只存在于 Admin 与宿主 resolver 的授权输入和返回校验中，不进入 shared agent runtime。宿主确认返回 scope 与当前认证上下文一致后，投影为 tenant-neutral 的冻结 snapshot；shared plugin manager 只验证 snapshot identity、manifest、activation、grant 、内置扩展的发布内容与远端 MCP inventory。恢复时重新经过同一宿主 resolver，并以规范化后的插件内容投影拒绝配置漂移。宿主生成的 snapshot digest 是不透明审计标识，不作为核心层的业务作用域或恢复策略。

共享 MCP 客户端协商官方 Apps 扩展，按 SDK 的可见性规则校验模型工具清单。工具执行成功后，同一授权连接读取工具 `_meta.ui.resourceUri` 声明的 `ui://` 资源并校验 URI 和 MIME。仅宿主生成的资源随这次工具结果存入 journal 的 `_meta.mcpAppResource`，以便重开历史时展示相同版本。读取资源失败时保留工具执行结果。渲染器支持本次资源读取、用户确认的草稿追问和下一条消息的上下文。对于显式声明 `app` 可见且 release 标为同步只读的原工具，宿主在已捕获的资源内保存 release digest、工具名、激活绑定和 SDK 资源指纹。云端 Chat 和 Desktop 本地会话在用户确认卡片内的调用参数后，从当前会话的已提交助手消息查找该调用，按当前身份重新解析安装，通过短连接重新核对工具可见性、schema、绑定及 HTML/CSP/permissions 指纹，然后将原生 `CallToolResult` 直接返回 iframe。历史数据缺少宿主绑定时继续支持展示。Code Mode 可调用的工具返回模型可见数据，普通工具的模型投影与历史压缩均移除宿主 `_meta`。参见 [AI SDK MCP Apps](https://ai-sdk.dev/docs/ai-sdk-core/mcp-apps)。

Release digest 覆盖 endpoint、贡献与策略。配置和 secret 属于 installation，不进入 release digest；resolved snapshot digest 刻意排除 connection grants。持久化 projection 使用逐字段白名单，因此未来给 resolve 结果增加敏感字段也不会默认落库。

[Chat 和 Canvas 的宿主适配层](../../apps/backend/libs/inner-api-go/sessionhost/capabilities.go)把插件声明从 Protobuf 转成 JSON 时，省略空的工具约束、前置条件和绑定列表，保留非空列表。这样首次执行收到的可选字段与[恢复快照](../../packages/runtime-core/src/plugins/snapshot.ts)一致，避免把 `null` 和缺失字段算成不同的工具目录摘要。见[序列化测试](../../apps/backend/libs/inner-api-go/sessionhost/capabilities_test.go)。

[`loadMcpServer`](../../packages/runtime-core/src/plugins/mcp.ts) 按工具注册范围生成审批键。它计算插件 ID、release digest、server、tool 和资源绑定的摘要，`planToolCall` 将其纳入 authority。系统插件的会话授权随身份作用域隔离。外部及本地 grant 没有可核验的稳定账号标识，需要人工批准的调用只能单次授权。建立连接与执行前核对凭据有效期。`plugins/mcp.test.ts` 和 `tools/orchestrator.node.test.ts` 覆盖凭据续期、过期及绑定变化。

## 发布、安装与产品选择

Super admin 通过 Admin 管理面发布规范化 immutable release；workspace admin 安装、启停或卸载并提供 manifest 声明的精确 config/secret 集合。Admin API 从不回显安装 secret。外部 MCP 不能声明 `system` trust，插件也不能把自己的 tool 提升为 closed trust；系统 release 必须同时是 `system` source 与 `system` trust。

Admin 随发行包提供 `knowledge@platform` 与 `canvas@platform` 两个系统 release。其工具与权限清单见 [系统插件契约](../../schemas/mcp/system-plugins.json)。开发环境 bootstrap、Single-VPS one-shot 和 Kubernetes 发布 Job 在迁移后运行 Admin bootstrap，用当前部署的 MCP 地址计算 release digest 并发布到目录。发布新 release 或重跑同一版本都保留管理员的可见性、安装策略和工作区已选版本。默认安装策略见下文。

[Admin](../../apps/backend/services/admin/internal/application/agent_plugins.go) 在首次读取或变更工作区插件时锁定工作区版本。初始版本 1 表示该工作区没有人工配置。此时将目录中可用、标记为默认安装且无需配置或密钥的可信系统插件一次性安装、启用并推进版本。已配置工作区保留原状态，管理员之后的停用、卸载和版本固定均有效。[目录迁移](../../apps/backend/services/admin/migrations/v1.0.0/v1.0.0.1.up.sql)为已发布且可用的知识库与画布设置默认安装策略。

Chat 与 Canvas 各自以 tenant/workspace 为键缓存 Admin 的 revisioned runtime configuration。该投影只有已安装且 enabled 的 plugin ID 与 `requiresBindings`，不含 manifest、endpoint、secret 或 grant。缓存未命中时读取一次；普通 Turn 直接从缓存生成 activation，再向 Admin 按已知 ID 申请短期授权，不重新枚举可用插件。Admin 在同一事务里比较 `expected_workspace_revision` 与 `expected_catalog_generation`，任一变化都返回冲突；宿主丢弃缓存、重新读取一次并重试。若刷新后再次冲突，宿主在返回可重试错误前只失效仍与本次 generation 相同的缓存项，不能删除其他并发请求已经刷新的更新版本。共享加载使用独立的有界 context，单个请求取消只停止该等待者，不取消同 workspace 的其他等待者。缓存同时采用 TTL 与容量上限的 LRU 淘汰，避免失联通知造成无限陈旧或多租户进程内存单调增长。这样已有会话在下一 Turn 使用新配置，同时多实例 Chat 或漏失通知也不会继续执行陈旧授权。

工作区安装启用即对云端 Runtime 可见，不存在普通会话的手动插件选择。需要 required bindings 的插件只有在产品宿主提供资源上下文时才进入 activation。Canvas 服务从已授权的会话绑定读取 `project_id` 和 `canvas_id` 并注入 `canvas@platform`。创建、发送、恢复与卡片调用都不接受客户端指定资源。Chat 仅启用无需资源绑定的工作区插件。Admin 在每次 grant resolve 时再次校验 installation、enabled release、角色和绑定，缓存只提供候选配置。云端和本机宿主都自动装载随包扩展，平台 system 插件限云端执行。

Admin 发布的系统工具范围如下。

- `knowledge@platform` 的 MCP inventory 只有 `knowledge_search`；
- `canvas@platform` 的 MCP inventory 只有只读 `get_canvas_context`；
- 旧 Canvas 更新、节点生成、故事板提交和 Runtime 内建 Knowledge search 不保留 alias 或 fallback。

## 随包扩展与浏览器

[浏览器包](../../packages/browser/src/extension.ts)沿用[上游扩展目录](../../packages/browser/NOTICE)的组织方式。单步操作的参数与描述以同版本的 `@agent-browser/sandbox` 目录为基础。[工具注册](../../packages/browser/src/lib/catalog.ts)首轮展示 `browser__open`、`browser__open_isolated`、`browser__code_mode`、`browser__snapshot`、`browser__read`、`browser__screenshot` 和 `browser__close`。另外 37 个单步工具通过 `tool_search` 发现。浏览器提示词、工具策略、截图和页面内容边界只在扩展内定义。

程序内直接展示已许可的常用操作、定位、视图检查、批量读取、控件状态和条件等待的签名。其余可用方法通过 `await tools.search({query})` 查询。空查询返回全部补充方法。查询仅在程序白名单内匹配名称和描述，返回方法名、描述和签名，不访问页面、不计入页面操作，也不会授予新能力。已知方法可直接调用。外层 `tool_search` 发现的单步工具不会自动获得程序内权限。

[交互等待](../../packages/browser/src/lib/interaction.ts)由单步工具和程序共用。点击、双击、悬停、拖动、输入、选择和勾选先查目标，拒绝多义选择器。等控件可见、可用，可编辑字段还要解除只读。勾选和取消勾选允许操作隐藏的复选框。悬停、拖动和双击比对连续的边界框。单击由原生工具在发出输入前检查位置和遮挡。只有固定版本明确返回尚未投递的遮挡或禁用错误才会继续等。投递不明、观察失败或取消都停止，禁止重发。`tools.locate` 按已知角色和完整名称定位唯一控件，可限定容器。如果紧接的操作在投递前发现引用失效，可在同一网址、同一范围内重新定位一次。匹配不唯一、网址改变、已尝试投递或只提供裸引用时停止。

等待文字、选择器、网址或加载状态时，对外只提供 `timeoutMs`，默认 2 秒，已知慢页面可显式延长。[目录适配器](../../packages/browser/src/lib/catalog.ts)将其传给浏览器条件参数 `waitTimeoutMs`。MCP 的同名 `timeoutMs` 只控制子进程，提前结束子进程会让后台等待继续占用命令队列。先用快照确认页面状态，只等待有依据的新条件。失败后先检查页面，不重放已生效的动作。

交互前的检查和 `tools.wait_for_change` 共用相同的默认等待时长，轮询只读条件，支持取消。对唯一的状态区，`tools.wait_for_change` 跳过原文 `previous` 和可选的 `pending` 列表中明确已知的过渡文字，所有读取共用一次超时。比如点击保存后从“编辑中”进入“保存中”，把“保存中”列入 `pending` 后，成功、失败或意外提示都会按原文返回。程序应核对结果再继续，超时后先检查页面，禁止重新提交。已知弹窗或提示条用选择器的出现和消失验证，导航用 `tools.wait_for_url` 验证。等待的网址模式只参与匹配。需要目视演示时，程序参数 `demonstrate: true` 启用曲线移动、分段滚动和按键节奏。单击或双击时，仅对无内联样式的目标调用浏览器的临时轮廓标记，避免清除原有轮廓。

没有可靠的状态选择器时，在同一程序里用 [`tools.wait_for_view`](../../packages/browser/src/lib/snapshot.ts) 读取含静态文字的紧凑快照，可用 `selector` 限定区域。仅当快照包含 `pending` 中任一过渡短语时继续等。首次读取完整视图，之后请求增量，无变化就继续等待，局部变化后重读完整视图再判断。只返回最终观察到的快照和当前引用。短语缺失时立即返回，调用方仍需核对结果。等待共用一次超时，超时或取消后不再执行后续输入。固定时长等待只保留可独立发现的单步工具。

[批量读取](../../packages/browser/src/lib/reads.ts)在一个浏览器请求里按序执行固定只读命令。模型只能指定选择器和要读取的字段。批量核对表单用 `value` 读取当前输入值，`checked` 读取勾选状态。逐条核对位置和结构，仅返回选定字段，缺失或多义目标对应 `null`。不开放原始批命令。程序内的读取结果统一沿用程序返回的内容边界。区域快照可指定 `selector`。同一范围先取 `full: true` 再取 `delta: true`，[结果](../../packages/browser/src/lib/snapshot.ts)区分全量、差异和无变化。只有完整视图提供全量引用。差异的 `snapshot` 只含新行，删除位置和数量见 `treeChange`。基线变化时按浏览器返回的全量结果重建。

`browser__open` 和 `browser__open_isolated` 默认随打开结果返回页面观察。模型直接使用 `observation.snapshot` 中的控件和引用。返回初始观察时，[模型输出](../../packages/browser/src/lib/catalog.ts)在页面内容边界外附上[固定程序示例](../../packages/browser/src/instructions.ts)，演示如何在同一次调用中按已知路径逐个定位并操作，或打开面板、检查唯一匹配、选择和验证。示例不插入页面数据，不改变客户端收到的操作结果，也不授予权限。仅需导航时可显式传 `observe: false`。见[示例执行与边界测试](../../packages/browser/src/extension.test.ts)。

浏览器扩展建议把确实走通的菜单路径记为按顺序排列的角色和完整可访问名称。省略临时引用、地址、私有值和本次答案。[长期记忆](long-term-memory.md)仅提供历史线索。模型根据本轮授权和初始观察生成程序，循环内逐个查找唯一匹配，按现场变化分支并验证最终结果。`tools.locate` 只接受确切的角色和名称字符串。标签随状态变化时，在程序内筛选 `inspect_view` 返回的控件。直接向定位参数传正则会在点击前失败。

模型在一次 `browser__code_mode` 调用里完成可预期且已授权的操作、等待和验证。下一控件尚未出现时，程序可在界面变化后按已知角色和名称重新定位，或从新视图的 `elements` 筛选唯一目标。目标缺失或有歧义、遇到意外状态、需要新授权或单独截图时停下。大页面只返回相关证据和下一步需要的控件，避免把各次完整快照反复带入模型上下文。快照只含页面数据，只有成功发布的截图才有图片路径。连续操作之间不插入固定等待。验证刷新持久化时调用 `tools.reload()`，丢弃旧引用后再读页面。

程序在前台运行，整段结束后向模型返回一个 JSON 结果。浏览器启动信息留在执行端。原生命令的内容边界经过校验，组合结果只使用程序结束时生成的新边界。扩展按同一份参数定义[生成方法签名](../../packages/browser/src/lib/signature.ts)并校验输入。程序按顺序操作当前选中的任务标签，每个 `await tools.<方法>(参数)` 直接取得操作数据。

两端按需加载[国际化巡检 Skill](../../packages/browser/src/instructions.ts)。快速查验覆盖指定页面和主要路径，优先核实疑点并交代缺口。完整走查按角色、数据、语言、视口和界面状态追踪每个相关操作，继续探索交互后才出现的分支，直到逐项检查或有明确阻塞原因。只报告漏翻与国际化引起的布局问题。每次离开需要取证的视图前单独截图。模型根据实测内容记录复现步骤、截图顺序和相关计算样式，区分已确认和待核实项。答复按问题分段，在描述中用标明语言或界面状态的文件链接引用相关截图。

[视图检查](../../packages/browser/src/lib/inspection.ts)在程序内通过 `tools.inspect_view()` 返回页面语言、含静态文字的快照和本次引用。网站用 `html.lang` 标明当前语言时，切换后可传 `waitForLang`。扩展等语言标签匹配后才读快照和布局，避免在加载提示尚未出现时误读旧页面。匹配忽略大小写，允许以连字符分隔的子标签，例如 `en` 可以匹配 `en-CA`。等待沿用 `timeoutMs` 和取消信号，失败后不继续操作。模型仍须核对可见文案。见[异步语言切换测试](../../packages/runtime-local/test/browser.test.ts)。

`measure: true` 按批读取范围内所有引用的边界框和布局样式，保留同名控件及测量失败的记录。只投影布局相关属性。无障碍名称完整或声明省略号都不能单独证明文字已截断。

临时浏览器支持在程序内切换视口和[处理原生确认框](../../packages/browser/src/lib/dialog.ts)。`tools.dialog_status()` 返回类型和提示文字，省略预填值。`tools.respond_dialog` 在提交前重新核对当前确为 confirm 且消息完全匹配。未匹配不投递，结果不明不重试。[个人 Chrome](../../packages/browser/src/lib/tabs.ts)在派发前拒绝这些原生操作。浏览器隔离不代表后台数据隔离。走查只有在用户授权的可重置测试数据上才实际提交业务变更，沿用整段程序的审批与取消机制。

```mermaid
flowchart LR
    Admin[平台授权] --> Frozen[Turn 插件快照]
    Release[随包扩展声明] --> Frozen
    Frozen -->|首次执行和恢复共用的插件声明| Manager[PluginManager]
    Manager --> Catalog[工具目录与 Skill]
    Catalog --> Policy[共享执行与审批]
    Policy --> Remote[远端 MCP]
    Policy -->|打开、观察、截图、关闭和按需单步操作| Browser[浏览器扩展]
    Policy -->|一次审批覆盖整段程序| Program[QuickJS 浏览器程序]
    Program -->|等待目标就绪后按序操作| Browser
    Browser -->|初始观察与独立的程序示例| Model[模型]
    Browser -->|页面语言、控件和布局样式| Program
    Program -->|本次程序的结果| Model
    Browser -->|截图原始字节| HostFiles[宿主工作区]
    HostFiles -->|发布成功| Evidence[文件引用]
    Evidence -->|data-file| Reply[本轮回复]
    Reply -->|问题描述中的截图链接| Preview[图片预览]
    Reply -->|已发布图片| Report[报告预览]
    HostFiles -->|Desktop 校验工作区授权| Report
    HostFiles -->|云端校验报告版本和相对配图归属| Report
    Browser -->|请求视觉复核| Review[按模型能力投影图片]
    Program -->|当前步骤和等待原因| Progress[临时工具进度]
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

[云端装配](../../apps/backend/services/runtime/src/bootstrap/turn-host.ts)和[本机装配](../../packages/runtime-local/src/runtime/local-plugins.ts)在冻结前追加同一个发布版本。工具名为 `browser__<操作>`。普通对话、搜索工具和读取 Skill 均无需启动浏览器。首次授权操作通过[官方客户端](../../packages/browser/src/lib/browser.ts)启动或连接固定版本的 `agent-browser mcp` 前台进程。该内部通信由扩展管理，插件清单不接受 stdio 地址。镜像与应用构建时准备可执行文件，启动时核对版本。升级时同步更新工作区目录、锁文件和[沙箱镜像](../../apps/backend/services/runtime/sandbox-assets/runtime/Dockerfile)。

启动参数、会话、浏览器配置、输出目录和关闭范围归宿主。只允许显式打开无凭据的 HTTP(S) 网址。导航、点击、脚本和上传使用共享的外部副作用审批。读取页面、等待和截图需要先打开目标。上传限制在当前工作区。浏览器反馈保留 CLI 的内容边界，页面文本作为不可信输入。[截图工具](../../packages/browser/src/tools/screenshot.ts)按新增文件审批。扩展校验 PNG、JPEG 或 WebP，单张上限 4 MiB。宿主按调用身份在工作区的 `screenshots/` 下独占新建文件，云端目录为 `/workspace/work/screenshots/`。发布成功才返回 `files[]`，模型获得工作区路径，客户端从 [持久文件引用](chat-ui-protocol.md)打开图片。浏览器关闭后文件保留。失败和取消不得产生虚假交付。视觉复核时 `review: true` 由扩展消费，使用 SDK 原生图片文件部分传递像素，保留页面内容边界，禁止把图片编码、临时路径或签名地址写入文本。[模型投影](../../packages/runtime-core/src/harness/messages.ts)对纯文本模型明确提示图片已省略，像素相关项标为未验证。截图可能进入会话和模型输入，避免敏感内容。按指定视图取证，不查找或复制临时文件。见[本机浏览器集成测试](../../packages/runtime-local/test/browser.test.ts)。

[浏览器程序](../../packages/browser/src/tools/code_mode.ts)用 [AI SDK Code Mode](https://ai-sdk.dev/docs/ai-sdk-core/code-mode) 在已打开的页面上连续执行已知步骤，支持分支和循环。整段程序作为一个有外部副作用的 Call，用脚本和扩展注册摘要参与审批。需要人工审批时只能批准本次程序，不能为会话批量授权。宿主记录一次执行和终态，成功结果附已完成的操作名。脚本内的步骤共用这次许可，不单独挂起、恢复或重放。通用 `code_mode` 仍只允许显式标记的只读工具。

浏览器程序和桌面连续点按通过[随包扩展入口](../../packages/runtime-core/src/plugins/extension.ts)上报已完成的步骤数和当前动作或等待原因。只传固定提示，不传页面内容、选择器或脚本。[工具进度](chat-ui-protocol.md)沿用同一调用的临时输出，取消或结束后停止发布，只有终态写入日志。程序误用并发时拒绝新调用，让已发出的短读取结束再释放队列。用户取消和真实传输中断仍回收进程。

程序独占本次浏览器队列，按[扩展声明](../../packages/browser/src/extension.ts)中的操作清单逐步校验参数并调用同一浏览器。禁止通过程序启动浏览器、执行页面脚本、上传、截图或访问其他插件。程序返回内容使用新生成的页面内容边界。操作失败或取消后停止后续步骤，已完成的操作保留。程序报错时只描述可信的进度和纠正方法，避免把页面提供的错误原文当成系统指令。中断后先核对页面状态，避免重复提交。参见[取消和失败测试](../../packages/browser/src/extension.test.ts)和[实际浏览器测试](../../packages/runtime-local/test/browser.test.ts)。

每次执行尝试独占一条控制连接，等待输入时保留。结束时释放连接，销毁临时浏览器。连接个人 Chrome 时保留标签和页面上已发生的操作。Cookie 和存储由 Chrome 按站点管理，宿主不导出、复制或回放登录凭据。

[本机宿主](../../packages/runtime-local/src/runtime/browser.ts)在获准启动时[从系统监听信息定位 Chrome](../../packages/runtime-local/src/runtime/chrome.ts)。macOS 可能限制其他应用读取 Chrome 资料目录。宿主只查询当前用户在本机回环地址监听的标准安装版 Google Chrome，核实进程路径并排除无头、独立资料目录和命令行调试实例。只有唯一候选时才向 `/devtools/browser` 发起[由 Chrome 确认的连接](https://developer.chrome.com/docs/devtools/agents/use-cases/auto-connect)。不读取浏览器资料文件，不探测常用端口。授权覆盖浏览器实例，权限较大，仅用于可信任务。宿主在自己的临时目录持有 Darwin 独占锁，同一个用户的 Chrome 同时只允许一个任务控制。

普通 `browser__open` 默认复用个人 Chrome，登录排障和走查沿用这个默认值。只有用户明确要求无痕、隔离或未登录测试时，才直接使用 [`browser__open_isolated`](../../packages/browser/src/tools/open_isolated.ts)。两个入口共用导航参数和审批策略。切换前先关闭当前连接。未发现个人 Chrome 调试端点时使用临时窗口。多个候选、进程查询失败或已有任务占用时报告失败。查询失败不会缓存为连接，后续明确请求的隔离测试仍可启动。Chrome 拒绝授权后立即释放控制进程和锁，同一轮不再发起连接。调试端点、配置和启动参数由宿主持有。

[标签选择](../../packages/browser/src/lib/tabs.ts)在扩展内完成。先列出页面，再在当前连接启用[严格的标签绑定](https://agent-browser.dev/cdp-mode#tab-pinning)，避免初次绑定额外创建空白页。`open` 和带网址的 `read` 按完整网址匹配，包括查询和片段。同址多页时优先选择任务已认领的候选，仍有多页时只接受唯一活动页，否则停止并要求选定标签。命中时按目标 ID 切换，核实网址后直接读取现场。未命中时先新建空白页，再在新页导航一次。`tab_new` 总是新建。标签列表和切换限本次已认领的页。只有扩展显式新建的页允许关闭，用户原有和网页打开的标签都保留。目标丢失时停止当前操作。个人 Chrome 禁用页面脚本、诊断日志和隐式新建标签参数。

个人 Chrome 的控制器固定在选中页，标签列表不含来源。[本机宿主](../../packages/runtime-local/src/runtime/chrome-tabs.ts)通过仅限本机、随机路径、单次接入的 WebSocket 转发同一条授权连接。按 `Target.targetCreated`、`Target.targetInfoChanged`、`Target.targetDestroyed` 通知创建、导航和关闭，传给扩展的只有来源和目标 ID。网址、标题及活动状态由控制器的标签清单和切换结果核实。

[操作分类](../../packages/browser/src/lib/operations.ts)区分观察、操作前检查和页面操作。页面操作发出前记录当前标签，默认在操作返回后继续接收 2 秒内由它打开的新页。普通操作不会额外轮询。先创建空白页时保留目标 ID，导航后才让无凭据的 HTTP(S) 页面出现在任务清单。等待时可由浏览器事件唤醒。关闭即移除，丢失选中页时禁止将输入自动转给其他标签。

操作后只有一个明确的新页时可自动跟随。要求观察时读取新页，多个候选保留原选择。若延迟切换发生在下次输入或命中检查前，停止操作并要求重新观察。`tools.tab_list()` 只列出任务标签，不改变选择。`tools.tab_switch({tab})` 按目标 ID 切换，即使网址相同也使用不同的标签身份。切换后用新快照定位。

已知操作会延迟开页时，在同一浏览器程序中先记下标签 ID，操作后用 `tools.wait_for_new_tab({previous, timeoutMs})` 等待唯一新页，超时停止，禁止重放操作。个人 Chrome 按明确等待时间延长来源匹配窗口。临时浏览器沿用控制器原生的开页行为。程序返回 `openedTabs` 记录新发现的页面，已知最终选择时附 `activeTabId`。见[标签隔离测试](../../packages/browser/src/lib/tabs.test.ts)和[真实 Chrome 回归测试](../../packages/runtime-local/test/chrome.test.ts)。

本机对打开和切换的目标标签设置 `tab keep live`，让窗口最小化后动画帧仍可推进。页面会报告可见和聚焦，后台渲染会消耗额外资源。[云端](../../apps/backend/services/runtime/src/infrastructure/host/adapters/cloud-sandbox.ts)使用沙箱内无头 Chromium，网络受[出口策略](../微服务/sandbox.md)约束。云端不连接个人 Chrome。内网访问和人工登录取决于实际执行环境。

临时浏览器和云端会话浏览器都按完整网址复用已打开的页面，打开其他网址时保留原有网页。带网址的 `read` 沿用同一选择规则。显式刷新用 `tools.reload()`。临时浏览器的标签只在连接存续期间保留。云端根会话默认沿用同一沙箱内的浏览器。正常结束时[沙箱监督器](../../apps/backend/services/runtime/sandbox-assets/runtime/runner.py)暂停浏览器并关闭出口连接。下一轮获准后重新连接，仍按完整网址复用标签，保留登录和未提交的修改。显式关闭、连接取消、控制权过期或沙箱回收会销毁对应的浏览器。子任务和明确要求隔离的操作始终使用临时浏览器。浏览器资料不写入工作区和文件快照。

## 随包桌面扩展

[桌面扩展](../../packages/desktop/src/extension.ts)沿用[上游工具目录](../../packages/desktop/NOTICE)，由[本机宿主](../../packages/runtime-local/src/runtime/local-plugins.ts)将 45 项操作注册为 `desktop__<操作>`。25 项直接可见，窗口管理、剪贴板和鼠标等 20 项通过 `tool_search` 发现。云端只装配浏览器，既不分发本机桌面程序，也不向个人电脑转发请求。

[连续点按](../../packages/desktop/src/tools/sequence.ts)只接受目标应用、窗口 ID 和有序的按钮名称。整段占用同一队列位置，需要审批时只对本次生效。每步在目标窗口重新读取辅助功能树并按完整名称匹配唯一按钮。目标变化、树不完整、出现对话框、按钮歧义或投递失败立即停止，不自动重发。完成后返回点按数和最终窗口树。键盘、剪贴板、截图、脚本和任意命令不进入连续点按。

[原生控制进程](../../packages/runtime-local/src/runtime/desktop.ts)按需启动随包的 `agent-desktop --headed mcp` 和同版本的 macOS helper。每次执行尝试使用独立的临时状态目录和连接，操作串行执行。应用、窗口、指针、键盘和剪贴板属于当前 Mac 用户。取消或退出时监督程序回收工具进程，清理临时引用，用户应用和已生效的操作保留。界面变化后重新获取引用，投递结果不明时不自动补发动作。见[生命周期测试](../../packages/desktop/test/integration/extension.test.ts)。

[权限检查](../../packages/desktop/src/lib/desktop.ts)只返回平台、授权状态和必要的操作提示。访问应用内容、枚举窗口、读写剪贴板及截图等均按外部副作用执行会话授权。macOS 辅助功能未授权时阻止应用访问。录屏权限只用于指定应用或窗口的截图。不得通过桌面操作绕开其他工具的拒绝决定。启动仅接受应用名或 bundle ID，不接收命令、附加参数、进程环境或调试地址。关闭应用只允许请求正常退出。见[本机实测](../../packages/runtime-local/test/desktop.test.ts)和[使用说明](../../apps/cli/README.md#操作本机-mac)。

授权状态以实际控制进程为准。首次检查或直接操作遇到缺少辅助功能时，由扩展通知本机宿主。状态查询不接受参数，返回录屏状态供查看。只有实际调用指定窗口的截图工具且缺少录屏权限时才提示录屏，其他操作不受影响。对新的操作，先复查所需权限中上次未授权的项。一次执行尝试中同一权限只提示一次。原生操作中途被拒时，只复查权限，不重放动作。[桌面主进程](../../apps/desktop/electron/desktop-permissions.ts)在弹窗前和跳转设置前静默检查 Comer 的对应权限。若已授权则不打扰用户，主进程的检查不替代控制进程的执行判断。批量授权还会请求无关的自动化权限，因此这里按用途分开。用户返回后重新检查，打开设置本身不能作为授权凭据。见[扩展测试](../../packages/desktop/test/integration/extension.test.ts)和[引导测试](../../apps/desktop/test/desktop-permissions.test.ts)。

[桌面截图](../../packages/desktop/src/lib/screenshot.ts)经本机宿主在工作区 `screenshots/` 下保存 PNG，返回与浏览器截图相同的文件引用，供主会话、分支和报告预览使用。有效图片在 3 MiB 内时额外向视觉模型提供原生 PNG 文件部分。较大图片保留文件链接，模型只收到路径和说明。纯文本模型可继续读取辅助功能树。截图可能包含敏感信息，关闭会话后工作区中的文件仍会保留。

## Turn resolve 与执行生命周期

每个 Turn 在模型调用前执行以下顺序：

1. 云端产品宿主校验当前产品会话访问权，从 workspace 配置缓存合成无绑定插件和宿主资源插件的 activation。缓存未命中或 revision 冲突才重新读取配置投影。系统 release 的执行凭据仅交给云 Runtime。两端从安装包取得扩展清单。
2. 云端产品宿主每个新 Turn 按缓存 revision 向 Admin resolve 已知 activation。Admin 按 actor 的租户、工作区和角色再次检查 installation、enabled release 与资源绑定。Admin 的入站 RPC 只允许 Chat 和 Canvas。签发资源授权时，Canvas 使用调用方表中已有的密钥，Knowledge 通过 `KNOWLEDGE_INTERNAL_API_TOKEN` 引用其现有工作负载密钥，不授予入站调用权限。Admin 以目标服务的密钥派生独立 Fernet key，将身份和资源绑定封存在有效期 30 分钟的 `X-MCP-Resource-Grant` 中。Runtime 校验固定 endpoint 和系统信任，仅在内存中追加 workload token 及执行签名。资源服务校验签名、解封授权并执行本域授权。普通执行绑定真实 Turn ID 和 epoch，受支持的 MCP App 卡片调用绑定独立请求 ID；历史记录只保留无凭据的调用来源。资源服务兼容已有在途的 v1 Turn 签名。卡片调用单独记录请求 ID、会话、插件、工具及结果状态。
3. 宿主合并随包扩展。[共享内核](../../packages/runtime-core/src/plugins/snapshot.ts)先校验原始声明，再按持久化字段清单冻结插件定义。首次执行和恢复都用这份定义构建[工具目录及其摘要](../../packages/runtime-core/src/plugins/manager.test.ts)。宿主只持久化去除 grants 的快照。`PluginManager` 校验发布版本、工具策略、宿主绑定和每个远端服务的唯一授权。只有随包声明与冻结清单完全匹配时才绑定本轮实现。
4. 扩展工具以 `<namespace>__<tool>`、远端 MCP 以 `mcp__<server>__<tool>` 进入 Turn-frozen capability catalog。[工具搜索](../../packages/runtime-core/src/tools/discovery/tool-search.ts)按命名空间列出扩展和远端服务。完整名称精确命中带命名空间的延迟工具时只返回该项。关键词查询复用当前目录的搜索索引，有覆盖所有有效词的候选时只返回这些候选，否则按相关性返回部分匹配。见[目录测试](../../packages/runtime-core/src/tools/discovery/tool-search.test.ts)和[本机请求测试](../../packages/runtime-local/test/runtime.test.ts)。每次采样前，[ModelCatalog.project](../../packages/runtime-core/src/tools/core/loadout.ts) 读取所选路径已提交的 `tool_search` 成功结果，包括导入历史中已有的发现记录。只有当前目录允许且已发现的延迟工具才进入本次请求。共享 Runtime 将模型调用记为 Call 并控制执行。用户选择 `full-access`（「完全访问权限」）时，共享 Runtime executor 直接执行本轮已激活且不触发显式 forbidden 的插件工具；`ask-for-approval` 对开放目标写入、破坏性动作和未分类调用创建人工 `Interaction`，`risk-based-approval` 对同类调用发起独立 reviewer ModelRun，人工专属风险仍请求用户。已分类且信任范围已知的只读或无副作用工具，以及明确标记 closed 的非破坏性写入可直接执行。审批依据包括 Turn 冻结的 manifest policy 与签发 Call 时的授权模式，远端 annotations 不能提升权限。
5. 首次实际调用远端服务时用官方 `@ai-sdk/mcp` 客户端建立 Streamable HTTP 连接，客户端名为 `comer`。远端 inventory、名称和 schema 必须与 immutable release 一致，否则 fail closed。连接与 inventory 握手上限为 10 秒，`maxRetries: 0`。`external-mcp` 的 HTTP transport 注入 `guarded-fetch` 并拒绝 redirect，阻断私网/loopback/link-local、DNS rebinding 与 redirect SSRF；平台 system 走固定内网地址。云端关闭时先关闭 MCP client，再关闭 guarded transport。直接执行的 MCP Call 使用 SDK 的 `onProgress`。SDK 按请求关联进度并在请求结束后清理回调。共享执行器只将进度值、可选总量与消息作为同一 Call 的 `preliminary` 快照发布，忽略进度令牌和扩展元数据。进度不改变权限、执行期限、模型历史或结算状态。工具请求的取消信号合并单次调用与 Turn 生命周期。单次调用取消时，SDK 取消对应的 HTTP 响应读取，仍有效的连接可供后续调用复用。Turn 结束或失去执行权时释放当前连接的使用权。具体工具的业务 deadline 必须由其 contract 显式声明。见[真实 SDK 与模拟 HTTP 响应测试](../../packages/runtime-core/src/plugins/mcp.test.ts)。
6. Turn 完成、失败或取消后按逆序 dispose；部分加载失败也释放此前已取得的 client。普通 MCP `isError` 作为统一 `ToolOutcome` 结束对应 Call attempt，并由共享 Runtime 决定是否开始下一 model Step；取消和协议损坏不伪装成业务结果。

外部 MCP 返回的 annotations 或 `_meta` 不是授权来源，不能提升 trust、effect、execution 或 Code Mode 可见性。只有显式发布为 `read + inline + open-world` 的工具可声明 `callableByCodeMode`。tool name、schema 或 inventory 漂移必须发布新 release，不能运行时静默接受。

随包 Skill 直接加载已核验的正文。平台插件 Skill 通过 Admin/Storage 的 immutable asset revision 和 SHA-256 装载，initial instructions 只披露限定名和描述。限定名使用 `name@marketplace:skill`，避免不同来源发布同名 Skill 时冲突。首次加载与审批恢复都从本次快照和工作区组成的同一目录取正文。本机宿主在构建时打包巡检 Skill，正文摘要计入 release digest。含平台 Skill 的 release 仍需受认证的云端 asset loader。Knowledge/Canvas 系统插件只在云 Runtime 执行；未来若支持本地调用，必须先建立 user/device-bound credential broker，不能复用 Runtime service credential。

## 本地持久化与安全边界

[本机宿主](../../packages/runtime-local/src/runtime-worker.ts) 只装载随包发布的能力。客户端不能导入插件、指定激活列表或向 Admin 请求连接凭据。旧用户目录保留在磁盘上，worker 不扫描或执行其中的内容。云端宿主继续通过 Admin 内部 RPC 获取授权。

[本地存储](../../packages/runtime-local/src/runtime/session-store.ts) 只保留会话、消息和反馈等本地事实。调用模型前，宿主在 journal 中冻结本轮去密快照。应用重启或从另一端回答审批时沿用原批次。空快照保持为空，清单或绑定漂移时拒绝恢复。新一轮才使用当前默认值。

云端审批或问答后续跑保持同一 logical Turn，只在需要新 owner 时增加 physical attempt。新 attempt 必须持有效 lease，读取该 Turn 首次持久化的 snapshot，针对冻结 activation 重新取得 grant，并只比较完整 manifest/activation projection；resolver 新签发的 `snapshotId`、`snapshotDigest` 和 grant 生命周期不是配置漂移。fresh projection 真正变化时结束本轮，不允许以新快照覆盖原 Turn authority。

云端 PostgreSQL 使用同名语义的 `session_turn_plugin_snapshots` 作为 audit/recovery 事实。两种持久层都不凭 snapshot 自动重放工具；崩溃恢复只恢复已提交 journal。connection grant 仅在执行进程内存中存在，Turn cleanup、utility 退出或 Abort 都结束其可用生命周期。

## 取舍与一手依据

Admin 管理安装和启用，Chat 和 Canvas 按 workspace revision 刷新缓存。云 Runtime 按 Turn 管理 MCP client。宿主把执行环境交给随包扩展，扩展自行持有并释放本轮资源。

首次准备 Turn 时冻结可用插件。每个 ModelRun 通过 [AI SDK `streamText`](https://ai-sdk.dev/docs/reference/ai-sdk-core/stream-text) 发送当时可见的工具 schema 并收集原生 tool parts。共享 Runtime 接管本地 Call 的审批、执行、暂停和恢复。延迟工具发现由[共享路由](../../packages/runtime-core/src/tools/router.ts)负责。`@ai-sdk/mcp` Streamable HTTP client 使用官方实现。外部 URL 通过 `transport.fetch` 进行连接校验，参见 [AI SDK MCP 安全指南](https://ai-sdk.dev/docs/ai-sdk-core/mcp-tools#securing-remote-server-urls)。

本仓库用完整市场 ID 作命名空间，Admin 发布不可变版本，执行宿主按 Turn 获取连接。

[Desktop](../../apps/desktop/README.md) 和 [CLI](../../apps/cli/README.md#浏览器走查) 共用本机运行时。[本机测试](../../packages/runtime-local/test/local-plugins.test.ts)覆盖离线注册、拒绝客户端传入插件以及冻结清单校验。[系统插件测试](../../apps/backend/services/admin/seed/plugins_test.go)覆盖首次启用、资源授权与管理员停用。

一个安装包可以同时贡献 Skills 和 MCP 服务。连接与工具发现使用 [MCP SDK](https://modelcontextprotocol.io/docs/sdk) 和 AI SDK，工具授权以当前会话的插件快照和连接身份为准。

被否决：Runtime 内硬编码 Knowledge/Canvas clients、Chat/renderer 保存 URL/token、Admin 执行 MCP、服务启动时隐式 seed、每插件一个 Agent、运行中热替换 release、自动重试非幂等 MCP 调用、把远端 annotations 当权限，以及为旧数据库或旧 tool name 保留双写/alias。

## 实现与验证边界

- shared contract/lifecycle：[plugin types](../../packages/runtime-core/src/plugins/types.ts)、 [manager](../../packages/runtime-core/src/plugins/manager.ts)、 [MCP loader](../../packages/runtime-core/src/plugins/mcp.ts)、 [persistence projection](../../packages/runtime-core/src/plugins/snapshot.ts)
- Admin authority：[domain](../../apps/backend/services/admin/internal/domain/agent_plugin.go)、 [application service](../../apps/backend/services/admin/internal/application/agent_plugins.go)、 [HTTP adapter](../../apps/backend/services/admin/internal/api/http/agent_plugins.go)
- host binding/resolve：[Chat projection](../../apps/backend/services/chat/internal/application/projection.go)、 [Runtime run](../../apps/backend/services/runtime/src/application/agent/runs/run.ts)、 [Desktop session manager](../../packages/runtime-local/src/runtime/session-manager.ts)
- system MCP surfaces：[Knowledge server](../../apps/backend/services/knowledge/src/api/mcp/server.py)、 [Canvas server](../../apps/backend/services/canvas/internal/api/mcp/server.go)

最低验证包括 manifest/trust/binding 拒绝、immutable release、workspace/catalog 双 generation CAS、bounded cache 与取消隔离、历史 binding provenance fail-closed、secret 不回显与不落库、external MCP SSRF transport、inventory/schema drift、lazy discovery、timeout/cancel、部分失败 cleanup、Turn snapshot 幂等、Chat 产品 binding 防覆盖，以及真实 Electron main/preload/utility smoke。生产环境部署执行、真实外部 MCP 可用性和 Desktop 平台 Skill asset loader 仍是独立后续边界，不能由 mock 单测表述为已完成。
