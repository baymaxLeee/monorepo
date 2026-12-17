---
name: code-review
description: 审查 PR、工作区、提交范围或架构实现，复核已有发现和 ADR 偏差。仅审查时不改代码、不对外发布。日常自检用变更验证清单。
---

# 代码审查与复核

1. 确认基线、目标提交和范围。本地含相关未跟踪文件，区分并行改动。PR 读说明、差异和已有评论。只有自动审查才默认跳过已关闭、草稿或已审过的版本。
2. 按[工作入口](../../../AGENTS.md)找改动方、调用方和对应决策。涉及内核先做[源码核验](../refactor/references/core-runtime.md)。沿真实输入检查类型、权限、状态、交付、副作用与失败清理，找出最早被破坏的约束和可复现后果。
3. [核对决策与实现](../../playbooks/change-verification.md#核对决策与实现)。图表仍把已转移的写入归给旧模块时，指出图和代码两处证据。对照基线排除重复、主观偏好与已被证据推翻的结论，区分回归与存量问题。复核逐条给依据和结论。
4. 按严重性说明文件行号、触发条件、影响、证据。无发现也交代范围和验证缺口。明确获准发布后才在目标提交的变更行评论，先查重，只有能完整解决问题才给可提交建议。

改编自 [Anthropic code-review](https://github.com/anthropics/claude-plugins-official/blob/c089d18a459b7dbe7f9bef0b72051eff412c5f80/plugins/code-review/commands/code-review.md)。
