# Comer CLI

- The current CLI has no internationalization layer. Keep all built-in CLI
  output and TUI interactions in English, regardless of the system locale.
  This includes help, menus, prompts, confirmations, shortcuts, status lines,
  terminal title indicators, notices and errors. Do not add locale detection,
  language settings or translation catalogs.
- Preserve the original language of user input, model replies, session names,
  paths, tool output and host diagnostics. Keep multilingual test data to
  exercise rendering, wrapping and editing alongside the English interface.
- TUI styles must use the active theme's [tokens](src/modes/interactive/theme/theme-tokens.ts)
  that match each element's role and state. Never hard-code colors or ANSI
  styles in components. If no token fits, add one to the theme layer and
  support it in the system, light and dark themes.
