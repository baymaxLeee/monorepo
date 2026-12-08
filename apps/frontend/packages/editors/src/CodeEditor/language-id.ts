// Codex Desktop 26.1201.41126, webview module lCie. Keep file detection
// separate from grammar loading so every consumer observes the same language ID.
export const CODEX_EXTENSIONS_BY_LANGUAGE = {
  bash: ["sh", "zsh", "bash"],
  c: ["c"],
  cmd: ["bat", "cmd"],
  cpp: ["c++", "c++m", "h", "h++", "hpp", "hh", "hxx", "cc", "cpp", "cxx"],
  csharp: ["cs", "csx"],
  css: ["css"],
  dockerfile: ["dockerfile"],
  go: ["go"],
  graphql: ["graphql", "gql"],
  html: ["htm", "html", "xhtml"],
  ini: ["ini", "toml"],
  java: ["java"],
  javascript: ["cjs", "js", "mjs"],
  json: ["json", "json5", "jsonc", "jsonl", "ndjson", "webmanifest"],
  jsx: ["jsx"],
  kotlin: ["kt", "kts"],
  latex: ["tex"],
  less: ["less"],
  lua: ["lua"],
  markdown: ["md", "markdown", "mdx"],
  perl: ["pl"],
  php: ["php", "php4", "php5", "phtml"],
  powershell: ["ps1", "psd1", "psm1"],
  python: ["py", "pyi", "pyw", "bzl", "bazel"],
  r: ["r"],
  ruby: ["rb"],
  rust: ["rs"],
  scss: ["sass", "scss"],
  sql: ["sql"],
  swift: ["swift"],
  tsx: ["tsx"],
  typescript: ["cts", "mts", "ts"],
  xml: ["xml"],
  yaml: ["yml", "yaml"],
} as const;

export type CodexLanguageId = keyof typeof CODEX_EXTENSIONS_BY_LANGUAGE | "makefile";

const LANGUAGE_BY_EXTENSION = new Map<string, CodexLanguageId>(
  Object.entries(CODEX_EXTENSIONS_BY_LANGUAGE).flatMap(([languageId, extensions]) =>
    extensions.map((extension) => [extension, languageId as CodexLanguageId]),
  ),
);

export function getFileExtension(filePath: string): string | null {
  const fileName = filePath.split(/[/\\]/).pop();
  const dot = fileName?.lastIndexOf(".") ?? -1;
  return dot > 0 ? (fileName?.slice(dot + 1).toLowerCase() ?? null) : null;
}

export function getCodexLanguageId(filePath: string): CodexLanguageId | null {
  const normalizedPath = filePath.toLowerCase();
  if (/(^|[/\\])makefile$/.test(normalizedPath)) return "makefile";
  if (/(^|[/\\])(containerfile|dockerfile)$/.test(normalizedPath)) return "dockerfile";

  const extension = getFileExtension(normalizedPath);
  return extension ? (LANGUAGE_BY_EXTENSION.get(extension) ?? null) : null;
}
