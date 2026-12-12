---
name: code-review
description: Review a pull request, working tree or specified revision range, or recheck another reviewer's findings. Use for 代码审查、架构验收、复核问题 and ADR drift. Validate each claim against the implementation. A review alone does not request implementation or publication.
---

# Review a change

1. Establish the base, head and scope. For a PR inspect its description, diff and existing comments. Skip closed, draft or previously reviewed heads only for automatic reviews. Honor explicit requests. For local work include relevant untracked files and distinguish concurrent changes.
2. Run `just context` for changed owners and affected consumers. Read the [root rules](../../../AGENTS.md), applicable directory instructions and relevant [decisions](../../../docs/ADR/README.md). Apply the [source trace](../refactor/SKILL.md#core-runtime-源码核验) before accepting a Core Runtime design.
3. Follow a real input through state, effects, delivery and cleanup. Check changed callers, types, tests, permissions, cancellation and recovery as applicable. Identify the earliest broken invariant and a sequence that produces observable harm.
4. [Check current specifications](../../playbooks/change-verification.md#核对决策与实现). Compare the implementation to the owning decision, diagrams and consumer contracts. If transaction ownership moved, a valid link to a diagram that still assigns the write to the client is evidence of drift. Cite both locations.
5. Recheck each candidate against the base and actual code. Drop duplicates, subjective preferences and contradicted claims. Separate pre-existing gaps from regressions. For a re-review, give a supported verdict for each submitted issue. Mark unrun or inconclusive checks as unverified.
6. Return findings in severity order with file and line, triggering condition, impact and evidence. Name the inspected scope and material verification gaps even if no finding survives. Only publish externally when explicitly requested. Anchor each distinct comment to the reviewed head and changed line after checking for duplicates. Offer a committable suggestion only if it resolves the whole issue.

Adapted from [Anthropic’s code-review command](https://github.com/anthropics/claude-plugins-official/blob/c089d18a459b7dbe7f9bef0b72051eff412c5f80/plugins/code-review/commands/code-review.md).
