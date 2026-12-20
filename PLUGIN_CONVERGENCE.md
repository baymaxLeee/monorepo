# 插件收敛方案

**提案，尚未实施。** 当前行为见[插件决策](docs/ADR/agent-plugins.md)。后续第一项交付是让维护者单独发布 `browser@builtin:i18n-inspect`。所有支持该能力、已获授权并跟随稳定版的消费者在下一轮采用同一修订，执行中的任务继续使用原版本。

## 用户管理一个插件，开发者组合多种能力

插件是安装、启停、升级和回滚的单位。一个插件可以只包含 Skill，也可以组合 Skill、MCP 服务和受管 CLI。发布者、分发方式、启用范围和能力组成分别记录。平台默认启用和用户从目录添加都形成明确的版本选择。

| 概念 | 负责的事 | 浏览器走查实例 |
| --- | --- | --- |
| 插件 | 稳定 ID、发布者、可见范围和展示名称 | 保留 `browser@builtin` 和已有 Skill 入口 |
| 发布版本 | 固定内容摘要、所含修订与资源、工具契约、所需宿主版本和权限 | 走查规则升级可复用已安装的程序 |
| Skill | 何时触发、如何操作、怎样判断和报告 | 探索弹窗和校验分支，判断漏翻与截断 |
| 工具及其实现 | 工具是模型可调用的操作，宿主可以通过扩展、MCP 或受管 CLI 实现 | Browser 扩展通过 MCP 驱动 agent-browser |
| 安装 | 启用范围、跟随通道或固定版本、凭据引用 | 官方走查默认跟随稳定版，保留显式停用 |
| 本轮激活 | 结合安装选择、身份、产品资源、宿主能力和审批规则 | 本机可连接授权 Chrome，云端使用沙箱 |

参考 [OpenAI 插件组成](https://developers.openai.com/plugins/concepts/plugins)与 [Eve 扩展](https://github.com/vercel/eve/blob/main/docs/extensions/index.md)组织内容和执行能力。[Lark CLI](https://github.com/larksuite/cli/blob/v1.0.99/README.zh.md)的一个程序可以服务多份指南。用它的[聚合入口](https://github.com/larksuite/cli/blob/v1.0.99/isolated-skills/lark-suite/SKILL.md)组织跨业务工作流时，把共享规则、日历和任务指南放在同版资源树下，按需读取。现有[加载器](packages/runtime-core/src/tools/skills/loader.ts)每轮只允许加载一次 Skill，适合先用一个入口加同版参考文件验证。彼此独立的流程可以有多个可发现的入口。无需额外创建 MCP 服务或允许任意命令执行。

## 哪些入口需要收敛

| 现状 | 下一步 |
| --- | --- |
| [浏览器](packages/browser/src/extension.ts)与桌面能力随宿主发布。[扩展注册](packages/runtime-core/src/plugins/extension.ts)把正文和工具声明一起算入摘要。 | 拆开可发布的内容版本与可信宿主实现的版本要求。保留编译进宿主的执行器、参数约束和清理逻辑。 |
| [系统插件](schemas/mcp/system-plugins.json)与[外部插件](apps/backend/services/admin/internal/application/agent_plugins.go)已有目录、版本和工作区安装。[查询](apps/backend/services/admin/internal/infrastructure/persistence/sql/agent_plugins.sql)区分目录最新和安装固定版本。 | 复用 Admin 的发布和安装记录，增加版本选择策略。知识库、画布沿用各自产品的资源绑定。 |
| [工作区 Skill 编辑器](apps/backend/services/admin/internal/application/skills.go)有草稿和文件树，[产品宿主](apps/backend/libs/inner-api-go/sessionhost/capabilities.go)单独装配已发布内容。 | 保留编辑体验，发布为仅含 Skill 的插件版本，统一历史、作用域和启用记录。 |
| [管理页](apps/frontend/apps/admin/src/pages/plugins/AgentPluginsPage.tsx)按系统或外部 MCP 显示，工具数来自 MCP。 | 分列发布者、能力组成、安装状态、生效版本和最新版本。只含指南的插件展示 Skill 数。 |

## 走查规则怎样发布到各端

1. **保存草稿。** 维护者修改走查正文、触发描述和参考文件。发布时校验路径、引用、权限变化、所需工具和内容摘要，生成不可变修订及精确引用这些资源的发布清单。保存草稿不影响消费者。
2. **统一选版。** Admin 使用预期目录版本原子更新稳定版指针。发布失败或并发冲突时保留原指针。官方走查默认跟随稳定版，保留显式停用、固定版本和工作区边界。新增权限单独审批。
3. **本机和云端共用解析结果。** CLI、Desktop 经[本机宿主](packages/runtime-local/src/runtime/local-plugins.ts)，Chat、Canvas 经[云端宿主](apps/backend/services/runtime/src/bootstrap/turn-host.ts)。新一轮按授权和目录版本取得明确的发布摘要，检查宿主能力并按摘要取内容。缓存按身份、工作区和摘要隔离。下载使用精确版本的只读授权。密钥留在授权服务，Skill 内容不能授予执行权限。
4. **固定执行版本。** [PluginManager](packages/runtime-core/src/plugins/manager.ts)沿用现有冻结与清理流程。本轮索引、正文、附件、审批和恢复使用同一快照。换版后新一轮重新读取变更的指南。撤权立即阻断相应操作。旧版本保留至所有可恢复引用释放。
5. **处理失败与回滚。** 缺少所需工具、摘要不符、下载失败或访问过期时说明不可用原因。离线时只允许使用策略许可且仍有效的已验证版本，显示所用修订，重连后重新解析。回滚时把指针切回上一份已验证版本。各端记录选中版本、加载结果和失败原因。

```mermaid
flowchart LR
    Author[维护者编辑 Skill] --> Release[Admin 固定修订和发布清单]
    Release --> Selection[稳定版指针或安装时固定的版本]
    Selection --> Resolve[解析授权与宿主能力]
    Local[CLI 与 Desktop] --> Resolve
    Cloud[Chat 与 Canvas] --> Resolve
    Resolve --> Snapshot[冻结本轮插件快照]
    Snapshot --> Read[按摘要读取 Skill 与同版资源]
    Snapshot --> Execute[宿主执行已授权工具]
```

## 迁移顺序和验收

| 阶段 | 负责人和动作 | 退出条件 |
| --- | --- | --- |
| 1 · 目录与版本 | Admin 与 Runtime 补足能力清单、修订、跟随策略和版本展示。迁移已有安装时保留摘要和停用状态。 | 能区分发布版本、安装选择、实际加载版本，新增权限默认不生效。 |
| 2 · 浏览器试点 | 把[正文](packages/browser/src/instructions.ts)和[触发描述](packages/browser/src/extension.ts)迁入一份可编辑的 Skill 资源。两端宿主按支持的版本切换交付方式。 | 下方场景全部通过。新宿主只读版本资源。旧宿主退出支持且历史快照可恢复后，移除旧正文装配。 |
| 3 · 自建内容和管理页 | Admin 将已发布文件树单向导入首个版本，保留未发布草稿及归属。工作区逐个核对摘要、权限和可见性。 | 每个入口只有一份发布内容。比对无差异后删除独立传送正文的路径。 |
| 4 · CLI 组合验证 | 宿主维护者用一个已审核 CLI 和多份指南验证命令版本、参数、授权、取消、释放及只更新指南。 | 审批保持原边界，命令不可用时说明缺失能力，工作流可复用同版共享规则。 |

**验收示例**　发布一条新增“检查页脚帮助文案”的规则。让旧任务停在审批处，再从四个入口启动新任务。新任务读取一致的新摘要，恢复的旧任务仍用旧摘要。回滚后只有新任务跟随回滚，显式停用的工作区保持停用。用[设置页样例](apps/cli/examples/i18n/settings.html)核对预置漏翻、截断和修复版，验证文字模型不会声称已看见图片。整次内容发版无需重新分发浏览器程序。

首期保留现有执行循环、工具审批、MCP 连接与资源回收。涉及已部署消费者的协议变更、旧客户端支持期限和数据迁移，实施前单独核对影响与授权。
