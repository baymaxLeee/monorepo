import { Container, Spacer, Text } from "#tui";

import { keyHint } from "../../../modes/interactive/components/keybinding-hints.ts";
import { VisualLinePreview } from "../../../modes/interactive/components/visual-truncate.ts";
import { theme } from "../../../modes/interactive/theme/theme.ts";
import {
  formatToolDuration,
  formatToolCallWithArgs,
  invalidArgText,
  str,
  type ToolRenderers,
  type ToolRenderResultOptions,
  type ToolResult,
} from "../render-utils.ts";
const BASH_PREVIEW_LINES = 5;
function formatShellCall(args: { command?: string } | undefined, prompt: string): string {
  const command = str(args?.command);
  const commandDisplay = command === null ? invalidArgText(theme) : command ? command : theme.fg("toolOutput", "...");
  return theme.fg("toolTitle", theme.bold(`${prompt} ${commandDisplay}`));
}
function rebuildBashResultRenderComponent(
  component: Container,
  result: ToolResult,
  options: ToolRenderResultOptions,
): void {
  component.clear();
  const output = result.text.trim();
  const fullOutputPath = result.fullOutputPath;
  if (output) {
    const styledOutput = output
      .split("\n")
      .map((line) => theme.fg("toolOutput", line))
      .join("\n");

    if (options.expanded) {
      component.addChild(new Text(`\n${styledOutput}`, 0, 0));
    } else {
      component.addChild(new Spacer(1));
      component.addChild(
        new VisualLinePreview({
          text: styledOutput,
          maxVisualLines: BASH_PREVIEW_LINES,
          keep: "end",
          formatHint: (hidden) =>
            theme.fg("muted", `... (${hidden} earlier lines,`) +
            ` ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
        }),
      );
    }
  }

  if (fullOutputPath)
    component.addChild(new Text(`\n${theme.fg("warning", `[Full output: ${fullOutputPath}]`)}`, 0, 0));
  if (result.durationMs !== undefined) {
    const timerText = `${options.isPartial ? "Elapsed" : "Took"} ${formatToolDuration(result.durationMs)}`;
    component.addChild(new Text(`\n${theme.fg("muted", timerText)}`, 0, 0));
  }
}
export function createShellRenderers(prompt: string): ToolRenderers {
  return {
    renderCall(args, _theme, context) {
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const continuation = typeof args === "object" && args !== null && "session_id" in args && args.session_id != null;
      text.setText(
        continuation
          ? formatToolCallWithArgs(prompt, args, theme, context.expanded)
          : formatShellCall(args as { command?: string } | undefined, prompt),
      );
      return text;
    },
    renderResult(result, options, _theme, context) {
      const component = (context.lastComponent as Container | undefined) ?? new Container();
      rebuildBashResultRenderComponent(component, result, options);
      component.invalidate();
      return component;
    },
  };
}
