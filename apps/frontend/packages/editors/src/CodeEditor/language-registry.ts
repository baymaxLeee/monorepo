import { LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

import type { CodexLanguageId } from "./language-id";

type LanguageLoader = () => Promise<Extension>;

function legacy(parser: StreamParser<unknown>): LanguageSupport {
  return new LanguageSupport(StreamLanguage.define(parser));
}

// Codex keeps file detection and highlighter registration in separate modules.
// Mirror that boundary here: this table owns grammar loading and nothing else.
const LANGUAGE_LOADERS: Record<CodexLanguageId, LanguageLoader> = {
  bash: () => import("@codemirror/legacy-modes/mode/shell").then(({ shell }) => legacy(shell)),
  c: () => import("@codemirror/lang-cpp").then(({ cpp }) => cpp()),
  cmd: () => import("@codemirror/legacy-modes/mode/shell").then(({ shell }) => legacy(shell)),
  cpp: () => import("@codemirror/lang-cpp").then(({ cpp }) => cpp()),
  csharp: () => import("@codemirror/legacy-modes/mode/clike").then(({ csharp }) => legacy(csharp)),
  css: () => import("@codemirror/lang-css").then(({ css }) => css()),
  dockerfile: () => import("@codemirror/legacy-modes/mode/dockerfile").then(({ dockerFile }) => legacy(dockerFile)),
  go: () => import("@codemirror/lang-go").then(({ go }) => go()),
  graphql: () => import("cm6-graphql").then(({ graphql }) => graphql()),
  html: () => import("@codemirror/lang-html").then(({ html }) => html()),
  ini: () => import("@codemirror/legacy-modes/mode/properties").then(({ properties }) => legacy(properties)),
  java: () => import("@codemirror/lang-java").then(({ java }) => java()),
  javascript: () => import("@codemirror/lang-javascript").then(({ javascript }) => javascript()),
  json: () => import("@codemirror/lang-json").then(({ json }) => json()),
  jsx: () => import("@codemirror/lang-javascript").then(({ javascript }) => javascript({ jsx: true })),
  kotlin: () => import("@codemirror/legacy-modes/mode/clike").then(({ kotlin }) => legacy(kotlin)),
  latex: () => import("@codemirror/legacy-modes/mode/stex").then(({ stex }) => legacy(stex)),
  less: () => import("@codemirror/lang-less").then(({ less }) => less()),
  lua: () => import("@codemirror/legacy-modes/mode/lua").then(({ lua }) => legacy(lua)),
  makefile: () => import("codemirror-lang-makefile").then(({ makefile }) => makefile()),
  markdown: () => import("@codemirror/lang-markdown").then(({ markdown }) => markdown()),
  perl: () => import("@codemirror/legacy-modes/mode/perl").then(({ perl }) => legacy(perl)),
  php: () => import("@codemirror/lang-php").then(({ php }) => php()),
  powershell: () => import("@codemirror/legacy-modes/mode/powershell").then(({ powerShell }) => legacy(powerShell)),
  python: () => import("@codemirror/lang-python").then(({ python }) => python()),
  r: () => import("@codemirror/legacy-modes/mode/r").then(({ r }) => legacy(r)),
  ruby: () => import("@codemirror/legacy-modes/mode/ruby").then(({ ruby }) => legacy(ruby)),
  rust: () => import("@codemirror/lang-rust").then(({ rust }) => rust()),
  scss: () => import("@codemirror/lang-sass").then(({ sass }) => sass()),
  sql: () => import("@codemirror/lang-sql").then(({ StandardSQL, sql }) => sql({ dialect: StandardSQL })),
  swift: () => import("@codemirror/legacy-modes/mode/swift").then(({ swift }) => legacy(swift)),
  tsx: () =>
    import("@codemirror/lang-javascript").then(({ javascript }) => javascript({ jsx: true, typescript: true })),
  typescript: () => import("@codemirror/lang-javascript").then(({ javascript }) => javascript({ typescript: true })),
  xml: () => import("@codemirror/lang-xml").then(({ xml }) => xml()),
  yaml: () => import("@codemirror/lang-yaml").then(({ yaml }) => yaml()),
};

export function loadCodexLanguage(languageId: CodexLanguageId): Promise<Extension> {
  return LANGUAGE_LOADERS[languageId]();
}
