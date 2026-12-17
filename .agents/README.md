# 维护项目指令和技能

先查一次实际漏执行，区分规则缺失、未加载、执行偏离和缺少反例。能让现有检查直接拒绝的错误，优先补测试。

## 放在哪一层

- [根](../AGENTS.md)只放全仓底线和跨目录触发条件。路由靠 `just context`，不手写项目名单。父级只写对所有子项成立的规则。
- 服务和应用在项目根写 `AGENTS.md`。说明本地负责什么、容易破坏什么、怎么验证。链接最相关的[决策章节](../docs/ADR/AGENTS.md)和测试。库按需继承，别为重复上层命令建文件。
- 一项任务才用的步骤放 playbook 或技能。多种模式拆到 `references/`，入口写清触发条件。创建和修改技能用内置 `$skill-creator`，不复制系统技能或改个人配置。目录名与 YAML `name` 一致，`description` 写动作、范围和易误触的例外。

## 怎么验

1. 分别对改动文件与相邻但无关的文件跑 `just context <path> --json`。看指令链、候选主题和测试目标。例如画布状态要能找到事件投影，编辑器不应加载远程路由规则。
2. `just check-repo` 验结构和链接。改导航逻辑用临时仓库测正反例，跑 `just test tooling`。规则与实际行为按[变更验证](playbooks/change-verification.md)核对。
3. 技能用真实正反请求做新会话验证，例如“复核这个 PR 的两个发现”和“修正一处文案”。观察选择与实际动作。区分结构检查、模拟走查和真实客户端触发。

[客户端加载](https://learn.chatgpt.com/docs/agent-configuration/agents-md)取决于启动目录和预算。[技能发现](https://learn.chatgpt.com/docs/build-skills)也可能只显示名称与路径。仓库命令无法断言客户端已自动读取。
