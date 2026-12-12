# 项目指令与技能

从[根规则](../AGENTS.md)开始。在仓库根目录运行 `just context <path-or-target>`，
读取输出中的目录指令，再按任务打开对应技能与当前决策。跨目录时查各自的入口。

## 为什么要读目标目录

[项目指令加载](https://learn.chatgpt.com/docs/agent-configuration/agents-md)从项目根走到**会话启动目录**。
每层优先采用非空 `AGENTS.override.md`，再看 `AGENTS.md` 及配置的候选文件。
默认项目指令总预算为 32 KiB，客户端配置可能改变这个范围。
在根目录启动后请求修改子项目，路径出现在提示词里并不保证该目录的规则已加载。
`just context` 列出仓库文件，无法检查客户端的实际上下文或个人设置。

[技能发现](https://learn.chatgpt.com/docs/build-skills)先用名称和描述选择候选，
选中后再读正文。强制执行的流程由根规则直接路由。新增或改名后用新会话复查。
新增或修改项目技能统一使用 OpenAI 内置的 `$skill-creator`。仓库只保留项目专用技能。
不要复制系统技能，也不要修改用户配置。新增前检查与当前可见技能是否重名。

## 修改指令或技能

- 复用真实漏执行的任务，区分规则缺失、未加载、未执行和验证缺失。通用硬约束放根规则，单一模块约束放最近的指令，专项流程放 `.agents/skills/<name>/SKILL.md`。
- 技能目录名和 YAML 的 `name` 一致。`description` 写动作、任务对象、触发场景和易混淆的例外。正文只保留执行步骤和验收依据。稳定决策归 [ADR](../docs/ADR/AGENTS.md)。
- 对新增检查用临时仓库验证可接受与应拒绝的样例。新会话分别给出应触发与不应触发的真实请求，观察选择和实际行为。区分结构校验、模拟走查与真实客户端触发。

## 走查一个跨端改动

```bash
just context shared/agent-runtime
just context backend/runtime
just context frontend/desktop
just check-repo
```

按实际变化继续查消费者。在[当前规范](../docs/index.md)中确认归属，
从[决策目录](../docs/ADR/README.md)核对受影响的主题。
[变更验证流程](playbooks/change-verification.md)说明如何检查已经失效的正文。
