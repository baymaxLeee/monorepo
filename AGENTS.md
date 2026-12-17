# 仓库工作入口

从仓库根目录执行命令。一个主 agent 负责端到端交付，不拆分前后端责任。获准的协助限机械工作、只读探索或独立审查。

## 按需读取

1. 对每个目标运行 `just context <文件路径或项目 ID>`。不知 ID 用 `just repo-map`。两者支持 `--json`。
2. 按 `Instructions` 从根到叶只补读未加载的文件。项目 ID 只到项目根，深入子目录或发现新消费者时用实际路径补查。子层只补本地约束，不削弱上层门禁。
3. `routes` 和 `decisions` 是线索。先搜标题和关键词，只读相关段落。改架构、行为、配置、契约或生命周期前，按职责、路径和旧名查[现行规范](docs/index.md)、[决策索引](docs/ADR/README.md)和[变更验证](.agents/playbooks/change-verification.md)。同次原地更新受影响正文、图表和手册，历史交给 Git。

| 命中才补读 | 入口 |
| --- | --- |
| 跨栈、接口或生成物 | [契约](schemas/AGENTS.md)及实际生产者、消费者的指令链 |
| Agent 的执行、消息、工具、审批、阻塞输入、流、产物、取消、压缩或挂起恢复 | 提案、实现、验收前完成[源码核验](.agents/skills/refactor/references/core-runtime.md) |
| 编排、部署、CI 或测试工具 | 按涉及面读[后端](apps/backend/AGENTS.md)、[部署](infra/AGENTS.md)、[工具链](scripts/AGENTS.md) |
| 选型、重构与重建、审查与复核 | 显式打开对应的[调研](.agents/skills/tech-research/SKILL.md)、[重构](.agents/skills/refactor/SKILL.md)、[审查](.agents/skills/code-review/SKILL.md)技能 |
| 维护指令或技能 | [维护指南](.agents/README.md)，技能变更同时用内置 `$skill-creator` |

## 全仓底线

- 改行为先追真实输入 → 决策与写入 → 传输与消费者 → 测试。明确预期、不变量和唯一事实源。修缺陷先用失败测试复现或说明缺口。
- 在最早负责的边界修复，保证一处生产、一次预期副作用。同步迁移调用方、数据、契约、生成物、样例和测试，删除旧路径。禁止内部双读写、旧字段回退、兼容壳、暗开关和并行旧路径。不靠重试或去重掩盖重复生产。
- 跨模块用公开契约。禁止跨服务导入源码、访问他库、复制权威表或应用互相导入。共享库只放已证明可复用的基础能力。数据库按[迁移规范](docs/开发规范/database-migrations.md)向前追加，禁改已应用历史。授权重建按[重建流程](.agents/skills/refactor/SKILL.md#按明确边界执行绿地重建)。
- 仅真实外部消费者、数据迁移或滚动部署可要求过渡。先明确责任人、单向迁移、观测、退出条件与最终删除。重置范围外已部署契约要并存，先说明影响并取得明确授权。
- 保留无关修改，不暂存、重写或清理。只按需动迁移、锁文件和工作树。禁手改生成物、密钥和 `.env*`。破坏性恢复要有明确授权、准确目标和对应手册。
- 优先源码、日志、测试与本地 API。仅按用户要求或验证真实渲染时操作界面。按需提交时用带作用域的 Conventional Commits，遵守[本地 CI](scripts/README.md#local-ci-and-fast-push)，仅用 `just push`，禁止绕过失败或钩子。

## 完成与回复

核对含新文件的完整差异，按[完成清单](.agents/playbooks/change-verification.md#完成时核对)验证。文档与指令跑 `just check-repo`。

**用用户的语言和简短大白话**，先说结果，再说验证和剩余风险。交代受影响的决策或沿用理由、未完过渡和未验证项。简单任务一句说清，不另建验收报告。
