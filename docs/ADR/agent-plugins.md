# 当前决策：Turn-frozen Agent 插件

状态：当前。Admin 已拥有插件资源治理，Chat 已拥有产品选择，Runtime server 与 Electron utility process 已通过同一个 `@repo/agent-runtime` 插件内核执行 MCP；旧的 Runtime 固定 Knowledge/Canvas tools、私有 MCP provider 和按服务硬编码的插件装配不再是入口。

决策键：如何让系统内置能力和外部 MCP 使用同一套可安装、可审计、可取消且不泄露凭据的插件生命周期，同时保持一个共享 Runtime Turn/Step 状态机，而不引入 Agent/Bot/profile 工厂。

## 所有权与数据模型

插件不是 Agent。每个宿主仍运行同一个 shared Runtime Turn/Step/Call 状态机和 capability set，平台发布和个人本机安装都可贡献 MCP tools 与 Skills。

| 阶段 | Authority | 持久内容 | 禁止内容 |
| --- | --- | --- | --- |
| Catalog | Admin | 稳定 `name@marketplace` ID、展示信息、来源、trust、安装策略、availability | endpoint secret、运行中连接 |
| Release | Admin | 规范化 manifest、语义版本、内容 digest、固定 MCP endpoint、允许的 tools/schema/policy、Skill revision | 可变同 digest 内容、用户输入的临时 endpoint |
| Installation | Admin workspace | 选定 release digest、enabled、普通 config、加密 secrets、单调 revision | 明文 secret 回显、Runtime 私有副本表 |
| Personal installation | Desktop native | 当前登录身份的插件包副本、`name@local` ID | 云端分发、自动激活 |
| Host binding | Chat/产品宿主 | 只有产品资源插件需要的非秘密 resource bindings | 普通插件开关、URL、header、credential、tool policy |
| Turn snapshot | Runtime/Desktop | 不可变 release、activation 与 snapshot digest | tenant/workspace scope、workspace revision、connection grant、Authorization/token |
| Connection | 执行宿主内存 | Admin 解析出的短生命周期 headers/grant、MCP client | Chat、renderer、日志、PostgreSQL/SQLite snapshot |

Catalog 是全局可治理资源；installation 是 tenant/workspace 授权状态，也是云端 Chat 的默认运行配置；activation 由宿主把当前 installation 与必要的产品资源绑定合成；snapshot 是某个 Turn 的冻结执行事实。安装、启停或换 release 只影响后续 Turn，不能在执行中替换当前 tool schema。Admin 的 workspace revision 与全局 catalog generation 共同组成 CAS：前者覆盖工作区安装状态，后者覆盖 `listed`、`availability`、`install_policy` 和最新 release 等全局目录变化。缓存投影与授权 resolve 必须同时匹配两者；Runtime 与 Desktop 都不复制 owner 表。

tenant/workspace 只存在于 Admin 与宿主 resolver 的授权输入和返回校验中，不进入 shared agent runtime。宿主确认返回 scope 与当前认证上下文一致后，投影为 tenant-neutral 的冻结 snapshot；shared plugin manager 只验证 snapshot identity、manifest、activation、grant 与 live MCP inventory。恢复时重新经过同一宿主 resolver，并以规范化后的插件内容投影拒绝配置漂移。宿主生成的 snapshot digest 是不透明审计标识，不作为核心层的业务作用域或恢复策略。

共享 MCP 客户端协商官方 Apps 扩展，按 SDK 的可见性规则校验模型工具清单。工具执行成功后，同一授权连接读取所声明的 `ui://` 资源并校验 URI 和 MIME。仅宿主生成的资源随这次工具结果存入 journal 的 `_meta.mcpAppResource`，以便重开历史时展示相同版本。读取资源失败时保留工具执行结果。渲染器支持本次资源读取、用户确认的草稿追问和下一条消息的上下文。对于显式声明 `app` 可见且 release 标为同步只读的原工具，宿主在已捕获的资源内保存 release digest、工具名、激活绑定和 SDK 资源指纹。云端 Chat 和 Desktop 本地会话在用户确认卡片内的调用参数后，从当前会话的已提交助手消息查找该调用，按当前身份重新解析安装，通过短连接重新核对工具可见性、schema、绑定及 HTML/CSP/permissions 指纹，然后将原生 `CallToolResult` 直接返回 iframe。历史数据缺少宿主绑定时继续支持展示。Code Mode 可调用的工具返回模型可见数据，普通工具的模型投影与历史压缩均移除宿主 `_meta`。参见 [AI SDK MCP Apps](https://ai-sdk.dev/docs/ai-sdk-core/mcp-apps)。

Release digest 覆盖 endpoint、贡献与策略。配置和 secret 属于 installation，不进入 release digest；resolved snapshot digest 刻意排除 connection grants。持久化 projection 使用逐字段白名单，因此未来给 resolve 结果增加敏感字段也不会默认落库。

## 发布、安装与产品选择

Super admin 通过 Admin 管理面发布规范化 immutable release；workspace admin 安装、启停或卸载并提供 manifest 声明的精确 config/secret 集合。Admin API 从不回显安装 secret。外部 MCP 不能声明 `system` trust，插件也不能把自己的 tool 提升为 closed trust；系统 release 必须同时是 `system` source 与 `system` trust。

Admin 随发行包提供 `knowledge@platform` 与 `canvas@platform` 两个系统 release。其工具与权限清单见 [系统插件契约](../../schemas/mcp/system-plugins.json)。开发环境 bootstrap、Single-VPS one-shot 和 Kubernetes 发布 Job 在迁移后运行 Admin bootstrap，用当前部署的 MCP 地址计算 release digest 并发布到目录。发布新 release 或重跑同一版本都保留管理员的可见性、安装策略和工作区已选版本。工作区管理员选择是否安装和启用。普通云端 Chat 按工作区启用状态使用，画布宿主提供受信资源绑定。

云端 Chat 以 tenant/workspace 为键缓存 Admin 的 revisioned runtime configuration。该投影只有已安装且 enabled 的 plugin ID 与 `requiresBindings`，不含 manifest、endpoint、secret 或 grant。缓存未命中时读取一次；普通 Turn 直接从缓存生成 activation，再向 Admin 按已知 ID 申请短期授权，不重新枚举可用插件。Admin 在同一事务里比较 `expected_workspace_revision` 与 `expected_catalog_generation`，任一变化都返回冲突；Chat 丢弃缓存、重新读取一次并重试。若刷新后再次冲突，Chat 在返回可重试错误前只失效仍与本次 generation 相同的缓存项，不能删除其他并发请求已经刷新的更新版本。共享加载使用独立的有界 context，单个请求取消只停止该等待者，不取消同 workspace 的其他等待者。缓存同时采用 TTL 与容量上限的 LRU 淘汰，避免失联通知造成无限陈旧或多租户进程内存单调增长。这样已有会话在下一 Turn 使用新配置，同时多实例 Chat 或漏失通知也不会继续执行陈旧授权。

工作区安装启用即对云端 Runtime 可见，不存在普通会话的手动插件选择。需要 required bindings 的插件只有在产品宿主提供资源上下文时才进入 activation。Canvas 会话由受信 Chat 产品入口保存并注入 `canvas@platform` 的 `project_id`/`canvas_id`，同时持久化不可由公开 API 伪造的 binding provenance；客户端不能覆盖该绑定。迁移前含非空 `plugin_selections_json` 的历史记录标记为 `legacy-untrusted`，在 Turn、fork 与 MCP App callback 前 fail closed，不能自动升级为受信 host binding。滚动发布或回滚期间，旧 Chat binary 省略 provenance 的新写入由数据库按 bindings 是否为空归类为 `none` 或 `legacy-untrusted`；新版只对已存在的旧 fingerprint 接受升级前幂等编码，新建记录继续写入包含 provenance 的 fingerprint。Admin 在每次 grant resolve 时再次校验 installation、enabled release、角色和绑定，因此 Chat 缓存不是授权来源。Desktop 的个人本地插件仍由本机用户显式选择，平台 system 插件继续限制为云端执行。

当前内置验证面严格限制为：

- `knowledge@platform` 的 MCP inventory 只有 `knowledge_search`；
- `canvas@platform` 的 MCP inventory 只有只读 `get_canvas_context`；
- 旧 Canvas 更新、节点生成、故事板提交和 Runtime 内建 Knowledge search 不保留 alias 或 fallback。

桌面端“此计算机 → 插件”允许通过原生目录选择器导入单个插件包。安装只发布在当前身份的本机目录中，新会话可以独立勾选个人插件和可在本机运行的平台插件。云端请求只携带平台选择。本机支持 Agent Plugins v1 的 `plugin.json` 与 Codex 的 `.codex-plugin/plugin.json`、Skill 正文和 `references/` 文本、HTTP MCP。导入时做静态校验。勾选后才向服务获取工具清单，权限以外部未知副作用处理。插件目录和 MCP headers 只供本机宿主读取。命令 Hooks、Apps 和 stdio MCP 尚无本机执行适配。

## Turn resolve 与执行生命周期

每个 Turn 在模型调用前执行以下顺序：

1. 云端 Chat BFF 校验当前产品会话访问权，从 workspace 配置缓存合成无绑定插件和宿主资源插件的 activation。缓存未命中或 revision 冲突才重新读取配置投影。Desktop utility 读取个人本地插件，通过 Electron main 和 Chat BFF 解析所选平台插件。系统 release 的执行凭据仅交给云 Runtime。
2. Chat 每个新 Turn 按缓存 revision 向 Admin resolve 已知 activation。Admin 按 actor 的租户、工作区和角色再次检查 installation、enabled release 与资源绑定。对于 Knowledge 和 Canvas，Admin 以目标服务的 workload 密钥派生独立 Fernet key，将身份和资源绑定封存在有效期 30 分钟的 `X-MCP-Resource-Grant` 中。Runtime 校验固定 endpoint 和系统信任，仅在内存中追加 workload token 及执行签名。资源服务校验签名、解封授权并执行本域授权。普通执行绑定真实 Turn ID 和 epoch，受支持的 MCP App 卡片调用绑定独立请求 ID；历史记录只保留无凭据的调用来源。资源服务兼容已有在途的 v1 Turn 签名。卡片调用单独记录请求 ID、会话、插件、工具及结果状态。
3. 宿主先持久化去除 grants 的 immutable snapshot，再让 shared `PluginManager` 校验 release、tool policy 与每个 server 恰好一个 grant；workspace 归属已由宿主在投影前校验。
4. MCP tool 以 `mcp__<server>__<tool>` 进入 Turn-frozen capability catalog。首个 model Step 只看见原生 `tool_search`，命中后的后续 Step 才暴露完整 schema；模型产生的调用立即固化为共享 Runtime `ToolCall`，不能由 SDK 私有 loop 直接执行。用户选择 `full-access`（「完全访问权限」）时，共享 Runtime executor 直接执行本轮已激活且不触发显式 forbidden 的 MCP 工具；`ask-for-approval` 对 write/destructive/unknown 调用创建人工 `Interaction`，`risk-based-approval` 对同类调用创建 reviewer `Interaction`，人工专属风险仍请求用户。只读、已分类且非 unknown trust 的工具可直接执行。审批依据只来自 Turn-frozen manifest policy，远端 annotations 不能提升权限。
5. 首次实际调用时用官方 `@ai-sdk/mcp` Streamable HTTP client 懒连接；远端 inventory、名称和 schema 必须与 immutable release 一致，否则 fail closed。连接与 inventory 握手上限为 10 秒，`maxRetries: 0`。`external-mcp` 的 HTTP transport 注入 `guarded-fetch` 并拒绝 redirect，阻断私网/loopback/link-local、DNS rebinding 与 redirect SSRF；平台 system 和本机受信 endpoint 不经过该公网限制。关闭时先关闭 MCP client，再关闭 guarded transport。工具执行不使用共享硬超时，只服从 Turn cancellation 和 lease ownership，具体工具若有业务 deadline 必须由其 contract 显式声明。
6. Turn 完成、失败或取消后按逆序 dispose；部分加载失败也释放此前已取得的 client。普通 MCP `isError` 作为统一 `ToolOutcome` 结束对应 Call attempt，并由共享 Runtime 决定是否开始下一 model Step；取消和协议损坏不伪装成业务结果。

外部 MCP 返回的 annotations 或 `_meta` 不是授权来源，不能提升 trust、effect、execution 或 Code Mode 可见性。只有显式发布为 `read + inline + open-world` 的工具可声明 `callableByCodeMode`。tool name、schema 或 inventory 漂移必须发布新 release，不能运行时静默接受。

云端插件 Skill 通过 Admin/Storage 的 immutable asset revision 和 SHA-256 装载，initial instructions 只披露限定名和描述。限定名使用 `name@marketplace:skill`，避免不同来源发布同名 Skill 时冲突。首次加载与审批恢复都从本次快照和工作区组成的同一目录取正文。Desktop 从本机安装副本装载个人 Skill 并校验引用资源的内容摘要。含平台 Skill 的 release 仍需受认证的云端 asset loader。Knowledge/Canvas 系统插件只在云 Runtime 执行；未来若支持本地调用，必须先建立 user/device-bound credential broker，不能复用 Runtime service credential。

## 本地持久化与安全边界

Desktop bridge 暴露原生安装与列表能力，返回 ID 和显示名。创建本地 Thread 时记录选中的 activation。Electron main 校验最多 16 个稳定 plugin IDs 及 bounded bindings；renderer 永远拿不到 manifest endpoint、headers 或 grants。utility process resolve 完成后，将 tenant-neutral 的去密 snapshot 写进 identity-scoped `runtime-v3.sqlite` 的 `turn_plugin_snapshots`，再开始模型调用。相同 Turn 的 snapshot 只能幂等重复写入，内容变化会失败；旧 `runtime.sqlite`、`runtime-v1.sqlite`、`runtime-v2.sqlite` 与 `sessions.sqlite` 均不读取或迁移。审批恢复（含应用重启后）沿用该 Turn 已保存的 snapshot。需要重建 MCP 连接时，宿主用原 activation 在当前认证 scope 下重新申请临时 grant，先核对 resolver 返回的 tenant/workspace，再由 shared runtime 比较完整插件清单与绑定；任一项变化就结束本轮，用户可在新轮次使用最新配置。

云端审批或客户端工具续跑生成新 run ID 时，在创建 run 的事务中从原 assistant item 所属 run 复制快照。新 attempt 必须持有效 lease 才能读取快照，并针对冻结的 activation 重新取得 grant。

云端 PostgreSQL 使用同名语义的 `turn_plugin_snapshots` 作为 audit/recovery 事实。两种持久层都不凭 snapshot 自动重放工具；崩溃恢复只恢复已提交 journal。connection grant 仅在执行进程内存中存在，Turn cleanup、utility 退出或 Abort 都结束其可用生命周期。

## 取舍与一手依据

本次决策按本地 Codex checkout `1145028ae4` 做了聚焦源码追踪。以下是已验证的源码事实：

- `codex-rs/plugin/src/load_outcome.rs` 只有 enabled 且无 load error 的插件为 active；`codex-rs/core/src/config/mod.rs::to_mcp_config_with_plugin_registrations` 将 active plugin 的 MCP registration 装配进有效 catalog，不要求每个 Thread 再做产品选择。
- `codex-rs/core-plugins/src/manager.rs::plugins_for_config` 缓存 effective plugin load outcome；安装元数据变更清空 loaded cache，remote installation cache 另有明确刷新窗口。
- `codex-rs/core/src/session/mcp_refresh.rs` 与 session MCP 路径把配置变化标记为 dirty，在安全边界串行刷新现存 session 的 MCP runtime，而不是在每个 model step 重扫安装目录。
- Codex 的 `prepare_mcp_tool_approval` 在分发前调用 `mcp_permission_prompt_is_auto_approved`，对 `Never + Disabled` 跳过提示。本仓库不把这两个底层维度暴露为产品字段，而由单一 `full-access` mode 派生 disabled profile 和免 review 语义；插件授权仍归安装、Turn grant 与资源服务。

本地 Pi checkout `edfe6b2ef322` 也做了聚焦追踪：`packages/coding-agent/src/extensions/mcp/config.ts` 在 session 边界合并 global/project MCP 配置；`extensions/mcp/index.ts` 的 `session_start` 只为 enabled servers 建连接并把工具注册到 session registry；`extensions/mcp/runtime.ts` 在连接后缓存 inventory，只在 `notifications/tools/list_changed` 或显式 reconnect 时刷新。`packages/agent/src/agent-loop.ts` 在执行工具前运行 `beforeToolCall`，宿主可以在 MCP 请求发出前拦截调用。本仓库把这道判断固化为共享 Runtime 的 Call admission 与持久 `Interaction`，而不是把 AI SDK `toolApproval` 当作授权权威。Pi 没有本仓库的 Admin/workspace 安装 authority，因此这里只采用其“有效配置先解析、执行状态机消费已注册工具”的生命周期证据，不把本地配置文件模型误称为分布式产品方案。

由这些事实推导出的产品原则是“安装与启用属于配置，运行时消费 effective capability catalog”。本仓库是 Admin、Chat、Runtime 分布式服务，不能照搬 Codex 进程内回调和长生命周期 MCP session。这里有意采用 Chat workspace 配置缓存加 Admin revision compare-and-refresh；Runtime 仍按 Turn 持有并清理 MCP client，因为 lease、审批恢复和 crash recovery 都以 Turn 为权威。这一段是本仓库差异，不声称是 Codex 原实现。

Vercel AI SDK 的官方 `ToolLoopAgent`/`generateText` 接口把 `tools`、`activeTools`、`prepareStep` 和 `toolSearch` 作为模型调用与工具装配原语，不提供 Admin installation、workspace configuration、跨进程 Interaction 或 durable execution 的产品状态管理。本仓库因此在每个模型 Step 前完成配置解析与 Turn snapshot 冻结，用 AI SDK 生成原生 tool parts，再把本地 Call 的 admission、审批、执行、暂停和恢复交给共享 Runtime。deferred tool search 与 `@ai-sdk/mcp` Streamable HTTP client 仍使用官方实现。外部配置 URL 按官方 MCP 安全指南通过 `transport.fetch` 使用 guarded transport，而不把 `redirect: "error"` 误当成 DNS/私网防护。参考 [AI SDK ToolLoopAgent](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent) 与 [AI SDK MCP tools](https://ai-sdk.dev/docs/ai-sdk-core/mcp-tools#securing-remote-server-urls)。

插件限定名与能力投影同时对照 [Codex plugin render](https://github.com/openai/codex/blob/d1d1ba0b837d34f314b7f469896e8babbc91f949/codex-rs/core/src/plugins/render.rs)。本仓库用完整市场 ID 作命名空间，Admin 发布不可变版本，执行宿主按 Turn 获取连接。

Codex 的公共插件目录和个人/仓库 marketplace 可以并存。云端插件由管理员在工作区管理；个人插件可在本机导入。[官方插件打包与 marketplace 指南](https://developers.openai.com/plugins/build/plugins)

本设计采用本地及当前 upstream Codex 中 stable plugin identity、manifest/load outcome、capability projection、MCP binding 与 Turn-owned cleanup 的职责形态，并保持 Codex Thread/Turn/Item 的冻结上下文原则；参考 [Codex app server](https://developers.openai.com/codex/app-server/) 和 [Codex harness](https://openai.com/index/unlocking-the-codex-harness/)。Anthropic 的 [plugin model](https://code.claude.com/docs/en/plugins/overview) 用于交叉检查“一个可安装包贡献 Skills与 MCP”的产品边界；实际协议与执行使用官方 [MCP SDK](https://modelcontextprotocol.io/docs/sdk) 和 AI SDK，不复制供应商私有 prompt、wire format、marketplace 实现或许可证受限代码。

被否决：Runtime 内硬编码 Knowledge/Canvas clients、Chat/renderer 保存 URL/token、Admin 执行 MCP、服务启动时隐式 seed、每插件一个 Agent、运行中热替换 release、自动重试非幂等 MCP 调用、把远端 annotations 当权限，以及为旧数据库或旧 tool name 保留双写/alias。

## 实现与验证边界

- shared contract/lifecycle：[plugin types](../../packages/agent-runtime/src/plugins/types.ts)、 [manager](../../packages/agent-runtime/src/plugins/manager.ts)、 [MCP loader](../../packages/agent-runtime/src/plugins/mcp.ts)、 [persistence projection](../../packages/agent-runtime/src/plugins/snapshot.ts)
- Admin authority：[domain](../../apps/backend/services/admin/internal/domain/agent_plugin.go)、 [application service](../../apps/backend/services/admin/internal/application/agent_plugins.go)、 [HTTP adapter](../../apps/backend/services/admin/internal/api/http/agent_plugins.go)
- selection/resolve：[Chat projection](../../apps/backend/services/chat/internal/application/projection.go)、 [Runtime run](../../apps/backend/services/runtime/src/application/agent/runs/run.ts)、 [Desktop session manager](../../apps/frontend/apps/desktop/electron/runtime/session-manager.ts)
- system MCP surfaces：[Knowledge server](../../apps/backend/services/knowledge/src/api/mcp/server.py)、 [Canvas server](../../apps/backend/services/canvas/internal/api/mcp/server.go)

最低验证包括 manifest/trust/binding 拒绝、immutable release、workspace/catalog 双 generation CAS、bounded cache 与取消隔离、历史 binding provenance fail-closed、secret 不回显与不落库、external MCP SSRF transport、inventory/schema drift、lazy discovery、timeout/cancel、部分失败 cleanup、Turn snapshot 幂等、Chat 产品 binding 防覆盖，以及真实 Electron main/preload/utility smoke。生产环境部署执行、真实外部 MCP 可用性和 Desktop 平台 Skill asset loader 仍是独立后续边界，不能由 mock 单测表述为已完成。
