import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { codeModeRenderers } from "../src/core/tools/renderers/code-mode.ts";
import { writeRenderers } from "../src/core/tools/renderers/write.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { CodeHighlighter, colorEnabled, highlightCode, setTheme } from "../src/modes/interactive/theme/theme.ts";
import * as syntaxHighlight from "../src/utils/syntax-highlight.ts";

const tui = { requestRender: () => {} };

describe("CodeHighlighter", () => {
  beforeEach(() => setTheme("dark"));
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reuses its last result until the code, the theme or the grammars change", async () => {
    const code = 'const page = html`<div class="x">ok</div>`;';
    const highlighter = new CodeHighlighter();
    const first = highlighter.highlight(code, "javascript");
    expect(highlighter.highlight(code, "javascript")).toBe(first);
    expect(highlighter.highlight("const a = 1;", "javascript")).not.toBe(first);

    setTheme("light");
    expect(highlighter.highlight(code, "javascript")).toEqual(highlightCode(code, "javascript"));
    const light = highlighter.highlight(code, "javascript");
    await syntaxHighlight.loadAllHighlightLanguages();
    expect(highlighter.highlight(code, "javascript")).not.toBe(light);
    if (colorEnabled) expect(highlighter.highlight(code, "javascript")).not.toEqual(light);
  });

  it("codemode highlights the script once across progress, expanding and completion", () => {
    const highlight = vi.spyOn(syntaxHighlight, "highlight");
    const row = new ToolExecutionComponent("code_mode", { js: "await tools.read({});" }, codeModeRenderers, tui, "/");
    row.setArgsComplete();

    row.updateResult({ text: "", isError: false }, true);

    row.setExpanded(true);
    row.updateResult({ text: "done", isError: false }, false);
    row.render(80);
    expect(highlight).toHaveBeenCalledTimes(1);
  });

  it("write highlights unchanged first lines and a complete file only once", () => {
    const content = Array.from({ length: 60 }, (_, i) => `const v${i} = ${i};`).join("\n");
    const row = new ToolExecutionComponent("write_file", { path: "a.ts", content }, writeRenderers, tui, "/");
    row.updateArgs({ path: "a.ts", content: `${content} //` });
    row.render(80);
    const highlight = vi.spyOn(syntaxHighlight, "highlight");
    // Only the changed last line is highlighted again.
    row.updateArgs({ path: "a.ts", content: `${content} // more` });
    row.render(80);
    expect(highlight).toHaveBeenCalledTimes(1);

    row.setArgsComplete();
    row.setExpanded(true);
    row.setExpanded(false);
    row.render(80);
    expect(highlight).toHaveBeenCalledTimes(2);
  });
});
