import { render } from "lovely-mermaid";

import { Marked, type Token } from "#tui";

import { muted, accent, assistant, bold } from "./theme";
const markdownParser = new Marked();
function isMermaid(token: Token): token is Token & { type: "code"; text: string; lang?: string } {
  return token.type === "code" && token.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase() === "mermaid";
}

function codeSpan(line: string): string {
  // Encode each diagram row as inline code (` ... `) so Markdown preserves its spacing and
  // box-drawing characters. Use a non-breaking space for blank rows because an
  // empty code span has no visible height.
  const content = line || "\u00a0";
  // CommonMark code spans use matching backtick delimiters, so choose one
  // longer than any backtick run in the content (``hel`lo`` -> <code>hel`lo</code>).
  // If the content starts or ends with a backtick, separating it from the
  // delimiter with a space keeps that backtick as content; CommonMark removes
  // the padding when rendering (`` `edge` `` -> <code>`edge`</code>).
  // Mermaid labels can preserve backticks, for example:
  //   `┌──────────────┐    ┌──────────────┐`
  // ```│ plain ` tick ├───▶│ two `` ticks │```
  //   `└──────────────┘    └──────────────┘`
  const longestBacktickRun = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(longestBacktickRun + 1);
  const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
  return `${fence}${padding}${content}${padding}${fence}`;
}

export function diagrams(markdown: string, width: number) {
  if (!/mermaid/i.test(markdown)) return markdown;
  try {
    return markdownParser
      .lexer(markdown)
      .map((token) => {
        if (!isMermaid(token)) return token.raw;
        const art = render(token.text);
        if (!art || art.warnings.length || art.width > width) return token.raw;
        return (
          art.styled
            .map((row) =>
              codeSpan(
                row
                  .map(({ text, role }) => {
                    if (role === "edge") return accent(text);
                    if (role === "border") return muted(text);
                    if (role === "text") return assistant(text);
                    if (role === "title") return bold(text);
                    return text;
                  })
                  .join("")
                  .trimEnd(),
              ),
            )
            .join("  \n") + "\n"
        );
      })
      .join("");
  } catch {
    return markdown;
  }
}
