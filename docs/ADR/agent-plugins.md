# 当前决策：Turn-frozen Agent 插件

状态：当前。Admin 已拥有插件资源治理，Chat 和 Canvas 各自负责产品授权，Runtime server 与 Local App Server worker 已通过同一个 `@repo/runtime-core` 插件内核执行 MCP；旧的 Runtime 固定 Knowledge/Canvas tools、私有 MCP provider 和按服务硬编码的插件装配不再是入口。

决策键：如何让系统内置能力和外部 MCP 使用同一套可安装、可审计、可取消且不泄露凭据的插件生命周期，同时保持一个共享 Runtime Turn/Step 状态机，而不引入 Agent/Bot/profile 工厂。

## 所有权与数据模型

插件不是 Agent。每个宿主仍运行同一个 shared Runtime Turn/Step/Call 状态机和 capability set，平台发布和本机内置插件都可贡献 MCP tools 与 Skills。

| 阶段 | Authority | 持久内容 | 禁止内容 |
| --- | --- | --- | --- |
| Catalog | Admin | 稳定 `name@marketplace` ID、展示信息、来源、trust、安装策略、availability | endpoint secret、运行中连接 |
| Release | Admin | 规范化 manifest、语义版本、内容 digest、固定 MCP endpoint、允许的 tools/schema/policy、Skill revision | 可变同 digest 内容、用户输入的临时 endpoint |
| Installation | Admin workspace | 选定 release digest、enabled、普通 config、加密 secrets、单调 revision | 明文 secret 回显、Runtime 私有副本表 |
| Bundled release | 本机 App Server（Desktop / CLI） | 随发行物提供的工具与 Skill、本机 stdio 服务标识、`name@local` ID | 客户端指定清单、扫描用户插件目录 |
| Host binding | Chat/产品宿主 | 只有产品资源插件需要的非秘密 resource bindings | 普通插件开关、URL、header、credential、tool policy |
| Turn snapshot | Runtime/Desktop | 不可变 release、activation 与 snapshot digest | tenant/workspace scope、workspace revision、connection grant、Authorization/token |
| Connection | 执行宿主内存 | Admin 解析出的短生命周期 headers/grant、MCP client | Chat、renderer、日志、PostgreSQL/SQLite snapshot |

Catalog 是全局可治理资源；installation 是 tenant/workspace 授权状态，也是云端 Chat 的默认运行配置；activation 由宿主把当前 installation 与必要的产品资源绑定合成；snapshot 是某个 Turn 的冻结执行事实。安装、启停或换 release 只影响后续 Turn，不能在执行中替换当前 tool schema。Admin 的 workspace revision 与全局 catalog generation 共同组成 CAS：前者覆盖工作区安装状态，后者覆盖 `listed`、`availability`、`install_policy` 和最新 release 等全局目录变化。缓存投影与授权 resolve 必须同时匹配两者；Runtime 与 Desktop 都不复制 owner 表。

tenant/workspace 只存在于 Admin 与宿主 resolver 的授权输入和返回校验中，不进入 shared agent runtime。宿主确认返回 scope 与当前认证上下文一致后，投影为 tenant-neutral 的冻结 snapshot；shared plugin manager 只验证 snapshot identity、manifest、activation、grant 与 live MCP inventory。恢复时重新经过同一宿主 resolver，并以规范化后的插件内容投影拒绝配置漂移。宿主生成的 snapshot digest 是不透明审计标识，不作为核心层的业务作用域或恢复策略。

共享 MCP 客户端协商官方 Apps 扩展，按 SDK 的可见性规则校验模型工具清单。工具执行成功后，同一授权连接读取工具 `_meta.ui.resourceUri` 声明的 `ui://` 资源并校验 URI 和 MIME。仅宿主生成的资源随这次工具结果存入 journal 的 `_meta.mcpAppResource`，以便重开历史时展示相同版本。读取资源失败时保留工具执行结果。渲染器支持本次资源读取、用户确认的草稿追问和下一条消息的上下文。对于显式声明 `app` 可见且 release 标为同步只读的原工具，宿主在已捕获的资源内保存 release digest、工具名、激活绑定和 SDK 资源指纹。云端 Chat 和 Desktop 本地会话在用户确认卡片内的调用参数后，从当前会话的已提交助手消息查找该调用，按当前身份重新解析安装，通过短连接重新核对工具可见性、schema、绑定及 HTML/CSP/permissions 指纹，然后将原生 `CallToolResult` 直接返回 iframe。历史数据缺少宿主绑定时继续支持展示。Code Mode 可调用的工具返回模型可见数据，普通工具的模型投影与历史压缩均移除宿主 `_meta`。参见 [AI SDK MCP Apps](https://ai-sdk.dev/docs/ai-sdk-core/mcp-apps)。

Release digest 覆盖 endpoint、贡献与策略。配置和 secret 属于 installation，不进入 release digest；resolved snapshot digest 刻意排除 connection grants。持久化 projection 使用逐字段白名单，因此未来给 resolve 结果增加敏感字段也不会默认落库。

[`loadMcpServer`](../../packages/runtime-core/src/plugins/mcp.ts) 按工具注册范围生成审批键。它计算插件 ID、release digest、server、tool 和资源绑定的摘要，`planToolCall` 将其纳入 authority。系统插件的会话授权随身份作用域隔离。外部及本地 grant 没有可核验的稳定账号标识，需要人工批准的调用只能单次授权。建立连接与执行前核对凭据有效期。`plugins/mcp.test.ts` 和 `tools/orchestrator.node.test.ts` 覆盖凭据续期、过期及绑定变化。

## 发布、安装与产品选择

Super admin 通过 Admin 管理面发布规范化 immutable release；workspace admin 安装、启停或卸载并提供 manifest 声明的精确 config/secret 集合。Admin API 从不回显安装 secret。外部 MCP 不能声明 `system` trust，插件也不能把自己的 tool 提升为 closed trust；系统 release 必须同时是 `system` source 与 `system` trust。

Admin 随发行包提供 `knowledge@platform` 与 `canvas@platform` 两个系统 release。其工具与权限清单见 [系统插件契约](../../schemas/mcp/system-plugins.json)。开发环境 bootstrap、Single-VPS one-shot 和 Kubernetes 发布 Job 在迁移后运行 Admin bootstrap，用当前部署的 MCP 地址计算 release digest 并发布到目录。发布新 release 或重跑同一版本都保留管理员的可见性、安装策略和工作区已选版本。默认安装策略见下文。

[Admin](../../apps/backend/services/admin/internal/application/agent_plugins.go) 在首次读取或变更工作区插件时锁定工作区版本。初始版本 1 表示该工作区没有人工配置。此时将目录中可用、标记为默认安装且无需配置或密钥的可信系统插件一次性安装、启用并推进版本。已配置工作区保留原状态，管理员之后的停用、卸载和版本固定均有效。[目录迁移](../../apps/backend/services/admin/migrations/v1.0.0/v1.0.0.1.up.sql)为已发布且可用的知识库与画布设置默认安装策略。

Chat 与 Canvas 各自以 tenant/workspace 为键缓存 Admin 的 revisioned runtime configuration。该投影只有已安装且 enabled 的 plugin ID 与 `requiresBindings`，不含 manifest、endpoint、secret 或 grant。缓存未命中时读取一次；普通 Turn 直接从缓存生成 activation，再向 Admin 按已知 ID 申请短期授权，不重新枚举可用插件。Admin 在同一事务里比较 `expected_workspace_revision` 与 `expected_catalog_generation`，任一变化都返回冲突；宿主丢弃缓存、重新读取一次并重试。若刷新后再次冲突，宿主在返回可重试错误前只失效仍与本次 generation 相同的缓存项，不能删除其他并发请求已经刷新的更新版本。共享加载使用独立的有界 context，单个请求取消只停止该等待者，不取消同 workspace 的其他等待者。缓存同时采用 TTL 与容量上限的 LRU 淘汰，避免失联通知造成无限陈旧或多租户进程内存单调增长。这样已有会话在下一 Turn 使用新配置，同时多实例 Chat 或漏失通知也不会继续执行陈旧授权。

工作区安装启用即对云端 Runtime 可见，不存在普通会话的手动插件选择。需要 required bindings 的插件只有在产品宿主提供资源上下文时才进入 activation。Canvas 服务从已授权的会话绑定读取 `project_id` 和 `canvas_id` 并注入 `canvas@platform`。创建、发送、恢复与卡片调用都不接受客户端指定资源。Chat 仅启用无需资源绑定的工作区插件。Admin 在每次 grant resolve 时再次校验 installation、enabled release、角色和绑定，缓存只提供候选配置。Desktop 与 CLI 自动装载本机内置插件，平台 system 插件限云端执行。

云端内置工具范围如下。

- `knowledge@platform` 的 MCP inventory 只有 `knowledge_search`；
- `canvas@platform` 的 MCP inventory 只有只读 `get_canvas_context`；
- 旧 Canvas 更新、节点生成、故事板提交和 Runtime 内建 Knowledge search 不保留 alias 或 fallback。

[本机 worker](../../packages/runtime-local/src/runtime/local-plugins.ts) 默认加载 `playwright@local`。构建时打包插件描述、[工具清单](../../plugins/playwright/tools.generated.json)、[巡检 Skill](../../plugins/playwright/skills/i18n-inspect/SKILL.md) 和官方 MCP CLI 及其依赖。宿主从[工作区目录](../../pnpm-workspace.yaml)取得固定版本，版本计入 release digest。更新时执行 `just gen-playwright`，审查[生成器](../../packages/runtime-local/scripts/generate-playwright.mts)通过 stdio 读取的工具与 schema 差异后随包发布。

CLI 和 Desktop 的会话创建请求只携带项目、模型、推理强度和授权模式。普通对话和工具搜索不连接 Chrome。首次调用时从[本机适配器](../../packages/runtime-local/src/runtime/playwright.ts)独占取得 stdio 连接并核验完整清单。清单通过 `stdio:playwright` 标识服务。启动命令、参数和配置仅由本机宿主提供。启动失败或清单不一致时不执行浏览器动作。注册工具时排除能直接在服务进程中运行 Node 代码的 [browser_run_code_unsafe](https://github.com/microsoft/playwright-mcp#tools)。

本轮有通过执行策略的浏览器动作成功后，才允许以内联形式直接获取快照、查找文字、等待和截图。这四项使用宿主的只读白名单，拒绝指定文件名。标签页管理、导航、点击、脚本和 [vision 坐标操作](https://github.com/microsoft/playwright-mcp#tools)等沿用未知副作用审批。跨轮复用进程不会继承本轮授权。页面内容和截图可能包含敏感信息，见[使用边界](../../apps/cli/README.md#内置-playwright-mcp)。

优先使用安装了 [Playwright Extension](https://github.com/microsoft/playwright/tree/main/packages/extension) 的 Chrome Default 配置，其次使用唯一安装了扩展的编号配置。用户在 Chrome 选择授权标签页。拒绝或超时后不切换配置。每轮结束时断开扩展连接，保留个人标签页。宿主不复制个人配置、不注入扩展令牌、不读取登录凭据。

无法识别扩展配置或系统限制目录访问时，宿主使用[专用持久化配置](https://github.com/microsoft/playwright-mcp#user-profile)。浏览器在[身份分区](../../packages/runtime-local/src/auth.ts)的私有 `browser-profile` 目录保存站点数据，重启时尝试恢复上次会话。需要登录时巡检 Skill 通过 `ask_user` 暂停，用户在浏览器完成登录后再用新快照核对。等待期间保留独占连接，其他任务不能同时操作。正常结束时清理临时输出并归还连接。取消、断线、核验失败或分区关闭时丢弃连接。恢复过程不保证站点仍接受登录态，也不会自动重放历史操作。

## Turn resolve 与执行生命周期

每个 Turn 在模型调用前执行以下顺序：

1. 云端产品宿主校验当前产品会话访问权，从 workspace 配置缓存合成无绑定插件和宿主资源插件的 activation。缓存未命中或 revision 冲突才重新读取配置投影。系统 release 的执行凭据仅交给云 Runtime。本机按[本地边界](#本地持久化与安全边界)取得随包发布的清单。
2. 云端产品宿主每个新 Turn 按缓存 revision 向 Admin resolve 已知 activation。Admin 按 actor 的租户、工作区和角色再次检查 installation、enabled release 与资源绑定。Admin 的入站 RPC 只允许 Chat 和 Canvas。签发资源授权时，Canvas 使用调用方表中已有的密钥，Knowledge 通过 `KNOWLEDGE_INTERNAL_API_TOKEN` 引用其现有工作负载密钥，不授予入站调用权限。Admin 以目标服务的密钥派生独立 Fernet key，将身份和资源绑定封存在有效期 30 分钟的 `X-MCP-Resource-Grant` 中。Runtime 校验固定 endpoint 和系统信任，仅在内存中追加 workload token 及执行签名。资源服务校验签名、解封授权并执行本域授权。普通执行绑定真实 Turn ID 和 epoch，受支持的 MCP App 卡片调用绑定独立请求 ID；历史记录只保留无凭据的调用来源。资源服务兼容已有在途的 v1 Turn 签名。卡片调用单独记录请求 ID、会话、插件、工具及结果状态。
3. 宿主先持久化去除 grants 的 immutable snapshot，再让 shared `PluginManager` 校验 release、tool policy 与每个 server 恰好一个 grant；workspace 归属已由宿主在投影前校验。
4. MCP tool 以 `mcp__<server>__<tool>` 进入 Turn-frozen capability catalog。每次采样前，[ModelCatalog.project](../../packages/runtime-core/src/tools/core/loadout.ts) 读取所选路径已提交的 `tool_search` 成功结果，包括导入历史中已有的发现记录。只有当前目录允许且已发现的延迟工具才进入本次请求。共享 Runtime 将模型调用记为 Call 并控制执行。用户选择 `full-access`（「完全访问权限」）时，共享 Runtime executor 直接执行本轮已激活且不触发显式 forbidden 的 MCP 工具；`ask-for-approval` 对开放目标写入、破坏性动作和未分类调用创建人工 `Interaction`，`risk-based-approval` 对同类调用发起独立 reviewer ModelRun，人工专属风险仍请求用户。已分类且信任范围已知的只读或无副作用工具，以及明确标记 closed 的非破坏性写入可直接执行。审批依据包括 Turn 冻结的 manifest policy 与签发 Call 时的授权模式，远端 annotations 不能提升权限。
5. 首次实际调用时用官方 `@ai-sdk/mcp` 客户端懒连接。云端使用 Streamable HTTP，本机使用 stdio。云端和本地在握手时使用相同的客户端名 `comer`。远端 inventory、名称和 schema 必须与 immutable release 一致，否则 fail closed。连接与 inventory 握手上限为 10 秒，`maxRetries: 0`。`external-mcp` 的 HTTP transport 注入 `guarded-fetch` 并拒绝 redirect，阻断私网/loopback/link-local、DNS rebinding 与 redirect SSRF；平台 system 走固定内网地址。云端关闭时先关闭 MCP client，再关闭 guarded transport。直接执行的 MCP Call 使用 SDK 的 `onProgress`。SDK 按请求关联进度并在请求结束后清理回调。共享执行器只将进度值、可选总量与消息作为同一 Call 的 `preliminary` 快照发布，忽略进度令牌和扩展元数据。进度不改变权限、执行期限、模型历史或结算状态。工具请求的取消信号合并单次调用与 Turn 生命周期。单次调用取消时，SDK 取消对应的 HTTP 响应读取或发送 stdio 取消通知，仍有效的连接可供后续调用复用。Turn 结束或失去执行权时释放当前连接的使用权。具体工具的业务 deadline 必须由其 contract 显式声明。见[真实 SDK 与模拟 HTTP 响应测试](../../packages/runtime-core/src/plugins/mcp.test.ts)。
6. Turn 完成、失败或取消后按逆序 dispose；部分加载失败也释放此前已取得的 client。普通 MCP `isError` 作为统一 `ToolOutcome` 结束对应 Call attempt，并由共享 Runtime 决定是否开始下一 model Step；取消和协议损坏不伪装成业务结果。

外部 MCP 返回的 annotations 或 `_meta` 不是授权来源，不能提升 trust、effect、execution 或 Code Mode 可见性。只有显式发布为 `read + inline + open-world` 的工具可声明 `callableByCodeMode`。tool name、schema 或 inventory 漂移必须发布新 release，不能运行时静默接受。

云端插件 Skill 通过 Admin/Storage 的 immutable asset revision 和 SHA-256 装载，initial instructions 只披露限定名和描述。限定名使用 `name@marketplace:skill`，避免不同来源发布同名 Skill 时冲突。首次加载与审批恢复都从本次快照和工作区组成的同一目录取正文。本机宿主在构建时打包巡检 Skill，正文摘要计入 release digest。含平台 Skill 的 release 仍需受认证的云端 asset loader。Knowledge/Canvas 系统插件只在云 Runtime 执行；未来若支持本地调用，必须先建立 user/device-bound credential broker，不能复用 Runtime service credential。

## 本地持久化与安全边界

[本机宿主](../../packages/runtime-local/src/runtime-worker.ts) 只装载随包发布的能力。客户端不能导入插件、指定激活列表或向 Admin 请求连接凭据。旧用户目录保留在磁盘上，worker 不扫描或执行其中的内容。云端宿主继续通过 Admin 内部 RPC 获取授权。

[本地存储](../../packages/runtime-local/src/runtime/session-store.ts) 在打开旧分区时删除会话表中的选择列，保留会话、消息和反馈。调用模型前，宿主在 journal 中冻结本轮去密快照。应用重启或从另一端回答审批时沿用原批次。空快照保持为空，清单或绑定漂移时拒绝恢复。新一轮才使用当前默认值。

云端审批或客户端工具续跑保持同一 logical Turn，只在需要新 owner 时增加 physical attempt。新 attempt 必须持有效 lease，读取该 Turn 首次持久化的 snapshot，针对冻结 activation 重新取得 grant，并只比较完整 manifest/activation projection；resolver 新签发的 `snapshotId`、`snapshotDigest` 和 grant 生命周期不是配置漂移。fresh projection 真正变化时结束本轮，不允许以新快照覆盖原 Turn authority。

云端 PostgreSQL 使用同名语义的 `session_turn_plugin_snapshots` 作为 audit/recovery 事实。两种持久层都不凭 snapshot 自动重放工具；崩溃恢复只恢复已提交 journal。connection grant 仅在执行进程内存中存在，Turn cleanup、utility 退出或 Abort 都结束其可用生命周期。

## 取舍与一手依据

Admin 管理安装和启用，Chat 和 Canvas 按 workspace revision 刷新缓存。云 Runtime 按 Turn 管理 MCP client。本机 worker 按身份分区管理专用浏览器，按 Turn 管理访问权。

首次准备 Turn 时冻结可用插件。每个 ModelRun 通过 [AI SDK `streamText`](https://ai-sdk.dev/docs/reference/ai-sdk-core/stream-text) 发送当时可见的工具 schema 并收集原生 tool parts。共享 Runtime 接管本地 Call 的审批、执行、暂停和恢复。延迟工具发现由[共享路由](../../packages/runtime-core/src/tools/router.ts)负责。`@ai-sdk/mcp` Streamable HTTP client 使用官方实现。外部 URL 通过 `transport.fetch` 进行连接校验，参见 [AI SDK MCP 安全指南](https://ai-sdk.dev/docs/ai-sdk-core/mcp-tools#securing-remote-server-urls)。

本仓库用完整市场 ID 作命名空间，Admin 发布不可变版本，执行宿主按 Turn 获取连接。

[Desktop](../../apps/desktop/README.md) 和 [CLI](../../apps/cli/README.md#内置-playwright-mcp) 共用本机运行时。[本机测试](../../packages/runtime-local/test/local-plugins.test.ts)覆盖离线注册、拒绝客户端传入插件以及冻结清单校验。[系统插件测试](../../apps/backend/services/admin/seed/plugins_test.go)覆盖首次启用、资源授权与管理员停用。

一个安装包可以同时贡献 Skills 和 MCP 服务。连接与工具发现使用 [MCP SDK](https://modelcontextprotocol.io/docs/sdk) 和 AI SDK，工具授权以当前会话的插件快照和连接身份为准。

被否决：Runtime 内硬编码 Knowledge/Canvas clients、Chat/renderer 保存 URL/token、Admin 执行 MCP、服务启动时隐式 seed、每插件一个 Agent、运行中热替换 release、自动重试非幂等 MCP 调用、把远端 annotations 当权限，以及为旧数据库或旧 tool name 保留双写/alias。

## 实现与验证边界

- shared contract/lifecycle：[plugin types](../../packages/runtime-core/src/plugins/types.ts)、 [manager](../../packages/runtime-core/src/plugins/manager.ts)、 [MCP loader](../../packages/runtime-core/src/plugins/mcp.ts)、 [persistence projection](../../packages/runtime-core/src/plugins/snapshot.ts)
- Admin authority：[domain](../../apps/backend/services/admin/internal/domain/agent_plugin.go)、 [application service](../../apps/backend/services/admin/internal/application/agent_plugins.go)、 [HTTP adapter](../../apps/backend/services/admin/internal/api/http/agent_plugins.go)
- host binding/resolve：[Chat projection](../../apps/backend/services/chat/internal/application/projection.go)、 [Runtime run](../../apps/backend/services/runtime/src/application/agent/runs/run.ts)、 [Desktop session manager](../../packages/runtime-local/src/runtime/session-manager.ts)
- system MCP surfaces：[Knowledge server](../../apps/backend/services/knowledge/src/api/mcp/server.py)、 [Canvas server](../../apps/backend/services/canvas/internal/api/mcp/server.go)

最低验证包括 manifest/trust/binding 拒绝、immutable release、workspace/catalog 双 generation CAS、bounded cache 与取消隔离、历史 binding provenance fail-closed、secret 不回显与不落库、external MCP SSRF transport、inventory/schema drift、lazy discovery、timeout/cancel、部分失败 cleanup、Turn snapshot 幂等、Chat 产品 binding 防覆盖，以及真实 Electron main/preload/utility smoke。生产环境部署执行、真实外部 MCP 可用性和 Desktop 平台 Skill asset loader 仍是独立后续边界，不能由 mock 单测表述为已完成。
