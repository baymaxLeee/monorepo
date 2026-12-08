import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { Extension } from "@codemirror/state";

const additionalLanguages = [
  LanguageDescription.of({
    name: "Elixir",
    extensions: ["ex", "exs"],
    load: () => import("codemirror-lang-elixir").then(({ elixir }) => elixir()),
  }),
  LanguageDescription.of({
    name: "Zig",
    extensions: ["zig"],
    load: () => import("@exercism/codemirror-lang-zig").then(({ zig }) => zig()),
  }),
];

// CodeMirror's registry owns language metadata and lazy grammar loading. These
// are the few aliases Codex patches on top of its own extended syntax set.
const CODEX_LANGUAGE_ALIASES: Record<string, string> = {
  cu: "C++",
  cuh: "C++",
  cppm: "C++",
  cxxm: "C++",
  ixx: "C++",
  golang: "Go",
  python3: "Python",
  shell: "Shell",
};

const supportedLanguages = [...additionalLanguages, ...languages];

function fileExtension(fileName: string): string | undefined {
  const baseName = fileName.split(/[/\\]/).pop();
  const dot = baseName?.lastIndexOf(".") ?? -1;
  return dot > 0 ? baseName?.slice(dot + 1).toLowerCase() : undefined;
}

function languageForFile(fileName: string): LanguageDescription | null {
  const extension = fileExtension(fileName);
  const alias = extension && CODEX_LANGUAGE_ALIASES[extension];
  if (alias) {
    return LanguageDescription.matchLanguageName(supportedLanguages, alias);
  }

  const baseName = fileName.split(/[/\\]/).pop() ?? fileName;
  return LanguageDescription.matchFilename(supportedLanguages, baseName);
}

export async function getLanguageExtension(
  fileName: string,
  langMapExtensions: Record<string, () => Extension> = {},
): Promise<Extension | null> {
  const extension = fileExtension(fileName);
  if (extension && extension in langMapExtensions) {
    return langMapExtensions[extension]() || null;
  }

  return (await languageForFile(fileName)?.load()) ?? null;
}
