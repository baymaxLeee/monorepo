---
name: code-review
description: Review a GitHub pull request or a specified local diff for introduced bugs and violations of the applicable AGENTS.md instructions. Validate each finding against the changed code before reporting it.
---

# Code review

Adapted from [Anthropic’s code-review command](https://github.com/anthropics/claude-plugins-official/blob/c089d18a459b7dbe7f9bef0b72051eff412c5f80/plugins/code-review/commands/code-review.md). This review workflow supports local diffs, uses the repository’s AGENTS.md chain, and runs the review passes in the current session by default.

1. Establish the review target. For a PR, read the title, description, base, head, diff and existing review comments. For an automatic review, skip a closed or draft PR or a head already reviewed. Honor an explicit request to review a particular change. For a local review, use the requested range or working-tree changes and state what was inspected.
2. Summarize the intended behavior. Read the root AGENTS.md and applicable ancestor instructions for each changed path. Follow the repository’s required review routes.
3. Review the diff from two perspectives. First check concrete violations of applicable instructions and identify the exact rule. Then look for bugs introduced by the patch, including incorrect results, failure handling, broken callers and compile errors. Start at the diff and follow affected callers, types and tests where needed.
4. Recheck each candidate against the base and the surrounding code. Identify the triggering input or event sequence and the observable consequence. Drop pre-existing issues, subjective preferences, duplicates and findings contradicted by the implementation. Treat checks that were skipped as unverified.
5. Report validated findings first, ordered by severity. Give a changed file and line, a concise explanation and supporting evidence for each. If none survive, say so and mention material verification gaps.
6. Return the review in chat by default. Only publish on GitHub when explicitly requested. In that case, anchor each distinct finding to the reviewed head and changed line, check existing comments for duplicates, and use a committable suggestion only when it fully resolves the issue.
