import { Container, Spacer, Text } from "#tui";

import { keyHint } from "../../../modes/interactive/components/keybinding-hints.ts";
import { VisualLinePreview } from "../../../modes/interactive/components/visual-truncate.ts";
import { CodeHighlighter, type Theme } from "../../../modes/interactive/theme/theme.ts";
import { replaceTabs, str, type ToolRenderers } from "../render-utils.ts";
const CODE_PREVIEW_LINES = 10;
const OUTPUT_PREVIEW_LINES = 5;

/** Renderer state of a codemode row. */
interface CodemodeRenderState {
  // Progress, timer ticks and expanding redraw the call, so the row keeps the script's highlighting.
  scriptHighlighter?: CodeHighlighter;
}

function expandHint(theme: Theme, hidden: number, noun: string): string {
  return `${theme.fg("muted", `... (${hidden} more ${noun},`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

export const codeModeRenderers: ToolRenderers = {
  renderCall(args, theme, context) {
    const code = str((args as { js?: unknown } | undefined)?.js);
    const plugin = str((args as { plugin?: unknown } | undefined)?.plugin);
    const title = theme.fg("toolTitle", theme.bold(plugin ? "code_mode · " + plugin : "code_mode"));
    const component = (context.lastComponent as Container | undefined) ?? new Container();
    component.clear();
    if (code === null) {
      component.addChild(new Text(`${title} ${theme.fg("error", "[invalid arg]")}`, 0, 0));
      return component;
    }
    component.addChild(new Text(title, 0, 0));
    if (code) {
      const state = context.state as CodemodeRenderState;
      state.scriptHighlighter ??= new CodeHighlighter();
      const highlighted = state.scriptHighlighter
        .highlight(replaceTabs(code.replace(/\r/g, "").trimEnd()), "javascript")
        .join("\n");
      component.addChild(
        context.expanded
          ? new Text(highlighted, 0, 0)
          : new VisualLinePreview({
              text: highlighted,
              maxVisualLines: CODE_PREVIEW_LINES,
              keep: "start",
              formatHint: (hidden) => expandHint(theme, hidden, "lines"),
            }),
      );
    }
    return component;
  },
  renderResult(result, options, theme, context) {
    const component = (context.lastComponent as Container | undefined) ?? new Container();
    component.clear();

    const output = result.text.trim();
    if (output) {
      const color = context.isError ? "error" : "toolOutput";
      const styled = replaceTabs(output)
        .split("\n")
        .map((line) => theme.fg(color, line))
        .join("\n");
      component.addChild(new Spacer(1));
      if (options.expanded) {
        component.addChild(new Text(styled, 0, 0));
      } else {
        // Limit wrapped lines, not logical ones: script output is often one long JSON line.
        component.addChild(
          new VisualLinePreview({
            text: styled,
            maxVisualLines: OUTPUT_PREVIEW_LINES,
            keep: "start",
            formatHint: (hidden) => expandHint(theme, hidden, "lines"),
          }),
        );
      }
    }
    return component;
  },
};
