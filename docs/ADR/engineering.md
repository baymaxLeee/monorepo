# 当前决策：面向 AI 的仓库工程与文档

当前决定要回答两个问题。任务从仓库根启动时，怎样找到目标模块的约束？实现变动后，怎样让下一次检索得到当前答案？

## 单一入口与按需上下文

[根指令](../../AGENTS.md)只保留全仓底线与跨目录触发条件。栈、服务或应用集合、单个模块逐层收窄。服务和应用各守自己的业务规则，库有独有约束时才加指引。这样编辑库不会同时读到服务启动或应用路由细节。代价是跨模块任务必须补查新路径，不能假定[会话启动时](https://learn.chatgpt.com/docs/agent-configuration/agents-md)已读全。

[项目发现](../../scripts/repository.mjs)从清单得到项目与声明依赖。[上下文命令](../../scripts/repo.mjs)给出所选路径的指令链与建议入口，不展开文件正文，不运行项目脚本。先用文件路径，只有项目名时先定位到项目根。

[决策查询](../../scripts/guidance.mjs)复用两类普通链接，无需维护第二份映射表。

- 具体文件或目录优先匹配直接指向该路径或其下文件的 ADR。例如 CLI 的工具显示只需先查终端行为。
- 再看项目内最近一份提供 ADR 链接的指令，按链接顺序补充遗漏的主题。例如[画布指令](../../apps/frontend/apps/canvas/AGENTS.md)能找到投影决策，即使决策没列出每个 Store 文件。栈级链接不自动成为所有项目的候选。
- 两者都没有才回查整个项目。契约文件还可使用已解析生产者的模块规则。候选只提示阅读顺序。遗漏链接、职责迁移与旧术语仍需查[索引](README.md)和相关正文，不能据此裁掉测试或消费者。

任务流程由[项目技能与手册](../../.agents/README.md)承载。强制流程有显式触发条件，避免依赖客户端是否展示[技能描述](https://learn.chatgpt.com/docs/build-skills)。专项参考只在相应任务打开。

## 验证

根 just 是公共 CLI，本地、agent 和 CI 共用。项目发现、上下文与测试影响选择
复用同一实现。共享 Node 包选择自身和传递消费者；manifest 改动、删除 owner、
未解析依赖或未知范围保守扩大验证。不能用图优化掩盖未声明 import 或跨服务影响。

Node workspace 的普通、开发、peer 和 optional 依赖共同构成源码图。应用保持叶节点。
`just check-repo` 检查图、应用与服务的本地指引、技能入口、ADR 唯一登记和本地链接。
[临时仓库测试](../../scripts/repository.test.mjs)覆盖同名项目、目录覆盖、候选隔离、脚手架和错误样例。
这些检查不证明客户端触发或正文正确。[检查范围](../../scripts/README.md#repository-context)与 Turbo 标签、服务拓扑检查各有分工。

多个前端 project 合并为一次带明确选择的 Vitest 调用，重叠目标去重。
空套件与 runner 政策由[测试规范](../开发规范/testing.md)维护；缺环境/跳过不得
算通过。测试工具变更执行全量入口；仅文档变更不需要应用构建。

[本地验证与受控推送](verified-push.md)说明 Git 引用检查与远端 CI 的分工。

## 端到端代码规范与提交前自检

JS/TS 的 frontend、Node backend、构建配置和仓库脚本共用根 Oxlint/Oxfmt
配置与锁定版本。公共入口 `just lint-ts` 同时检查 lint 与格式，`just typecheck-ts`
执行两侧 TS7。浏览器/React 与 Node 环境使用官方 override；不维护两套风格。
CI 按安装的 workspace 分工检查，根 `just lint` 每个范围只检查一次。

运行环境也参与门禁：浏览器源码通过官方 `import/no-nodejs-modules` 禁用 Node
内置模块，通过 `no-restricted-globals` 禁用环境中的 Node 全局变量；不维护模块
黑名单或引入 Node polyfill。构建配置保持 Node，前端测试目录与 test/spec 文件
显式允许 Node + jsdom。浏览器类型基线声明 DOM 与空 ambient `types`，Node 项目
声明仅 ES 的 `lib` 与 Node `types`，保留 Node 原生的 fetch/Response/stream。
使用真实 Oxlint 和 TS7 编译错误 fixture 验证拒绝路径和合法例外。

Python 使用 Ruff 同时承担 lint、import 排序与格式化，复用现有 strict mypy
检查类型；根 `ruff.toml` 覆盖服务、库、脚本与基础设施测试。服务的顶层包名重复，
mypy 保持逐项目执行。工具由 backend uv workspace 锁定，不另加 Black/isort，
也不引入尚未验证的类型检查器迁移。

根 `just pre-commit` 调用标准 pre-commit 的暂存快照机制，复用锁定的本地工具，
默认只检查不改写，避免自行实现 stash 或解析 Git diff。自动安装 hook 是开发者
环境选择，不能覆盖已有托管 hook。全量 CI 与暂存检查使用同一规则；类型、测试和
生成产物一致性仍有独立门禁。命令见[质量 CLI](../../scripts/README.md#code-quality-and-staged-checks)。

依据：[Ruff 集成](https://docs.astral.sh/ruff/integrations/)、
[Oxlint 配置](https://oxc.rs/docs/guide/usage/linter/config.html)、
[Node 模块边界规则](https://oxc.rs/docs/guide/usage/linter/rules/import/no-nodejs-modules.html)、
[Oxfmt 配置](https://oxc.rs/docs/guide/usage/formatter/config.html)、
[pre-commit](https://pre-commit.com/)。

## 当前决策如何维护

[每个问题保留一份当前决定](AGENTS.md)。决策解释归属、原因、替代与代价，链接可验证的实现和失败路径。精确字段、端口与版本归契约和清单。实现变化时[用同一事件核对代码与图表](../../.agents/playbooks/change-verification.md#核对决策与实现)，同步替换失效描述。未落地的方案不得列作已实现。

采用 [MADR 模板](https://github.com/adr/madr/blob/develop/template/adr-template.md)中问题、取舍和验证的思路。与 [AWS 的不可变记录流程](https://docs.aws.amazon.com/prescriptive-guidance/latest/architectural-decision-records/adr-process.html)不同，这里原地更新，避免新旧答案同时进入检索。代价是追溯要用 `git log -- docs` 与 `git show <commit>:<path>`。[历史基线](../baselines/)不参与当前导航检查。

## 参考与适用边界

[OpenAI 的工程实践](https://openai.com/index/harness-engineering/)与 [Sentry 的任务路由](https://github.com/getsentry/sentry/blob/master/AGENTS.md#context-aware-loading)支持短入口和按任务查找。[Grafana 的存储规则](https://github.com/grafana/grafana/blob/main/pkg/storage/unified/AGENTS.md)展示局部兼容约束如何留在模块内。[Agents SDK](https://github.com/openai/openai-agents-python/blob/main/AGENTS.md#mandatory-skill-routing)把技能触发与执行步骤分开。这里用既有 CLI 和 Markdown 链接实现。指令更短不保证交付更快，仍要验证关键场景能否找到规则并拒绝错误行为。
