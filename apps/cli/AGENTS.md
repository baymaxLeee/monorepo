# CLI

- [内置 CLI 与交互终端](../../docs/ADR/local-session-clients.md#交互式终端)统一用英文，包括帮助、菜单、提示、标题、快捷键、状态、通知和错误。不加语言探测、设置或翻译表。
- 保留用户输入、模型回复、会话名、路径、工具输出和宿主诊断的原文。用多语言数据测渲染、换行和编辑。
- 按角色和状态用[主题令牌](src/modes/interactive/theme/theme-tokens.ts)，不硬编码颜色或 ANSI。缺令牌时补齐 system、light、dark。
