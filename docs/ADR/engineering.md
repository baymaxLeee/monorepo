# 当前决策：面向 AI 的仓库工程与文档

状态：当前。仓库采用按主题覆盖的决策快照，历史通过 Git 追溯。

## 单一入口与按需上下文

[根指令](../../AGENTS.md)负责全仓约束与任务路由，子目录规则只补充本地职责。
按[项目指令加载规则](https://learn.chatgpt.com/docs/agent-configuration/agents-md)，
会话启动目录决定自动加载的目录链。从根目录执行跨项目任务时，必须另读各目标目录的指令。
`just context` 显示仓库中适用的文件，无法证明客户端已经读取它们。

项目专项流程放在 `.agents/skills/`。按[官方技能指南](https://learn.chatgpt.com/docs/build-skills)，
名称和描述用于发现，匹配后才加载正文。强制门禁要有显式路由。创建与维护技能
统一使用系统内置的 `$skill-creator`，项目不再分发同名副本。触发验证见
[项目指令与技能](../../.agents/README.md)。

`just context <path-or-target>` 从 manifests 获取 owner、依赖、消费者与测试命令。
`just repo-map --json` 提供机器可读的项目目录。已有 ADR 中的实现链接提供从项目
到决策的反向查询，无需另建映射表。没有直接链接的职责变化仍需按索引和语义检索。
命令只读取导航所需的清单和指令、文档，不打开产品源码、环境变量或凭据。

Node workspace dependency/dev/peer/optional 构成源码依赖图，应用保持叶节点。
`just check-repo` 拒绝未解析本地依赖、循环、依赖 deployable、失效的本地链接或
章节、漏登记的 ADR、项目技能入口缺失或命名冲突。范围与限制见[命令说明](../../scripts/README.md#repository-context)。
前端标签边界仍由 Turbo 执行；后端网络拓扑仍由 services.yaml 管理。

## 验证

根 just 是公共 CLI，本地、agent 和 CI 共用。项目发现、上下文与测试影响选择
复用同一实现。共享 Node 包选择自身和传递消费者；manifest 改动、删除 owner、
未解析依赖或未知范围保守扩大验证。不能用图优化掩盖未声明 import 或跨服务影响。

多个前端 project 合并为一次带明确选择的 Vitest 调用，重叠目标去重。
空套件与 runner 政策由[测试规范](../开发规范/testing.md)维护；缺环境/跳过不得
算通过。测试工具变更执行全量入口；仅文档变更不需要应用构建。

推送授权与验证生命周期由[本地验证与受控推送](verified-push.md)维护；
模型负责诊断修复，推送命令检查 Git 引用并发送固定提交，远端 CI 对该 SHA 执行代码门禁。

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

## AI-native 决策知识层

Agent instructions、ADR 和可执行事实分层维护：根/路径 AGENTS 只保存高频触发、
路由和硬约束；topic ADR 保存独立可检索的当前决策、理由、取舍、生命周期与验证
边界；字段/端口/版本归 schema、manifest 或配置；测试和检查拒绝错误实现。这样
agent 先加载短指令，再按任务读取相关决策，不必把整本架构手册塞进每轮 context。

按[决策规则](AGENTS.md)维护主题。已有决定随实现原地改写，历史由 Git 保存。
[变更验证](../../.agents/playbooks/change-verification.md#核对决策与实现)要求实现者与审查者
按同一事件核对正文、时序图、生产者和消费者。链接与索引全部有效时，图中写入者、
权限边界或清理顺序仍可能过时。机械检查无法替代这一步。

为减少默认加载的上下文，工作树中的 ADR 只保留当前决策。旧决策、计划和进展记录
通过 `git log -- docs` 和 `git show <commit>:<path>` 追溯。
[基线快照](../baselines/)保留采集时的内容，`just check-repo` 跳过其中的历史链接。
其他文档按当前路径校验链接，文件名不决定是否跳过检查。
尚未落地的提案与当前实现分开，不能以文档“已接受”替代真实代码验证。

## 仓库入口的设计依据

OpenAI 的工程实践把根指令作为目录，使代理逐步发现知识。这里将命令枚举交给
`just --list`，服务拓扑交给 manifest，文档索引负责回答“去哪查”。导航检查能发现
文件消失，仍有效的链接也可能指向过时的说明；涉及服务归属或能力移除时，还需核对
注册入口、消费者和测试。[OpenAI 的仓库组织实践](https://openai.com/index/harness-engineering/)

## 参考与适用边界

[Claude 项目上下文](https://code.claude.com/docs/en/memory)与
[Turborepo 结构](https://turborepo.com/docs/crafting-your-repository/structuring-a-repository)
支持分层指导与声明依赖。OpenAI 明确从项目根到当前目录合并 instructions、越近
越具体并设置总 context 上限；Anthropic 建议 instructions 简短具体、消除冲突，
大型仓库使用 path-scoped rules，把任务型多步骤流程移入 skills。两者都没有发布
通用 ADR 格式，因此本仓库只采用其 context 分层原则，不把自有 topic/Git 策略
误称为厂商标准。

[AWS](https://docs.aws.amazon.com/prescriptive-guidance/latest/architectural-decision-records/adr-process.html)
和 [GDS](https://gds-way.digital.cabinet-office.gov.uk/standards/architecture-decisions.html)
区分决策历史与当前架构；本仓库采用它们的职责区分，但按用户要求把历史移交 Git。

实现：[guidance.mjs](../../scripts/guidance.mjs)、[repository.mjs](../../scripts/repository.mjs)、[repo.mjs](../../scripts/repo.mjs)、
[test-affected.mjs](../../scripts/test-affected.mjs)。验证包括临时真实 workspace/Git
仓库、错误依赖 fixture、路径继承、runner 参数与退出码；结果在交付时报告，
不作为永久“检查已通过”声明写入本文。
